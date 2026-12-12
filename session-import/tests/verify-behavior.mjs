/**
 * Offline behavior checks for dsh-session-import.
 *
 * The fixtures are synthesized in temporary directories: one pi JSONL session,
 * one agy summary + conversation SQLite pair, and a small ledger. Nothing here
 * reads the user's real session stores.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { readAgyConversation, readAgyIndex } from '../src/agy.js'
import { buildSessionLog, cleanTitle, prefixedTitle, truncateUtf8 } from '../src/convert.js'
import { normalizeCwdRemap, resolveConfig } from '../src/config.js'
import { finalizeConverted, prepareConvertedTail, restampLog } from '../src/converted.js'
import { isEphemeralRunDir, isHomePath, remapCwd } from '../src/cwd.js'
import { materializeImages } from '../src/images.js'
import { readPiConversation, readPiIndex } from '../src/pi.js'
import { createMappingRow, ImportStateStore } from '../src/store.js'
import { validateSessionLog } from '../src/validate.js'
import { convertPiJsonl } from '../src/vendor/dsh-chat-import/convert/pi.mjs'

const roots = []
function tempRoot(label) {
  const path = mkdtempSync(join(tmpdir(), `dsh-session-import-${label}-`))
  roots.push(path)
  return path
}

let failures = 0
async function check(name, fn) {
  try {
    await fn()
    console.log(`PASS  ${name}`)
  } catch (error) {
    failures += 1
    console.error(`FAIL  ${name}: ${error.message}`)
  }
}

// ── conversion ───────────────────────────────────────────────────────────────

await check('buildSessionLog creates a valid, surface-complete log', () => {
  const built = buildSessionLog({
    source: 'pi',
    title: 'A test conversation',
    cwd: '/tmp',
    createdAt: 1_700_000_000_000,
    messages: [
      { role: 'user', text: 'hello', time: 1_700_000_000_001 },
      { role: 'assistant', text: 'world', reasoning: 'thinking', time: 1_700_000_000_002 },
    ],
    maxTitleBytes: 120,
    prefixes: { pi: '[pi]' },
    createId: () => '11111111-1111-4111-8111-111111111111',
  })
  assert.equal(built.header.version, 4)
  assert.equal(built.header.id, 'session-11111111-1111-4111-8111-111111111111')
  assert.equal(built.title, '[pi] A test conversation')
  assert.equal(built.events[0].type, 'turn/start')
  assert.deepEqual(built.events.map(event => event.seq), built.events.map((_, index) => index))
  assert.equal(built.events.at(-1).type, 'session/title')
  assert.equal(built.events.at(-1).data.title, '[pi] A test conversation')
  assert.ok(built.events.some(event => event.type === 'system/message'
    && event.surfaceOp === 'append'
    && event.data.message.content.length === 0))
})

await check('buildSessionLog maps a completed pi tool call and result', () => {
  const built = buildSessionLog({
    source: 'pi',
    title: 'Tool conversation',
    cwd: '/tmp',
    createdAt: 1_700_000_000_000,
    messages: [
      { role: 'user', text: 'run it', time: 1_700_000_000_001 },
      {
        role: 'assistant',
        text: '',
        reasoning: '',
        time: 1_700_000_000_002,
        calls: [{ id: 'call-1', name: 'bash', arguments: '{"command":"pwd"}', result: { text: '/tmp', isError: false } }],
      },
    ],
    maxTitleBytes: 120,
    prefixes: { pi: '[pi]' },
    createId: () => '22222222-2222-4222-8222-222222222222',
  })
  const call = built.events.find(event => event.type === 'tool/call')
  const result = built.events.find(event => event.type === 'tool/result')
  assert.equal(call.data.name, 'bash')
  assert.equal(result.data.message.toolCallId, 'call-1')
  assert.deepEqual(result.sourceEventSeqs, [call.seq])
})

await check('prefixedTitle adds one prefix, respects the byte bound, and cleans controls', () => {
  assert.equal(prefixedTitle('hello', '[agy]', 120, []), '[agy] hello')
  assert.equal(prefixedTitle('[agy] hello', '[agy]', 120, []), '[agy] hello')
  assert.equal(prefixedTitle('', '[pi]', 120, [{ role: 'user', text: 'fallback' }]), '[pi] fallback')
  const long = '汉'.repeat(200)
  assert.ok(Buffer.byteLength(truncateUtf8(long, 31), 'utf8') <= 31)
  assert.equal(cleanTitle(' a\n b\tc '), 'a b c')
})

// ── pi reader ────────────────────────────────────────────────────────────────

await check('readPiIndex and readPiConversation preserve messages, thinking, and tools', async () => {
  const root = tempRoot('pi')
  const dir = join(root, '--tmp--')
  mkdirSync(dir, { recursive: true })
  const id = '33333333-3333-4333-8333-333333333333'
  const lines = [
    { type: 'session', version: 3, id, timestamp: '2026-01-01T00:00:00.000Z', cwd: '/tmp' },
    { type: 'message', id: 'u1', timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'list files' }], timestamp: 1 } },
    {
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T00:00:02.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'I should run ls' },
          { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'ls' } },
        ],
        model: 'test-model',
      },
    },
    { type: 'message', id: 't1', timestamp: '2026-01-01T00:00:03.000Z', message: { role: 'toolResult', toolCallId: 'call-1', toolName: 'bash', content: [{ type: 'text', text: 'a.txt' }], isError: false } },
    { type: 'message', id: 'a2', timestamp: '2026-01-01T00:00:04.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'one file' }], model: 'test-model' } },
  ]
  writeFileSync(join(dir, `${id}.jsonl`), `${lines.map(line => JSON.stringify(line)).join('\n')}\n`)

  const index = await readPiIndex(root)
  assert.equal(index.available, true)
  assert.equal(index.entries.length, 1)
  const conversation = await readPiConversation(index.entries[0])
  assert.equal(conversation.messages.length, 3)
  assert.equal(conversation.messages[1].reasoning, 'I should run ls')
  assert.equal(conversation.messages[1].calls[0].name, 'bash')
  assert.equal(conversation.messages[1].calls[0].result.text, 'a.txt')
  const built = buildSessionLog({
    source: 'pi',
    title: conversation.title,
    cwd: conversation.cwd,
    createdAt: conversation.createdAt,
    messages: conversation.messages,
    maxTitleBytes: 120,
    prefixes: { pi: '[pi]' },
  })
  assert.ok(built.events.some(event => event.type === 'tool/result'))
})

// ── agy reader ───────────────────────────────────────────────────────────────

/** Encode one protobuf varint. */
function varint(value) {
  const bytes = []
  let remaining = value
  while (remaining >= 0x80) {
    bytes.push((remaining & 0x7f) | 0x80)
    remaining = Math.floor(remaining / 128)
  }
  bytes.push(remaining)
  return Buffer.from(bytes)
}

