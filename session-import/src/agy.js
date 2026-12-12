/**
 * Reader for the agy CLI conversation store.
 *
 * An agy installation keeps one SQLite database per conversation under
 * `<agyRoot>/conversations/<id>.db` plus a `conversation_summaries.db` index
 * carrying titles and workspace URIs. The database is a trajectory store, not a
 * chat transcript: each `steps` row is a protobuf blob. This module extracts the
 * two kinds of row that make up a readable conversation — user prompts
 * (`step_type` 14) and assistant replies (`step_type` 15) — and leaves tool
 * execution rows for a later version of the importer.
 *
 * Nothing here depends on another agy bridge plugin: the reader opens the same
 * files the agy CLI itself writes and treats them as plain SQLite + protobuf.
 *
 * @module dsh-session-import/src/agy
 */

import { constants as bufferConstants } from 'node:buffer'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bytesField, numberField, readFields, textOf } from './protobuf.js'
import { CONVERTER_VERSION } from './version.js'
import { convertAntigravityJsonl, indexTaskMessages, parseAnnotationTitle } from './vendor/dsh-chat-import/convert/antigravity.mjs'

/** Maximum transcript byte size read into memory as one JS string. */
export const MAX_TRANSCRIPT_BYTES = bufferConstants.MAX_STRING_LENGTH

/** Milliseconds of wall-clock skew tolerated around the source timestamps. */
const CLOCK_FLOOR = 0

/**
 * Index one agy installation.
 * @param root - the `antigravity-cli` data directory.
 * @param options - `{ signature }`, folded into every source fingerprint.
 * @returns availability, a diagnostic when unavailable, and every conversation.
 */
export async function readAgyIndex(root, options = {}) {
  const conversationsDir = join(root, 'conversations')
  if (!existsSync(root) || !existsSync(conversationsDir)) {
    return { available: false, error: `agy conversation directory not found: ${conversationsDir}`, entries: [], diagnostics: [] }
  }

  const metadata = readConversationMetadata(join(root, 'cache', 'conversation_metadata.json'))
  const summaries = await readSummaries(join(root, 'conversation_summaries.db'))
  const entries = []
  const diagnostics = []
  const signature = typeof options.signature === 'string' ? options.signature : ''
  const seen = new Set()

  for (const summary of summaries) {
    const id = summary.conversationId
    if (!isConversationId(id) || seen.has(id)) continue
    const dbPath = join(conversationsDir, `${id}.db`)
    const stat = statFile(dbPath)
    if (stat === null || stat.size === 0) {
      diagnostics.push({ sourceId: id, reason: 'missing or empty conversation database' })
      continue
    }
    seen.add(id)
    if (metadata[id]?.internal === true) continue
    if ((summary.nestingDepth ?? 0) > 0) continue
    entries.push(entryFrom({ id, summary, dbPath, stat, root, signature }))
  }

  // A conversation may exist before the summary index catches up (or the index
  // may be absent entirely). Keep those too; the title falls back to the first
  // user prompt during conversion.
  let directoryEntries = []
  try {
    directoryEntries = readdirSync(conversationsDir)
  } catch {
    directoryEntries = []
  }
  for (const name of directoryEntries) {
    if (!name.endsWith('.db')) continue
    const id = name.slice(0, -'.db'.length)
    if (!isConversationId(id) || seen.has(id)) continue
    const dbPath = join(conversationsDir, name)
    const stat = statFile(dbPath)
    if (stat === null || stat.size === 0) {
      diagnostics.push({ sourceId: id, reason: 'missing or empty conversation database' })
      continue
    }
    if (metadata[id]?.internal === true) continue
    entries.push(entryFrom({ id, summary: undefined, dbPath, stat, root, signature }))
  }

  entries.sort((left, right) => right.lastModified - left.lastModified || left.id.localeCompare(right.id))
  return { available: true, entries, diagnostics }
}

/**
 * Convert one indexed agy conversation into the importer's neutral message list.
 * @param entry - one entry from {@link readAgyIndex}.
 * @returns title, cwd, creation time, and alternating user/assistant messages.
 */
