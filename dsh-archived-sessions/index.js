/**
 * Host half of the archived-sessions bundle.
 *
 * DeepSeek Harness can archive a Session but has no API that deletes one, so
 * this plugin adds the missing operation: a Client-callable RPC channel that
 * removes an *archived* Session's stored data and every registry row that
 * points at it. The Client half renders the "Archived sessions" settings page
 * and calls the `delete` endpoint after the user confirms.
 *
 * Deletion order is deliberate: stored files first, registry rows afterwards.
 * A crash then leaves at worst an orphan directory (a state that already
 * occurs naturally) instead of a session that still looks restorable in the
 * sidebar.
 */
import { rm, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { homedir } from 'node:os'

/** Absolute Connection RPC channel owned by this plugin. */
const CHANNEL = '/archived-sessions'

/** Projection-cache storage domain and table holding one record per Session. */
const PROJECTION_DOMAIN = 'session_projcache'
const PROJECTION_TABLE = 'sessions'

/** Services this bundle needs. */
export const inject = ['connection', 'workspaceRegistry', 'sessionPersistence', 'sessions']

/** Session ids this plugin is willing to touch: one path segment, no traversal. */
const SAFE_SESSION_ID = /^[A-Za-z0-9._-]+$/

/** Delete requests run one at a time so two clicks cannot interleave. */
let queue = Promise.resolve()

/**
 * Encode a Session id as one filesystem segment, mirroring the JSONL backend.
 * Only needed to recognise the directory name; ids are usually plain slugs.
 * @param raw - Session id.
 * @returns the encoded segment.
 */
function encodeSegment(raw) {
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index)
    const character = String.fromCharCode(code)
    if (character !== '~' && /^[A-Za-z0-9._-]$/.test(character)) out += character
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/**
 * Resolve the DSH home the way the runtime does, without importing internals.
 * @returns the DSH home directory.
 */
function dshHome() {
  const configured = process.env.DSH_HOME?.trim()
  return configured === undefined || configured === '' ? join(homedir(), '.dsh') : configured
}

/**
 * Build one failed RPC result.
 * @param code - stable machine-readable failure code.
 * @param message - human-readable explanation shown in the page.
 * @param details - extra structured facts.
 * @returns the RPC failure result.
 */
function failure(code, message, details = {}) {
  return { ok: false, error: { code, message, details } }
}

/**
 * Reject anything that is not a plain, non-traversing Session id.
 * @param value - untrusted payload field.
 * @returns the Session id.
 */
function readSessionId(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256 || !SAFE_SESSION_ID.test(value)) {
    throw new TypeError('payload.sessionId must be a single path-safe Session id')
  }
  return value
}

/**
 * Read the Session directory recorded by the active persistence backend.
 * @param ctx - Host plugin context.
 * @param sessionId - Session id.
 * @returns the owning directory, or undefined when the backend has no record.
 */
async function locateSessionDirectory(ctx, sessionId) {
  const snapshot = await ctx.sessionPersistence.stat(sessionId)
  const location = snapshot?.location
  if (location !== undefined && typeof location.path === 'string' && location.path.length > 0) {
    return dirname(location.path)
  }
  return undefined
}

/**
 * Confirm the directory really is this Session's own directory before deleting.
 * @param directory - directory reported by the persistence backend.
 * @param sessionId - Session id that must own it.
 */
function assertOwnedDirectory(directory, sessionId) {
  const name = basename(directory)
  if (name !== encodeSegment(sessionId) && name !== sessionId) {
    throw new Error(`refusing to delete ${directory}: directory name does not own ${sessionId}`)
  }
}

/**
 * Collect pending work on one Session, the same waterfall archiving consults.
 * @param ctx - Host plugin context.
 * @param sessionId - Session id.
 * @returns the non-empty activity kinds.
 */
async function collectActivity(ctx, sessionId) {
  try {
    const activity = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
    return Array.isArray(activity) ? activity : []
  } catch {
    return []
  }
}

/**
 * Delete one archived Session's stored data and the registry rows naming it.
 * @param ctx - Host plugin context.
 * @param sessionId - Session id.
 * @returns the RPC result payload.
 */