/** Encode one length-delimited field. */
function bytesField(number, value) {
  const body = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8')
  return Buffer.concat([varint(number * 8 + 2), varint(body.length), body])
}

/** Encode one varint field. */
function numberField(number, value) {
  return Buffer.concat([varint(number * 8), varint(value)])
}

/** Encode a timestamp in field 5.1. */
function timeField(seconds, nanos) {
  return bytesField(5, Buffer.concat([
    numberField(1, seconds),
    numberField(2, nanos),
  ]))
}

await check('readAgyIndex and readAgyConversation decode user and assistant steps', async () => {
  const root = tempRoot('agy')
  const conversations = join(root, 'conversations')
  mkdirSync(conversations, { recursive: true })
  const id = '44444444-4444-4444-8444-444444444444'
  const dbPath = join(conversations, `${id}.db`)
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER NOT NULL DEFAULT 0, step_payload BLOB)')
  const insert = db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, 3, ?)')
  const userPayload = Buffer.concat([
    timeField(1_700_000_000, 0),
    bytesField(19, bytesField(2, 'hello agy')),
  ])
  const assistantPayload = Buffer.concat([
    timeField(1_700_000_001, 500_000),
    bytesField(20, Buffer.concat([
      bytesField(1, 'hello back'),
      bytesField(3, 'brief reasoning'),
    ])),
  ])
  insert.run(0, 14, userPayload)
  insert.run(1, 15, assistantPayload)
  db.close()

  const summaries = new DatabaseSync(join(root, 'conversation_summaries.db'))
  summaries.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT)')
  summaries.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)').run(
    id,
    'Fixture title',
    2,
    '2026-01-01 00:00:02.000000+00:00',
    JSON.stringify([`file://${root}`]),
  )
  summaries.close()

  const index = await readAgyIndex(root)
  assert.equal(index.available, true)
  assert.equal(index.entries.length, 1)
  const conversation = await readAgyConversation(index.entries[0])
  assert.equal(conversation.title, 'Fixture title')
  assert.equal(conversation.messages.length, 2)
  assert.equal(conversation.messages[0].text, 'hello agy')
  assert.equal(conversation.messages[1].text, 'hello back')
  assert.equal(conversation.messages[1].reasoning, 'brief reasoning')
  const built = buildSessionLog({
    source: 'agy',
    title: conversation.title,
    cwd: conversation.cwd,
    createdAt: conversation.createdAt,
    messages: conversation.messages,
    maxTitleBytes: 120,
    prefixes: { agy: '[agy]' },
  })
  assert.equal(built.title, '[agy] Fixture title')
})

