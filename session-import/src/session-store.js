/**
 * The Session-store side of the importer: create a stored Session, inspect a
 * previous import, and rewrite one in place when the store is the JSONL backend.
 *
 * DSH's persistence seam is deliberately append-only. Replacing an imported
 * Session therefore cannot use a public "delete" call. The shipped JSONL backend
 * materializes each Session as one artifact directory; this module moves that
 * artifact to a plugin-owned backup, asks the backend to create the same id
 * again, and writes the new log through the ordinary handle. If anything fails,
 * the backup is restored. A backend without a JSONL `location` is never guessed
 * at: the caller falls back to the "new Session" branch.
 *
 * @module dsh-session-import/src/session-store
 */

import {
  mkdirSync, readdirSync, renameSync, rmSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { DEFAULT_SESSION_FORMAT_VERSION } from './validate.js'
import { listPersistedHeaders } from './vendor/dsh-chat-import/host-session.mjs'

/** Session event types that represent a message a person or agent added. */
const LOCAL_MESSAGE_TYPES = new Set(['user/message', 'assistant/message', 'tool/result'])

/** A canonical JSONL Session artifact name. */
const SESSION_ARTIFACT = /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/u

/**
 * Observe a stored Session and count locally appended messages after the
 * imported cut.
 * @param persistence - the mounted Session persistence service.
 * @param id - DSH Session id.
 * @param importedEventCount - event count recorded by the last import.
 * @returns existence, readability, events, and local message count.
 */
export async function inspectStoredSession(persistence, id, importedEventCount) {
  try {
    const handle = await persistence.open(id, 'read')
    try {
      const { events } = await handle.read()
      const local = events
        .slice(Math.max(0, importedEventCount))
        .filter(event => LOCAL_MESSAGE_TYPES.has(event.type))
        .length
      return { exists: true, readable: true, events, localMessages: local }
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (error?.name === 'SessionPersistenceNotFoundError' || error?.name === 'SessionPersistenceNotFound') {
      return { exists: false, readable: false, events: [], localMessages: 0 }
    }
    return { exists: true, readable: false, events: [], localMessages: 0, error }
  }
}

/**
 * Resolve the target Session format version for the mounted host.
 * Never falls back to V3 on an empty V4 store.
 *
 * @param ctx - plugin context.
 * @returns Session format version (defaults to {@link DEFAULT_SESSION_FORMAT_VERSION}).
 */
export async function resolveHostFormatVersion(ctx) {
  const persistence = ctx?.get?.('sessionPersistence')
  for (const candidate of [persistence?.formatVersion, persistence?.currentVersion]) {
    if (Number.isSafeInteger(candidate) && candidate >= 0) return candidate
  }
  if (typeof ctx?.get?.('sessionData')?.create === 'function') {
    return DEFAULT_SESSION_FORMAT_VERSION
  }
  let version
  for (const header of await listPersistedHeaders(ctx)) {
    const candidate = header?.version
    if (Number.isSafeInteger(candidate) && candidate >= 0 && (version === undefined || candidate > version)) {
      version = candidate
    }
  }
  return version ?? DEFAULT_SESSION_FORMAT_VERSION
}

/** Resolve host creation services from either a plugin Context or a bare persistence handle. */
function resolveCreationServices(target) {
  if (typeof target?.get === 'function') {
    return {
      persistence: target.get('sessionPersistence'),
      sessionData: target.get('sessionData'),
      agents: target.get('agents'),
      sessions: target.get('sessions'),
      projectionCache: target.get('sessionProjectionCache'),
    }
  }
  return {
    persistence: target,
    sessionData: undefined,
    agents: undefined,
    sessions: undefined,
    projectionCache: undefined,
  }
}

/**
 * Store one new Session and ensure its projection cache is populated.
 * Prefers DSH 0.3's `sessionData.create` + short-lived `agents.createFromData`
 * + `sessionProjectionCache.write`, falling back to `sessionPersistence.create`
 * + legacy `coldSnapshot` when those services are absent.
 *
 * @param target - plugin Context or bare persistence service.
 * @param header - validated Session header.
 * @param events - validated events.
 * @param signal - cancellation.
 */
export async function createStoredSession(target, header, events, signal) {
  const { persistence, sessionData, agents, sessions, projectionCache } = resolveCreationServices(target)
  if (typeof sessionData?.create === 'function' && typeof agents?.createFromData === 'function') {
    const data = await sessionData.create(header, {
      seed: events,
      ...(signal === undefined ? {} : { signal }),
    })
    const handle = await agents.createFromData(data, {
      mode: 'create',
      ...(signal === undefined ? {} : { signal }),
    })
    try {
      const live = sessions?.get?.(header.id)
      if (live !== undefined && typeof projectionCache?.write === 'function') {
        try {
          await projectionCache.write(live)
        } catch {
          // A projection cache miss only costs a cold replay; it never fails import.
        }
      }
    } finally {
      await handle.dispose()
    }
    return { mode: 'agent' }
  }

  if (typeof persistence?.create !== 'function') {
    throw new Error('session-import: sessionPersistence.create is unavailable')
  }
  const handle = await persistence.create(header, signal === undefined ? undefined : { signal })
  try {
    await handle.append(events)
    await handle.flush()
  } finally {
    await handle.close()
  }
  refreshProjection(projectionCache, header, events)
  return { mode: 'persistence' }
}

/**
 * Append a contiguous tail to one existing Session through the write handle.
 * The caller supplies events already renumbered from the stored event count.
 */
export async function appendStoredSession(persistence, id, events, signal) {
  const handle = await persistence.open(id, 'write', { signal })
  try {
    await handle.append(events)
    await handle.flush()
  } finally {
    await handle.close()
  }
}

/**
 * Rewrite one stored Session in place through the JSONL backend.
 *
 * @param input - persistence, live-session lookup, id, header, events, and backup root.
 * @returns `{ ok: true, backupPath }` or `{ ok: false, reason }`.
 */
export async function replaceStoredSession(input) {
  const { ctx, persistence: rawPersistence, liveSession, liveAgent, id, header, events, backupDir, signal } = input
  const persistence = rawPersistence ?? ctx?.get?.('sessionPersistence')
  if (typeof liveSession === 'function' && liveSession(id) !== undefined) {
    return { ok: false, reason: 'session-is-live' }
  }
  const agent = typeof liveAgent === 'function' ? liveAgent(id) : ctx?.get?.('agents')?.get?.(id)
  if (agent !== undefined) {
    return { ok: false, reason: 'session-is-live' }
  }
  let snapshot
  try {
    snapshot = await persistence.stat(id)
  } catch {
    return { ok: false, reason: 'session-unreadable' }
  }
  if (snapshot === undefined) return { ok: false, reason: 'session-missing' }
  if (snapshot.location === undefined || snapshot.location.kind !== 'jsonl') {
    return { ok: false, reason: 'unsupported-storage-backend' }
  }

  const directory = dirname(snapshot.location.path)
  let names
  try {
    names = readdirSync(directory).filter(name => SESSION_ARTIFACT.test(name))
  } catch {
    return { ok: false, reason: 'session-unreadable' }
  }
  if (names.length === 0) return { ok: false, reason: 'session-missing' }

  const safeId = String(id).replace(/[^0-9a-zA-Z._-]/gu, '_')
  const backupPath = join(backupDir, `${safeId}-${Date.now()}`)
  mkdirSync(backupPath, { recursive: true })
  const moved = []
  try {
    for (const name of names) {
      // The .bak suffix keeps an accidentally root-local backup out of the
      // backend's canonical-generation scan.
      const backupName = `${name}.bak`
      renameSync(join(directory, name), join(backupPath, backupName))
      moved.push({ original: name, backup: backupName })
    }
  } catch (error) {
    restore(directory, backupPath, moved)
    return { ok: false, reason: `backup-failed: ${errorText(error)}` }
  }

  try {
    signal?.throwIfAborted()
    await createStoredSession(ctx ?? persistence, header, events, signal)
  } catch (error) {
    // Remove a partially materialized replacement before restoring the old
    // artifact, so the backend's "already exists" check cannot see both.
    try {
      for (const name of readdirSync(directory).filter(candidate => SESSION_ARTIFACT.test(candidate))) {
        rmSync(join(directory, name), { force: true })
      }
    } catch {
      // The restore below still has the authoritative bytes.
    }
    restore(directory, backupPath, moved)
    return { ok: false, reason: `replace-failed: ${errorText(error)}` }
  }
  return { ok: true, backupPath }
}

/** Move backed-up artifacts back into their session directory. */
function restore(directory, backupPath, entries) {
  for (const entry of entries) {
    try {
      renameSync(join(backupPath, entry.backup), join(directory, entry.original))
    } catch {
      // A restore failure leaves the backup in place; the caller reports the
      // primary failure and the user still owns the bytes.
    }
  }
}

/**
 * Refresh the cold projection cache for a just-written Session.
 * @param cache - optional session projection cache service.
 * @param header - Session header.
 * @param events - complete event log.
 */
export function refreshProjection(cache, header, events) {
  try {
    cache?.coldSnapshot?.(header, 0, events)
  } catch {
    // A projection cache miss only costs a cold replay; it never fails import.
  }
}

/** Read one error's text. */
function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Export for tests. */
export function isSessionArtifactName(name) {
  return SESSION_ARTIFACT.test(name)
}
