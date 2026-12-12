/**
 * Durable import ledger.
 *
 * One JSON file records every source Session this plugin has imported, the DSH
 * Session it currently maps to, the number of events written, and the source
 * fingerprint observed at that import. The ledger is what makes a later sync
 * decide between three cases:
 *
 * - the source is unchanged — nothing to do;
 * - the source changed and the DSH Session has no locally appended message —
 *   rewrite that Session in place;
 * - the source changed and the DSH Session has local messages — mark the old
 *   mapping superseded and create a new DSH Session.
 *
 * Writes are whole-file atomic: a temporary file in the same directory is
 * renamed over the ledger, so a crash leaves either the old or the new state.
 *
 * @module dsh-session-import/src/store
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Current ledger format. */
const STATE_VERSION = 1

/** One mapping row. */
export function createMappingRow(input) {
  return {
    source: input.source,
    sourceId: input.sourceId,
    sourceTitle: input.sourceTitle ?? '',
    sourcePath: input.sourcePath ?? '',
    sourceFingerprint: input.sourceFingerprint,
    dshSessionId: input.dshSessionId,
    importedEventCount: input.importedEventCount,
    ...(input.importedTurns === undefined ? {} : { importedTurns: input.importedTurns }),
    ...(Number.isInteger(input.shapeVersion) ? { shapeVersion: input.shapeVersion } : {}),
    importedAt: input.importedAt,
    title: input.title ?? '',
    cwd: input.cwd ?? '',
    status: input.status ?? 'current',
    ...(input.supersededAt === undefined ? {} : { supersededAt: input.supersededAt }),
    ...(input.supersededBy === undefined ? {} : { supersededBy: input.supersededBy }),
    ...(input.supersededReason === undefined ? {} : { supersededReason: input.supersededReason }),
    ...(input.lastBackupPath === undefined ? {} : { lastBackupPath: input.lastBackupPath }),
  }
}

/** The durable ledger, loaded once per plugin instance. */
export class ImportStateStore {
  /** @param path - absolute path of the JSON ledger. */
  constructor(path) {
    this.path = path
    this.state = { version: STATE_VERSION, lastSync: null, mappings: [] }
  }

  /** Read the ledger; a missing file starts empty and a damaged file is set aside. */
  load() {
    if (!existsSync(this.path)) {
      this.state = { version: STATE_VERSION, lastSync: null, mappings: [] }
      return this.state
    }
    let parsed
    try {
      parsed = JSON.parse(readFileSync(this.path, 'utf8'))
    } catch {
      this.#setAsideDamaged()
      return this.state
    }
    if (parsed === null || typeof parsed !== 'object' || parsed.version !== STATE_VERSION || !Array.isArray(parsed.mappings)) {
      this.#setAsideDamaged()
      return this.state
    }
    this.state = {
      version: STATE_VERSION,
      lastSync: parsed.lastSync ?? null,
      mappings: parsed.mappings.filter(row => validRow(row)),
    }
    return this.state
  }