await check('agy transcript sidecar wins over protobuf and preserves tool calls', async () => {
  const root = tempRoot('agy-transcript')
  const conversations = join(root, 'conversations')
  const brain = join(root, 'brain', '55555555-5555-4555-8555-555555555555')
  mkdirSync(conversations, { recursive: true })
  mkdirSync(join(brain, '.system_generated', 'logs'), { recursive: true })
  mkdirSync(join(root, 'annotations'), { recursive: true })

  const id = '55555555-5555-4555-8555-555555555555'
  const db = new DatabaseSync(join(conversations, `${id}.db`))
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER NOT NULL DEFAULT 0, step_payload BLOB)')
  db.close()
  const summaries = new DatabaseSync(join(root, 'conversation_summaries.db'))
  summaries.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT)')
  summaries.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)').run(id, 'Fallback title', 3, '2026-01-01 00:00:00.000000+00:00', JSON.stringify(['file:///tmp']))
  summaries.close()
  writeFileSync(join(root, 'annotations', `${id}.pbtxt`), 'title:"Annotation title"\n')
  writeFileSync(join(brain, '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-01-01T00:00:00Z', content: '<USER_REQUEST>run it</USER_REQUEST><ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-01-01T00:00:01Z', content: 'running', thinking: 'use a tool', tool_calls: [{ name: 'run_command', args: { CommandLine: '"ls"', Cwd: '"/tmp"' } }] },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-01-01T00:00:02Z', content: 'file-a\nfile-b' },
  ].map(record => JSON.stringify(record)).join('\n') + '\n')

  const index = await readAgyIndex(root)
  assert.equal(index.entries.length, 1)
  const conversation = await readAgyConversation(index.entries[0])
  assert.ok(conversation.converted)
  assert.equal(conversation.converted.title, 'Annotation title')
  assert.equal(conversation.converted.toolCalls, 1)
  assert.equal(conversation.converted.turns.length, 1)
  const built = finalizeConverted(conversation.converted, {
    source: 'agy',
    sessionId: 'session-agy-transcript-test',
    cwd: index.entries[0].cwd,
    maxTitleBytes: 120,
    prefixes: { agy: '[agy]' },
  })
  assert.equal(built.title, '[agy] Annotation title')
  assert.ok(built.events.some(event => event.type === 'tool/call'))
  assert.ok(built.events.some(event => event.type === 'tool/result'))
})

