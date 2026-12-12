/**
 * Reader for the pi coding-agent session store.
 *
 * pi writes one JSONL file per Session under
 * `<piRoot>/<encoded-cwd>/<timestamp>_<uuid>.jsonl`. The first record is a
 * `session` header; later records are messages, model changes, and — rarely —
 * context edits. This module normalizes the message records into the same
 * neutral user/assistant list the agy reader produces, preserving pi's thinking
 * blocks and tool calls.
 *
 * @module dsh-session-import/src/pi
 */

import { constants as bufferConstants } from 'node:buffer'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { CONVERTER_VERSION } from './version.js'
import { convertPiJsonl } from './vendor/dsh-chat-import/convert/pi.mjs'

/** Maximum transcript byte size read into memory as one JS string. */
export const MAX_TRANSCRIPT_BYTES = bufferConstants.MAX_STRING_LENGTH

/**
 * Index every pi Session file under a root.
 * @param root - the `sessions` directory.
 * @param options - `{ signature, maxBytes }`, folded into every source fingerprint.
 * @returns availability, a diagnostic when unavailable, and every Session.
 */
export async function readPiIndex(root, options = {}) {
  if (!existsSync(root)) {
    return { available: false, error: `pi session directory not found: ${root}`, entries: [], diagnostics: [] }
  }
  const signature = typeof options.signature === 'string' ? options.signature : ''
  const maxBytes = options.maxBytes ?? MAX_TRANSCRIPT_BYTES
  const files = []
  walk(root, files, 0)
  const entries = []
  const diagnostics = []
  for (const path of files) {
    let stat
    try {
      stat = statSync(path)
    } catch {
      diagnostics.push({ path, reason: 'session file is unreadable' })
      continue
    }
    if (stat.size > maxBytes) {
      diagnostics.push({ path, reason: `TRANSCRIPT_TOO_LARGE: file exceeds maximum readable text size (${stat.size} > ${maxBytes} bytes)` })
      continue
    }
    let bytes
    try {
      bytes = readFileSync(path)
    } catch {
      diagnostics.push({ path, reason: 'session file is unreadable' })
      continue
    }
    const parsed = parsePiFile(path, bytes, signature)
    if (parsed === null) {
      diagnostics.push({ path, reason: 'no pi session header or empty file' })
      continue
    }
    entries.push(parsed)
  }
  entries.sort((left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id))
  return { available: true, entries, diagnostics }
}

/**
 * Read one pi Session from disk again, for a sync that did not keep the index.
 * @param entry - one entry from {@link readPiIndex}.
 * @returns the normalized conversation.
 */
export async function readPiConversation(entry, options = {}) {
  const maxBytes = options.maxBytes ?? MAX_TRANSCRIPT_BYTES
  let text = entry.text
  if (text === undefined) {
    const stat = statSync(entry.sourcePath)
    if (stat.size > maxBytes) {
      throw Object.assign(
        new Error(`TRANSCRIPT_TOO_LARGE: ${entry.sourcePath} (${stat.size} bytes) exceeds ${maxBytes} bytes`),
        { code: 'TRANSCRIPT_TOO_LARGE', sizeBytes: stat.size, limitBytes: maxBytes },
      )
    }
    text = readFileSync(entry.sourcePath, 'utf8')
  }
  const parsed = entry.conversation !== undefined ? { conversation: entry.conversation } : parsePiFile(entry.sourcePath, Buffer.from(text))
  if (parsed === null) throw new Error(`pi session file is no longer readable: ${entry.sourcePath}`)
  const converted = convertPiJsonl(text, {
    piId: entry.id,
    ...(options.budget === undefined ? {} : { budget: options.budget }),
    ...(options.fullHistory === true ? { fullHistory: true } : {}),
  })
  return { ...parsed.conversation, converted }
}

/** Walk JSONL files below a directory, bounded and symlink-free. */
function walk(directory, out, depth) {
  if (depth > 8) return
  let entries
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      walk(path, out, depth + 1)
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      out.push(path)
    }
  }
}

