/**
 * Host-half smoke test for @local/archived-sessions.
 *
 * Runs the plugin's `apply` against a fake context and a scratch DSH home so the
 * purge sequence can be observed without touching the real profile.
 */
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const plugin = await import('../dsh-archived-sessions/index.js')

/** @returns the plugin's RPC handler captured from a fake context. */
function createHarness(options = {}) {
  const state = {
    archived: options.archived ?? [],
    workspaces: [],
    sessions: options.sessions ?? new Map(),
    stats: options.stats ?? new Map(),
    statThrows: options.statThrows ?? false,
    activity: options.activity ?? [],
    detachCalls: [],
    unarchiveCalls: [],
    handler: undefined,
  }
  state.workspaces = (options.workspaceSessions ?? []).map((ids) => makeWorkspace(ids, state.detachCalls))
  const ctx = {
    effect(fn) {
      const disposer = fn()
      return disposer
    },
    connection: {
      rpc: {
        handle(channel, handler) {
          state.channel = channel
          state.handler = handler
          return async () => {}
        },
      },
    },
    workspaceRegistry: {
      archivedSessionIds: state.archived,
      list: () => state.workspaces,
      unarchiveSession: async (id) => {
        state.unarchiveCalls.push(id)
        // The real registry removes the id from the archive set it reports.
        const at = state.archived.indexOf(id)
        if (at !== -1) state.archived.splice(at, 1)
      },
    },
    sessionPersistence: {
      stat: async (id) => {
        if (state.statThrows) throw new Error('store unavailable')
        return state.stats.get(id)
      },
    },
    sessions: {
      get: (id) => state.sessions.get(id),
    },
    get: (name) => (name === 'storageDomain' ? undefined : undefined),
    waterfall: async (_name, _payload, fallback) => (state.activity.length === 0 ? fallback() : state.activity),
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
await writeFile(join(sessionDir, 'session.lock'), '')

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
const otherDir = join(project, otherId)
await mkdir(otherDir, { recursive: true })
await writeFile(join(otherDir, 'session.v4.jsonl.zstd'), 'log')

/**
 * The Workspace entity the registry would hand back; `sessionIds` is a live
 * getter so detach is observable.
 */
function makeWorkspace(ids, detachSink) {
  const record = { sessionIds: [...ids] }
  return {
    get sessionIds() { return record.sessionIds },
    detachSession: async (id) => {
      record.sessionIds = record.sessionIds.filter((entry) => entry !== id)
      detachSink.push(id)
    },
  }
}

const harness = createHarness({
  archived: [sessionId, otherId],
  workspaceSessions: [[sessionId, otherId]],
  stats: new Map([[sessionId, { location: { kind: 'file', path: join(sessionDir, 'session.v4.jsonl.zstd') } }]]),
})

// ---- endpoint surface -------------------------------------------------------
{
  const unknown = await harness.call('nope', { sessionId })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'unknown-endpoint')
  assert.equal(harness.state.channel, '/archived-sessions')
}

// ---- authorization ----------------------------------------------------------
{
  const refused = await harness.call('delete', { sessionId }, guest)
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'forbidden')
}

// ---- payload validation -----------------------------------------------------
{
  for (const payload of [{}, { sessionId: '' }, { sessionId: '../etc' }, { sessionId: 'a/b' }, { sessionId: 7 }]) {
    const result = await harness.call('delete', payload)
    assert.equal(result.ok, false, `payload ${JSON.stringify(payload)} must be refused`)
    assert.equal(result.error.code, 'invalid-payload')
  }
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
    workspaceSessions: [[sessionId]],
    stats: new Map([[sessionId, { location: { path: join(sessionDir, 'session.v4.jsonl.zstd') } }]]),
    sessions: new Map([[sessionId, {}]]),
  })
  const openResult = await opened.call('delete', { sessionId })
  assert.equal(openResult.ok, false)
  assert.equal(openResult.error.code, 'in-use')

  const busy = createHarness({
    archived: [sessionId],
    workspaceSessions: [[sessionId]],
    stats: new Map([[sessionId, { location: { path: join(sessionDir, 'session.v4.jsonl.zstd') } }]]),
    activity: ['turn'],
  })
  const busyResult = await busy.call('delete', { sessionId })
  assert.equal(busyResult.ok, false)
  assert.equal(busyResult.error.code, 'in-use')
  assert.deepEqual(busyResult.error.details.activity, ['turn'])
  // A refused delete leaves every artifact in place.
  assert.equal(await readFile(join(sessionDir, 'session.v4.jsonl.zstd'), 'utf8'), 'log')
}

// ---- directory ownership guard ---------------------------------------------
{
  const lying = createHarness({
    archived: [sessionId],
    workspaceSessions: [[sessionId]],
    stats: new Map([[sessionId, { location: { path: join(otherDir, 'session.v4.jsonl.zstd') } }]]),
  })
  const result = await lying.call('delete', { sessionId })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'refused')
  assert.equal(await readFile(join(otherDir, 'session.v4.jsonl.zstd'), 'utf8'), 'log')
}