await check('pi converter follows the active branch and exposed tail helper keeps seq offsets', async () => {
  const root = tempRoot('pi-branch')
  const dir = join(root, '--tmp--')
  mkdirSync(dir, { recursive: true })
  const id = '66666666-6666-4666-8666-666666666666'
  const records = [
    { type: 'session', version: 3, id, timestamp: '2026-01-01T00:00:00.000Z', cwd: '/tmp' },
    { type: 'message', id: 'u1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'start' }] } },
    { type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'first' }] } },
    { type: 'message', id: 'u2', parentId: 'a1', timestamp: '2026-01-01T00:00:03.000Z', message: { role: 'user', content: [{ type: 'text', text: 'branch A' }] } },
    { type: 'message', id: 'a2', parentId: 'u2', timestamp: '2026-01-01T00:00:04.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'answer A' }] } },
    { type: 'message', id: 'u3', parentId: 'a1', timestamp: '2026-01-01T00:00:05.000Z', message: { role: 'user', content: [{ type: 'text', text: 'branch B' }] } },
    { type: 'message', id: 'a3', parentId: 'u3', timestamp: '2026-01-01T00:00:06.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'answer B' }] } },
    { type: 'session_info', id: 's1', timestamp: '2026-01-01T00:00:07.000Z', name: 'Named branch' },
  ]
  writeFileSync(join(dir, `${id}.jsonl`), `${records.map(record => JSON.stringify(record)).join('\n')}\n`)

  const index = await readPiIndex(root)
  const conversation = await readPiConversation(index.entries[0])
  assert.equal(conversation.converted.title, 'Named branch')
  assert.deepEqual(conversation.converted.turns.map(turn => turn.prompt), ['start', 'branch B'])

  const tail = prepareConvertedTail(conversation.converted, { fromTurn: 2, fromSeq: 10, sessionId: 'session-pi-tail' })
  assert.ok(tail.events.length > 0)
  assert.equal(tail.events[0].seq, 10)
  assert.ok(tail.events.every((event, index) => event.seq === 10 + index))
  assert.ok(!tail.events.some(event => event.type === 'session/title'))
})

await check('pi converter applies a context budget and reports trimming', () => {
  const id = '77777777-7777-4777-8777-777777777777'
  const long = 'x'.repeat(40_000)
  const records = [
    { type: 'session', version: 3, id, timestamp: '2026-01-01T00:00:00.000Z', cwd: '/tmp' },
    { type: 'message', id: 'u1', timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'small start' }] } },
    { type: 'message', id: 'a1', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
    { type: 'message', id: 'u2', timestamp: '2026-01-01T00:00:03.000Z', message: { role: 'user', content: [{ type: 'text', text: long }] } },
    { type: 'message', id: 'a2', timestamp: '2026-01-01T00:00:04.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
  ]
  const converted = convertPiJsonl(records.map(record => JSON.stringify(record)).join('\n') + '\n', { piId: id, budget: 100 })
  assert.ok(converted.trimmed)
  assert.ok(converted.trimmed.croppedBlocks > 0 || converted.trimmed.estimatedTokens > 0)
})

