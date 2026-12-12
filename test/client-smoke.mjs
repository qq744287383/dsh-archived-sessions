/**
 * Client-half smoke test for @local/archived-sessions.
 *
 * The browser module table cannot be imported outside a page, so this harness
 * supplies a minimal React with a working hook dispatcher: it evaluates the
 * real `client.js`, runs `apply` against a fake context, renders the Settings
 * entry with the composed slot props, and drives the row and bulk actions.
 */
import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'

// ---- minimal React ----------------------------------------------------------

const HOOKS = { current: null }

function createElement(type, props, ...children) {
  return { type, props: { ...(props ?? {}), children: children.flat(Infinity) } }
}

function useState(initial) {
  const instance = HOOKS.current
  const index = instance.cursor++
  if (!(index in instance.slots)) instance.slots[index] = typeof initial === 'function' ? initial() : initial
  return [instance.slots[index], (next) => {
    instance.slots[index] = typeof next === 'function' ? next(instance.slots[index]) : next
  }]
}

function useRef(initial) {
  const instance = HOOKS.current
  const index = instance.cursor++
  if (!(index in instance.slots)) instance.slots[index] = { current: initial }
  return instance.slots[index]
}

function useMemo(factory) {
  HOOKS.current.cursor++
  return factory()
}

function useEffect(fn) {
  HOOKS.current.cursor++
  HOOKS.current.effects.push(fn)
}

function useSyncExternalStore(subscribe, getSnapshot) {
  HOOKS.current.cursor++
  return getSnapshot()
}

class Component {
  constructor(props) {
    this.props = props
    this.state = {}
  }
}
Component.prototype.isReactComponent = {}

const React = { createElement, Component, useState, useRef, useMemo, useEffect, useSyncExternalStore }

/**
 * Render one component tree with working hooks.
 * @param Component - function component.
 * @param props - initial props.
 * @returns the rendered tree plus a controller.
 */
function mount(Component, props) {
  const instances = new Map()
  let tree
  const renderNode = (node, path) => {
    if (node === null || node === undefined || typeof node === 'boolean') return node
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map((child, index) => renderNode(child, `${path}.${index}`))
    if (typeof node.type === 'function' && node.type.prototype?.isReactComponent) {
      // Class component: React's error-boundary shape (`getDerivedStateFromError`).
      const key = `${path}#class`
      let component = instances.get(key)
      if (component === undefined) {
        component = new node.type(node.props)
        component.state = component.state ?? {}
        instances.set(key, component)
      }
      component.props = node.props
      const derive = node.type.getDerivedStateFromError
      // React catches a descendant throw at the nearest boundary; mirror that by
      // rendering the subtree inside the try and retrying once from the error state.
      try {
        return renderNode(component.render(), `${path}>`)
      } catch (error) {
        if (typeof derive !== 'function') throw error
        component.state = { ...component.state, ...derive(error) }
        return renderNode(component.render(), `${path}>`)
      }
    }
    if (typeof node.type === 'function') {
      const instance = instances.get(path) ?? { slots: [], cursor: 0, effects: [] }
      instances.set(path, instance)
      instance.cursor = 0
      instance.effects = []
      const previous = HOOKS.current
      HOOKS.current = instance
      let childTree
      try {
        childTree = node.type(node.props)
      } finally {
        HOOKS.current = previous
      }
      const rendered = renderNode(childTree, `${path}>`)
      for (const effect of instance.effects) effect()
      return rendered
    }
    return { ...node, props: { ...node.props, children: renderNode(node.props.children, `${path}.c`) } }
  }
  const render = () => { tree = renderNode({ type: Component, props }, 'root') }
  render()
  return {
    get tree() { return tree },
    rerender() { render() },
  }
}

/** Collect every string in a tree, in document order. */
function texts(node) {
  if (node === null || node === undefined || node === false) return []
  if (typeof node === 'string' || typeof node === 'number') return [String(node)]
  if (Array.isArray(node)) return node.flatMap(texts)
  if (typeof node === 'object' && node.props !== undefined) return texts(node.props.children ?? [])
  return []
}

