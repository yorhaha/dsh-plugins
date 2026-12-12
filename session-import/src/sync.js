/**
 * The sync service: scan both source stores, convert changed Sessions, and
 * apply the ledger's three-way decision.
 *
 * One sync runs at a time. The page starts it and polls status; the service
 * reports progress after the scan and after each Session. A failure on one
 * source Session is recorded and does not stop the others. Unloading the plugin
 * aborts the run and waits for the in-flight Session write to settle.
 *
 * @module dsh-session-import/src/sync
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, statSync } from 'node:fs'
import { readAgyConversation, readAgyIndex } from './agy.js'
import { buildSessionLog, ConvertError } from './convert.js'
import { conversionWarnings, finalizeConverted, prepareConvertedTail, restampLog } from './converted.js'
import { isEphemeralRunDir, isHomePath, remapCwd } from './cwd.js'
import { materializeImages } from './images.js'
import { readPiConversation, readPiIndex } from './pi.js'
import {
  appendStoredSession, createStoredSession, inspectStoredSession, replaceStoredSession, resolveHostFormatVersion,
} from './session-store.js'
import { ImportStateStore } from './store.js'
import { STORED_SHAPE_VERSION, storedShapeProblems, validateSessionLog } from './validate.js'
import { resolveImportBudget } from './vendor/dsh-chat-import/budget.mjs'
import { listPersistedHeaders, persistedIdSet } from './vendor/dsh-chat-import/host-session.mjs'

/** Status phases reported to the page. */
const PHASE = Object.freeze({
  idle: 'idle',
  scanning: 'scanning',
  importing: 'importing',
  done: 'done',
  failed: 'failed',
})

/** The sync engine exposed to the Host route. */
export class SessionImportService {
  /**
   * @param ctx - plugin context, carrying persistence, sessions, and optional registry/cache.
   * @param options - resolved configuration.
   * @param logger - optional logger.
   */
  constructor(ctx, options, logger) {
    this.ctx = ctx
    this.options = options
    this.logger = logger
    this.store = new ImportStateStore(options.statePath)
    this.store.load()
    this.busy = false
    this.closed = false
    this.abort = null
    this.runPromise = null
    this.progress = { phase: PHASE.idle, done: 0, total: 0, current: '' }
    this.scan = null
    this.presetId = undefined
    this.presetResolved = false
  }

  /** Create the plugin-owned directories and make sure the fallback workspace exists. */
  initialize() {
    mkdirSync(this.options.backupDir, { recursive: true })
    mkdirSync(this.options.fallbackWorkspace, { recursive: true })
    if (this.options.workspaceMode === 'dedicated' && this.options.workspaceDir !== undefined) {
      mkdirSync(this.options.workspaceDir, { recursive: true })
    }
  }

  /** The last finished sync, from memory or the ledger. */
  get lastSync() {
    return this.store.state.lastSync
  }

  /**
   * Status for the panel. Scanning is skipped while a sync runs, and callers
   * that only poll progress pass `scan: false`.
   * @param request - whether to rescan the source roots.
   * @returns the page's status value.
   */
  async status(request = {}) {
    if (request.scan === true && !this.busy) {
      const { signature } = await this.#signature()
      this.scan = await this.#scan(signature)
    }
    const scan = this.scan ?? { agy: emptyScan(), pi: emptyScan() }
    const persistedIds = await this.#persistedIds()
    const summary = this.store.summary()
    return {
      running: this.busy,
      closed: this.closed,
      progress: this.progress,
      lastSync: this.lastSync,
      totals: summary,
      sources: [
        sourceStatus('agy', this.options.agyRoot, scan.agy, summary, this.store, persistedIds),
        sourceStatus('pi', this.options.piRoot, scan.pi, summary, this.store, persistedIds),
      ],
      mappings: this.store.mappings().filter(row => row.status !== 'ignored').slice(0, 50).map(row => ({
        source: row.source,
        sourceId: row.sourceId,
        sourceTitle: row.sourceTitle,
        title: row.title,
        dshSessionId: row.dshSessionId,
        status: row.status,
        missing: row.status === 'current' && persistedIds !== null && !persistedIds.has(row.dshSessionId),
        importedAt: row.importedAt,
        importedEventCount: row.importedEventCount,
        supersededBy: row.supersededBy ?? null,
      })),
      mappingCount: this.store.mappings().filter(row => row.status !== 'ignored').length,
    }
  }