  /** Write the ledger atomically. */
  save() {
    mkdirSync(dirname(this.path), { recursive: true })
    const temporary = join(dirname(this.path), `.state-${process.pid}-${Date.now()}.tmp`)
    writeFileSync(temporary, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 })
    try {
      renameSync(temporary, this.path)
    } catch {
      // Windows rename does not replace an existing file.
      rmSync(this.path, { force: true })
      renameSync(temporary, this.path)
    }
  }

  /** The current mapping for one source Session. */
  current(source, sourceId) {
    return this.state.mappings.find(row => row.source === source
      && row.sourceId === sourceId
      && row.status === 'current')
  }

  /** A mapping row that marks an unimportable source Session, when its fingerprint still matches. */
  ignored(source, sourceId) {
    return this.state.mappings.find(row => row.source === source
      && row.sourceId === sourceId
      && row.status === 'ignored')
  }

  /** Any mapping row for one source Session, current or skipped. */
  mappingFor(source, sourceId) {
    return this.state.mappings.find(row => row.source === source
      && row.sourceId === sourceId
      && (row.status === 'current' || row.status === 'ignored'))
  }

  /** Every current mapping. */
  currentMappings() {
    return this.state.mappings.filter(row => row.status === 'current')
  }

  /** Every mapping, newest import first. */
  mappings() {
    return [...this.state.mappings].sort((left, right) => String(right.importedAt).localeCompare(String(left.importedAt)))
  }

  /**
   * Insert or replace the current mapping for one source Session.
   * @param row - the mapping to publish.
   */
  upsertCurrent(row) {
    const next = createMappingRow({ ...row, status: 'current' })
    this.state.mappings = this.state.mappings.filter(item => !(item.source === next.source
      && item.sourceId === next.sourceId
      && item.status === 'ignored'))
    const index = this.state.mappings.findIndex(item => item.source === next.source
      && item.sourceId === next.sourceId
      && item.status === 'current')
    if (index === -1) this.state.mappings.push(next)
    else this.state.mappings[index] = next
  }

  /**
   * Mark the current mapping of one source Session superseded.
   * @param source - `agy` or `pi`.
   * @param sourceId - the source Session id.
   * @param input - why it was superseded and by which DSH Session.
   * @returns the updated row, or undefined when there was no current mapping.
   */
  markSuperseded(source, sourceId, input) {
    const row = this.current(source, sourceId)
    if (row === undefined) return undefined
    row.status = 'superseded'
    row.supersededAt = input.at
    row.supersededBy = input.by
    row.supersededReason = input.reason
    return row
  }

  /** Stamp the validated stored-log shape version onto a current mapping row. */
  stampShapeVersion(source, sourceId, shapeVersion) {
    const row = this.current(source, sourceId)
    if (row === undefined) return false
    row.shapeVersion = shapeVersion
    return true
  }

  /**
   * Record that one source Session has no importable message.
   * @param input - identity and fingerprint observed on this scan.
   */
  markIgnored(input) {
    const current = this.current(input.source, input.sourceId)
    if (current !== undefined) {
      current.status = 'superseded'
      current.supersededAt = input.importedAt ?? new Date().toISOString()
      current.supersededBy = ''
      current.supersededReason = 'source-unimportable'
    }
    this.state.mappings = this.state.mappings.filter(item => !(item.source === input.source
      && item.sourceId === input.sourceId
      && item.status === 'ignored'))
    this.state.mappings.push(createMappingRow({
      ...input,
      dshSessionId: '',
      importedEventCount: 0,
      importedAt: input.importedAt ?? new Date().toISOString(),
      status: 'ignored',
    }))
  }

  /** Record the last sync attempt. */
  setLastSync(value) {
    this.state.lastSync = value
  }

  /** Count mappings by status and source. */
  summary() {
    const summary = {
      current: 0,
      superseded: 0,
      ignored: 0,
      bySource: {
        agy: { current: 0, superseded: 0, ignored: 0 },
        pi: { current: 0, superseded: 0, ignored: 0 },
      },
    }
    for (const row of this.state.mappings) {
      if (summary[row.status] !== undefined) summary[row.status] += 1
      if (summary.bySource[row.source] !== undefined) summary.bySource[row.source][row.status] += 1
    }
    return summary
  }

  #setAsideDamaged() {
    try {
      renameSync(this.path, `${this.path}.damaged-${Date.now()}`)
    } catch {
      // A file that cannot be moved is left in place; the in-memory state is
      // still empty and the next save replaces it.
    }
    this.state = { version: STATE_VERSION, lastSync: null, mappings: [] }
  }
}

/** Reject a row that cannot drive the three-way decision. */
function validRow(row) {
  return row !== null
    && typeof row === 'object'
    && (row.source === 'agy' || row.source === 'pi')
    && typeof row.sourceId === 'string'
    && row.sourceId !== ''
    && typeof row.sourceFingerprint === 'string'
    && typeof row.dshSessionId === 'string'
    && Number.isInteger(row.importedEventCount)
    && (row.status === 'current' || row.status === 'superseded' || row.status === 'ignored')
}