/** Parse one pi JSONL file into an index entry and its conversation. */
function parsePiFile(path, bytes, signature = '') {
  const lines = bytes.toString('utf8').split('\n')
  let header
  try {
    header = JSON.parse(lines[0] ?? '')
  } catch {
    return null
  }
  if (header === null || typeof header !== 'object' || header.type !== 'session') return null
  const id = typeof header.id === 'string' && header.id !== ''
    ? header.id
    : basename(path).replace(/^.*_/u, '').replace(/\.jsonl$/u, '')
  if (id === '') return null

  const skip = new Set()
  const records = []
  for (const line of lines) {
    if (line.trim() === '') continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (record === null || typeof record !== 'object') continue
    if (record.type === 'context_edit' && typeof record.targetId === 'string') {
      // A context edit replaces or removes one earlier message from what the
      // model sees. Removal is the representation this store writes; an
      // unknown replacement is left out rather than guessed at.
      skip.add(record.targetId)
      continue
    }
    records.push(record)
  }

  const messages = []
  const calls = new Map()
  for (const record of records) {
    if (record.type !== 'message' || typeof record.id !== 'string') continue
    if (skip.has(record.id)) continue
    const message = record.message
    if (message === null || typeof message !== 'object') continue
    const time = recordTime(record)
    if (message.role === 'user') {
      const text = textBlocks(message.content)
      if (text === '') continue
      messages.push({ role: 'user', text, time })
    } else if (message.role === 'assistant') {
      const blocks = assistantBlocks(message)
      if (blocks.text === '' && blocks.reasoning === '' && blocks.calls.length === 0) continue
      const messageRecord = {
        role: 'assistant',
        text: blocks.text,
        reasoning: blocks.reasoning,
        model: typeof message.model === 'string' && message.model !== '' ? message.model : undefined,
        time,
        calls: blocks.calls,
      }
      messages.push(messageRecord)
      for (const call of blocks.calls) calls.set(call.id, call)
    } else if (message.role === 'toolResult') {
      const call = typeof message.toolCallId === 'string' ? calls.get(message.toolCallId) : undefined
      if (call === undefined) continue
      call.result = {
        text: textBlocks(message.content),
        isError: message.isError === true,
      }
    }
  }

  // A call whose result never arrived is omitted with the rest of the call;
  // leaving a dangling tool call would make the stored turn look interrupted.
  for (const message of messages) {
    if (message.role !== 'assistant' || !Array.isArray(message.calls)) continue
    message.calls = message.calls.filter(call => call.result !== undefined)
    if (message.text === '' && message.reasoning === '' && message.calls.length === 0) {
      message.drop = true
    }
  }
  const kept = messages.filter(message => message.drop !== true)
  const firstUser = kept.find(message => message.role === 'user')
  const createdAt = parseTime(header.timestamp) ?? kept[0]?.time ?? statTime(path)
  return {
    source: 'pi',
    id,
    title: firstUser?.text?.split('\n')[0]?.slice(0, 160) ?? '',
    cwd: typeof header.cwd === 'string' ? header.cwd : '',
    createdAt,
    lastModified: statTime(path),
    sourcePath: path,
    text: bytes.toString('utf8'),
    fingerprint: `sha256:${createHash('sha256')
      .update(`v${CONVERTER_VERSION}:${signature}:`)
      .update(bytes)
      .digest('hex')}`,
    conversation: {
      title: firstUser?.text ?? '',
      cwd: typeof header.cwd === 'string' ? header.cwd : '',
      createdAt,
      messages: kept.map(({ drop: _drop, ...message }) => message),
    },
  }
}

/** Extract text from a pi content array (or a bare string). */
function textBlocks(content) {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

/** Extract thinking, text, and tool calls from one assistant message. */
function assistantBlocks(message) {
  const text = []
  const reasoning = []
  const calls = []
  const content = Array.isArray(message.content) ? message.content : []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'thinking' && typeof block.thinking === 'string') {
      if (block.thinking.trim() !== '') reasoning.push(block.thinking)
    } else if (block.type === 'text' && typeof block.text === 'string') {
      if (block.text.trim() !== '') text.push(block.text)
    } else if (block.type === 'toolCall' && typeof block.id === 'string' && typeof block.name === 'string') {
      calls.push({
        id: block.id,
        name: block.name,
        arguments: typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}),
        result: undefined,
      })
    }
  }
  return { text: text.join('\n').trim(), reasoning: reasoning.join('\n').trim(), calls }
}

/** Read a record's time as epoch milliseconds. */
function recordTime(record) {
  if (typeof record.timestamp === 'number' && Number.isSafeInteger(record.timestamp)) return record.timestamp
  return parseTime(record.timestamp) ?? 0
}

/** Parse an ISO timestamp. */
function parseTime(value) {
  if (typeof value !== 'string' || value === '') return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** Read a file's modification time, or now when it cannot be read. */
function statTime(path) {
  try {
    return statSync(path).mtimeMs
  } catch {
    return Date.now()
  }
}