export async function readAgyConversation(entry, options = {}) {
  const transcript = readAgyTranscript(entry, options.maxBytes ?? MAX_TRANSCRIPT_BYTES)
  if (transcript !== null) {
    const converted = convertAntigravityJsonl(transcript.raw, {
      antigravityId: entry.id,
      ...(transcript.annotationTitle === '' ? {} : { annotationTitle: transcript.annotationTitle }),
      ...(transcript.taskMessages.size === 0 ? {} : { taskMessages: transcript.taskMessages }),
      ...(entry.cwd === '' ? {} : { cwd: entry.cwd }),
      ...(options.fullHistory === true ? { fullHistory: true } : {}),
      ...(options.budget === undefined ? {} : { budget: options.budget }),
    })
    return { converted, transcriptPath: entry.transcriptPath }
  }

  const db = await openReadOnly(entry.dbPath)
  let rows
  try {
    rows = db.prepare('SELECT idx, step_type, step_payload FROM steps ORDER BY idx').all()
  } finally {
    db.close()
  }

  const messages = []
  let previousTime = 0
  for (const row of rows) {
    const stepType = Number(row.step_type)
    const payload = toBuffer(row.step_payload)
    if (!payload || payload.length === 0) continue
    const stamp = stepTime(payload)
    const time = Math.max(previousTime, stamp ?? (previousTime === 0 ? entry.lastModified : previousTime + 1))
    previousTime = time

    if (stepType === 14) {
      const text = userText(payload)
      if (text === '') continue
      messages.push({ role: 'user', text, time })
    } else if (stepType === 15) {
      if (!messages.some(message => message.role === 'user')) continue
      const reply = assistantReply(payload)
      if (reply.text === '' && reply.reasoning === '') continue
      messages.push({
        role: 'assistant',
        text: reply.text,
        reasoning: reply.reasoning,
        time,
      })
    }
  }

  const firstUser = messages.find(message => message.role === 'user')
  const title = cleanTitle(entry.title) || firstUser?.text || ''
  return {
    title,
    cwd: entry.cwd,
    createdAt: messages[0]?.time ?? entry.lastModified,
    messages,
  }
}

/**
 * Read the plaintext transcript sidecar dsh-chat-import uses. The sidecar is
 * the richer source: it carries tool calls/results, thinking, error records,
 * and annotations; the SQLite protobuf path remains the compatibility fallback.
 *
 * @param entry - one index entry.
 * @returns transcript text, annotation title, and async task receipts, or null.
 */
function readAgyTranscript(entry, maxBytes = MAX_TRANSCRIPT_BYTES) {
  if (typeof entry.transcriptPath !== 'string' || entry.transcriptPath === '') return null
  const stat = statFile(entry.transcriptPath)
  if (stat === null) return null
  if (stat.size > maxBytes) {
    throw Object.assign(
      new Error(`TRANSCRIPT_TOO_LARGE: ${entry.transcriptPath} (${stat.size} bytes) exceeds ${maxBytes} bytes`),
      { code: 'TRANSCRIPT_TOO_LARGE', sizeBytes: stat.size, limitBytes: maxBytes },
    )
  }
  let raw
  try {
    raw = readFileSync(entry.transcriptPath, 'utf8')
  } catch {
    return null
  }
  if (raw.trim() === '') return null

  let annotationTitle = ''
  if (typeof entry.annotationPath === 'string') {
    try {
      annotationTitle = parseAnnotationTitle(readFileSync(entry.annotationPath, 'utf8'))
    } catch {
      // Missing annotations are a legal source shape; fall back to first prompt.
    }
  }

  const taskMessages = new Map()
  if (typeof entry.messagesDir === 'string') {
    let names = []
    try {
      names = readdirSync(entry.messagesDir)
    } catch {
      names = []
    }
    const records = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      try {
        const parsed = JSON.parse(readFileSync(join(entry.messagesDir, name), 'utf8'))
        if (parsed !== null && typeof parsed === 'object') records.push(parsed)
      } catch {
        // Malformed receipts are ignored by the sidecar reader; the transcript
        // still carries the authoritative step rows.
      }
    }
    if (records.length > 0) {
      for (const [key, value] of indexTaskMessages(records)) taskMessages.set(key, value)
    }
  }
  return { raw, annotationTitle, taskMessages }
}

