/**
 * Integration checks for the sync state machine using a fake host context.
 *
 * A pi fixture is imported, grown, edited in place, and then continued in DSH.
 * The four outcomes must be create / append-tail / overwrite / switch, and the
 * ledger must keep its superseded history. No real Session store is touched.
 */

import assert from 'node:assert/strict'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { SessionImportService } from '../src/sync.js'
import { normalizeCwdRemap } from '../src/config.js'

const root = mkdtempSync(join(tmpdir(), 'dsh-session-import-sync-'))
const agyRoot = join(root, 'agy')
const piRoot = join(root, 'pi')
const piDir = join(piRoot, '--tmp--')
const statePath = join(root, 'state.json')
const backupDir = join(root, 'backups')
const fallbackWorkspace = join(root, 'fallback')
mkdirSync(join(agyRoot, 'conversations'), { recursive: true })
mkdirSync(piDir, { recursive: true })
mkdirSync(backupDir, { recursive: true })
mkdirSync(fallbackWorkspace, { recursive: true })

const id = '88888888-8888-4888-8888-888888888888'
const piFile = join(piDir, `${id}.jsonl`)

const line = value => JSON.stringify(value)
const header = { type: 'session', version: 3, id, timestamp: '2026-01-01T00:00:00.000Z', cwd: '/tmp' }
const user = (mid, parentId, text, time) => ({
  type: 'message', id: mid, parentId, timestamp: time,
  message: { role: 'user', content: [{ type: 'text', text }] },
})
const assistant = (mid, parentId, text, time) => ({
  type: 'message', id: mid, parentId, timestamp: time,
  message: { role: 'assistant', content: [{ type: 'text', text }] },
})

function writePi({ firstAnswer = 'first answer', second = false } = {}) {
  const rows = [
    header,
    user('u1', null, 'first question', '2026-01-01T00:00:01.000Z'),
    assistant('a1', 'u1', firstAnswer, '2026-01-01T00:00:02.000Z'),
  ]
  if (second) {
    rows.push(user('u2', 'a1', 'second question', '2026-01-01T00:00:03.000Z'))
    rows.push(assistant('a2', 'u2', 'second answer', '2026-01-01T00:00:04.000Z'))
  }
  writeFileSync(piFile, `${rows.map(line).join('\n')}\n`)
}

/** A minimal JSONL-shaped persistence double with real artifact files. */
class FakePersistence {
  constructor(artifactRoot) {
    this.artifactRoot = artifactRoot
    this.logs = new Map()
  }

  artifactPath(id) {
    return join(this.artifactRoot, id, 'session.v4.jsonl.zstd')
  }

  async create(sessionHeader) {
    this.logs.set(sessionHeader.id, { header: sessionHeader, events: [] })
    const path = this.artifactPath(sessionHeader.id)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, 'materialized')
    return this.handle(sessionHeader.id)
  }

  async open(id) {
    if (!this.logs.has(id)) {
      const error = new Error(`missing session ${id}`)
      error.name = 'SessionPersistenceNotFoundError'
      throw error
    }
    return this.handle(id)
  }

  async stat(id) {
    const log = this.logs.get(id)
    if (log === undefined) return undefined
    return {
      header: log.header,
      location: { kind: 'jsonl', path: this.artifactPath(id) },
    }
  }

  async list() {
    return [...this.logs.values()].map(log => ({ header: log.header }))
  }

  handle(id) {
    const log = this.logs.get(id)
    return {
      async append(events) { log.events.push(...events) },
      async flush() {},
      async close() {},
      async read() { return { events: [...log.events] } },
    }
  }
}

const persistence = new FakePersistence(join(root, 'sessions'))
const services = {
  sessionPersistence: persistence,
  sessions: { get: () => undefined },
  workspaceRegistry: {
    resolveByPath: async () => undefined,
    create: async () => ({ attachSession: async () => {} }),
  },
  sessionProjectionCache: { coldSnapshot: () => {} },
  attachments: {
    saveImage: async ({ data, mediaType, name }) => ({
      attachmentId: `att-${data.length}`,
      mediaType,
      bytes: data.length,
      width: 1,
      height: 1,
      ...(name === undefined ? {} : { name }),
    }),
  },
  agentPresets: { resolve: async () => ({ id: 'preset-standard' }) },
}
const ctx = { get: name => services[name] }
const options = {
  agyRoot,
  piRoot,
  statePath,
  backupDir,
  fallbackWorkspace,
  maxTitleBytes: 120,
  maxSessionsPerSource: 5000,
  contextBudget: undefined,
  includePiToolCalls: true,
  storeImages: true,
  prefixes: { agy: '[agy]', pi: '[pi]' },
}