await check('inline images become host attachments and never leave base64 in the log', async () => {
  const id = '99999999-9999-4999-8999-999999999999'
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
  const records = [
    { type: 'session', version: 3, id, timestamp: '2026-01-01T00:00:00.000Z', cwd: '/tmp' },
    {
      type: 'message', id: 'u1', timestamp: '2026-01-01T00:00:01.000Z',
      message: { role: 'user', content: [
        { type: 'text', text: 'look at this' },
        { type: 'image', mimeType: 'image/png', data: png.toString('base64') },
      ] },
    },
    { type: 'message', id: 'a1', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
  ]
  const raw = records.map(record => JSON.stringify(record)).join('\n') + '\n'
  const convert = () => finalizeConverted(convertPiJsonl(raw, { piId: id }), {
    source: 'pi',
    sessionId: 'session-image-test',
    cwd: '/tmp',
    maxTitleBytes: 120,
    prefixes: { pi: '[pi]' },
  })

  const stored = convert()
  assert.ok(JSON.stringify(stored.events).includes('"type":"image"'))
  const saved = []
  const attached = await materializeImages({
    get: name => name === 'attachments' ? {
      saveImage: async (input) => {
        saved.push(input)
        return { attachmentId: 'att-1', mediaType: input.mediaType, bytes: input.data.length, width: 1, height: 1 }
      },
    } : undefined,
  }, stored.events)
  assert.equal(saved.length, 1)
  assert.equal(attached.stored, 1)
  assert.ok(JSON.stringify(stored.events).includes('"attachmentId":"att-1"'))
  assert.ok(!JSON.stringify(stored.events).includes(png.toString('base64')))

  const degraded = convert()
  const result = await materializeImages({ get: () => undefined }, degraded.events)
  assert.equal(result.degraded, 1)
  assert.ok(JSON.stringify(degraded.events).includes('[image]'))
  assert.ok(!JSON.stringify(degraded.events).includes(png.toString('base64')))
})

// ── config / cwd rewrite ──────────────────────────────────────────────────

const configBase = {
  statePath: '/tmp/dsh-session-import/state.json',
  backupDir: '/tmp/dsh-session-import/backups',
  fallbackWorkspace: '/tmp/dsh-session-import/workspace',
}

await check('resolveConfig folds conversion options into a stable signature', () => {
  const plain = resolveConfig(configBase)
  assert.equal(plain.workspaceMode, 'auto')
  assert.equal(plain.fullHistory, false)
  assert.deepEqual(plain.cwdRemap, [])
  assert.notEqual(resolveConfig({ ...configBase, fullHistory: true }).signature, plain.signature)
  assert.notEqual(resolveConfig({ ...configBase, includePiToolCalls: false }).signature, plain.signature)
  assert.notEqual(resolveConfig({ ...configBase, storeImages: false }).signature, plain.signature)
  assert.notEqual(resolveConfig({ ...configBase, prefixes: { agy: '[A]' } }).signature, plain.signature)
  assert.equal(resolveConfig(configBase).signature, plain.signature)
  const dedicated = resolveConfig({ ...configBase, workspaceMode: 'dedicated', workspaceDir: '~/imported' })
  assert.equal(dedicated.workspaceMode, 'dedicated')
  assert.ok(dedicated.workspaceDir.startsWith(process.env.HOME ?? '/Users/'))
  assert.throws(() => resolveConfig({ ...configBase, workspaceMode: 'nope' }), /workspaceMode/)
  assert.throws(() => resolveConfig({ ...configBase, workspaceMode: 'dedicated' }), /workspaceDir/)
  assert.throws(() => resolveConfig({ ...configBase, cwdRemap: 'bad' }), /cwdRemap/)
  assert.throws(() => resolveConfig({ ...configBase, cwdRemap: [{ from: '/a' }] }), /cwdRemap/)
})

await check('remapCwd rewrites the longest prefix and refuses parent traversal', () => {
  const rules = normalizeCwdRemap([
    { from: 'D:/work/', to: '/Users/me/work' },
    { from: 'D:/work/api', to: '/Users/me/api' },
  ])
  assert.equal(rules[0].from, 'D:/work/api')
  assert.equal(remapCwd('D:/work/api/src', rules).cwd, '/Users/me/api/src')
  assert.equal(remapCwd('D:/work/other', rules).cwd, '/Users/me/work/other')
  assert.equal(remapCwd('D:/work', rules).cwd, '/Users/me/work')
  assert.equal(remapCwd('/tmp/project', rules).remapped, false)
  const escaped = remapCwd('D:/work/../etc', rules)
  assert.equal(escaped.remapped, false)
  assert.equal(escaped.reason, 'parent-traversal')
})

await check('fullHistory disables native compaction checkpoints', async () => {
  const root = tempRoot('pi-compaction')
  const dir = join(root, '--tmp--')
  mkdirSync(dir, { recursive: true })
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const records = [
    { type: 'session', version: 3, id, timestamp: '2026-01-01T00:00:00.000Z', cwd: '/tmp' },
    { type: 'message', id: 'u1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'old question' }] } },
    { type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'old answer' }] } },
    { type: 'message', id: 'u2', parentId: 'a1', timestamp: '2026-01-01T00:00:03.000Z', message: { role: 'user', content: [{ type: 'text', text: 'new question' }] } },
    { type: 'compaction', id: 'c1', parentId: 'u2', timestamp: '2026-01-01T00:00:04.000Z', summary: 'summary of the old part', firstKeptEntryId: 'u2' },
    { type: 'message', id: 'a2', parentId: 'c1', timestamp: '2026-01-01T00:00:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'new answer' }] } },
  ]
  writeFileSync(join(dir, `${id}.jsonl`), `${records.map(record => JSON.stringify(record)).join('\n')}\n`)
  const index = await readPiIndex(root)
  const normal = await readPiConversation(index.entries[0])
  const full = await readPiConversation(index.entries[0], { fullHistory: true })
  assert.equal(normal.converted.compactions, 1)
  assert.equal(full.converted.compactions, undefined)
  assert.ok(normal.converted.events.some(event => event.type === 'compaction/summary'))
  assert.ok(!full.converted.events.some(event => event.type === 'compaction/summary'))
})

