/**
 * Zero-dependency Session log validation and stored-shape diagnostics.
 *
 * Replaces the pinned `@deepseek-ai/dsh-session` / `@deepseek-ai/dsh-session-store`
 * runtime dependencies so `dsh-session-import` works cleanly across DSH `0.2.x`
 * and `0.3.x` runtimes without shipping a frozen copy of core session packages.
 * Live host validation still runs when writing through `ctx.sessionData` or
 * `ctx.sessionPersistence`.
 *
 * @module dsh-session-import/src/validate
 */

import { isAbsolute } from 'node:path'
import { toolResultOf } from './vendor/dsh-chat-import/convert/shape.mjs'
import { legacyShapeProblems, validateSessionEvents } from './vendor/dsh-chat-import/convert/validate.mjs'

/** Default Session format generation emitted by this plugin. */
export const DEFAULT_SESSION_FORMAT_VERSION = 4

/** Current stored-shape stamp recorded in the durable ledger. */
export const STORED_SHAPE_VERSION = 1

const ALLOWED_HEADER_ORIGINS = new Set(['subagent', 'side', 'rewind'])
const ALLOWED_ENVELOPE_KEYS = new Set([
  'type',
  'seq',
  'time',
  'data',
  'surfaceOp',
  'sourceEventSeqs',
  'ignorable',
])

/**
 * Detect `assistant/message` events whose `text` or `reasoning` blocks appear
 * after a `tool-call` block (which breaks tool_use/tool_result adjacency when
 * projected to provider messages).
 *
 * @param events - Session event array.
 * @returns diagnostic entries (empty when block order is valid).
 */
export function textAfterToolCallProblems(events) {
  const list = Array.isArray(events) ? events : []
  const seqs = []
  for (const event of list) {
    if (!event || event.type !== 'assistant/message') continue
    const content = event.data?.message?.content
    if (!Array.isArray(content)) continue
    const firstToolCall = content.findIndex(block => block && block.type === 'tool-call')
    if (firstToolCall < 0) continue
    if (content.slice(firstToolCall + 1).some(block => block && (block.type === 'text' || block.type === 'reasoning'))) {
      seqs.push(event.seq ?? null)
    }
  }
  if (seqs.length === 0) return []
  return [{
    kind: 'text-after-tool-call',
    seq: typeof seqs[0] === 'number' ? seqs[0] : null,
    message: `${seqs.length} assistant/message event(s) have text or reasoning after tool-call (first seq ${String(seqs[0])})`,
  }]
}

/**
 * Return legacy stored-log defects that trigger automatic self-healing on re-sync.
 *
 * @param events - stored DSH event list.
 * @returns problems found (`system-head-missing`, `title-message-seqs`, `text-after-tool-call`).
 */
export function storedShapeProblems(events) {
  return [...legacyShapeProblems(events), ...textAfterToolCallProblems(events)]
}

/**
 * Validate a Session header and complete event log before writing to DSH.
 *
 * @param header - Session header object.
 * @param events - complete event array starting at `seq: 0`.
 * @param options - `{ allowInlineImages?: boolean }`.
 * @throws {Error} on the first structural, lossless-JSON, surface, or pairing violation.
 */
export function validateSessionLog(header, events = [], options = {}) {
  validateHeader(header)
  if (!Array.isArray(events)) {
    throw new Error('session events must be an array')
  }

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    validateEnvelope(event, index, header.version)
  }

  const base = validateSessionEvents(events)
  const remaining = options.allowInlineImages === true
    ? base.problems.filter(problem => problem.kind !== 'inline-image-data')
    : base.problems
  if (remaining.length > 0) {
    throw new Error(remaining[0].message)
  }

  const blockOrder = textAfterToolCallProblems(events)
  if (blockOrder.length > 0) {
    throw new Error(blockOrder[0].message)
  }

  validateTurnsAndTools(events)
}

