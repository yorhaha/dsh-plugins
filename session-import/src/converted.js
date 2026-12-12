/**
 * Adapter for the vendored dsh-chat-import converters.
 *
 * The vendored converters emit the richer dsh-chat-import event shape:
 * native compaction checkpoints, v3/v4 tool-result shapes, environment-change
 * notices, usage records, and detailed skip/orphan diagnostics. This module
 * applies this plugin's title policy, rewrites the header through the host
 * shape adapter, and validates the result with the running DSH session package.
 *
 * @module dsh-session-import/src/converted
 */

import { randomUUID } from 'node:crypto'
import { DEFAULT_SESSION_FORMAT_VERSION, validateSessionLog } from './validate.js'
import { prefixedTitle } from './convert.js'
import { tailSessionEvents } from './vendor/dsh-chat-import/convert/core.mjs'
import { prepareHostEvents, prepareHostMeta } from './vendor/dsh-chat-import/host-session.mjs'

/** Error raised when a vendored conversion cannot become a Session. */
export class ConvertedError extends Error {
  constructor(message, options) {
    super(message, options)
    this.name = 'ConvertedError'
  }
}

/**
 * Turn one vendored converter result into a host-valid v4 Session log.
 *
 * @param converted - result from convertAntigravityJsonl/convertPiJsonl.
 * @param input - source, title prefix, cwd override, and target session id.
 * @returns header, events, final title, and conversion diagnostics.
 */
