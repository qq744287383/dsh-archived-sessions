/**
 * Host-half smoke test for @local/archived-sessions.
 *
 * Runs the plugin's `apply` against a fake context that models the 0.4
 * `workspaceRegistry.deleteSession()` contract, and a scratch DSH home so the
 * projection-cache and leftover cleanup can be observed without touching the
 * real profile.
 */
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const plugin = await import('../dsh-archived-sessions/index.js')

/** Error classes with the names the real registry throws. */
class WorkspaceUnknownSessionError extends Error {
  constructor(id) { super(`cannot delete session '${id}': unknown`); this.name = 'WorkspaceUnknownSessionError' }
}
class WorkspaceSessionDeleteOriginError extends Error {
  constructor(id) { super(`cannot delete session '${id}': subagent`); this.name = 'WorkspaceSessionDeleteOriginError' }
}
class WorkspaceSessionDeleteUnsupportedError extends Error {
  constructor(id) { super(`cannot delete session '${id}': unsupported`); this.name = 'WorkspaceSessionDeleteUnsupportedError' }
}
class SessionAlreadyOwnedError extends Error {
  constructor(id) { super(`session "${id}" is already owned`); this.name = 'SessionAlreadyOwnedError' }
}

/**
 * Build one plugin harness.
 * @param options - registry, session, and store doubles.
 * @returns the captured handler plus the observable fake state.
 */
function createHarness(options = {}) {
  const state = {
    archived: [...(options.archived ?? [])],
    sessions: options.sessions ?? new Map(),
    stats: options.stats ?? new Map(),
    statThrows: options.statThrows ?? false,
    deleteThrows: options.deleteThrows ?? new Map(),
    deleted: [],
    unarchiveCalls: [],
    handler: undefined,
    channel: undefined,
  }
  const registry = {
    get archivedSessionIds() { return state.archived },
    list: () => [],
    unarchiveSession: async (id) => {
      state.unarchiveCalls.push(id)
      const at = state.archived.indexOf(id)
      if (at !== -1) state.archived.splice(at, 1)
    },
    deleteSession: async (id) => {
      const thrown = state.deleteThrows.get(id)
      if (thrown !== undefined) throw thrown
      const stat = state.stats.get(id)
      if (stat === undefined) throw new WorkspaceUnknownSessionError(id)
      // The real registry removes stored history and every registry reference.
      const at = state.archived.indexOf(id)
      if (at !== -1) state.archived.splice(at, 1)
      state.deleted.push(id)
      return [id]
    },
  }
  const ctx = {
    effect(fn) { return fn() },
    connection: {
      rpc: {
        handle(channel, handler) {
          state.channel = channel
          state.handler = handler
          return async () => {}
        },
      },
    },
    workspaceRegistry: registry,
    sessionPersistence: {
      stat: async (id) => {
        if (state.statThrows) throw new Error('store unavailable')
        return state.stats.get(id)
      },
    },
    sessions: {
      get: (id) => state.sessions.get(id),
    },
    get: () => undefined,
  }
  plugin.apply(ctx)
  return { state, call: (endpoint, payload, peer = owner) => state.handler(endpoint, payload, undefined, peer) }
}

/** owner peer admitted by the browser transport. */
const owner = { principal: { kind: 'owner' } }
/** non-owner peer. */
const guest = { principal: { kind: 'client' } }

const home = await mkdtemp(join(tmpdir(), 'das-home-'))
process.env.DSH_HOME = home
const sessionsRoot = join(home, 'sessions')
const project = join(sessionsRoot, '--tmp-project--')
const sessionId = 'session-3f9c'
const sessionDir = join(project, sessionId)
await mkdir(sessionDir, { recursive: true })
await writeFile(join(sessionDir, 'session.v4.jsonl.zstd'), 'log')
const logPath = join(sessionDir, 'session.v4.jsonl.zstd')

const projCacheDir = join(home, 'storages', 'session_projcache', 'sessions')
await mkdir(projCacheDir, { recursive: true })
await writeFile(join(projCacheDir, `${sessionId}.json`), '{"version":7}')

const crematorDir = join(home, 'storages', 'cremator', 'sessions', sessionId)
await mkdir(crematorDir, { recursive: true })
await writeFile(join(crematorDir, 'ledger.sqlite'), 'x')

const shadowDir = join(home, 'compaction-spine', 'shadow', sessionId)
await mkdir(shadowDir, { recursive: true })
await writeFile(join(shadowDir, 'shadow.txt'), 'x')