// ---- no stored files, and an unreadable store, both still clean up ----------
{
  const ghostId = 'session-ghost'
  const ghost = createHarness({
    archived: [ghostId],
    workspaceSessions: [[ghostId]],
    stats: new Map(),
  })
  const ghostResult = await ghost.call('delete', { sessionId: ghostId })
  assert.equal(ghostResult.ok, true, JSON.stringify(ghostResult))
  assert.equal(ghostResult.value.removed.stored, false)
  assert.equal(ghostResult.value.removed.archiveEntry, true)
  assert.equal(ghostResult.value.removed.workspaceSlots, 1)

  const brokenId = 'session-broken'
  const broken = createHarness({
    archived: [brokenId],
    workspaceSessions: [[brokenId]],
    statThrows: true,
  })
  const brokenResult = await broken.call('delete', { sessionId: brokenId })
  assert.equal(brokenResult.ok, true, JSON.stringify(brokenResult))
  assert.equal(brokenResult.value.removed.stored, false)
  assert.equal(brokenResult.value.removed.directoryChecked, false)
  assert.equal(brokenResult.value.removed.archiveEntry, true)
}

// ---- the real purge ---------------------------------------------------------
{
  const result = await harness.call('delete', { sessionId })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.value.directory, sessionDir)
  assert.equal(result.value.removed.stored, true)
  assert.equal(result.value.removed.archiveEntry, true)
  assert.equal(result.value.removed.workspaceSlots, 1)
  assert.equal(result.value.removed.projection, true)
  assert.deepEqual(result.value.removed.leftovers.sort(), [shadowDir, crematorDir].sort())

  await assert.rejects(readFile(join(sessionDir, 'session.v4.jsonl.zstd')))
  await assert.rejects(readFile(join(projCacheDir, `${sessionId}.json`)))
  await assert.rejects(readFile(join(crematorDir, 'ledger.sqlite')))
  await assert.rejects(readFile(join(shadowDir, 'shadow.txt')))
  assert.deepEqual(harness.state.unarchiveCalls, [sessionId])
  assert.deepEqual(harness.state.detachCalls, [sessionId])
  // Unrelated sessions stay untouched.
  assert.equal(await readFile(join(otherDir, 'session.v4.jsonl.zstd'), 'utf8'), 'log')
}

// ---- idempotent re-run ------------------------------------------------------
{
  const again = await harness.call('delete', { sessionId })
  assert.equal(again.ok, false)
  assert.equal(again.error.code, 'not-archived')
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

  const bulk = createHarness({
    archived: ['session-fresh', 'session-old', 'session-ancient', ghost],
    workspaceSessions: [['session-fresh', 'session-old', 'session-ancient', ghost]],
    stats: new Map([
      ['session-fresh', { location: { path: fresh.log } }],
      ['session-old', { location: { path: old.log } }],
      ['session-ancient', { location: { path: ancient.log } }],
    ]),
  })

  const survey = await bulk.call('survey', {})
  assert.equal(survey.ok, true)
  const ages = new Map(survey.value.items.map((item) => [item.sessionId, item.lastActivity]))
  assert.equal(ages.get(ghost), null, 'a session without stored files reports no age')
  assert.ok(Math.abs(ages.get('session-old') - (now - 20 * DAY)) < 5000)
  assert.ok(Math.abs(ages.get('session-fresh') - (now - 2 * DAY)) < 5000)

  const refusedDays = await bulk.call('delete-older-than', { days: 0 })
  assert.equal(refusedDays.ok, false)
  assert.equal(refusedDays.error.code, 'invalid-payload')
  const refusedString = await bulk.call('delete-older-than', { days: '15' })
  assert.equal(refusedString.error.code, 'invalid-payload')

  const result = await bulk.call('delete-older-than', { days: 15 })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual(result.value.deleted.sort(), ['session-ancient', 'session-old'])
  const skippedIds = result.value.skipped.map((entry) => entry.sessionId).sort()
  assert.deepEqual(skippedIds, ['session-fresh', ghost])
  assert.deepEqual(
    result.value.skipped.map((entry) => entry.reason).sort(),
    ['too-recent', 'unknown-age'],
  )
  assert.deepEqual(result.value.failed, [])

  await assert.rejects(readFile(old.log), 'an old session log is removed')
  await assert.rejects(readFile(ancient.log), 'the oldest session log is removed')
  assert.equal(await readFile(fresh.log, 'utf8'), 'log', 'a recent session is untouched')
  assert.equal((await readFile(join(sessionsRoot, '--tmp-project--', otherId, 'session.v4.jsonl.zstd'), 'utf8')), 'log')
}

// ---- authorization covers the new endpoints -------------------------------
{
  const open = createHarness({ archived: [], workspaceSessions: [] })
  assert.equal((await open.call('survey', {}, guest)).error.code, 'forbidden')
  assert.equal((await open.call('delete-older-than', { days: 7 }, guest)).error.code, 'forbidden')
}

await rm(home, { recursive: true, force: true })
console.log('host smoke: ok')