const service = new SessionImportService(ctx, options, undefined)
service.initialize()

async function sync() {
  const started = service.start({ sources: ['pi'] })
  assert.equal(started.started, true)
  await service.runPromise
  const counts = service.lastSync?.counts ?? {}
  assert.equal(service.lastSync?.ok, true, JSON.stringify(service.lastSync))
  return counts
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

writePi()
await check('first sync creates one Session with a pinned source title', async () => {
  const counts = await sync()
  assert.equal(counts.created, 1)
  const row = service.store.current('pi', id)
  assert.ok(row)
  assert.equal(row.title, '[pi] first question')
  assert.equal(row.importedTurns, 1)
  assert.ok(row.importedEventCount > 3)
  assert.ok(existsSync(persistence.artifactPath(row.dshSessionId)))
  assert.equal(persistence.logs.get(row.dshSessionId).header.agentPreset, 'preset-standard')
})

writePi({ second: true })
await check('source growth appends only the new turn tail', async () => {
  const before = service.store.current('pi', id)
  const counts = await sync()
  assert.equal(counts.appended, 1)
  const after = service.store.current('pi', id)
  assert.equal(after.dshSessionId, before.dshSessionId)
  assert.equal(after.importedTurns, 2)
  assert.ok(after.importedEventCount > before.importedEventCount)
  assert.equal(persistence.logs.get(after.dshSessionId).events.length, after.importedEventCount)
})

writePi({ firstAnswer: 'edited answer', second: true })
await check('an in-place source edit overwrites the same Session', async () => {
  const before = service.store.current('pi', id)
  const counts = await sync()
  assert.equal(counts.overwritten, 1)
  const after = service.store.current('pi', id)
  assert.equal(after.dshSessionId, before.dshSessionId)
  assert.equal(after.importedTurns, 2)
  assert.ok(after.lastBackupPath)
  const events = persistence.logs.get(after.dshSessionId).events
  assert.ok(events.some(event => event.type === 'assistant/message'
    && JSON.stringify(event.data).includes('edited answer')))
})

writePi({ firstAnswer: 'edited again', second: true })
const current = service.store.current('pi', id)
persistence.logs.get(current.dshSessionId).events.push({
  type: 'user/message', seq: 999, time: 1_800_000_000_000,
  data: { id: 'local-1', role: 'user', content: [{ type: 'text', text: 'continued in dsh' }], source: { kind: 'user' } },
  surfaceOp: 'append',
})
await check('DSH continuation forces a new Session and records supersession', async () => {
  const counts = await sync()
  assert.equal(counts.switched, 1)
  const after = service.store.current('pi', id)
  assert.notEqual(after.dshSessionId, current.dshSessionId)
  const old = service.store.mappings().find(row => row.dshSessionId === current.dshSessionId)
  assert.equal(old.status, 'superseded')
  assert.equal(old.supersededBy, after.dshSessionId)
  assert.equal(old.supersededReason, 'dsh-has-new-messages')
})

async function isolatedSync(name, overrides, assertion) {
  await check(name, async () => {
    const before = Date.now()
    const statePath2 = join(root, `state-${name.replace(/\W+/gu, '-')}.json`)
    const isolated = new SessionImportService(ctx, {
      ...options,
      statePath: statePath2,
      signature: `sig-${name}`,
      ...overrides,
    })
    isolated.initialize()
    const started = isolated.start({ sources: ['pi'] })
    assert.equal(started.started, true)
    await isolated.runPromise
    assert.equal(isolated.lastSync.ok, true, JSON.stringify(isolated.lastSync))
    const row = isolated.store.current('pi', id)
    assert.ok(row)
    await assertion(row, isolated, before)
    await isolated.dispose()
  })
}

const remapTarget = join(root, 'remapped')
mkdirSync(remapTarget, { recursive: true })
await isolatedSync('cwdRemap rewrites the source cwd into the Session header', {
  cwdRemap: normalizeCwdRemap([{ from: '/tmp', to: remapTarget }]),
}, (row) => {
  assert.equal(persistence.logs.get(row.dshSessionId).header.cwd, remapTarget)
})

const dedicated = join(root, 'dedicated')
mkdirSync(dedicated, { recursive: true })
await isolatedSync('workspaceMode=dedicated groups every import into one workspace', {
  workspaceMode: 'dedicated',
  workspaceDir: dedicated,
  cwdRemap: normalizeCwdRemap([{ from: '/tmp', to: remapTarget }]),
}, (row) => {
  assert.equal(persistence.logs.get(row.dshSessionId).header.cwd, dedicated)
})

await isolatedSync('conversion signature changes re-import instead of skipping', {
  signature: 'sig-changed',
}, async (row, isolated) => {
  const first = row.sourceFingerprint
  const second = new SessionImportService(ctx, {
    ...options,
    statePath: isolated.options.statePath,
    signature: 'sig-changed-again',
  })
  second.initialize()
  const started = second.start({ sources: ['pi'] })
  assert.equal(started.started, true)
  await second.runPromise
  assert.notEqual(second.store.current('pi', id).sourceFingerprint, first)
  await second.dispose()
})

await isolatedSync('restamp shifts the imported Session to now', {
  restamp: true,
}, (row, _isolated, before) => {
  const header = persistence.logs.get(row.dshSessionId).header
  assert.ok(header.createdAt >= before - 2_000, `createdAt ${header.createdAt} < ${before}`)
  assert.ok(header.createdAt <= Date.now() + 2_000)
  const events = persistence.logs.get(row.dshSessionId).events
  assert.ok(events.every(event => !Number.isFinite(event.time) || event.time >= before - 2_000))
})

await isolatedSync('restamp=end anchors the last event at now', {
  restamp: 'end',
}, (row, _isolated, before) => {
  const events = persistence.logs.get(row.dshSessionId).events
  const last = Math.max(...events.filter(event => Number.isFinite(event.time)).map(event => event.time))
  assert.ok(last >= before - 2_000 && last <= Date.now() + 2_000)
})

await check('DSH 0.3 write path uses sessionData + agents.createFromData + projectionCache.write and tracks real event count', async () => {
  const v3Root = mkdtempSync(join(root, 'rc1-'))
  const v3PiDir = join(v3Root, 'pi', '--tmp--')
  mkdirSync(join(v3Root, 'agy', 'conversations'), { recursive: true })
  mkdirSync(v3PiDir, { recursive: true })
  mkdirSync(join(v3Root, 'backups'), { recursive: true })
  mkdirSync(join(v3Root, 'fallback'), { recursive: true })

  const piPath = join(v3PiDir, `${id}.jsonl`)
  const writeLocalPi = (answer, withSecond = false) => {
    const rows = [
      header,
      user('u1', null, 'first question', '2026-01-01T00:00:01.000Z'),
      assistant('a1', 'u1', answer, '2026-01-01T00:00:02.000Z'),
    ]
    if (withSecond) {
      rows.push(user('u2', 'a1', 'second question', '2026-01-01T00:00:03.000Z'))
      rows.push(assistant('a2', 'u2', 'second answer', '2026-01-01T00:00:04.000Z'))
    }
    writeFileSync(piPath, `${rows.map(line).join('\n')}\n`)
  }
  writeLocalPi('v3 answer')

  const rcPersistence = new FakePersistence(join(v3Root, 'sessions'))
  const liveSessions = new Map()
  const cacheWrites = []
  let disposals = 0
  const rcServices = {
    ...services,
    sessionPersistence: rcPersistence,
    sessions: { get: sid => liveSessions.get(sid) },
    sessionData: {
      async create(sessionHeader, { seed }) {
        const handle = await rcPersistence.create(sessionHeader)
        await handle.append(seed)
        await handle.flush()
        await handle.close()
        return { header: sessionHeader, seed }
      },
    },
    agents: {
      get: () => undefined,
      async createFromData(data) {
        const log = rcPersistence.logs.get(data.header.id)
        log.events.push({ type: 'session/end-seed', seq: log.events.length, time: data.header.createdAt, data: {} })
        const session = { id: data.header.id, header: data.header }
        liveSessions.set(data.header.id, session)
        return {
          async dispose() {
            disposals += 1
            liveSessions.delete(data.header.id)
          },
        }
      },
    },
    sessionProjectionCache: {
      async write(session) {
        cacheWrites.push(session.id)
      },
    },
  }
  const rcSvc = new SessionImportService({ get: name => rcServices[name] }, {
    ...options,
    agyRoot: join(v3Root, 'agy'),
    piRoot: join(v3Root, 'pi'),
    statePath: join(v3Root, 'state.json'),
    backupDir: join(v3Root, 'backups'),
    fallbackWorkspace: join(v3Root, 'fallback'),
  })
  rcSvc.initialize()

  rcSvc.start({ sources: ['pi'] })
  await rcSvc.runPromise
  assert.equal(rcSvc.lastSync.counts.created, 1)
  const createdRow = rcSvc.store.current('pi', id)
  assert.equal(cacheWrites.length, 1)
  assert.equal(cacheWrites[0], createdRow.dshSessionId)
  assert.equal(disposals, 1)
  assert.equal(liveSessions.size, 0)
  assert.equal(createdRow.importedEventCount, rcPersistence.logs.get(createdRow.dshSessionId).events.length)
  assert.equal(rcPersistence.logs.get(createdRow.dshSessionId).events.at(-1).type, 'session/end-seed')

  rcSvc.start({ sources: ['pi'] })
  await rcSvc.runPromise
  assert.equal(rcSvc.lastSync.counts.unchanged, 1)

  writeLocalPi('v3 answer', true)
  rcSvc.start({ sources: ['pi'] })
  await rcSvc.runPromise
  assert.equal(rcSvc.lastSync.counts.appended, 1)
  const appendedEvents = rcPersistence.logs.get(createdRow.dshSessionId).events
  assert.deepEqual(appendedEvents.map(event => event.seq), appendedEvents.map((_, index) => index))

  writeLocalPi('v3 edited', true)
  rcSvc.start({ sources: ['pi'] })
  await rcSvc.runPromise
  assert.equal(rcSvc.lastSync.counts.overwritten, 1)
  assert.equal(cacheWrites.length, 2)
  assert.equal(disposals, 2)
  assert.equal(rcSvc.store.current('pi', id).importedEventCount, rcPersistence.logs.get(createdRow.dshSessionId).events.length)
  await rcSvc.dispose()
})

await check('deleted DSH session surfaces as missing/pending and re-imports; unreadable list() keeps status', async () => {
  const delRoot = mkdtempSync(join(root, 'del-'))
  const delPiDir = join(delRoot, 'pi', '--tmp--')
  mkdirSync(join(delRoot, 'agy', 'conversations'), { recursive: true })
  mkdirSync(delPiDir, { recursive: true })
  mkdirSync(join(delRoot, 'backups'), { recursive: true })
  mkdirSync(join(delRoot, 'fallback'), { recursive: true })
  writeFileSync(join(delPiDir, `${id}.jsonl`), [
    header,
    user('u1', null, 'hello', '2026-01-01T00:00:01.000Z'),
    assistant('a1', 'u1', 'world', '2026-01-01T00:00:02.000Z'),
  ].map(line).join('\n') + '\n')

  const delPersistence = new FakePersistence(join(delRoot, 'sessions'))
  let failList = false
  const origList = delPersistence.list.bind(delPersistence)
  delPersistence.list = async () => {
    if (failList) throw new Error('disk busy')
    return origList()
  }
  const delServices = { ...services, sessionPersistence: delPersistence }
  const delSvc = new SessionImportService({ get: name => delServices[name] }, {
    ...options,
    agyRoot: join(delRoot, 'agy'),
    piRoot: join(delRoot, 'pi'),
    statePath: join(delRoot, 'state.json'),
    backupDir: join(delRoot, 'backups'),
    fallbackWorkspace: join(delRoot, 'fallback'),
  })
  delSvc.initialize()
  delSvc.start({ sources: ['pi'] })
  await delSvc.runPromise
  const firstId = delSvc.store.current('pi', id).dshSessionId

  delPersistence.logs.delete(firstId)
  failList = true
  const statusOnListFailure = await delSvc.status({ scan: true })
  assert.equal(statusOnListFailure.sources[1].pending, 0)
  assert.equal(statusOnListFailure.mappings[0].missing, false)

  failList = false
  const statusMissing = await delSvc.status({ scan: true })
  assert.equal(statusMissing.sources[1].pending, 1)
  assert.equal(statusMissing.mappings[0].missing, true)

  delSvc.start({ sources: ['pi'] })
  await delSvc.runPromise
  assert.equal(delSvc.lastSync.counts.switched, 1)
  const nextRow = delSvc.store.current('pi', id)
  assert.notEqual(nextRow.dshSessionId, firstId)
  const oldRow = delSvc.store.mappings().find(row => row.dshSessionId === firstId)
  assert.equal(oldRow.status, 'superseded')
  assert.equal(oldRow.supersededReason, 'dsh-session-missing')
  await delSvc.dispose()
})

await check('unstamped legacy-shape log heals in place when untouched and switches when continued', async () => {
  const legRoot = mkdtempSync(join(root, 'legacy-'))
  const legPiDir = join(legRoot, 'pi', '--tmp--')
  mkdirSync(join(legRoot, 'agy', 'conversations'), { recursive: true })
  mkdirSync(legPiDir, { recursive: true })
  mkdirSync(join(legRoot, 'backups'), { recursive: true })
  mkdirSync(join(legRoot, 'fallback'), { recursive: true })
  writeFileSync(join(legPiDir, `${id}.jsonl`), [
    header,
    user('u1', null, 'legacy prompt', '2026-01-01T00:00:01.000Z'),
    assistant('a1', 'u1', 'legacy reply', '2026-01-01T00:00:02.000Z'),
  ].map(line).join('\n') + '\n')

  const legPersistence = new FakePersistence(join(legRoot, 'sessions'))
  const legServices = { ...services, sessionPersistence: legPersistence }
  const legStatePath = join(legRoot, 'state.json')
  const legOpts = {
    ...options,
    agyRoot: join(legRoot, 'agy'),
    piRoot: join(legRoot, 'pi'),
    statePath: legStatePath,
    backupDir: join(legRoot, 'backups'),
    fallbackWorkspace: join(legRoot, 'fallback'),
  }
  const s1 = new SessionImportService({ get: name => legServices[name] }, legOpts)
  s1.initialize()
  s1.start({ sources: ['pi'] })
  await s1.runPromise
  const dshId1 = s1.store.current('pi', id).dshSessionId
  await s1.dispose()

  const log1 = legPersistence.logs.get(dshId1)
  log1.events = log1.events.filter(event => event.type !== 'system/message').map((event, idx) => ({ ...event, seq: idx }))
  const rawState1 = JSON.parse(readFileSync(legStatePath, 'utf8'))
  delete rawState1.mappings[0].shapeVersion
  rawState1.mappings[0].importedEventCount = log1.events.length
  writeFileSync(legStatePath, JSON.stringify(rawState1, null, 2))

  const s2 = new SessionImportService({ get: name => legServices[name] }, legOpts)
  s2.initialize()
  s2.start({ sources: ['pi'] })
  await s2.runPromise
  assert.equal(s2.lastSync.counts.overwritten, 1)
  assert.equal(s2.store.current('pi', id).dshSessionId, dshId1)
  assert.equal(s2.store.current('pi', id).shapeVersion, 1)
  assert.ok(legPersistence.logs.get(dshId1).events.some(event => event.type === 'system/message'))
  await s2.dispose()

  const log2 = legPersistence.logs.get(dshId1)
  const stripped = log2.events.filter(event => event.type !== 'system/message').map((event, idx) => ({ ...event, seq: idx }))
  const strippedCount = stripped.length
  stripped.push({
    type: 'user/message', seq: strippedCount, time: 1_800_000_000_000,
    data: { id: 'local-user', role: 'user', content: [{ type: 'text', text: 'continued' }], source: { kind: 'user' } },
    surfaceOp: 'append',
  })
  log2.events = stripped
  const rawState2 = JSON.parse(readFileSync(legStatePath, 'utf8'))
  delete rawState2.mappings[0].shapeVersion
  rawState2.mappings[0].importedEventCount = strippedCount
  writeFileSync(legStatePath, JSON.stringify(rawState2, null, 2))

  const s3 = new SessionImportService({ get: name => legServices[name] }, legOpts)
  s3.initialize()
  s3.start({ sources: ['pi'] })
  await s3.runPromise
  assert.equal(s3.lastSync.counts.switched, 1)
  const dshId2 = s3.store.current('pi', id).dshSessionId
  assert.notEqual(dshId2, dshId1)
  const superseded = s3.store.mappings().find(row => row.dshSessionId === dshId1)
  assert.equal(superseded.supersededReason, 'legacy-shape')
  assert.ok(legPersistence.logs.has(dshId1))
  await s3.dispose()
})

await check('home and ephemeral cwds fall back to fallbackWorkspace and clamped budgets warn once', async () => {
  const guardRoot = mkdtempSync(join(root, 'guards-'))
  const guardPiDir = join(guardRoot, 'pi', '--ephemeral--')
  const ephDir = join(guardRoot, 'Qoder', '2026-09-19', 'f94265dd')
  const guardFallback = join(guardRoot, 'fallback')
  mkdirSync(join(guardRoot, 'agy', 'conversations'), { recursive: true })
  mkdirSync(guardPiDir, { recursive: true })
  mkdirSync(ephDir, { recursive: true })
  mkdirSync(join(guardRoot, 'backups'), { recursive: true })
  mkdirSync(guardFallback, { recursive: true })

  const ephId = '99999999-9999-4999-8999-999999999991'
  const homeId = '99999999-9999-4999-8999-999999999992'
  writeFileSync(join(guardPiDir, `${ephId}.jsonl`), [
    { type: 'session', version: 3, id: ephId, timestamp: '2026-01-01T00:00:00.000Z', cwd: ephDir },
    user('u1', null, 'ephemeral cwd', '2026-01-01T00:00:01.000Z'),
    assistant('a1', 'u1', 'ok', '2026-01-01T00:00:02.000Z'),
  ].map(line).join('\n') + '\n')
  writeFileSync(join(guardPiDir, `${homeId}.jsonl`), [
    { type: 'session', version: 3, id: homeId, timestamp: '2026-01-01T00:00:00.000Z', cwd: homedir() },
    user('u1', null, 'home cwd', '2026-01-01T00:00:01.000Z'),
    assistant('a1', 'u1', 'ok', '2026-01-01T00:00:02.000Z'),
  ].map(line).join('\n') + '\n')

  const guardServices = {
    ...services,
    agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    llm: { resolveModelInfo: async () => ({ context: { contextWindow: 100_000 }, defaultMaxTokens: 8_000 }) },
  }
  const guardSvc = new SessionImportService({ get: name => guardServices[name] }, {
    ...options,
    agyRoot: join(guardRoot, 'agy'),
    piRoot: join(guardRoot, 'pi'),
    statePath: join(guardRoot, 'state.json'),
    backupDir: join(guardRoot, 'backups'),
    fallbackWorkspace: guardFallback,
    contextBudget: 500_000,
  })
  guardSvc.initialize()
  guardSvc.start({ sources: ['pi'] })
  await guardSvc.runPromise
  assert.equal(guardSvc.lastSync.ok, true)
  assert.equal(guardSvc.store.current('pi', ephId).cwd, guardFallback)
  assert.equal(guardSvc.store.current('pi', homeId).cwd, guardFallback)
  assert.ok(guardSvc.lastSync.warnings.some(warning => warning.includes('clamped') && warning.includes('500000')))
  await guardSvc.dispose()
})

await service.dispose()
try { rmSync(root, { recursive: true, force: true }) } catch { /* best-effort */ }

if (failures > 0) {
  console.error(`\n${failures} sync check(s) failed`)
  process.exit(1)
}
console.log('\nall session-import sync checks passed')