async function purgeSession(ctx, sessionId) {
  const registry = ctx.workspaceRegistry
  if (!registry.archivedSessionIds.includes(sessionId)) {
    return failure('not-archived', 'Only archived sessions can be deleted permanently.', { sessionId })
  }
  if (ctx.sessions.get(sessionId) !== undefined) {
    return failure('in-use', 'This session is open in the current Host; close it before deleting.', { sessionId })
  }
  const activity = await collectActivity(ctx, sessionId)
  if (activity.length > 0) {
    return failure('in-use', `This session still has pending work (${activity.join(', ')}).`, { sessionId, activity })
  }

  let directory
  let located = false
  try {
    directory = await locateSessionDirectory(ctx, sessionId)
    located = true
  } catch {
    // An unreadable or half-deleted store must not block the registry cleanup
    // below; only a directory this Session does not own is a hard refusal.
    directory = undefined
  }
  if (located && directory !== undefined) {
    try {
      assertOwnedDirectory(directory, sessionId)
    } catch (error) {
      return failure('refused', error instanceof Error ? error.message : String(error), { sessionId })
    }
  }

  const removed = { stored: false, directoryChecked: located, archiveEntry: false, workspaceSlots: 0, projection: false, leftovers: [] }

  if (directory !== undefined) {
    await rm(directory, { recursive: true, force: true })
    removed.stored = true
  }

  // `unarchiveSession` tolerates a session whose files are already gone.
  await registry.unarchiveSession(sessionId)
  removed.archiveEntry = true

  for (const workspace of registry.list()) {
    if (workspace.sessionIds.includes(sessionId)) {
      await workspace.detachSession(sessionId)
      removed.workspaceSlots += 1
    }
  }

  removed.projection = await purgeProjectionRecord(ctx, sessionId)

  for (const leftover of leftoverDirectories(sessionId)) {
    try {
      await rm(leftover, { recursive: true, force: true })
      removed.leftovers.push(leftover)
    } catch {
      // Best effort: another plugin's restore store may be locked or absent.
    }
  }

  return {
    ok: true,
    value: { sessionId, directory: directory ?? null, removed },
  }
}

/**
 * Drop the projection-cache record, which still carries the project path, title
 * and stats of the deleted Session.
 * @param ctx - Host plugin context.
 * @param sessionId - Session id.
 * @returns whether a record existed.
 */
async function purgeProjectionRecord(ctx, sessionId) {
  const facility = typeof ctx.get === 'function' ? ctx.get('storageDomain') : undefined
  const domain = facility?.get?.(PROJECTION_DOMAIN)
  if (domain !== undefined) {
    try {
      return (await domain.table(PROJECTION_TABLE).delete(sessionId)) === true
    } catch {
      // Fall through to the on-disk copy below.
    }
  }
  const file = join(dshHome(), 'storages', PROJECTION_DOMAIN, PROJECTION_TABLE, `${sessionId}.json`)
  try {
    await rm(file)
    return true
  } catch {
    // Missing record, or a store directory this process cannot write.
    return false
  }
}

/**
 * Directories other layers may keep for one Session and that survive a purge of
 * the canonical log: the cremator restore store and live-compact shadows.
 * @param sessionId - Session id.
 * @returns candidate directories outside the canonical session store.
 */
function leftoverDirectories(sessionId) {
  const home = dshHome()
  return [
    join(home, 'storages', 'cremator', 'sessions', sessionId),
    join(home, 'compaction-spine', 'shadow', sessionId),
  ]
}

/**
 * Describe one Session for the page: archived state, stored data, live use.
 * @param ctx - Host plugin context.
 * @param sessionId - Session id.
 * @returns the RPC result payload.
 */
async function inspectSession(ctx, sessionId) {
  const directory = await locateSessionDirectory(ctx, sessionId).catch(() => undefined)
  return {
    ok: true,
    value: {
      sessionId,
      archived: ctx.workspaceRegistry.archivedSessionIds.includes(sessionId),
      open: ctx.sessions.get(sessionId) !== undefined,
      stored: directory !== undefined,
      directory: directory ?? null,
    },
  }
}

/** Milliseconds in one day, for age thresholds. */
const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Last activity of one archived Session, from durable facts only.
 *
 * The header records creation; the log file's mtime records the last write, so
 * the newer of the two is the honest "untouched since" instant. A Session whose
 * files are already gone reports no timestamp.
 * @param ctx - Host plugin context.
 * @param sessionId - Session id.
 * @returns the last-activity epoch milliseconds, or undefined when unknown.
 */