/** Validate header fields against DSH v3/v4 invariants. */
function validateHeader(header) {
  if (!isPlainObject(header)) {
    throw new Error('session header is not a plain JSON record')
  }
  if (Object.hasOwn(header, 'seedLength')) {
    throw new Error('session header has invalid field "seedLength"')
  }
  if (header.version !== 3 && header.version !== 4) {
    throw new Error(`session header version must be 3 or 4, got ${String(header.version)}`)
  }
  if (typeof header.id !== 'string' || header.id === '') {
    throw new Error('session header id must be a non-empty string')
  }
  if (!isNonNegativeSafeInt(header.createdAt)) {
    throw new Error('session header createdAt must be a non-negative safe integer')
  }
  if (typeof header.isSeeded !== 'boolean') {
    throw new Error('session header isSeeded must be a boolean')
  }
  if (header.cwd !== undefined) {
    if (typeof header.cwd !== 'string' || !isAbsolute(header.cwd)) {
      throw new Error(`session header cwd must be an absolute path, got ${String(header.cwd)}`)
    }
  }
  if (header.parentSession !== undefined && typeof header.parentSession !== 'string') {
    throw new Error('session header parentSession must be a string')
  }
  if (header.origin !== undefined && !ALLOWED_HEADER_ORIGINS.has(header.origin)) {
    throw new Error('session header origin must be "subagent", "side", or "rewind"')
  }
  if (header.delegationDepth !== undefined && !isNonNegativeSafeInt(header.delegationDepth)) {
    throw new Error('session header delegationDepth must be a non-negative safe integer')
  }
  if (header.agentPreset !== undefined && typeof header.agentPreset !== 'string') {
    throw new Error('session header agentPreset must be a string')
  }
  assertLosslessJson(header, 'session header')
}

/** Validate one event's envelope, lossless JSON form, message shape, and replace markers. */
function validateEnvelope(event, index, version) {
  if (!isPlainObject(event)) {
    throw new Error(`seed event at index ${index} has an invalid event envelope`)
  }
  for (const key of Object.keys(event)) {
    if (!ALLOWED_ENVELOPE_KEYS.has(key)) {
      throw new Error(`seed event at index ${index} has unexpected envelope key "${key}"`)
    }
  }
  if (typeof event.type !== 'string' || event.type === '') {
    throw new Error(`seed event at index ${index} has an invalid event type`)
  }
  if (!isNonNegativeSafeInt(event.seq) || event.seq !== index) {
    throw new Error(`seed event at index ${index} has seq ${String(event.seq)} (expected ${index})`)
  }
  if (!isNonNegativeSafeInt(event.time)) {
    throw new Error(`seed event at index ${index} time must be a non-negative safe integer`)
  }
  if (event.data === undefined) {
    throw new Error(`seed event at index ${index} lacks data`)
  }
  if (event.ignorable !== undefined && event.ignorable !== true) {
    throw new Error(`seed event at index ${index} has invalid ignorable marker`)
  }
  assertLosslessJson(event, `seed event at index ${index}`)
  validateMessageShape(event, index, version)
  validateSurfaceOpShape(event, index, version)
}

