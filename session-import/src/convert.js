/**
 * Conversion of one normalized source conversation into a DSH Session seed log.
 *
 * Both readers produce the same neutral shape: user messages and assistant
 * messages, each assistant message optionally carrying reasoning and completed
 * tool calls. This module turns that into the event sequence a real DSH Session
 * would have written — turns, steps, surface messages, tool calls/results, and
 * the log-only title — and runs it through the Session validator before the
 * caller stores anything.
 *
 * Imported titles always carry a source prefix (`[agy]`, `[pi]`). The title
 * event uses the `user` source, which pins it against automatic regeneration.
 *
 * @module dsh-session-import/src/convert
 */

import { randomUUID } from 'node:crypto'
import { DEFAULT_SESSION_FORMAT_VERSION, validateSessionLog } from './validate.js'
import { shapeToolResults } from './vendor/dsh-chat-import/convert/shape.mjs'

/** Error raised when a source conversation cannot become a Session. */
export class ConvertError extends Error {
  constructor(message, options) {
    super(message, options)
    this.name = 'ConvertError'
  }
}

/**
 * Build a validated Session log from a neutral conversation.
 *
 * @param input - source id, title, cwd, messages, and title policy.
 * @returns the header, validated events, and final title.
 * @throws {ConvertError} when the conversation has no user message or the log fails validation.
 */