const otherId = 'session-keep'
const otherLog = join(project, otherId, 'session.v4.jsonl.zstd')
await mkdir(join(project, otherId), { recursive: true })
await writeFile(otherLog, 'log')

const harness = createHarness({
  archived: [sessionId, otherId],
  stats: new Map([[sessionId, { header: { createdAt: 1 }, location: { kind: 'jsonl', path: logPath } }]]),
})

// ---- endpoint surface -------------------------------------------------------
{
  const unknown = await harness.call('nope', { sessionId })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'unknown-endpoint')
  assert.equal(harness.state.channel, '/archived-sessions')
  assert.deepEqual(plugin.inject.slice().sort(), ['connection', 'sessionPersistence', 'sessions', 'workspaceRegistry'])
}

// ---- authorization ----------------------------------------------------------
{
  for (const [endpoint, payload] of [['delete', { sessionId }], ['survey', {}], ['delete-older-than', { days: 7 }]]) {
    const refused = await harness.call(endpoint, payload, guest)
    assert.equal(refused.ok, false, `${endpoint} must refuse a non-owner`)
    assert.equal(refused.error.code, 'forbidden')
  }
}

// ---- payload validation -----------------------------------------------------
{
  for (const payload of [{}, { sessionId: '' }, { sessionId: '../etc' }, { sessionId: 'a/b' }, { sessionId: 7 }]) {
    const result = await harness.call('delete', payload)
    assert.equal(result.ok, false, `payload ${JSON.stringify(payload)} must be refused`)
    assert.equal(result.error.code, 'invalid-payload')
  }
  assert.equal((await harness.call('delete-older-than', { days: 0 })).error.code, 'invalid-payload')
  assert.equal((await harness.call('delete-older-than', { days: '15' })).error.code, 'invalid-payload')
}

// ---- inspect ----------------------------------------------------------------
{
  const inspected = await harness.call('inspect', { sessionId })
  assert.equal(inspected.ok, true)
  assert.deepEqual(
    { archived: inspected.value.archived, open: inspected.value.open, stored: inspected.value.stored, directory: inspected.value.directory },
    { archived: true, open: false, stored: true, directory: sessionDir },
  )
}

// ---- refusal paths ----------------------------------------------------------
{
  const notArchived = await harness.call('delete', { sessionId: 'session-unknown' })
  assert.equal(notArchived.ok, false)
  assert.equal(notArchived.error.code, 'not-archived')

  const opened = createHarness({
    archived: [sessionId],
    stats: new Map([[sessionId, { header: { createdAt: 1 }, location: { path: logPath } }]]),
    sessions: new Map([[sessionId, {}]]),
  })
  const openResult = await opened.call('delete', { sessionId })
  assert.equal(openResult.ok, false)
  assert.equal(openResult.error.code, 'in-use')
  assert.deepEqual(opened.state.deleted, [], 'an open session is never deleted')

  const owned = createHarness({
    archived: [sessionId],
    stats: new Map([[sessionId, { header: { createdAt: 1 }, location: { path: logPath } }]]),
    deleteThrows: new Map([[sessionId, new SessionAlreadyOwnedError(sessionId)]]),
  })
  const ownedResult = await owned.call('delete', { sessionId })
  assert.equal(ownedResult.ok, false)
  assert.equal(ownedResult.error.code, 'in-use')

  const subagent = createHarness({
    archived: [sessionId],
    stats: new Map([[sessionId, { header: { createdAt: 1 }, location: { path: logPath } }]]),
    deleteThrows: new Map([[sessionId, new WorkspaceSessionDeleteOriginError(sessionId)]]),
  })
  assert.equal((await subagent.call('delete', { sessionId })).error.code, 'origin-refused')

  const unsupported = createHarness({
    archived: [sessionId],
    stats: new Map([[sessionId, { header: { createdAt: 1 }, location: { path: logPath } }]]),
    deleteThrows: new Map([[sessionId, new WorkspaceSessionDeleteUnsupportedError(sessionId)]]),
  })
  assert.equal((await unsupported.call('delete', { sessionId })).error.code, 'unsupported')
}