async function lastActivityOf(ctx, sessionId) {
  const snapshot = await ctx.sessionPersistence.stat(sessionId).catch(() => undefined)
  if (snapshot === undefined) return undefined
  const created = typeof snapshot.header?.createdAt === 'number' ? snapshot.header.createdAt : 0
  const path = snapshot.location?.path
  const written = typeof path === 'string'
    ? await stat(path).then((info) => info.mtimeMs, () => 0)
    : 0
  const newest = Math.max(created, written)
  return newest > 0 ? newest : undefined
}

/**
 * Report every archived Session with its last-activity instant, so the page can
 * count how many fall past a threshold without guessing from list metadata.
 * @param ctx - Host plugin context.
 * @returns the RPC result payload.
 */
async function surveyArchived(ctx) {
  const items = []
  for (const sessionId of ctx.workspaceRegistry.archivedSessionIds) {
    const lastActivity = await lastActivityOf(ctx, sessionId)
    items.push({
      sessionId,
      lastActivity: lastActivity ?? null,
      open: ctx.sessions.get(sessionId) !== undefined,
    })
  }
  return { ok: true, value: { now: Date.now(), items } }
}

/**
 * Delete every archived Session untouched for at least `days` days.
 * @param ctx - Host plugin context.
 * @param days - age threshold in days.
 * @returns the RPC result payload with per-Session outcomes.
 */
async function purgeOlderThan(ctx, days) {
  const cutoff = Date.now() - days * DAY_MS
  const deleted = []
  const skipped = []
  const failed = []
  for (const sessionId of [...ctx.workspaceRegistry.archivedSessionIds]) {
    const lastActivity = await lastActivityOf(ctx, sessionId).catch(() => undefined)
    if (lastActivity === undefined) {
      skipped.push({ sessionId, reason: 'unknown-age' })
      continue
    }
    if (lastActivity > cutoff) {
      skipped.push({ sessionId, reason: 'too-recent' })
      continue
    }
    const result = await purgeSession(ctx, sessionId)
    if (result.ok) deleted.push(sessionId)
    else failed.push({ sessionId, code: result.error.code, message: result.error.message })
  }
  return { ok: true, value: { days, cutoff, deleted, skipped, failed } }
}

/**
 * Dispatch one endpoint of this plugin's channel.
 * @param ctx - Host plugin context.
 * @param endpoint - channel-relative endpoint name.
 * @param payload - untrusted request payload.
 * @param peer - admitted peer.
 * @returns the RPC result.
 */
async function dispatch(ctx, endpoint, payload, peer) {
  if (peer?.principal?.kind !== 'owner') return failure('forbidden', 'Only the local owner may manage archived sessions.')
  if (endpoint === 'survey') {
    return await guard(async () => surveyArchived(ctx), endpoint)
  }
  if (endpoint === 'delete-older-than') {
    const days = payload?.days
    if (typeof days !== 'number' || !Number.isFinite(days) || days < 1 || days > 3650) {
      return failure('invalid-payload', 'payload.days must be a number of days between 1 and 3650.')
    }
    return await guard(async () => purgeOlderThan(ctx, Math.floor(days)), endpoint)
  }
  let sessionId
  try {
    sessionId = readSessionId(payload?.sessionId)
  } catch (error) {
    return failure('invalid-payload', error instanceof Error ? error.message : String(error))
  }
  return await guard(async () => {
    if (endpoint === 'inspect') return await inspectSession(ctx, sessionId)
    if (endpoint === 'delete') return await purgeSession(ctx, sessionId)
    return failure('unknown-endpoint', `Unknown endpoint: ${endpoint}`)
  }, endpoint)
}

/**
 * Run one endpoint body, turning an unexpected throw into a failed result.
 * @param body - endpoint implementation.
 * @param endpoint - endpoint name reported with the failure.
 * @returns the RPC result.
 */
async function guard(body, endpoint) {
  try {
    return await body()
  } catch (error) {
    return failure('internal', error instanceof Error ? error.message : String(error), { endpoint })
  }
}

/**
 * Register the Host half.
 * @param ctx - Host plugin context.
 */
export function apply(ctx) {
  ctx.effect(() => ctx.connection.rpc.handle(CHANNEL, async (endpoint, payload, _signal, peer) => {
    // Serialize deletion so concurrent clicks cannot double-delete.
    const run = queue.then(() => dispatch(ctx, endpoint, payload, peer), () => dispatch(ctx, endpoint, payload, peer))
    queue = run.then(() => undefined, () => undefined)
    return await run
  }))
}