await check('restampLog shifts timestamps, preserves gaps, and never writes a future createdAt', () => {
  const header = { createdAt: 1_767_225_600_000 }
  const events = [
    { type: 'a', seq: 0, time: 1_767_225_600_000 },
    { type: 'b', seq: 1, time: 1_767_225_600_500 },
  ]
  const before = Date.now()
  const startMode = restampLog(header, events, true)
  const afterStart = Date.now()
  assert.ok(startMode.events[0].time >= before && startMode.events[0].time <= afterStart)
  assert.equal(startMode.events[1].time - startMode.events[0].time, 500)
  assert.ok(startMode.header.createdAt <= afterStart)

  const beforeEnd = Date.now()
  const endMode = restampLog(header, events, 'end')
  const afterEnd = Date.now()
  assert.ok(endMode.events[1].time >= beforeEnd && endMode.events[1].time <= afterEnd)
  assert.equal(endMode.events[1].time - endMode.events[0].time, 500)
  assert.ok(endMode.header.createdAt <= afterEnd)
  assert.equal(restampLog(header, events, false).events, events)
})

// ── ledger ───────────────────────────────────────────────────────────────────

await check('ImportStateStore persists current rows and keeps superseded history', () => {
  const root = tempRoot('state')
  const path = join(root, 'state.json')
  const store = new ImportStateStore(path)
  store.load()
  const row = createMappingRow({
    source: 'pi',
    sourceId: 's-1',
    sourceTitle: 'Old title',
    sourceFingerprint: 'sha256:aaa',
    dshSessionId: 'session-a',
    importedEventCount: 10,
    importedAt: '2026-01-01T00:00:00.000Z',
    title: '[pi] Old title',
    cwd: '/tmp',
  })
  store.upsertCurrent(row)
  store.save()
  const reopened = new ImportStateStore(path)
  reopened.load()
  assert.equal(reopened.current('pi', 's-1').dshSessionId, 'session-a')
  reopened.markSuperseded('pi', 's-1', { at: '2026-01-02T00:00:00.000Z', by: 'session-b', reason: 'dsh-has-new-messages' })
  reopened.upsertCurrent({ ...row, sourceFingerprint: 'sha256:bbb', dshSessionId: 'session-b', importedEventCount: 12 })
  reopened.save()
  const final = new ImportStateStore(path)
  final.load()
  assert.equal(final.current('pi', 's-1').dshSessionId, 'session-b')
  const summary = final.summary()
  assert.equal(summary.current, 1)
  assert.equal(summary.superseded, 1)

  final.markIgnored({
    source: 'agy',
    sourceId: 's-2',
    sourceTitle: 'Title only',
    sourcePath: '/tmp/a.db',
    sourceFingerprint: 'sha256:ccc',
    title: '',
    cwd: '/tmp',
  })
  assert.equal(final.current('agy', 's-2'), undefined)
  assert.equal(final.mappingFor('agy', 's-2').status, 'ignored')
  assert.equal(final.summary().ignored, 1)
})

// ── compatibility & picked guards ───────────────────────────────────────────

await check('isHomePath and isEphemeralRunDir flag home and per-session directories without false positives', async () => {
  const { homedir } = await import('node:os')
  const home = homedir()
  assert.equal(isHomePath(home), true)
  assert.equal(isHomePath(`${home}/`), true)
  assert.equal(isHomePath(join(home, 'projects', 'app')), false)

  assert.equal(isEphemeralRunDir('/tmp/codearts/2026-10-30-00-40-33'), true)
  assert.equal(isEphemeralRunDir('/tmp/run/1700000000000'), true)
  assert.equal(isEphemeralRunDir('/Users/me/Documents/Qoder/2026-09-19/f94265dd'), true)
  assert.equal(isEphemeralRunDir('/Users/me/proj/2026-10-30-release'), false)
  assert.equal(isEphemeralRunDir('/Users/me/proj/f94265dd'), false)
})