export function finalizeConverted(converted, input) {
  if (converted === null || typeof converted !== 'object'
    || converted.meta === null || typeof converted.meta !== 'object'
    || !Array.isArray(converted.events)) {
    throw new ConvertedError('converter returned no usable session result')
  }
  const turns = Array.isArray(converted.turns) ? converted.turns : []
  if (turns.length === 0 || !turns.some(turn => typeof turn?.prompt === 'string' && turn.prompt.trim() !== '')) {
    throw new ConvertedError('conversation has no user message')
  }

  const targetVersion = input.formatVersion ?? DEFAULT_SESSION_FORMAT_VERSION
  const nativeVersion = input.hostVersion ?? targetVersion
  const prefix = (input.prefixes ?? {})[input.source] ?? `[${input.source}]`
  const fallback = turns.map(turn => ({ role: 'user', text: typeof turn.prompt === 'string' ? turn.prompt : '' }))
  const title = prefixedTitle(converted.title, prefix, input.maxTitleBytes ?? 120, fallback)
  const meta = {
    ...converted.meta,
    ...(input.cwd === undefined || input.cwd === '' ? {} : { cwd: input.cwd }),
    ...(Number.isSafeInteger(input.createdAt) ? { createdAt: input.createdAt } : {}),
    ...(typeof input.agentPreset === 'string' && input.agentPreset !== ''
      ? { agentPreset: input.agentPreset }
      : {}),
    id: input.sessionId ?? `session-${randomUUID()}`,
  }
  const header = prepareHostMeta(meta, targetVersion)

  const events = converted.events.map(event => {
    if (event?.type !== 'session/title') return event
    return {
      ...event,
      data: {
        ...event.data,
        title,
        messageSeqs: [],
        source: { kind: 'user' },
      },
    }
  })
  if (!events.some(event => event?.type === 'session/title')) {
    events.push({
      type: 'session/title',
      seq: events.length,
      time: Number.isSafeInteger(events.at(-1)?.time) ? events.at(-1).time : header.createdAt,
      data: { title, messageSeqs: [], source: { kind: 'user' } },
    })
  }

  let shaped
  try {
    shaped = prepareHostEvents(events, header.id, targetVersion, nativeVersion)
    validateSessionLog(header, shaped, { allowInlineImages: true })
  } catch (error) {
    throw new ConvertedError(
      `generated Session log is invalid: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }

  return {
    header,
    events: shaped,
    title,
    converted,
    stats: {
      messages: converted.messages ?? 0,
      toolCalls: converted.toolCalls ?? 0,
      skipped: converted.skipped ?? 0,
      skippedLines: converted.skippedLines ?? [],
      secrets: converted.secrets ?? [],
      orphanToolResults: converted.orphanToolResults ?? 0,
      duplicateToolResults: converted.duplicateToolResults ?? 0,
      droppedToolResults: converted.droppedToolResults ?? 0,
      droppedInjected: converted.droppedInjected ?? 0,
      imagesDegraded: converted.imagesDegraded ?? 0,
      resetBoundaries: converted.resetBoundaries ?? 0,
      unknownEvents: converted.unknownEvents ?? 0,
      compactions: converted.compactions ?? 0,
      trimmed: converted.trimmed ?? null,
    },
  }
}

/**
 * Human-readable, content-free diagnostics for one converted Session. These
 * go into the existing sync warning list; they never change the panel layout.
 *
 * @param label - `agy:<id>` or `pi:<id>`.
 * @param stats - the stats object from {@link finalizeConverted}.
 * @returns warning strings (empty when the conversion was clean).
 */
export function conversionWarnings(label, stats) {
  const out = []
  const push = (value, text) => {
    if (typeof value === 'number' && value > 0) out.push(`${label}: ${text} (${value})`)
  }
  push(stats.skipped, 'skipped malformed source line(s)')
  push(stats.secrets?.length, 'line(s) may contain secrets')
  push(stats.orphanToolResults, 'orphan tool result(s) dropped')
  push(stats.duplicateToolResults, 'duplicate tool result(s) dropped')
  push(stats.droppedToolResults, 'unpaired tool result(s) dropped')
  push(stats.droppedInjected, 'injected context block(s) dropped')
  push(stats.imagesDegraded, 'image(s) degraded to placeholders')
  push(stats.resetBoundaries, 'context reset boundary/boundaries cut')
  push(stats.unknownEvents, 'unknown source event(s) skipped')
  push(stats.compactions, 'native compaction checkpoint(s) restored')
  if (stats.trimmed) {
    const trimmed = stats.trimmed
    out.push(`${label}: context budget ${trimmed.budget} tokens trimmed `
      + `${trimmed.droppedTurns ?? 0} turn(s), ${trimmed.croppedBlocks ?? 0} block(s)`)
  }
  return out
}

/**
 * Shift a converted log's timestamps to now, preserving relative gaps.
 * `true` anchors the earliest event at now; `'end'` anchors the latest, which
 * keeps a restored copy at the top of the sidebar without future events.
 * Mirrors dsh-chat-import's `restampSession`.
 *
 * @param header - validated Session header.
 * @param events - shaped events.
 * @param mode - `false | true | 'end'`.
 * @returns `{ header, events }`.
 */
export function restampLog(header, events, mode) {
  if (mode !== true && mode !== 'end') return { header, events }
  const list = Array.isArray(events) ? events : []
  const times = list.filter(event => event !== null && typeof event === 'object'
    && Number.isFinite(event.time)).map(event => event.time)
  const base = times.length > 0
    ? (mode === 'end' ? Math.max(...times) : Math.min(...times))
    : (Number.isFinite(header.createdAt) ? header.createdAt : undefined)
  if (base === undefined) return { header, events }
  const now = Date.now()
  const delta = now - base
  const shifted = list.map(event => event !== null && typeof event === 'object'
    && Number.isFinite(event.time)
    ? { ...event, time: event.time + delta }
    : event)
  const createdAt = Math.min(header.createdAt + delta, now)
  return { header: { ...header, createdAt }, events: shifted }
}

/**
 * Extract the appended-turn tail from a vendored conversion and shape it for
 * the target host generation. Seq numbers start at `fromSeq` so the caller can
 * append the result after the last stored event without rewriting history.
 */
export function prepareConvertedTail(converted, { fromTurn, fromSeq, sessionId, formatVersion, hostVersion }) {
  const targetVersion = formatVersion ?? DEFAULT_SESSION_FORMAT_VERSION
  const nativeVersion = hostVersion ?? targetVersion
  const tail = tailSessionEvents(converted, { fromTurn, fromSeq })
  return {
    ...tail,
    events: prepareHostEvents(tail.events, sessionId, targetVersion, nativeVersion),
  }
}