/** Validate message payloads that DSH's seed validator enforces. */
function validateMessageShape(event, index, version) {
  const { type, data } = event
  if (!isPlainObject(data)) {
    if (type === 'system/message' || type === 'developer/message' || type === 'user/message'
      || type === 'assistant/message' || type === 'tool/result') {
      throw new Error(`seed ${type} at index ${index} lacks an object data payload`)
    }
    return
  }

  if (type === 'assistant/attempt' || type === 'assistant/message') {
    if (!isNonNegativeSafeInt(data.turn) || !isNonNegativeSafeInt(data.step) || !Array.isArray(data.stream)) {
      throw new Error(`seed ${type} at index ${index} has invalid settlement fields`)
    }
  }

  if (type === 'user/message') {
    assertMessageFields(data, 'user', index, type)
    return
  }
  if (type === 'system/message') {
    const message = assertMessageFields(data.message, 'system', index, type)
    if (version >= 4 && message.source.kind !== 'system-prompt') {
      throw new Error(`seed system/message at index ${index} message must have system-prompt source`)
    }
    return
  }
  if (type === 'developer/message') {
    assertMessageFields(data.message, 'developer', index, type)
    return
  }
  if (type === 'assistant/message') {
    const message = assertMessageFields(data.message, 'assistant', index, type)
    if (message.source.kind !== 'model'
      || typeof message.source.provider !== 'string' || message.source.provider === ''
      || typeof message.source.model !== 'string' || message.source.model === '') {
      throw new Error(`seed assistant/message at index ${index} message must have model source`)
    }
    return
  }
  if (type === 'tool/result') {
    const parsed = toolResultOf(event)
    if (parsed === null) {
      throw new Error(`seed tool/result at index ${index} lacks valid callId or content`)
    }
    const message = data.message
    if (version >= 4) {
      if (message.role !== 'tool' || message.source?.kind !== 'tool'
        || typeof message.toolCallId !== 'string' || message.toolCallId === ''
        || message.toolCallId !== message.source?.callId) {
        throw new Error(`seed tool/result at index ${index} must use v4 tool message shape`)
      }
    } else if (message.role !== 'user' || !Array.isArray(message.content) || message.content[0]?.type !== 'tool-result') {
      throw new Error(`seed tool/result at index ${index} must use v3 tool-result wrapper shape`)
    }
  }
}

function assertMessageFields(message, expectedRole, index, type) {
  if (!isPlainObject(message) || typeof message.id !== 'string' || message.id === '') {
    throw new Error(`seed ${type} at index ${index} lacks an identified message`)
  }
  if (message.role !== expectedRole) {
    throw new Error(`seed ${type} at index ${index} message must have role "${expectedRole}"`)
  }
  if (!isPlainObject(message.source) || typeof message.source.kind !== 'string' || message.source.kind === '') {
    throw new Error(`seed ${type} at index ${index} message has invalid source`)
  }
  if (!Array.isArray(message.content)) {
    throw new Error(`seed ${type} at index ${index} message has invalid content`)
  }
  return message
}

/** Validate `surfaceOp` replacement field names for the target Session format version. */
function validateSurfaceOpShape(event, index, version) {
  const op = event.surfaceOp
  if (op === undefined || op === 'append') return
  if (!isPlainObject(op) || op.op !== 'replace') {
    throw new Error(`seed event at index ${index} has invalid surfaceOp`)
  }
  if (version >= 4) {
    if (!isNonNegativeSafeInt(op.startSeq) || !isNonNegativeSafeInt(op.endSeq)
      || Object.keys(op).length !== 3) {
      throw new Error(`seed event at index ${index} replace surfaceOp must carry exact { op, startSeq, endSeq }`)
    }
    if (op.startSeq >= event.seq || op.endSeq >= event.seq || op.startSeq > op.endSeq) {
      throw new Error(`seed event at index ${index} replace surfaceOp endpoints out of range`)
    }
  } else {
    if (!isNonNegativeSafeInt(op.start) || !isNonNegativeSafeInt(op.end)) {
      throw new Error(`seed event at index ${index} v3 replace surfaceOp must carry { op, start, end }`)
    }
    if (op.start >= event.seq || op.end >= event.seq || op.start > op.end) {
      throw new Error(`seed event at index ${index} replace surfaceOp endpoints out of range`)
    }
  }
}