/** Build one index entry, including its source fingerprint. */
function entryFrom({ id, summary, dbPath, stat, root, signature }) {
  const workspaceUris = parseWorkspaceUris(summary?.workspaceUris)
  const lastModified = parseSqliteTime(summary?.lastModified) ?? stat.mtimeMs
  const transcriptPath = join(root, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')
  const annotationPath = join(root, 'annotations', `${id}.pbtxt`)
  const transcriptStat = statFile(transcriptPath)
  const annotationStat = statFile(annotationPath)
  return {
    source: 'agy',
    id,
    title: typeof summary?.title === 'string' ? summary.title : '',
    stepCount: typeof summary?.stepCount === 'number' ? summary.stepCount : null,
    nestingDepth: summary?.nestingDepth ?? 0,
    agentName: summary?.agentName ?? '',
    workspaceUris,
    cwd: chooseWorkspace(workspaceUris),
    lastModified,
    dbPath,
    transcriptPath,
    annotationPath,
    messagesDir: join(root, 'brain', id, '.system_generated', 'messages'),
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    fingerprint: fingerprintFor({
      converterVersion: CONVERTER_VERSION,
      signature,
      id,
      title: summary?.title,
      stepCount: summary?.stepCount,
      lastModified,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      transcriptSize: transcriptStat?.size ?? 0,
      transcriptMtimeMs: transcriptStat?.mtimeMs ?? 0,
      annotationMtimeMs: annotationStat?.mtimeMs ?? 0,
    }),
  }
}

/** Read the summaries database, tolerating older schemas and a missing file. */
async function readSummaries(path) {
  if (!existsSync(path)) return []
  let db
  try {
    // Dynamic import keeps node:sqlite's experimental warning out of the plugin
    // load path until a sync actually scans this machine.
    db = await openReadOnly(path)
    let rows
    try {
      rows = db.prepare(
        'SELECT conversation_id, title, step_count, last_modified_time, workspace_uris, nesting_depth, agent_name '
        + 'FROM conversation_summaries ORDER BY last_modified_time DESC',
      ).all()
    } catch {
      rows = db.prepare(
        'SELECT conversation_id, title, step_count, last_modified_time, workspace_uris '
        + 'FROM conversation_summaries ORDER BY last_modified_time DESC',
      ).all()
    }
    return rows.map(row => ({
      conversationId: String(row.conversation_id ?? ''),
      title: String(row.title ?? ''),
      stepCount: Number(row.step_count ?? 0),
      lastModified: String(row.last_modified_time ?? ''),
      workspaceUris: String(row.workspace_uris ?? '[]'),
      nestingDepth: Number(row.nesting_depth ?? 0),
      agentName: String(row.agent_name ?? ''),
    }))
  } catch {
    return []
  } finally {
    try { db?.close() } catch { /* already closed */ }
  }
}

/** Read the metadata cache that marks internal conversations; absent is fine. */
function readConversationMetadata(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    const conversations = parsed?.conversations
    if (typeof conversations !== 'object' || conversations === null) return {}
    const result = {}
    for (const [id, value] of Object.entries(conversations)) {
      if (typeof value !== 'object' || value === null) continue
      result[id] = { internal: value.is_internal === true }
    }
    return result
  } catch {
    return {}
  }
}

/** Read the steps database through node:sqlite. */
async function openReadOnly(path) {
  const { DatabaseSync } = await import('node:sqlite')
  try {
    return new DatabaseSync(path, { readOnly: true })
  } catch {
    return new DatabaseSync(path)
  }
}

/** Normalize a Node sqlite BLOB to a Buffer. */
function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  if (typeof value === 'string' && value !== '') return Buffer.from(value, 'binary')
  return null
}