// ---- the real delete --------------------------------------------------------
{
  const result = await harness.call('delete', { sessionId })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.value.ghost, false)
  assert.deepEqual(result.value.deleted, [sessionId])
  assert.equal(result.value.removed.stored, true)
  assert.equal(result.value.removed.registry, true)
  assert.equal(result.value.removed.projection, true)
  assert.deepEqual(result.value.removed.leftovers.sort(), [shadowDir, crematorDir].sort())

  // The registry owns the stored history; the plugin owns the leftovers.
  assert.deepEqual(harness.state.deleted, [sessionId])
  await assert.rejects(readFile(join(projCacheDir, `${sessionId}.json`)))
  await assert.rejects(readFile(join(crematorDir, 'ledger.sqlite')))
  await assert.rejects(readFile(join(shadowDir, 'shadow.txt')))
  // Unrelated sessions stay untouched.
  assert.equal(await readFile(otherLog, 'utf8'), 'log')
}

// ---- idempotent re-run ------------------------------------------------------
{
  const again = await harness.call('delete', { sessionId })
  assert.equal(again.ok, false)
  assert.equal(again.error.code, 'not-archived')
}

// ---- a ghost archive entry is unarchived instead of failing -----------------
{
  const ghostId = 'session-ghost'
  const ghost = createHarness({ archived: [ghostId], stats: new Map() })
  const result = await ghost.call('delete', { sessionId: ghostId })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.value.ghost, true)
  assert.deepEqual(result.value.deleted, [])
  assert.equal(result.value.removed.stored, false)
  assert.deepEqual(ghost.state.unarchiveCalls, [ghostId])
  assert.deepEqual(ghost.state.archived, [])
}

// ---- a broken stat does not block deletion of a real session ----------------
{
  const id = 'session-broken-stat'
  const broken = createHarness({
    archived: [id],
    statThrows: true,
    stats: new Map([[id, { header: { createdAt: 1 }, location: { path: logPath } }]]),
  })
  const result = await broken.call('delete', { sessionId: id })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual(broken.state.deleted, [id])
}

// ---- age survey and bulk deletion ------------------------------------------
{
  const DAY = 24 * 60 * 60 * 1000
  const now = Date.now()
  const project2 = join(sessionsRoot, '--tmp-bulk--')
  const makeSession = async (id, ageDays) => {
    const dir = join(project2, id)
    await mkdir(dir, { recursive: true })
    const log = join(dir, 'session.v4.jsonl.zstd')
    await writeFile(log, 'log')
    if (ageDays !== null) {
      const stamp = new Date(now - ageDays * DAY)
      await utimes(log, stamp, stamp)
    }
    return { dir, log }
  }
  const fresh = await makeSession('session-fresh', 2)
  const old = await makeSession('session-old', 20)
  const ancient = await makeSession('session-ancient', 40)
  const ghost = 'session-ghost-age'

  const stats = new Map([
    ['session-fresh', { header: { createdAt: 1 }, location: { path: fresh.log } }],
    ['session-old', { header: { createdAt: 1 }, location: { path: old.log } }],
    ['session-ancient', { header: { createdAt: 1 }, location: { path: ancient.log } }],
  ])
  const bulk = createHarness({
    archived: ['session-fresh', 'session-old', 'session-ancient', ghost],
    stats,
  })

  const survey = await bulk.call('survey', {})
  assert.equal(survey.ok, true)
  const ages = new Map(survey.value.items.map((item) => [item.sessionId, item.lastActivity]))
  assert.equal(ages.get(ghost), null, 'a session without stored files reports no age')
  assert.ok(Math.abs(ages.get('session-old') - (now - 20 * DAY)) < 5000)
  assert.ok(Math.abs(ages.get('session-fresh') - (now - 2 * DAY)) < 5000)

  const result = await bulk.call('delete-older-than', { days: 15 })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual(result.value.deleted.sort(), ['session-ancient', 'session-old'])
  assert.deepEqual(result.value.skipped.map((entry) => entry.sessionId).sort(), ['session-fresh', ghost])
  assert.deepEqual(result.value.skipped.map((entry) => entry.reason).sort(), ['too-recent', 'unknown-age'])
  assert.deepEqual(result.value.failed, [])
  assert.deepEqual(bulk.state.deleted.sort(), ['session-ancient', 'session-old'])
  assert.deepEqual(bulk.state.archived, ['session-fresh', ghost], 'only the undeleted entries remain archived')
  assert.equal(await readFile(fresh.log, 'utf8'), 'log', 'a recent session is untouched')
}

await rm(home, { recursive: true, force: true })
console.log('host smoke: ok')