await check('validateSessionLog rejects text-after-tool-call, missing system head, inline base64 images, and bad title seqs', () => {
  const valid = buildSessionLog({
    source: 'pi',
    title: 'Valid',
    cwd: '/tmp',
    createdAt: 1_700_000_000_000,
    messages: [
      { role: 'user', text: 'hello', time: 1_700_000_000_001 },
      {
        role: 'assistant',
        text: 'calling tool',
        time: 1_700_000_000_002,
        calls: [{ id: 'c1', name: 'bash', arguments: '{}', result: { text: 'ok', isError: false } }],
      },
    ],
    createId: () => '11111111-1111-4111-8111-111111111111',
  })
  validateSessionLog(valid.header, valid.events)

  const badBlockOrder = structuredClone(valid.events)
  const assistant = badBlockOrder.find(event => event.type === 'assistant/message')
  assistant.data.message.content.reverse()
  assert.throws(() => validateSessionLog(valid.header, badBlockOrder), /after tool-call/i)

  const missingHead = structuredClone(valid.events).filter(event => event.type !== 'system/message')
  missingHead.forEach((event, index) => {
    event.seq = index
    if (event.type === 'tool/result') {
      const call = missingHead.find(candidate => candidate.type === 'tool/call')
      event.sourceEventSeqs = [call.seq]
    }
  })
  assert.throws(() => validateSessionLog(valid.header, missingHead), /system/i)

  const inlineImg = structuredClone(valid.events)
  const userEv = inlineImg.find(event => event.type === 'user/message')
  userEv.data.content.push({ type: 'image', mediaType: 'image/png', data: 'AAAA' })
  assert.throws(() => validateSessionLog(valid.header, inlineImg, { allowInlineImages: false }), /attachment|内联 data/i)
  validateSessionLog(valid.header, inlineImg, { allowInlineImages: true })

  const badTitle = structuredClone(valid.events)
  const titleEv = badTitle.at(-1)
  titleEv.data.messageSeqs = [badTitle.findIndex(event => event.type === 'user/message')]
  assert.throws(() => validateSessionLog(valid.header, badTitle), /messageSeqs/i)
})

await check('oversized pi and agy transcripts fail before full read with TRANSCRIPT_TOO_LARGE', async () => {
  const root = tempRoot('oversized')
  const piDir = join(root, 'pi', '--tmp--')
  mkdirSync(piDir, { recursive: true })
  const piPath = join(piDir, 'big.jsonl')
  writeFileSync(piPath, `${JSON.stringify({ type: 'session', version: 3, id: 'big-pi', timestamp: '2026-01-01T00:00:00Z', cwd: '/tmp' })}\n${'a'.repeat(512)}\n`)

  const piIndex = await readPiIndex(join(root, 'pi'), { maxBytes: 128 })
  assert.equal(piIndex.entries.length, 0)
  assert.ok(piIndex.diagnostics.some(item => item.reason.includes('TRANSCRIPT_TOO_LARGE')))
  await assert.rejects(() => readPiConversation({ id: 'big-pi', sourcePath: piPath }, { maxBytes: 128 }), { code: 'TRANSCRIPT_TOO_LARGE' })

  const agyTranscript = join(root, 'agy-transcript.jsonl')
  writeFileSync(agyTranscript, 'x'.repeat(512))
  await assert.rejects(() => readAgyConversation({
    id: '11111111-1111-4111-8111-111111111111',
    transcriptPath: agyTranscript,
    dbPath: join(root, 'missing.db'),
    lastModified: Date.now(),
    cwd: '/tmp',
  }, { maxBytes: 128 }), { code: 'TRANSCRIPT_TOO_LARGE' })
})

// ── done ─────────────────────────────────────────────────────────────────────

for (const root of roots) {
  try { rmSync(root, { recursive: true, force: true }) } catch { /* best-effort */ }
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`)
  process.exit(1)
}
console.log('\nall session-import behavior checks passed')