  /**
   * Start one sync. The promise resolves immediately; the run is observable
   * through {@link status}.
   * @param request - optional source subset.
   * @returns whether the run started.
   */
  start(request = {}) {
    if (this.closed) return { started: false, reason: 'closing' }
    if (this.busy) return { started: false, reason: 'busy' }
    const sources = normalizeSources(request.sources)
    if (sources.length === 0) return { started: false, reason: 'no_sources' }
    this.busy = true
    this.abort = new AbortController()
    const signal = this.abort.signal
    this.progress = { phase: PHASE.scanning, done: 0, total: 0, current: '' }
    this.runPromise = this.#run(sources, signal)
    return { started: true }
  }

  /** Stop accepting work and wait for the active run to settle. */
  async dispose() {
    this.closed = true
    this.abort?.abort()
    if (this.runPromise !== undefined) await this.runPromise
  }

  /** Run the whole job. */
  async #run(sources, signal) {
    const startedAt = new Date().toISOString()
    const { signature, budget, budgetClampedFrom } = await this.#signature()
    const persistedIds = await this.#persistedIds()
    const formatVersion = await resolveHostFormatVersion(this.ctx)
    const counts = {
      created: 0,
      overwritten: 0,
      appended: 0,
      switched: 0,
      unchanged: 0,
      ignored: 0,
      failed: 0,
      omittedByLimit: 0,
    }
    const errors = []
    const warnings = []
    if (budgetClampedFrom !== undefined) {
      warnings.push(`context budget clamped from ${budgetClampedFrom} to ${budget} tokens (model window limit)`)
    }
    let fatal = null
    try {
      this.progress = { phase: PHASE.scanning, done: 0, total: 0, current: '' }
      const scan = await this.#scan(signature)
      this.scan = scan
      const jobs = []
      for (const source of sources) {
        const result = scan[source]
        if (!result.available) {
          errors.push({ source, sourceId: '', title: '', reason: result.error ?? 'source unavailable' })
          continue
        }
        for (const diagnostic of result.diagnostics ?? []) {
          warnings.push(`${source}: ${diagnostic.sourceId ?? diagnostic.path ?? ''} ${diagnostic.reason}`)
        }
        const entries = result.entries.slice(0, this.options.maxSessionsPerSource)
        counts.omittedByLimit += Math.max(0, result.entries.length - entries.length)
        for (const entry of entries) jobs.push({ source, entry })
      }
      this.progress = { phase: PHASE.importing, done: 0, total: jobs.length, current: '' }
      for (const [index, job] of jobs.entries()) {
        signal.throwIfAborted()
        this.progress.current = `${job.source}:${job.entry.id}`
        try {
          const result = await this.#syncOne(job.source, job.entry, signal, budget, persistedIds, formatVersion)
          if (Array.isArray(result.warnings)) warnings.push(...result.warnings)
          if (result.kind === 'warning') warnings.push(result.warning)
          else counts[result.kind] += 1
        } catch (error) {
          signal.throwIfAborted()
          counts.failed += 1
          errors.push({
            source: job.source,
            sourceId: job.entry.id,
            title: job.entry.title ?? '',
            reason: errorText(error),
          })
          this.logger?.warn?.(`session-import: ${job.source} ${job.entry.id} failed: ${errorText(error)}`)
        }
        this.progress.done = index + 1
      }
      this.progress = { phase: PHASE.done, done: jobs.length, total: jobs.length, current: '' }
    } catch (error) {
      if (!signal.aborted && !(error instanceof ConvertError)) {
        this.logger?.warn?.(`session-import: sync failed: ${errorText(error)}`)
      }
      fatal = signal.aborted ? 'aborted' : errorText(error)
      this.progress = { phase: PHASE.failed, done: this.progress.done, total: this.progress.total, current: '' }
    } finally {
      const lastSync = {
        startedAt,
        finishedAt: new Date().toISOString(),
        ok: fatal === null,
        ...(fatal === null ? {} : { reason: fatal }),
        counts,
        errors: errors.slice(0, 50),
        warnings: warnings.slice(0, 50),
      }
      this.store.setLastSync(lastSync)
      try {
        this.store.save()
      } catch (error) {
        this.logger?.warn?.(`session-import: could not save the import ledger: ${errorText(error)}`)
      }
      this.busy = false
      this.abort = null
      this.runPromise = null
    }
  }

  /** Decide and execute one source Session. */
  async #syncOne(source, entry, signal, budget, persistedIds, formatVersion) {
    const label = `${source} ${entry.id}`
    const existing = this.store.current(source, entry.id)
    const known = this.store.mappingFor(source, entry.id)
    const persistence = this.ctx.get('sessionPersistence')
    let repairReason
    if (known !== undefined && known.sourceFingerprint === entry.fingerprint) {
      if (known.status === 'ignored') return { kind: 'ignored' }
      const missingOnHost = persistedIds !== null && !persistedIds.has(known.dshSessionId)
      if (!missingOnHost) {
        if (known.shapeVersion === STORED_SHAPE_VERSION) return { kind: 'unchanged' }
        const precheck = await inspectStoredSession(persistence, known.dshSessionId, known.importedEventCount)
        if (precheck.exists && precheck.readable) {
          if (storedShapeProblems(precheck.events).length === 0) {
            this.store.stampShapeVersion(source, entry.id, STORED_SHAPE_VERSION)
            this.store.save()
            return { kind: 'unchanged' }
          }
          repairReason = 'legacy-shape'
        }
      }
    }
    const conversation = source === 'agy'
      ? await readAgyConversation(entry, { budget, fullHistory: this.options.fullHistory })
      : await readPiConversation(entry, { budget, fullHistory: this.options.fullHistory })
    const converted = conversation.converted !== undefined
      && (source !== 'pi' || this.options.includePiToolCalls)
      ? conversation.converted
      : undefined
    const hasUserTurn = converted === undefined
      ? conversation.messages.some(message => message.role === 'user')
      : Array.isArray(converted.turns)
        && converted.turns.some(turn => typeof turn?.prompt === 'string' && turn.prompt.trim() !== '')
    if (!hasUserTurn) {
      this.store.markIgnored({
        source,
        sourceId: entry.id,
        sourceTitle: entry.title ?? '',
        sourcePath: entry.sourcePath ?? entry.dbPath ?? '',
        sourceFingerprint: entry.fingerprint,
        title: '',
        cwd: entry.cwd ?? '',
      })
      this.store.save()
      return { kind: 'warning', warning: `${label} has no importable user message` }
    }
    const cwd = this.#resolveCwd(entry.cwd || conversation.cwd || converted?.meta?.cwd || '')
    const messages = converted === undefined ? this.#messagesFor(conversation.messages, source) : undefined
    const newTurns = converted === undefined ? countUserTurns(messages) : converted.turns.length

    if (existing === undefined) {
      const created = await this.#create(source, entry, conversation, messages, cwd, signal, converted, formatVersion, persistedIds)
      this.#publish(source, entry, conversation, created, cwd)
      return { kind: 'created', ...created, warnings: created.built.warnings }
    }

    const inspection = await inspectStoredSession(persistence, existing.dshSessionId, existing.importedEventCount)
    if (repairReason === undefined
      && existing.shapeVersion !== STORED_SHAPE_VERSION
      && inspection.exists
      && inspection.readable
      && storedShapeProblems(inspection.events).length > 0) {
      repairReason = 'legacy-shape'
    }
    const live = this.ctx.get('sessions')?.get?.(existing.dshSessionId) !== undefined
      || this.ctx.get('agents')?.get?.(existing.dshSessionId) !== undefined
    if (repairReason === undefined
      && converted !== undefined
      && !this.options.restamp
      && existing.importedTurns !== undefined
      && newTurns > existing.importedTurns
      && !live
      && inspection.exists
      && inspection.readable
      && inspection.events.length === existing.importedEventCount) {
      const targetSnapshot = await persistence?.stat?.(existing.dshSessionId)
      const tail = prepareConvertedTail(converted, {
        fromTurn: existing.importedTurns + 1,
        fromSeq: existing.importedEventCount,
        sessionId: existing.dshSessionId,
        formatVersion: targetSnapshot?.header?.version ?? formatVersion,
        hostVersion: formatVersion,
      })
      const images = await this.#materialize(tail.events)
      if (tail.events.length > 0) {
        await appendStoredSession(persistence, existing.dshSessionId, tail.events, signal)
        this.store.upsertCurrent({
          source,
          sourceId: entry.id,
          sourceTitle: conversation.title || existing.sourceTitle,
          sourcePath: entry.sourcePath ?? entry.dbPath ?? '',
          sourceFingerprint: entry.fingerprint,
          dshSessionId: existing.dshSessionId,
          importedEventCount: existing.importedEventCount + tail.events.length,
          importedTurns: newTurns,
          shapeVersion: STORED_SHAPE_VERSION,
          importedAt: new Date().toISOString(),
          title: existing.title,
          cwd: existing.cwd,
          ...(existing.lastBackupPath === undefined ? {} : { lastBackupPath: existing.lastBackupPath }),
        })
        this.store.save()
        return {
          kind: 'appended',
          sessionId: existing.dshSessionId,
          appendedTurns: newTurns - existing.importedTurns,
          warnings: images.warnings,
        }
      }
    }
    const storedEvents = inspection.events.length
    if (inspection.exists && inspection.readable && storedEvents < existing.importedEventCount) {
      return {
        kind: 'warning',
        warning: `${label}: stored DSH log is shorter than the import baseline `
          + `(${storedEvents} < ${existing.importedEventCount}); skipped`,
      }
    }
    const eventsChanged = inspection.exists
      && inspection.readable
      && storedEvents > existing.importedEventCount
    if (!inspection.exists || !inspection.readable || live || inspection.localMessages > 0 || eventsChanged) {
      const reason = !inspection.exists
        ? 'dsh-session-missing'
        : !inspection.readable
          ? 'dsh-session-unreadable'
          : live
            ? 'dsh-session-live'
            : (repairReason ?? (inspection.localMessages > 0 ? 'dsh-has-new-messages' : 'dsh-events-appended'))
      const created = await this.#create(source, entry, conversation, messages, cwd, signal, converted, formatVersion, persistedIds)
      this.store.markSuperseded(source, entry.id, {
        at: new Date().toISOString(),
        by: created.sessionId,
        reason,
      })
      this.#publish(source, entry, conversation, created, cwd)
      return { kind: 'switched', ...created, warnings: created.built.warnings }
    }

    const snapshot = await persistence.stat(existing.dshSessionId)
    if (snapshot === undefined) {
      const created = await this.#create(source, entry, conversation, messages, cwd, signal, converted, formatVersion, persistedIds)
      this.store.markSuperseded(source, entry.id, {
        at: new Date().toISOString(),
        by: created.sessionId,
        reason: 'dsh-session-missing',
      })
      this.#publish(source, entry, conversation, created, cwd)
      return { kind: 'switched', ...created, warnings: created.built.warnings }
    }
    const preservedHeader = {
      ...snapshot.header,
      // The header identity (createdAt/cwd/isSeeded) is what projection caches
      // and workspace membership were built on; keep it stable across rewrite.
      id: existing.dshSessionId,
      createdAt: snapshot.header.createdAt,
      ...(snapshot.header.cwd === undefined ? { cwd } : {}),
    }
    const presetId = await this.#defaultPreset()
    if (presetId !== undefined && typeof preservedHeader.agentPreset !== 'string') preservedHeader.agentPreset = presetId
    const built = await this.#buildSession(source, conversation, messages, cwd, preservedHeader, existing.dshSessionId, converted, formatVersion)
    const replaced = await replaceStoredSession({
      ctx: this.ctx,
      persistence,
      liveSession: id => this.ctx.get('sessions')?.get?.(id),
      liveAgent: id => this.ctx.get('agents')?.get?.(id),
      id: existing.dshSessionId,
      header: built.header,
      events: built.events,
      backupDir: this.options.backupDir,
      signal,
    })
    if (!replaced.ok) {
      const created = await this.#create(source, entry, conversation, messages, cwd, signal, converted, formatVersion, persistedIds)
      this.store.markSuperseded(source, entry.id, {
        at: new Date().toISOString(),
        by: created.sessionId,
        reason: replaced.reason,
      })
      this.#publish(source, entry, conversation, created, cwd)
      return { kind: 'switched', ...created, warnings: created.built.warnings }
    }
    let eventCount = built.events.length
    try {
      const stored = await inspectStoredSession(persistence, existing.dshSessionId, 0)
      if (stored.exists && stored.readable) eventCount = stored.events.length
    } catch {
      // The writer returned successfully; a later inspection only refines the baseline.
    }
    this.store.upsertCurrent({
      source,
      sourceId: entry.id,
      sourceTitle: conversation.title,
      sourcePath: entry.sourcePath ?? entry.dbPath ?? '',
      sourceFingerprint: entry.fingerprint,
      dshSessionId: existing.dshSessionId,
      importedEventCount: eventCount,
      importedTurns: newTurns,
      shapeVersion: STORED_SHAPE_VERSION,
      importedAt: new Date().toISOString(),
      title: built.title,
      cwd: built.header.cwd ?? cwd,
      lastBackupPath: replaced.backupPath,
    })
    this.store.save()
    return { kind: 'overwritten', warnings: built.warnings }
  }

  /** Create a fresh DSH Session; the caller publishes its ledger row after any status change. */
  async #create(source, entry, conversation, messages, cwd, signal, converted, formatVersion, persistedIds) {
    const sessionId = `session-${randomUUID()}`
    const built = await this.#buildSession(source, conversation, messages, cwd, undefined, sessionId, converted, formatVersion)
    await createStoredSession(this.ctx, built.header, built.events, signal)
    let eventCount = built.events.length
    try {
      const stored = await inspectStoredSession(this.ctx.get('sessionPersistence'), sessionId, 0)
      if (stored.exists && stored.readable) eventCount = stored.events.length
    } catch {
      // The writer returned successfully; a later inspection only refines the baseline.
    }
    persistedIds?.add(sessionId)
    await this.#attach(built.header.cwd ?? cwd, sessionId)
    return { sessionId, built, eventCount, turns: converted === undefined ? countUserTurns(messages) : converted.turns.length }
  }

  /** Resolve inline image blocks to host attachments (or safe placeholders). */
  async #materialize(events) {
    return materializeImages(this.ctx, events, { storeImages: this.options.storeImages })
  }

  /**
   * Resolve the deployment's default Agent Preset once per service lifetime.
   * Recording it in the Session header is what makes a resumed imported
   * Session mount the same tool/prompt composition as a native Session.
   */
  async #defaultPreset() {
    if (this.presetResolved) return this.presetId
    this.presetResolved = true
    try {
      const presets = this.ctx.get('agentPresets')
      if (presets !== undefined && typeof presets.resolve === 'function') {
        const preset = await presets.resolve()
        if (preset !== null && preset !== undefined && typeof preset.id === 'string' && preset.id !== '') {
          this.presetId = preset.id
        }
      }
    } catch {
      // No configured default preset: the Session still resumes with the
      // deployment default, just without a pinned preset chip.
    }
    return this.presetId
  }

  /** Build one log from either a vendored conversion or the neutral fallback. */
  async #buildSession(source, conversation, messages, cwd, header, sessionId, converted, formatVersion) {
    const agentPreset = typeof header?.agentPreset === 'string' && header.agentPreset !== ''
      ? header.agentPreset
      : await this.#defaultPreset()
    if (converted !== undefined) {
      const built = finalizeConverted(converted, {
        source,
        sessionId,
        formatVersion,
        cwd: header?.cwd ?? cwd,
        ...(header?.createdAt === undefined ? {} : { createdAt: header.createdAt }),
        ...(agentPreset === undefined ? {} : { agentPreset }),
        maxTitleBytes: this.options.maxTitleBytes,
        prefixes: this.options.prefixes,
      })
      const images = await this.#materialize(built.events)
      const restamped = restampLog(built.header, built.events, this.options.restamp)
      validateSessionLog(restamped.header, restamped.events, { allowInlineImages: false })
      return {
        ...built,
        header: restamped.header,
        events: restamped.events,
        warnings: [
          ...conversionWarnings(`${source}:${converted.meta?.sourceId ?? sessionId}`, built.stats),
          ...images.warnings,
        ],
      }
    }
    const built = buildSessionLog({
      source,
      formatVersion,
      title: conversation.title,
      cwd: header?.cwd ?? cwd,
      createdAt: header?.createdAt ?? conversation.createdAt,
      sessionId,
      ...(agentPreset === undefined ? {} : { agentPreset }),
      messages,
      maxTitleBytes: this.options.maxTitleBytes,
      prefixes: this.options.prefixes,
    })
    const restamped = restampLog(built.header, built.events, this.options.restamp)
    validateSessionLog(restamped.header, restamped.events, { allowInlineImages: false })
    return { ...built, header: restamped.header, events: restamped.events, warnings: [] }
  }

  /** Publish the new current mapping after the old row was marked superseded. */
  #publish(source, entry, conversation, created, cwd) {
    this.store.upsertCurrent({
      source,
      sourceId: entry.id,
      sourceTitle: conversation.title,
      sourcePath: entry.sourcePath ?? entry.dbPath ?? '',
      sourceFingerprint: entry.fingerprint,
      dshSessionId: created.sessionId,
      importedEventCount: created.eventCount,
      importedTurns: created.turns,
      shapeVersion: STORED_SHAPE_VERSION,
      importedAt: new Date().toISOString(),
      title: created.built.title,
      cwd: created.built.header.cwd ?? cwd,
    })
    this.store.save()
  }

  /** Read the current persisted Session ids from the Host, or null if unavailable. */
  async #persistedIds() {
    const headers = await listPersistedHeaders(this.ctx, null)
    return headers === null ? null : persistedIdSet(headers)
  }

  /** Attach a stored Session to the Workspace for its cwd, creating that Workspace if needed. */
  async #attach(cwd, sessionId) {
    const registry = this.ctx.get('workspaceRegistry')
    if (registry === undefined) return
    try {
      let workspace = await registry.resolveByPath(cwd)
      if (workspace === undefined) workspace = await registry.create(cwd)
      await workspace.attachSession(sessionId)
    } catch (error) {
      this.logger?.warn?.(`session-import: stored Session ${sessionId} but could not attach it to '${cwd}': ${errorText(error)}`)
    }
  }

  /**
   * Resolve the conversion signature once per run. The dynamic context budget
   * is part of it, so a model-window change re-imports instead of being skipped.
   */
  async #signature() {
    const budgetInfo = await resolveImportBudget(this.ctx, { budget: this.options.contextBudget })
    const signature = createHash('sha256')
      .update(this.options.signature ?? '')
      .update(':budget:')
      .update(String(budgetInfo.budget))
      .digest('hex')
      .slice(0, 24)
    return {
      signature,
      budget: budgetInfo.budget,
      budgetSource: budgetInfo.source,
      budgetClampedFrom: budgetInfo.clampedFrom,
    }
  }

  /** Resolve a source cwd to an existing directory, falling back to the plugin workspace. */
  #resolveCwd(requested) {
    if (this.options.workspaceMode === 'dedicated' && this.options.workspaceDir !== undefined) {
      return this.options.workspaceDir
    }
    if (typeof requested === 'string' && requested !== ''
      && !isHomePath(requested)
      && !isEphemeralRunDir(requested)) {
      try {
        if (statSync(requested).isDirectory()) return requested
      } catch {
        // Fall back to the plugin-owned workspace.
      }
    }
    return this.options.fallbackWorkspace
  }

  /** Strip tool calls when the source policy excludes them. */
  #messagesFor(messages, source) {
    const include = source === 'pi' ? this.options.includePiToolCalls : false
    if (include) return messages
    return messages.map(message => ({ ...message, calls: [] }))
  }

  /** Scan both roots concurrently, converting every failure into a status entry. */
  async #scan(signature = '') {
    const [agy, pi] = await Promise.all([
      readAgyIndex(this.options.agyRoot, { signature }).catch(error => ({ available: false, error: errorText(error), entries: [], diagnostics: [] })),
      readPiIndex(this.options.piRoot, { signature }).catch(error => ({ available: false, error: errorText(error), entries: [], diagnostics: [] })),
    ])
    for (const result of [agy, pi]) {
      result.diagnostics ??= []
      for (const entry of result.entries ?? []) {
        const mapped = remapCwd(entry.cwd, this.options.cwdRemap)
        entry.cwd = mapped.cwd
        if (mapped.reason !== undefined) {
          result.diagnostics.push({
            sourceId: entry.id,
            reason: `cwd rewrite refused (${mapped.reason})`,
          })
        }
      }
    }
    return { agy, pi }
  }
}

/** Normalize a requested source list; an empty request means both. */
function normalizeSources(value) {
  if (!Array.isArray(value) || value.length === 0) return ['agy', 'pi']
  return value.filter(source => source === 'agy' || source === 'pi')
}

/** One source's page status. */
function sourceStatus(id, root, scan, summary, store, persistedIds = null) {
  const entries = scan.entries ?? []
  const bySource = summary.bySource[id]
  return {
    id,
    root,
    available: scan.available === true,
    error: scan.error ?? null,
    total: entries.length,
    pending: entries.filter(entry => {
      const row = store.mappingFor(id, entry.id)
      if (row === undefined || row.sourceFingerprint !== entry.fingerprint) return true
      return row.status === 'current' && persistedIds !== null && !persistedIds.has(row.dshSessionId)
    }).length,
    imported: bySource.current,
    superseded: bySource.superseded,
    ignored: bySource.ignored ?? 0,
  }
}

/** The shape status uses before a first scan. */
function emptyScan() {
  return { available: false, error: null, entries: [] }
}

/** Read an error's text. */
function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Count real user turns in a neutral message list. */
function countUserTurns(messages) {
  return Array.isArray(messages) ? messages.filter(message => message?.role === 'user').length : 0
}