export function buildSessionLog(input) {
  const messages = (input.messages ?? []).filter(message => message !== null && typeof message === 'object')
  if (!messages.some(message => message.role === 'user')) {
    throw new ConvertError('conversation has no user message')
  }
  const createId = input.createId ?? randomUUID
  const prefix = (input.prefixes ?? {})[input.source] ?? `[${input.source}]`
  const title = prefixedTitle(input.title, prefix, input.maxTitleBytes ?? 120, messages)
  const firstTime = messages.map(message => number(message.time)).find(value => value !== undefined) ?? Date.now()
  const createdAt = Math.max(0, Math.floor(input.createdAt ?? firstTime))
  const version = input.formatVersion ?? DEFAULT_SESSION_FORMAT_VERSION
  const header = {
    version,
    id: input.sessionId ?? `session-${createId()}`,
    createdAt,
    ...(input.cwd === undefined || input.cwd === '' ? {} : { cwd: input.cwd }),
    ...(typeof input.agentPreset === 'string' && input.agentPreset !== ''
      ? { agentPreset: input.agentPreset }
      : {}),
    isSeeded: false,
  }

  const events = []
  let clock = createdAt
  const add = (type, data, options = {}) => {
    const event = { type, seq: events.length, time: clock, data }
    if (options.surfaceOp !== undefined) event.surfaceOp = options.surfaceOp
    if (options.sourceEventSeqs !== undefined) event.sourceEventSeqs = options.sourceEventSeqs
    events.push(event)
    return event.seq
  }
  const messageId = () => createId()

  let turn = 0
  let step = 0
  let openTurn = false
  let openStep = false

  const closeStep = () => {
    if (!openStep) return
    add('step/end', { turn, step })
    openStep = false
  }
  const closeTurn = () => {
    if (!openTurn) return
    closeStep()
    add('turn/end', { turn, reason: { kind: 'completed' } })
    openTurn = false
  }

  for (const message of messages) {
    const time = number(message.time)
    if (time !== undefined) clock = Math.max(clock, Math.floor(time))

    if (message.role === 'user') {
      const text = typeof message.text === 'string' ? message.text.trim() : ''
      if (text === '') continue
      closeTurn()
      turn += 1
      openTurn = true
      add('turn/start', { turn })
      step = 1
      openStep = true
      add('step/start', { turn, step })
      if (turn === 1) {
        // An empty system node holds surface position zero, so a resumed agent
        // replaces it instead of appending a system message after imported
        // history — the surface fold refuses that later position.
        add('system/message', {
          turn,
          step,
          message: {
            id: messageId(),
            role: 'system',
            content: [],
            source: { kind: 'system-prompt' },
          },
        }, { surfaceOp: 'append' })
      }
      add('user/message', {
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
        role: 'user',
        id: messageId(),
      }, { surfaceOp: 'append' })
      continue
    }

    if (message.role !== 'assistant' || !openTurn) continue
    const blocks = []
    const reasoning = typeof message.reasoning === 'string' ? message.reasoning.trim() : ''
    const text = typeof message.text === 'string' ? message.text.trim() : ''
    if (reasoning !== '') blocks.push({ type: 'reasoning', text: reasoning })
    if (text !== '') blocks.push({ type: 'text', text })
    const calls = Array.isArray(message.calls) ? message.calls : []
    const completed = calls.filter(call => call !== null
      && typeof call === 'object'
      && typeof call.id === 'string'
      && typeof call.name === 'string'
      && call.result !== undefined)
    for (const call of completed) {
      blocks.push({
        type: 'tool-call',
        id: call.id,
        name: call.name,
        arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}),
      })
    }
    if (blocks.length === 0) continue
    if (!openStep) {
      step += 1
      openStep = true
      add('step/start', { turn, step })
    }
    add('assistant/message', {
      turn,
      step,
      message: {
        id: messageId(),
        role: 'assistant',
        content: blocks,
        source: {
          kind: 'model',
          provider: `${input.source}-import`,
          model: typeof message.model === 'string' && message.model !== '' ? message.model : `${input.source}-import`,
        },
      },
      stream: [],
    }, { surfaceOp: 'append' })
    for (const call of completed) {
      const callSeq = add('tool/call', {
        turn,
        step,
        callId: call.id,
        name: call.name,
        arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}),
      })
      const resultText = typeof call.result.text === 'string' && call.result.text !== ''
        ? call.result.text
        : '(no output)'
      add('tool/result', {
        turn,
        step,
        message: {
          id: messageId(),
          role: 'tool',
          content: [{ type: 'text', text: resultText }],
          source: { kind: 'tool', callId: call.id },
          toolCallId: call.id,
          ...(call.result.isError === true ? { isError: true } : {}),
        },
      }, { surfaceOp: 'append', sourceEventSeqs: [callSeq] })
    }
    closeStep()
  }
  closeTurn()

  add('session/title', { title, messageSeqs: [], source: { kind: 'user' } })

  const finalEvents = version < 4 ? shapeToolResults(events, version) : events
  try {
    validateSessionLog(header, finalEvents)
  } catch (error) {
    throw new ConvertError(`generated Session log is invalid: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  return { header, events: finalEvents, title }
}

/**
 * Prefix and bound one title.
 * @param sourceTitle - the source title or first prompt.
 * @param prefix - source prefix such as `[agy]`.
 * @param maxBytes - largest accepted UTF-8 title.
 * @param messages - fallback text source.
 * @returns the accepted title.
 */
export function prefixedTitle(sourceTitle, prefix, maxBytes, messages = []) {
  const firstUser = messages.find(message => message.role === 'user' && typeof message.text === 'string')
  const cleaned = cleanTitle(sourceTitle) || cleanTitle(firstUser?.text) || 'Imported session'
  const withPrefix = cleaned.startsWith(prefix) ? cleaned : `${prefix} ${cleaned}`
  return truncateUtf8(withPrefix, maxBytes)
}

/** Collapse whitespace and remove terminal controls. */
export function cleanTitle(value) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
}

/**
 * Truncate text to a UTF-8 byte bound without splitting a code point.
 * @param value - source text.
 * @param maxBytes - largest accepted byte length.
 * @returns the original text or its longest prefix within the bound.
 */
export function truncateUtf8(value, maxBytes) {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  let result = ''
  let bytes = 0
  for (const character of value) {
    const size = Buffer.byteLength(character, 'utf8')
    if (bytes + size > maxBytes) break
    result += character
    bytes += size
  }
  return result.trim()
}

/** Read one optional safe integer. */
function number(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}