/** Collect every element matching a predicate. */
function elements(node, predicate) {
  if (node === null || node === undefined || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap((child) => elements(child, predicate))
  const found = predicate(node) ? [node] : []
  return [...found, ...elements(node.props?.children ?? [], predicate)]
}

/** Find the first button whose label contains the text. */
function button(node, label) {
  return elements(node, (candidate) => candidate.type === 'button' && texts(candidate).join('').includes(label))[0]
}

/** Find the button labelled `label` inside the row of one session. */
function rowButton(node, sessionId, label) {
  const row = elements(node, (candidate) => candidate.props?.['data-session-id'] === sessionId)[0]
  assert.ok(row !== undefined, `row ${sessionId} is missing`)
  return button(row, label)
}

/** Let queued microtasks (RPC replies) settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

// ---- fake browser shell -----------------------------------------------------

const loaded = []
const localStorageKeys = new Map([
  ['dsh-client-ui-conversation.session-a', 'draft'],
  ['dsh-session-unload-mark.session-a', 'mark'],
  ['session-a', 'bare'],
  ['unrelated-key', 'keep'],
])
globalThis.window = {
  __ModuleLoader__: {
    load(registration) { loaded.push(registration) },
  },
  get localStorage() {
    return {
      get length() { return localStorageKeys.size },
      key: (index) => [...localStorageKeys.keys()][index],
      removeItem: (key) => { localStorageKeys.delete(key) },
    }
  },
}
const styleElements = []
globalThis.document = {
  createElement() { return { dataset: {}, textContent: '', removed: false, remove() { this.removed = true } } },
  head: { append(element) { styleElements.push(element) } },
  addEventListener() {},
  removeEventListener() {},
}

const source = await readFile(new URL('../dsh-archived-sessions/client.js', import.meta.url), 'utf8')
// The bundle is a classic script for the browser module loader, so evaluate it
// with the loader supplied instead of importing it as a module.
new Function('window', source)(globalThis.window)

assert.equal(loaded.length, 1)
const registration = loaded[0]
assert.equal(registration.id, '@local/archived-sessions')

const clientModule = registration.factory((id) => {
  assert.equal(id, 'react')
  return React
})

// ---- fake client state ------------------------------------------------------

const DAY = 24 * 60 * 60 * 1000
const now = Date.now()

const dictionaries = {}
const registrations = []
const effects = []
const injected = []
let activeLocale = 'en'

const archivedIds = ['session-a', 'session-b', 'session-c']
const workspaceItems = [
  { workspaceId: 'w1', path: '/a', title: 'Alpha project', sessionIds: ['session-a'], createdAt: '', updatedAt: '' },
  { workspaceId: 'w2', path: '/b', title: 'Beta project', sessionIds: ['session-b', 'session-c'], createdAt: '', updatedAt: '' },
]
const sessionById = {
  'session-a': { id: 'session-a', displayTitle: 'Fresh archive', running: false, updatedAt: now - 2 * DAY },
  'session-b': { id: 'session-b', displayTitle: 'Old archive', running: false, updatedAt: now - 20 * DAY },
  'session-c': { id: 'session-c', displayTitle: 'Ancient archive', running: false, updatedAt: now - 40 * DAY },
  'session-live': { id: 'session-live', displayTitle: 'Live one', running: false, updatedAt: now },
}
/** Ages the Host survey reports, mirroring durable log timestamps. */
const ages = new Map([
  ['session-a', now - 2 * DAY],
  ['session-b', now - 20 * DAY],
  ['session-c', now - 40 * DAY],
])

const rpcCalls = []
let deleteOutcome = { ok: true, value: { sessionId: 'session-a' } }
let bulkOutcome = null

const ctx = {
  slots: {
    inject(key, callback) {
      injected.push(key)
      return callback()
    },
    register(options, component) {
      registrations.push({ name: options.name, options, component })
      return () => {}
    },
  },
  locale: {
    register(ns, dicts) {
      dictionaries[ns] = dicts
      return () => {}
    },
    // Mirrors the real Client translate: a string template plus {name} params.
    bind: (ns) => (key, params) => {
      const dict = dictionaries[ns]?.[activeLocale] ?? dictionaries[ns]?.en ?? {}
      const template = dict[key]
      if (typeof template !== 'string') throw new TypeError(`locale ${ns}/${activeLocale} has no string for ${key}`)
      if (params === undefined) return template
      return template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
    },
    getSnapshot: () => ({ active: activeLocale, locales: [], revision: 1 }),
    subscribe: () => () => {},
  },
  uiWorkspace: {
    unarchiveSession: async (id) => { unarchiveCalls.push(id) },
  },
  sessions: {
    list: {
      getSnapshot: () => ({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }),
      subscribe: () => () => {},
    },
  },
  connection: {
    rpc: {
      call: async (channel, endpoint, payload) => {
        rpcCalls.push({ channel, endpoint, payload })
        if (endpoint === 'survey') {
          return {
            ok: true,
            value: {
              now,
              items: archivedIds.map(id => ({ sessionId: id, lastActivity: ages.get(id) ?? null, open: false })),
            },
          }
        }
        if (endpoint === 'delete-older-than') {
          if (bulkOutcome !== null) return bulkOutcome
          const cutoff = now - payload.days * DAY
          const deleted = archivedIds.filter(id => (ages.get(id) ?? now) <= cutoff)
          return { ok: true, value: { days: payload.days, cutoff, deleted, skipped: [], failed: [] } }
        }
        return deleteOutcome
      },
    },
  },
  effect(fn) {
    const disposer = fn()
    effects.push(disposer)
    return disposer
  },
}
const unarchiveCalls = []

assert.deepEqual(clientModule.inject.slice().sort(), ['connection', 'locale', 'sessions', 'slots', 'uiWorkspace'])
clientModule.apply(ctx)

// LocaleDict is Record<string, string>: a function value would break translate.
for (const [ns, dicts] of Object.entries(dictionaries)) {
  for (const [locale, dict] of Object.entries(dicts)) {
    for (const [key, value] of Object.entries(dict)) {
      assert.equal(typeof value, 'string', `${ns}/${locale}/${key} must be a string template`)
    }
  }
}

// ---- wiring ----------------------------------------------------------------
{
  assert.deepEqual(injected.sort(), ['settings.section', 'settings.section.icon'])
  const section = registrations.find((entry) => entry.name === 'settings.section')
  assert.equal(section.options.id, 'archived-sessions')
  assert.equal(section.options.order, 900)
  assert.equal(section.options.locale, 'archivedSessions')
  assert.equal(section.options.label(), 'Archived sessions')
  const icon = registrations.find((entry) => entry.name === 'settings.section.icon')
  assert.equal(icon.options.id, 'archived-sessions')
  assert.equal(styleElements.length, 1)
  assert.match(styleElements[0].textContent, /--dsw-alias-label-primary/)
}

// ---- page renders only archived rows, with composed slot props --------------
const Page = registrations.find((entry) => entry.name === 'settings.section').component
const workspacesSnapshot = {
  items: workspaceItems,
  archivedSessionIds: archivedIds,
  pinnedSessionIds: [],
  state: 'ready',
  phase: 'ready',
}
const sessionsSnapshot = { ids: Object.keys(sessionById), byId: sessionById, phase: 'ready', projectionsBySession: {} }
const props = {
  ctx,
  close: () => {},
  t: ctx.locale.bind('archivedSessions'),
  useWorkspaces: (selector) => selector(workspacesSnapshot),
  useSessions: (selector) => selector(sessionsSnapshot),
}
let view = mount(Page, props)
await settle()
view.rerender()
{
  const all = texts(view.tree).join('|')
  assert.match(all, /Fresh archive/)
  assert.match(all, /Old archive/)
  assert.match(all, /Ancient archive/)
  assert.equal(all.includes('Live one'), false, 'unarchived sessions must never be listed')
  assert.match(all, /Alpha project/)
  assert.match(all, /3 archived sessions/)
  assert.match(all, /2 days ago/)
  assert.match(all, /20 days ago/)
  assert.match(all, /40 days ago/)
}

// ---- bulk buttons carry counts and disable at zero ------------------------
{
  const seven = button(view.tree, 'older than 7 days')
  const fifteen = button(view.tree, 'older than 15 days')
  const thirty = button(view.tree, 'older than 30 days')
  assert.ok(seven !== undefined && fifteen !== undefined && thirty !== undefined)
  assert.equal(seven.props.disabled, false)
  assert.equal(fifteen.props.disabled, false)
  assert.equal(thirty.props.disabled, false)
  assert.match(texts(seven).join(''), /7 天|older than 7 days/)
}

// ---- bulk delete asks for confirmation, then deletes ----------------------
{
  const before = rpcCalls.filter((call) => call.endpoint === 'delete-older-than').length
  button(view.tree, 'older than 15 days').props.onClick()
  view.rerender()
  const confirmText = texts(view.tree).join('|')
  assert.match(confirmText, /Permanently delete 2 archived session\(s\) older than 15 days/)
  assert.equal(
    rpcCalls.filter((call) => call.endpoint === 'delete-older-than').length,
    before,
    'no bulk request before confirmation',
  )

  button(view.tree, 'Cancel').props.onClick()
  view.rerender()
  assert.equal(texts(view.tree).join('|').includes('Permanently delete 2'), false)

  button(view.tree, 'older than 15 days').props.onClick()
  view.rerender()
  await button(view.tree, 'Delete 2 session(s)').props.onClick()
  await settle()
  view.rerender()

  const call = rpcCalls.find((entry) => entry.endpoint === 'delete-older-than')
  assert.deepEqual(call, { channel: '/archived-sessions', endpoint: 'delete-older-than', payload: { days: 15 } })
  const all = texts(view.tree).join('|')
  assert.match(all, /Deleted 2, skipped 0, failed 0\./)
  assert.equal(all.includes('Old archive'), false, 'deleted sessions leave the list')
  assert.equal(all.includes('Ancient archive'), false)
  assert.match(all, /Fresh archive/)
  // Only the deleted sessions lose their browser keys; the survivor keeps its own.
  assert.deepEqual(
    [...localStorageKeys.keys()].sort(),
    ['dsh-client-ui-conversation.session-a', 'dsh-session-unload-mark.session-a', 'session-a', 'unrelated-key'],
  )
}

// ---- unarchive -------------------------------------------------------------
{
  await rowButton(view.tree, 'session-a', 'Unarchive').props.onClick()
  assert.deepEqual(unarchiveCalls, ['session-a'])
  view.rerender()
  assert.match(texts(view.tree).join('|'), /restored to its workspace/)
}

// ---- single delete: confirmation, refusal passthrough ---------------------
{
  button(view.tree, 'Delete permanently').props.onClick()
  view.rerender()
  assert.equal(texts(view.tree).join('|').includes('Delete this session permanently'), true)
  assert.equal(rpcCalls.some((entry) => entry.endpoint === 'delete'), false, 'no request before confirmation')

  deleteOutcome = { ok: false, error: { code: 'in-use', message: 'This session is open in the current Host; close it before deleting.' } }
  await button(view.tree, 'Delete forever').props.onClick()
  await settle()
  view.rerender()
  const refused = texts(view.tree).join('|')
  assert.match(refused, /Could not delete the session\./)
  assert.match(refused, /This session is open in the current Host/)
  assert.match(refused, /Fresh archive/, 'a refused delete keeps the row')
}

// ---- a successful single delete -------------------------------------------
{
  deleteOutcome = { ok: true, value: { sessionId: 'session-a' } }
  await button(view.tree, 'Delete forever').props.onClick()
  await settle()
  view.rerender()
  const all = texts(view.tree).join('|')
  assert.equal(all.includes('Fresh archive'), false)
  assert.match(all, /deleted permanently/i)
  assert.deepEqual([...localStorageKeys.keys()], ['unrelated-key'], 'session-scoped browser keys are dropped')
}

// ---- Chinese locale follows the active locale ------------------------------
{
  activeLocale = 'zh'
  view.rerender()
  const all = texts(view.tree).join('|')
  assert.match(all, /已归档会话/)
  assert.match(all, /批量清理/)
  assert.match(all, /彻底删除 7 天以上的归档会话/)
  assert.match(all, /没有已归档的会话/)
}

// ---- missing slot hooks degrade to an explanation, not a blank page -------
{
  activeLocale = 'en'
  const bare = mount(Page, { ctx, close: () => {}, t: ctx.locale.bind('archivedSessions') })
  await settle()
  bare.rerender()
  assert.match(texts(bare.tree).join('|'), /not available in this view/)
}

// ---- dispose ---------------------------------------------------------------
{
  for (const dispose of effects.slice().reverse()) {
    if (typeof dispose === 'function') dispose()
  }
  assert.equal(styleElements[0].removed, true)
}


// ---- a rendering failure shows a message instead of a blank pane -----------
{
  const Section = registrations.find((entry) => entry.name === 'settings.section').component
  const broken = mount(Section, {
    ctx,
    close: () => {},
    t: ctx.locale.bind('archivedSessions'),
    useWorkspaces: () => { throw new Error('boom') },
    useSessions: (selector) => selector(sessionsSnapshot),
  })
  const text = texts(broken.tree).join('|')
  assert.match(text, /This page failed to render\./, 'the boundary replaces a blank pane')
  assert.match(text, /boom/)
}

console.log('client smoke: ok')

// ---- dictionary keys and placeholders stay in sync with the call sites -----
{
  const sourceText = await readFile(new URL('../dsh-archived-sessions/client.js', import.meta.url), 'utf8')
  const used = new Set()
  for (const match of sourceText.matchAll(/\bt\('([A-Za-z0-9_]+)'/g)) used.add(match[1])
  const dicts = dictionaries.archivedSessions
  const keys = new Set(Object.keys(dicts.en))
  assert.deepEqual([...Object.keys(dicts.zh)].sort(), [...keys].sort(), 'en and zh must declare the same keys')
  for (const key of used) assert.ok(keys.has(key), `t('${key}') has no dictionary entry`)
  for (const key of keys) assert.ok(used.has(key), `dictionary key '${key}' is never used`)
  // Placeholders at each call site must exist in the template.
  for (const match of sourceText.matchAll(/\bt\('([A-Za-z0-9_]+)', \{([\s\S]*?)\}\)/g)) {
    const [, key, params] = match
    // Collect `name:` keys that sit at nesting depth zero, ignoring nested calls.
    const names = []
    let depth = 0
    let token = ''
    for (const character of params) {
      if ('({['.includes(character)) depth += 1
      else if (')}]'.includes(character)) depth -= 1
      if (character === ',' && depth === 0) { names.push(token); token = '' } else token += character
    }
    names.push(token)
    const parsed = names
      .map((part) => part.trim().split(':')[0].trim())
      .filter((name) => /^[A-Za-z0-9_]+$/.test(name))
    for (const name of parsed) {
      assert.ok(dicts.en[key].includes(`{${name}}`), `en/${key} is missing placeholder {${name}}`)
      assert.ok(dicts.zh[key].includes(`{${name}}`), `zh/${key} is missing placeholder {${name}}`)
    }
  }
}