/** Validate turn/step balance and tool/call ↔ tool/result invariants. */
function validateTurnsAndTools(events) {
  let turnStarts = 0
  let turnEnds = 0
  let stepStarts = 0
  let stepEnds = 0
  const callById = new Map()
  const advertised = new Set()
  const resultsByCall = new Map()

  for (const event of events) {
    if (event.type === 'turn/start') turnStarts += 1
    else if (event.type === 'turn/end') turnEnds += 1
    else if (event.type === 'step/start') stepStarts += 1
    else if (event.type === 'step/end') stepEnds += 1
    else if (event.type === 'assistant/message') {
      for (const block of event.data?.message?.content ?? []) {
        if (block && block.type === 'tool-call' && typeof block.id === 'string') {
          advertised.add(block.id)
        }
      }
    } else if (event.type === 'tool/call') {
      const callId = event.data?.callId
      if (typeof callId !== 'string' || callId === '') {
        throw new Error(`tool/call at seq ${event.seq} lacks callId`)
      }
      if (callById.has(callId)) {
        throw new Error(`duplicate tool/call id "${callId}" at seq ${event.seq}`)
      }
      callById.set(callId, event)
    } else if (event.type === 'tool/result') {
      const parsed = toolResultOf(event)
      if (!parsed) throw new Error(`tool/result at seq ${event.seq} lacks callId`)
      if (!resultsByCall.has(parsed.callId)) resultsByCall.set(parsed.callId, [])
      resultsByCall.get(parsed.callId).push(event)
    }
  }

  if (turnStarts !== turnEnds) {
    throw new Error(`unbalanced turns: ${turnStarts} turn/start vs ${turnEnds} turn/end`)
  }
  if (stepStarts !== stepEnds) {
    throw new Error(`unbalanced steps: ${stepStarts} step/start vs ${stepEnds} step/end`)
  }

  for (const [callId, callEvent] of callById) {
    if (!advertised.has(callId)) {
      throw new Error(`tool/call "${callId}" has no assistant/message tool-call block`)
    }
    const results = resultsByCall.get(callId)
    if (!results || results.length === 0) {
      throw new Error(`tool/call "${callId}" has no tool/result`)
    }
    if (results.length > 1) {
      throw new Error(`tool/call "${callId}" has ${results.length} tool/result events`)
    }
    const resultEvent = results[0]
    if (resultEvent.surfaceOp === 'append'
      && [callEvent.data?.turn, callEvent.data?.step, resultEvent.data?.turn, resultEvent.data?.step].every(Number.isInteger)
      && (callEvent.data.turn !== resultEvent.data.turn || callEvent.data.step !== resultEvent.data.step)) {
      throw new Error(`tool/result for "${callId}" closed outside its tool/call step`)
    }
  }
  for (const callId of resultsByCall.keys()) {
    if (!callById.has(callId)) {
      throw new Error(`orphan tool/result for unknown callId "${callId}"`)
    }
  }
}

/** Reject values that do not round-trip losslessly through JSON.stringify/parse. */
function assertLosslessJson(value, label, seen = new Set()) {
  if (value === null) return
  const kind = typeof value
  if (kind === 'string' || kind === 'boolean') return
  if (kind === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0)) {
      throw new Error(`${label} is not losslessly JSON-serializable`)
    }
    return
  }
  if (kind !== 'object') {
    throw new Error(`${label} is not losslessly JSON-serializable`)
  }
  if (seen.has(value)) {
    throw new Error(`${label} is not losslessly JSON-serializable`)
  }
  seen.add(value)
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (value[index] === undefined) {
        throw new Error(`${label} is not losslessly JSON-serializable`)
      }
      assertLosslessJson(value[index], label, seen)
    }
  } else {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
      throw new Error(`${label} is not losslessly JSON-serializable`)
    }
    for (const key of Object.keys(value)) {
      const entry = value[key]
      if (entry === undefined) {
        throw new Error(`${label} is not losslessly JSON-serializable`)
      }
      assertLosslessJson(entry, label, seen)
    }
  }
  seen.delete(value)
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isNonNegativeSafeInt(value) {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= 0
    && !Object.is(value, -0)
}
