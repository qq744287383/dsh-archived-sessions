/**
 * Host half of the archived-sessions bundle.
 *
 * DSH 0.4 can permanently delete a Session through
 * `ctx.workspaceRegistry.deleteSession()`, which stops the Session's work,
 * takes its write lock, removes the stored history of the root and its
 * subagent/side-conversation descendants, and drops every registry reference
 * (workspace accounts, archive set, pin set). This plugin exposes that
 * operation to the browser for *archived* Sessions only, plus the age survey
 * the page needs for its 7 / 15 / 30 day bulk buttons, and cleans the one
 * cache the deletion does not touch (the projection-cache record).
 */
import { rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'

/** Absolute Connection RPC channel owned by this plugin. */
const CHANNEL = '/archived-sessions'

/** Projection-cache storage domain and table holding one record per Session. */
const PROJECTION_DOMAIN = 'session_projcache'
const PROJECTION_TABLE = 'sessions'

/** Milliseconds in one day, for age thresholds. */
const DAY_MS = 24 * 60 * 60 * 1000

/** Services this bundle needs. */
export const inject = ['connection', 'workspaceRegistry', 'sessionPersistence', 'sessions']

/** Session ids this plugin is willing to touch: one path segment, no traversal. */
const SAFE_SESSION_ID = /^[A-Za-z0-9._-]+$/

/** Delete requests run one at a time so two clicks cannot interleave. */
let queue = Promise.resolve()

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
    return { directory: location.path.replace(/[/\\][^/\\]+$/, ''), logPath: location.path, header: snapshot.header }
  }
  return undefined
}

/**
 * Last activity of one Session, from durable facts only.
 *
 * The header records creation; the log file's mtime records the last write, so
 * the newer of the two is the honest "untouched since" instant. A Session whose
 * files are already gone reports no timestamp.
 * @param ctx - Host plugin context.
 * @param sessionId - Session id.
 * @returns the last-activity epoch milliseconds, or undefined when unknown.
 */
async function lastActivityOf(ctx, sessionId) {
  const found = await locateSessionDirectory(ctx, sessionId).catch(() => undefined)
  if (found === undefined) return undefined
  const created = typeof found.header?.createdAt === 'number' ? found.header.createdAt : 0
  const written = await stat(found.logPath).then((info) => info.mtimeMs, () => 0)
  const newest = Math.max(created, written)
  return newest > 0 ? newest : undefined
}

/**
 * Drop the projection-cache record, which still carries the project path, title
 * and stats of the deleted Session. `workspace/session-deleted` has no listener
 * in the cache, so nothing else removes it.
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
 * Directories other layers may keep for one Session and that survive the
 * registry's deletion: the cremator restore store and live-compact shadows.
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
 * Remove those best-effort leftovers.
 * @param sessionId - Session id.
 * @returns the directories that were removed.
 */
async function removeLeftovers(sessionId) {
  const removed = []
  for (const leftover of leftoverDirectories(sessionId)) {
    try {
      await rm(leftover, { recursive: true, force: true })
      removed.push(leftover)
    } catch {
      // Best effort: another plugin's restore store may be locked or absent.
    }
  }
  return removed
}

/**
 * Map a `deleteSession` refusal to a stable RPC failure.
 * @param error - the thrown error.
 * @param sessionId - Session id.
 * @returns the RPC failure result.
 */
function classifyDeleteError(error, sessionId) {
  const name = error instanceof Error ? error.name : ''
  const message = error instanceof Error ? error.message : String(error)
  switch (name) {
    case 'WorkspaceUnknownSessionError':
      return failure('unknown-session', 'This session no longer exists in this Host.', { sessionId })
    case 'WorkspaceSessionDeleteOriginError':
      return failure('origin-refused', 'This session is a subagent session; delete the session that created it instead.', { sessionId })
    case 'WorkspaceSessionDeleteUnsupportedError':
      return failure('unsupported', 'The active session storage backend does not support deletion.', { sessionId })
    case 'WorkspaceSessionReleaseTimeoutError':
      return failure('release-timeout', 'The session could not release its running work in time; try again shortly.', { sessionId })
    case 'SessionAlreadyOwnedError':
      return failure('in-use', 'Another DSH process is writing this session; close it there first.', { sessionId })
    case 'WorkspaceSessionDeleteFailedError':
      return failure('delete-failed', message, { sessionId })
    default:
      return failure('internal', message, { sessionId })
  }
}

/**
 * Permanently delete one archived Session through the registry.
 * @param ctx - Host plugin context.
 * @param sessionId - Session id.
 * @returns the RPC result payload.
 */
async function deleteOne(ctx, sessionId) {
  const registry = ctx.workspaceRegistry
  if (!registry.archivedSessionIds.includes(sessionId)) {
    return failure('not-archived', 'Only archived sessions can be deleted permanently.', { sessionId })
  }
  if (ctx.sessions.get(sessionId) !== undefined) {
    return failure('in-use', 'This session is open in the current Host; close it before deleting.', { sessionId })
  }

  let deleted
  try {
    deleted = await registry.deleteSession(sessionId)
  } catch (error) {
    if (error instanceof Error && error.name === 'WorkspaceUnknownSessionError') {
      // A ghost archive entry: nothing is stored, so drop the dangling id.
      await registry.unarchiveSession(sessionId)
      const projection = await purgeProjectionRecord(ctx, sessionId)
      return {
        ok: true,
        value: {
          sessionId,
          ghost: true,
          deleted: [],
          removed: { stored: false, registry: true, projection, leftovers: [] },
        },
      }
    }
    return classifyDeleteError(error, sessionId)
  }

  const projection = await purgeProjectionRecord(ctx, sessionId)
  const leftovers = await removeLeftovers(sessionId)
  return {
    ok: true,
    value: {
      sessionId,
      ghost: false,
      deleted: Array.isArray(deleted) ? [...deleted] : [sessionId],
      removed: {
        stored: true,
        registry: true,
        projection,
        leftovers,
      },
    },
  }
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
 * Describe one Session for the page: archived state, stored data, live use.
 * @param ctx - Host plugin context.
 * @param sessionId - Session id.
 * @returns the RPC result payload.
 */
async function inspectSession(ctx, sessionId) {
  const found = await locateSessionDirectory(ctx, sessionId).catch(() => undefined)
  return {
    ok: true,
    value: {
      sessionId,
      archived: ctx.workspaceRegistry.archivedSessionIds.includes(sessionId),
      open: ctx.sessions.get(sessionId) !== undefined,
      stored: found !== undefined,
      directory: found?.directory ?? null,
    },
  }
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
    const result = await deleteOne(ctx, sessionId)
    if (result.ok) deleted.push(sessionId)
    else failed.push({ sessionId, code: result.error.code, message: result.error.message })
  }
  return { ok: true, value: { days, cutoff, deleted, skipped, failed } }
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
    if (endpoint === 'delete') return await deleteOne(ctx, sessionId)
    return failure('unknown-endpoint', `Unknown endpoint: ${endpoint}`)
  }, endpoint)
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