/** Extract the user prompt from a step payload. */
function userText(payload) {
  const outer = readFields(payload)
  const wrapper = bytesField(outer, 19)
  if (wrapper === undefined) return ''
  const fields = readFields(wrapper)
  const direct = textOf(bytesField(fields, 2)).trim()
  if (direct !== '') return cleanUserText(direct)
  const nested = bytesField(fields, 3)
  if (nested !== undefined) {
    const inner = readFields(nested)
    return cleanUserText(textOf(bytesField(inner, 1)).trim())
  }
  return ''
}

/** Extract assistant text and reasoning from a reply step payload. */
function assistantReply(payload) {
  const outer = readFields(payload)
  const message = bytesField(outer, 20)
  if (message === undefined) return { text: '', reasoning: '' }
  const fields = readFields(message)
  const text = textOf(bytesField(fields, 1)).trim() || textOf(bytesField(fields, 8)).trim()
  const reasoning = textOf(bytesField(fields, 3)).trim()
  return { text, reasoning }
}

/** Extract the step timestamp from field 5.1. */
function stepTime(payload) {
  const outer = readFields(payload)
  const clock = bytesField(outer, 5)
  if (clock === undefined) return undefined
  const time = bytesField(readFields(clock), 1)
  if (time === undefined) return undefined
  const fields = readFields(time)
  const seconds = numberField(fields, 1)
  const nanos = numberField(fields, 2) ?? 0
  if (seconds === undefined || seconds <= 0) return undefined
  return Math.max(CLOCK_FLOOR, Math.round(seconds * 1000 + nanos / 1e6))
}

/** Strip the internal context-transfer wrapper and title-generation prompts. */
function cleanUserText(value) {
  let text = value.trim()
  const current = /\[CURRENT REQUEST[^\]]*\]\s*([\s\S]*?)\s*\[\/CURRENT REQUEST\]/u.exec(text)
  if (current !== null) text = current[1].trim()
  if (/^System instructions:/iu.test(text) && /Create a concise title for an AI coding-assistant session/iu.test(text)) return ''
  if (/^Reminder:/iu.test(text)) return ''
  return text
}

/** Collapse a source title to one line without terminal controls. */
function cleanTitle(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ').replace(/\s+/gu, ' ').trim()
}

/** Parse `workspace_uris`, which is stored as a JSON array string. */
function parseWorkspaceUris(value) {
  if (typeof value !== 'string' || value.trim() === '') return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter(item => typeof item === 'string') : []
  } catch {
    return []
  }
}

/** Prefer a real project directory over agy's own transfer and media folders. */
function chooseWorkspace(uris) {
  const paths = []
  for (const uri of uris) {
    try {
      paths.push(fileURLToPath(uri))
    } catch {
      // A non-file URI is not a workspace candidate.
    }
  }
  const external = paths.filter(path => !isInternalWorkspace(path))
  return external.find(path => existsSync(path))
    ?? paths.find(path => existsSync(path))
    ?? ''
}

/** Whether a workspace URI belongs to agy plumbing rather than a user project. */
function isInternalWorkspace(path) {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  return path === dshHome
    || path.startsWith(`${dshHome}/`)
    || path.includes('/.gemini/antigravity-cli/')
    || path === '/tmp'
    || path.startsWith('/tmp/')
    || path === '/private/tmp'
    || path.startsWith('/private/tmp/')
}

/** Parse one SQLite datetime string as epoch milliseconds. */
function parseSqliteTime(value) {
  if (typeof value !== 'string' || value === '' || value.startsWith('0001-')) return undefined
  const normalized = value.includes('T') ? value : value.replace(' ', 'T')
  const parsed = Date.parse(normalized)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** A fingerprint stable across a restart and sensitive to title, step count, and DB writes. */
function fingerprintFor(value) {
  return `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`
}

/** Read one file's stat, or null when it cannot be read. */
function statFile(path) {
  try {
    const stat = statSync(path)
    return stat.isFile() ? stat : null
  } catch {
    return null
  }
}

/** Guard an id used as a file name. */
function isConversationId(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)
}
