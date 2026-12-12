/**
 * Client half of the archived-sessions bundle.
 *
 * Renders a Settings page that lists ONLY archived Sessions and offers three
 * ways to get rid of them: unarchive, delete one permanently, or delete every
 * archived Session untouched for 7, 15, or 30 days. Permanent deletion goes
 * through the Host half's `/archived-sessions` RPC channel.
 */
window.__ModuleLoader__.load({
  id: '@local/archived-sessions',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useMemo, useRef, useState, useSyncExternalStore } = React

    /** Locale namespace owned by this bundle. */
    const NS = 'archivedSessions'
    /** Host RPC channel owned by this bundle. */
    const CHANNEL = '/archived-sessions'
    /** Settings-section identity shared by the page, its nav label, and its icon. */
    const SECTION_ID = 'archived-sessions'
    /** Bulk thresholds, in days. */
    const THRESHOLDS = [7, 15, 30]
    /** Milliseconds in one day. */
    const DAY_MS = 24 * 60 * 60 * 1000

    const en = {
      nav: 'Archived sessions',
      title: 'Archived sessions',
      subtitle: 'Review what has been archived. Unarchive restores a session to its workspace; deleting removes its stored log and cannot be undone.',
      countOne: '1 archived session',
      countMany: '{count} archived sessions',
      empty: 'No archived sessions.',
      emptyHint: 'Archiving a session from its sidebar menu moves it here.',
      noWorkspace: 'No workspace',
      lastActivity: 'Last activity {time}',
      unknownAge: 'Last activity unknown',
      activeToday: 'active today',
      daysAgo: '{days} days ago',
      unarchive: 'Unarchive',
      unarchiving: 'Unarchiving\u2026',
      delete: 'Delete permanently',
      deleting: 'Deleting\u2026',
      deleteQuestion: 'Delete this session permanently?',
      deleteWarning: 'Its stored conversation log is removed from this machine. This cannot be undone.',
      cancel: 'Cancel',
      confirmDelete: 'Delete forever',
      unarchived: 'Session restored to its workspace.',
      deleted: 'Session deleted permanently.',
      failedUnarchive: 'Could not unarchive the session.',
      failedDelete: 'Could not delete the session.',
      bulkTitle: 'Bulk cleanup',
      bulkHint: 'Deletes every archived session whose last activity is older than the chosen age. Sessions open in this Host are skipped.',
      bulkButton: 'Delete sessions older than {days} days',
      bulkNone: 'Nothing is older than {days} days.',
      bulkConfirm: 'Permanently delete {count} archived session(s) older than {days} days?',
      bulkWarning: 'Their stored logs are removed from this machine. This cannot be undone.',
      bulkConfirmButton: 'Delete {count} session(s)',
      bulkRunning: 'Deleting\u2026',
      bulkDone: 'Deleted {deleted}, skipped {skipped}, failed {failed}.',
      bulkFailed: 'Bulk delete failed.',
      surveyFailed: 'Could not read session ages.',
      unavailable: 'This page needs the workspace session list, which is not available in this view.',
      crash: 'This page failed to render.',
      runningBlocked: 'This session still has running work, so it cannot be deleted yet.',
    }

    const zh = {
      nav: '已归档会话',
      title: '已归档会话',
      subtitle: '查看已归档的会话。取消归档会把会话恢复到原工作区；彻底删除会移除本机保存的会话日志，且无法撤销。',
      countOne: '1 个已归档会话',
      countMany: '{count} 个已归档会话',
      empty: '没有已归档的会话。',
      emptyHint: '在会话侧边栏菜单中选择“归档”后，会话会出现在这里。',
      noWorkspace: '无工作区',
      lastActivity: '最近活动 {time}',
      unknownAge: '最近活动未知',
      activeToday: '今天仍有活动',
      daysAgo: '{days} 天前活动',
      unarchive: '取消归档',
      unarchiving: '正在取消归档…',
      delete: '彻底删除',
      deleting: '正在删除…',
      deleteQuestion: '确认彻底删除该会话？',
      deleteWarning: '本机保存的会话日志将被移除，此操作无法撤销。',
      cancel: '取消',
      confirmDelete: '确认删除',
      unarchived: '会话已恢复到原工作区。',
      deleted: '会话已彻底删除。',
      failedUnarchive: '取消归档失败。',
      failedDelete: '删除会话失败。',
      bulkTitle: '批量清理',
      bulkHint: '删除所有最近活动早于所选天数的归档会话。当前 Host 中打开的会话会被跳过。',
      bulkButton: '彻底删除 {days} 天以上的归档会话',
      bulkNone: '没有超过 {days} 天的归档会话。',
      bulkConfirm: '确认彻底删除 {count} 个超过 {days} 天的归档会话？',
      bulkWarning: '它们在本机保存的会话日志将被移除，此操作无法撤销。',
      bulkConfirmButton: '确认删除 {count} 个',
      bulkRunning: '正在删除…',
      bulkDone: '已删除 {deleted} 个，跳过 {skipped} 个，失败 {failed} 个。',
      bulkFailed: '批量删除失败。',
      surveyFailed: '无法读取会话时间信息。',
      unavailable: '该页面需要工作区会话列表，当前视图未提供。',
      crash: '该页面渲染失败。',
      runningBlocked: '该会话仍有正在运行的任务，暂时无法删除。',
    }

    const css = `
.das-page {
  display: flex;
  flex-direction: column;
  gap: 18px;
  padding: 4px 2px 32px;
  color: var(--dsw-alias-label-primary);
  box-sizing: border-box;
}
.das-head { display: flex; flex-direction: column; gap: 6px; }
.das-title { margin: 0; font-size: 16px; font-weight: 600; }
.das-subtitle { margin: 0; font-size: 13px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }
.das-meta { font-size: 12px; color: var(--dsw-alias-label-caption); }
.das-bulk {
  display: flex; flex-direction: column; gap: 8px;
  padding: 12px 14px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2);
}
.das-bulk-title { font-size: 13px; font-weight: 600; }
.das-bulk-hint { font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }
.das-bulk-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.das-list { display: flex; flex-direction: column; gap: 8px; margin: 0; padding: 0; list-style: none; }
.das-row {
  display: flex; align-items: flex-start; gap: 12px; flex-wrap: wrap;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
}
.das-row-main { display: flex; flex-direction: column; gap: 4px; min-width: 0; flex: 1 1 220px; }
.das-row-title { font-size: 14px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.das-row-facts { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.das-row-facts span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 32em; }
.das-row-warn { font-size: 12px; color: var(--dsw-alias-state-warn-primary); }
.das-row-actions { display: flex; flex-wrap: wrap; gap: 8px; flex: none; }
.das-button {
  font: inherit; font-size: 13px;
  padding: 5px 12px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}
@media (hover: hover) {
  .das-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
  .das-button-danger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger); }
}
.das-button:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.das-button:disabled { cursor: default; opacity: 0.55; }
.das-button-danger { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-border-l3); }
.das-button-danger-solid {
  color: var(--dsw-alias-label-primary-foreground);
  background: var(--dsw-alias-state-error-primary);
  border-color: transparent;
}
@media (hover: hover) {
  .das-button-danger-solid:hover:not(:disabled) { background: var(--dsw-alias-state-error-primary); filter: brightness(1.08); }
}
.das-confirm {
  border: 1px solid var(--dsw-alias-state-warn-tertiary);
  border-radius: 10px;
  padding: 12px 14px;
  background: var(--dsw-alias-bg-layer-2);
  display: flex; flex-direction: column; gap: 10px;
  flex-basis: 100%;
}
.das-confirm-question { font-size: 13px; font-weight: 600; color: var(--dsw-alias-state-warn-primary); }
.das-confirm-warning { font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }
.das-confirm-actions { display: flex; gap: 8px; }
.das-empty {
  border: 1px dashed var(--dsw-alias-border-l2);
  border-radius: 10px;
  padding: 28px 20px;
  text-align: center;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
  display: flex; flex-direction: column; gap: 6px;
}
.das-empty-hint { color: var(--dsw-alias-label-caption); font-size: 12px; }
.das-notice { font-size: 12px; line-height: 1.5; }
.das-notice-error { color: var(--dsw-alias-state-error-primary); }
.das-notice-success { color: var(--dsw-alias-state-success-primary); }
`

    /**
     * Read the active locale id without assuming a snapshot face exists.
     * @param ctx - browser plugin context.
     * @returns the active locale id.
     */
    function useActiveLocale(ctx) {
      const locale = ctx.locale
      const subscribe = useMemo(
        () => (typeof locale.subscribe === 'function' ? (fn) => locale.subscribe(fn) : () => {}),
        [locale],
      )
      const read = useMemo(
        () => () => (typeof locale.getSnapshot === 'function' ? locale.getSnapshot().active : 'en'),
        [locale],
      )
      return useSyncExternalStore(subscribe, read, read)
    }

    /**
     * Format one millisecond timestamp for the active locale.
     * @param value - epoch milliseconds.
     * @param locale - active locale id.
     * @returns display text.
     */
    function formatTime(value, locale) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return ''
      try {
        return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))
      } catch {
        return new Date(value).toLocaleString()
      }
    }

    /**
     * Drop browser-side keys scoped to one Session (drafts, unload marks, tab
     * bindings). They are per-page state the Host cannot reach, so a permanent
     * delete is only complete once the page forgets them too.
     * @param sessionId - deleted Session id.
     */
    function forgetLocalSession(sessionId) {
      const storage = window.localStorage
      if (storage === undefined || storage === null || typeof storage.key !== 'function') return
      const scoped = []
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index)
        if (typeof key !== 'string') continue
        if (key === sessionId || key.endsWith(`.${sessionId}`)) scoped.push(key)
      }
      for (const key of scoped) storage.removeItem(key)
    }

    /**
     * One-line summary of a failed RPC result.
     * @param result - failed RPC result.
     * @param fallback - text to show when the Host sent no message.
     * @returns display text.
     */
    function failureText(result, fallback) {
      const message = result?.error?.message
      return typeof message === 'string' && message !== '' ? `${fallback} ${message}` : fallback
    }

    /**
     * Keep one rendering failure from blanking the settings pane: a thrown
     * component shows its message instead, which is how the first version of
     * this page failed silently.
     */
    class PageBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      render() {
        if (this.state.error !== null) {
          return h('div', { className: 'das-page' },
            h('div', { className: 'das-notice das-notice-error', role: 'alert' },
              `${this.props.message} ${this.state.error.message}`))
        }
        return this.props.children
      }
    }

    /**
     * The archived-sessions settings page.
     * @param props - composed slot props: owner `close`, standard store hooks, and `t`.
     * @returns the page element tree.
     */
    function ArchivedSessionsPage(props) {
      const ctx = props.ctx
      const t = typeof props.t === 'function' ? props.t : ctx.locale.bind(NS)
      const locale = useActiveLocale(ctx)
      const [survey, setSurvey] = useState(null)
      const [surveyError, setSurveyError] = useState(false)
      const [busyId, setBusyId] = useState(null)
      const [confirmId, setConfirmId] = useState(null)
      const [bulkDays, setBulkDays] = useState(null)
      const [bulkBusy, setBulkBusy] = useState(false)
      const [notice, setNotice] = useState(null)
      const [hidden, setHidden] = useState(() => new Set())
      const cancelRef = useRef(null)
      const noticeRef = useRef(null)

      // Standard slot hooks: the workspace projection is the archive authority,
      // and the session list supplies titles and live running state.
      const workspaces = typeof props.useWorkspaces === 'function' ? props.useWorkspaces(s => s) : null
      const sessions = typeof props.useSessions === 'function' ? props.useSessions(s => s) : null

      const archivedIds = workspaces?.archivedSessionIds ?? []
      const surveyKey = archivedIds.join(',')

      useEffect(() => {
        let live = true
        const load = async () => {
          try {
            const result = await ctx.connection.rpc.call(CHANNEL, 'survey', {})
            if (!live) return
            if (!result.ok) {
              setSurveyError(true)
              return
            }
            const map = new Map()
            for (const item of result.value.items) {
              map.set(item.sessionId, { lastActivity: item.lastActivity, open: item.open })
            }
            setSurvey(map)
            setSurveyError(false)
          } catch {
            if (live) setSurveyError(true)
          }
        }
        void load()
        return () => { live = false }
      }, [ctx, surveyKey])

      const rows = useMemo(() => {
        if (workspaces === null || sessions === null) return []
        const byId = sessions.byId
        const items = workspaces.items
        return archivedIds
          .filter(id => !hidden.has(id))
          .map(id => {
            const summary = byId[id]
            const workspace = items.find(item => item.sessionIds.includes(id))
            const lastActivity = survey?.get(id)?.lastActivity ?? null
            return {
              id,
              title: summary?.displayTitle ?? id,
              updatedAt: summary?.updatedAt ?? 0,
              running: summary?.running === true,
              workspace: workspace?.title ?? '',
              lastActivity,
              ageDays: typeof lastActivity === 'number'
                ? Math.max(0, Math.floor((Date.now() - lastActivity) / DAY_MS))
                : null,
            }
          })
          .sort((left, right) => {
            const leftTime = left.lastActivity ?? left.updatedAt
            const rightTime = right.lastActivity ?? right.updatedAt
            return rightTime - leftTime
          })
      }, [archivedIds, sessions, workspaces, survey, hidden])

      const bulkCounts = useMemo(() => {
        const counts = new Map()
        for (const days of THRESHOLDS) {
          counts.set(days, rows.filter(row => row.ageDays !== null && row.ageDays >= days).length)
        }
        return counts
      }, [rows])

      useEffect(() => {
        if (confirmId !== null && cancelRef.current !== null) cancelRef.current.focus()
      }, [confirmId])

      useEffect(() => {
        if (notice !== null && noticeRef.current !== null) noticeRef.current.focus()
      }, [notice])

      useEffect(() => {
        if (confirmId === null && bulkDays === null) return undefined
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            setConfirmId(null)
            setBulkDays(null)
          }
        }
        document.addEventListener('keydown', onKeyDown, true)
        return () => { document.removeEventListener('keydown', onKeyDown, true) }
      }, [confirmId, bulkDays])

      const hideMany = (ids) => {
        setHidden((previous) => {
          const next = new Set(previous)
          for (const id of ids) next.add(id)
          return next
        })
        for (const id of ids) {
          try {
            forgetLocalSession(id)
          } catch {
            // Storage can be blocked by the browser; the Host data is already gone.
          }
        }
      }

      const unarchive = async (id) => {
        setBusyId(id)
        setNotice(null)
        try {
          await ctx.uiWorkspace.unarchiveSession(id)
          setNotice({ kind: 'success', text: t('unarchived') })
        } catch {
          setNotice({ kind: 'error', text: t('failedUnarchive') })
        } finally {
          setBusyId(null)
        }
      }

      const remove = async (id) => {
        setBusyId(id)
        setNotice(null)
        try {
          const result = await ctx.connection.rpc.call(CHANNEL, 'delete', { sessionId: id })
          if (!result.ok) {
            setNotice({ kind: 'error', text: failureText(result, t('failedDelete')) })
            return
          }
          hideMany([id])
          setConfirmId(null)
          setNotice({ kind: 'success', text: t('deleted') })
        } catch (error) {
          setNotice({ kind: 'error', text: `${t('failedDelete')} ${error instanceof Error ? error.message : String(error)}` })
        } finally {
          setBusyId(null)
        }
      }

      const removeOlderThan = async (days) => {
        setBulkBusy(true)
        setNotice(null)
        try {
          const result = await ctx.connection.rpc.call(CHANNEL, 'delete-older-than', { days })
          if (!result.ok) {
            setNotice({ kind: 'error', text: failureText(result, t('bulkFailed')) })
            return
          }
          const { deleted, skipped, failed } = result.value
          hideMany(deleted)
          setBulkDays(null)
          setNotice({
            kind: failed.length === 0 ? 'success' : 'error',
            text: t('bulkDone', { deleted: deleted.length, skipped: skipped.length, failed: failed.length }),
          })
        } catch (error) {
          setNotice({ kind: 'error', text: `${t('bulkFailed')} ${error instanceof Error ? error.message : String(error)}` })
        } finally {
          setBulkBusy(false)
        }
      }

      if (workspaces === null || sessions === null) {
        return h('div', { className: 'das-page' },
          h('h2', { className: 'das-title' }, t('title')),
          h('div', { className: 'das-notice das-notice-error', role: 'alert' }, t('unavailable')))
      }

      const bulk = h('div', { className: 'das-bulk' },
        h('div', { className: 'das-bulk-title' }, t('bulkTitle')),
        h('div', { className: 'das-bulk-hint' }, t('bulkHint')),
        surveyError ? h('div', { className: 'das-notice das-notice-error', role: 'alert' }, t('surveyFailed')) : null,
        h('div', { className: 'das-bulk-actions' }, THRESHOLDS.map(days => {
          const count = bulkCounts.get(days) ?? 0
          return h('button', {
            key: days,
            type: 'button',
            className: 'das-button das-button-danger',
            disabled: bulkBusy || count === 0,
            title: count === 0 ? t('bulkNone', { days }) : undefined,
            onClick: () => { setBulkDays(days); setConfirmId(null) },
          }, t('bulkButton', { days }))
        })),
        bulkDays === null
          ? null
          : h('div', { className: 'das-confirm' },
            h('div', { className: 'das-confirm-question' }, t('bulkConfirm', { count: bulkCounts.get(bulkDays) ?? 0, days: bulkDays })),
            h('div', { className: 'das-confirm-warning' }, t('bulkWarning')),
            h('div', { className: 'das-confirm-actions' },
              h('button', {
                type: 'button',
                className: 'das-button',
                disabled: bulkBusy,
                onClick: () => { setBulkDays(null) },
              }, t('cancel')),
              h('button', {
                type: 'button',
                className: 'das-button das-button-danger-solid',
                disabled: bulkBusy,
                onClick: () => { void removeOlderThan(bulkDays) },
              }, bulkBusy ? t('bulkRunning') : t('bulkConfirmButton', { count: bulkCounts.get(bulkDays) ?? 0 })))))

      const body = rows.length === 0
        ? h('div', { className: 'das-empty' },
          h('div', null, t('empty')),
          h('div', { className: 'das-empty-hint' }, t('emptyHint')))
        : h('ul', { className: 'das-list' }, rows.map(row => {
          const busy = busyId === row.id
          const confirming = confirmId === row.id
          return h('li', { key: row.id, className: 'das-row', 'data-session-id': row.id },
            h('div', { className: 'das-row-main' },
              h('div', { className: 'das-row-title', title: row.title }, row.title),
              h('div', { className: 'das-row-facts' },
                h('span', null, row.workspace === '' ? t('noWorkspace') : row.workspace),
                row.ageDays === null
                  ? h('span', null, t('unknownAge'))
                  : h('span', null, row.ageDays === 0 ? t('activeToday') : t('daysAgo', { days: row.ageDays })),
                row.lastActivity === null
                  ? null
                  : h('span', null, t('lastActivity', { time: formatTime(row.lastActivity, locale) }))),
              row.running ? h('div', { className: 'das-row-warn' }, t('runningBlocked')) : null),
            h('div', { className: 'das-row-actions' },
              h('button', {
                type: 'button',
                className: 'das-button',
                disabled: busy || confirming || bulkBusy,
                onClick: () => { void unarchive(row.id) },
              }, busy ? t('unarchiving') : t('unarchive')),
              confirming
                ? null
                : h('button', {
                  type: 'button',
                  className: 'das-button das-button-danger',
                  disabled: busy || row.running || bulkBusy,
                  title: row.running ? t('runningBlocked') : undefined,
                  onClick: () => { setConfirmId(row.id); setBulkDays(null) },
                }, t('delete'))),
            confirming
              ? h('div', { className: 'das-confirm' },
                h('div', { className: 'das-confirm-question' }, t('deleteQuestion')),
                h('div', { className: 'das-confirm-warning' }, t('deleteWarning')),
                h('div', { className: 'das-confirm-actions' },
                  h('button', {
                    type: 'button',
                    className: 'das-button',
                    ref: cancelRef,
                    disabled: busy,
                    onClick: () => { setConfirmId(null) },
                  }, t('cancel')),
                  h('button', {
                    type: 'button',
                    className: 'das-button das-button-danger-solid',
                    disabled: busy,
                    onClick: () => { void remove(row.id) },
                  }, busy ? t('deleting') : t('confirmDelete'))))
              : null)
        }))

      return h('div', { className: 'das-page' },
        h('div', { className: 'das-head' },
          h('h2', { className: 'das-title' }, t('title')),
          h('p', { className: 'das-subtitle' }, t('subtitle'))),
        h('div', { className: 'das-meta' }, rows.length === 1 ? t('countOne') : t('countMany', { count: rows.length })),
        notice === null
          ? null
          : h('div', {
            ref: noticeRef,
            tabIndex: -1,
            className: `das-notice das-notice-${notice.kind}`,
            role: notice.kind === 'error' ? 'alert' : 'status',
            'aria-live': 'polite',
          }, notice.text),
        bulk,
        body)
    }

    /**
     * Navigation icon shown beside the section label.
     * @param props - icon presentation supplied by the settings navigation.
     * @returns the glyph.
     */
    function SectionIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 16
      return h('svg', {
        viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': true, focusable: false,
      }, h('path', {
        d: 'M2.2 3h11.6v2.3H2.2zM3.4 6.1h9.2v6.3a.6.6 0 0 1-.6.6H4a.6.6 0 0 1-.6-.6zM6.3 8h3.4v1.2H6.3z',
        fill: 'currentColor',
      }))
    }

    return {
      inject: ['slots', 'locale', 'sessions', 'uiWorkspace', 'connection'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'archived-sessions: dictionaries')

        ctx.effect(() => {
          const element = document.createElement('style')
          element.dataset.dshArchivedSessions = ''
          element.textContent = css
          document.head.append(element)
          return () => { element.remove() }
        }, 'archived-sessions: page styles')

        ctx.slots.inject('settings.section', () => ctx.slots.register(
          { name: 'settings.section', id: SECTION_ID, order: 900, label: () => t('nav'), locale: NS },
          (props) => h(PageBoundary, { message: t('crash') },
            h(ArchivedSessionsPage, { ...props, ctx })),
        ))

        ctx.slots.inject('settings.section.icon', () => ctx.slots.register(
          { name: 'settings.section.icon', id: SECTION_ID, order: 900 },
          SectionIcon,
        ))
      },
    }
  },
})
