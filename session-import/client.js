/**
 * Session import panel, browser half: the sidebar entry and the page it opens.
 *
 * The page shows the two source stores, the last sync result, and the mapping
 * ledger. Its one action starts a sync on the Host; progress is polled from the
 * same authenticated route. All visible text goes through the Client locale
 * service, and every instant is rendered by the local 24-hour formatter below.
 *
 * @module dsh-session-import/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-session-import',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    /** Locale namespace owned by this package. */
    const NS = 'sessionImport'
    /** The sidebar entry and the page agree on this id. */
    const PANEL_ID = 'session-import'
    /** Host route, document-relative for a Harness under a sub-path. */
    const ROUTE = 'api/plugin-session-import'
    /** How often a running sync is re-read. */
    const POLL_MS = 1200

    const zh = {
      panelTitle: '会话导入',
      panelSubtitle: '把 agy 与 pi 的历史会话同步到 DeepSeek Harness',
      sourceAgy: 'agy',
      sourcePi: 'pi',
      available: '已找到',
      unavailable: '未找到',
      sourceSessions: '源会话',
      pending: '待同步',
      imported: '已导入',
      superseded: '已切换',
      ignored: '已跳过',
      syncNow: '开始同步',
      syncing: '同步中…',
      refresh: '刷新',
      selectSources: '同步范围',
      progressScanning: '正在扫描来源…',
      progressImporting: '正在写入 {done}/{total}',
      progressDone: '同步完成',
      progressCurrent: '当前：{current}',
      lastSync: '上次同步',
      lastSyncNone: '还没有同步记录。',
      lastSyncOk: '完成',
      lastSyncFailed: '失败：{reason}',
      resultCreated: '新增 {count}',
      resultAppended: '追加 {count}',
      resultOverwritten: '覆盖 {count}',
      resultSwitched: '切换 {count}',
      resultUnchanged: '未变 {count}',
      resultIgnored: '跳过 {count}',
      resultFailed: '失败 {count}',
      resultOmitted: '超出上限 {count}',
      errorsHeading: '问题',
      warningsHeading: '提示',
      mappingsHeading: '映射表',
      mappingsEmpty: '还没有导入记录。',
      columnSource: '来源',
      columnTitle: '标题',
      columnDsh: 'DSH 会话',
      columnStatus: '状态',
      columnImported: '导入时间',
      statusCurrent: '当前',
      statusSuperseded: '已切换',
      statusIgnored: '已跳过',
      statusMissing: '已删除',
      notesHeading: '说明',
      noteMapping: '源会话变化时：DSH 中还没有新消息就原地覆盖；已经有新消息就新建会话，旧会话保留。',
      notePrefix: '导入的标题统一带来源前缀，例如 [agy]、[pi]。',
      noteLimits: 'agy 的 transcript 路径会保留工具调用与结果，仅 DB 回退路径保留对话与思考；pi 的工具调用与压缩检查点均会保留。',
      loadFailed: '加载失败（{code}）。',
      networkFailed: '无法连接 Harness。',
      unknownError: '未知错误',
      never: '从未',
      noMappings: '没有记录',
      sourceUnavailable: '来源目录不可用',
      closeBanner: '关闭',
      mappingCount: '共 {count} 条映射',
      showAll: '全部',
    }

    const en = {
      panelTitle: 'Session import',
      panelSubtitle: 'Sync agy and pi session history into DeepSeek Harness',
      sourceAgy: 'agy',
      sourcePi: 'pi',
      available: 'Found',
      unavailable: 'Not found',
      sourceSessions: 'Source sessions',
      pending: 'Pending',
      imported: 'Imported',
      superseded: 'Switched',
      ignored: 'Skipped',
      syncNow: 'Start sync',
      syncing: 'Syncing…',
      refresh: 'Refresh',
      selectSources: 'Sources',
      progressScanning: 'Scanning sources…',
      progressImporting: 'Writing {done}/{total}',
      progressDone: 'Sync complete',
      progressCurrent: 'Current: {current}',
      lastSync: 'Last sync',
      lastSyncNone: 'No sync has run yet.',
      lastSyncOk: 'Complete',
      lastSyncFailed: 'Failed: {reason}',
      resultCreated: 'Created {count}',
      resultAppended: 'Appended {count}',
      resultOverwritten: 'Overwritten {count}',
      resultSwitched: 'Switched {count}',
      resultUnchanged: 'Unchanged {count}',
      resultIgnored: 'Skipped {count}',
      resultFailed: 'Failed {count}',
      resultOmitted: 'Over limit {count}',
      errorsHeading: 'Problems',
      warningsHeading: 'Notes',
      mappingsHeading: 'Mapping table',
      mappingsEmpty: 'Nothing has been imported yet.',
      columnSource: 'Source',
      columnTitle: 'Title',
      columnDsh: 'DSH session',
      columnStatus: 'State',
      columnImported: 'Imported',
      statusCurrent: 'Current',
      statusSuperseded: 'Superseded',
      statusIgnored: 'Skipped',
      statusMissing: 'Deleted',
      notesHeading: 'How it works',
      noteMapping: 'When a source changes: overwrite in place while the DSH session has no new messages; otherwise create a new session and keep the old one.',
      notePrefix: 'Imported titles always carry a source prefix such as [agy] or [pi].',
      noteLimits: 'agy transcript sources keep tool calls and results (the DB fallback keeps text and reasoning only); pi tool calls and compaction checkpoints are kept.',
      loadFailed: 'Failed to load ({code}).',
      networkFailed: 'Cannot reach the Harness.',
      unknownError: 'Unknown error',
      never: 'Never',
      noMappings: 'No records',
      sourceUnavailable: 'Source directory unavailable',
      closeBanner: 'Dismiss',
      mappingCount: '{count} mapping(s)',
      showAll: 'All',
    }

    /** Namespace-bound translate, assigned in apply. */
    let translate = key => key

    /** Browser plugin context, captured by `apply` so the page can refresh the session list. */
    let clientCtx = null

    /** One JSON request to the Host route. */
    async function call(action, body, scan) {
      const url = new URL(ROUTE, document.baseURI)
      if (action === 'status') {
        url.searchParams.set('action', 'status')
        if (scan === true) url.searchParams.set('scan', '1')
      }
      const response = await fetch(url, {
        method: body === undefined ? 'GET' : 'POST',
        credentials: 'same-origin',
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify({ action, ...body }) }),
      })
      let payload
      try {
        payload = await response.json()
      } catch {
        throw new Error('internal')
      }
      if (!response.ok || payload.ok !== true) throw new Error(payload.error?.code ?? 'internal')
      return payload.value
    }

    /** Replace `{name}` placeholders. */
    function fill(template, values) {
      return template.replace(/\{(\w+)\}/g, (match, key) => (
        Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : match
      ))
    }

    function pad2(value) {
      return String(value).padStart(2, '0')
    }

    /**
     * Format one instant as a local 24-hour stamp without asking the locale.
     * @param value - epoch milliseconds, ISO string, or null.
     * @returns `YYYY-MM-DD HH:MM`, or an empty string.
     */
    function formatTime(value) {
      if (value === null || value === undefined || value === '') return ''
      const date = value instanceof Date ? value : new Date(value)
      if (Number.isNaN(date.getTime())) return ''
      return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
    }

    /** The sidebar glyph. */
    function SessionImportIcon(props) {
      const size = props.size ?? 20
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': true, focusable: false,
      },
      h('path', {
        d: 'M12 3v11m0 0 4-4m-4 4-4-4M5 17v2a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-2',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
      }))
    }

    /** Render one source card. */
    function SourceCard({ source, t }) {
      const name = source.id === 'agy' ? t('sourceAgy') : t('sourcePi')
      return h('div', { className: 'dsh-si-card' },
        h('div', { className: 'dsh-si-card-head' },
          h('strong', null, name),
          h('span', {
            className: 'dsh-si-state',
            'data-ok': source.available ? 'true' : 'false',
          }, source.available ? t('available') : t('unavailable'))),
        source.available
          ? h('dl', { className: 'dsh-si-stats' },
            h('div', null, h('dt', null, t('sourceSessions')), h('dd', null, String(source.total))),
            h('div', null, h('dt', null, t('pending')), h('dd', null, String(source.pending))),
            h('div', null, h('dt', null, t('imported')), h('dd', null, String(source.imported))),
            h('div', null, h('dt', null, t('superseded')), h('dd', null, String(source.superseded))),
            h('div', null, h('dt', null, t('ignored')), h('dd', null, String(source.ignored ?? 0))))
          : h('p', { className: 'dsh-si-muted' }, source.error ?? t('sourceUnavailable')),
        h('p', { className: 'dsh-si-path', title: source.root }, source.root))
    }

    /** Render the last-sync summary. */
    function LastSync({ lastSync, t }) {
      if (lastSync === null || lastSync === undefined) {
        return h('p', { className: 'dsh-si-muted' }, t('lastSyncNone'))
      }
      const counts = lastSync.counts ?? {}
      return h('div', { className: 'dsh-si-last' },
        h('div', { className: 'dsh-si-last-head' },
          h('span', { className: 'dsh-si-state', 'data-ok': lastSync.ok ? 'true' : 'false' },
            lastSync.ok ? t('lastSyncOk') : t('lastSyncFailed', { reason: lastSync.reason ?? t('unknownError') })),
          h('span', { className: 'dsh-si-muted' }, formatTime(lastSync.finishedAt))),
        h('div', { className: 'dsh-si-chips' },
          h('span', null, t('resultCreated', { count: counts.created ?? 0 })),
          h('span', null, t('resultAppended', { count: counts.appended ?? 0 })),
          h('span', null, t('resultOverwritten', { count: counts.overwritten ?? 0 })),
          h('span', null, t('resultSwitched', { count: counts.switched ?? 0 })),
          h('span', null, t('resultUnchanged', { count: counts.unchanged ?? 0 })),
          h('span', null, t('resultIgnored', { count: counts.ignored ?? 0 })),
          h('span', null, t('resultFailed', { count: counts.failed ?? 0 })),
          ...(counts.omittedByLimit > 0 ? [h('span', { key: 'omitted' }, t('resultOmitted', { count: counts.omittedByLimit }))] : [])),
        (lastSync.errors ?? []).length === 0
          ? null
          : h('div', { className: 'dsh-si-issues' },
            h('strong', null, t('errorsHeading')),
            h('ul', null, lastSync.errors.map((error, index) => h('li', { key: `e${index}` },
              `${error.source}${error.sourceId === '' ? '' : ` ${error.sourceId}`}: ${error.reason}`)))),
        (lastSync.warnings ?? []).length === 0
          ? null
          : h('div', { className: 'dsh-si-issues' },
            h('strong', null, t('warningsHeading')),
            h('ul', null, lastSync.warnings.map((warning, index) => h('li', { key: `w${index}` }, warning)))))
    }

    /** Render the mapping ledger. */
    function MappingTable({ status, t }) {
      if ((status.mappings ?? []).length === 0) {
        return h('p', { className: 'dsh-si-muted' }, t('mappingsEmpty'))
      }
      return h('div', { className: 'dsh-si-table-wrap' },
        h('table', { className: 'dsh-si-table' },
          h('thead', null, h('tr', null,
            h('th', null, t('columnSource')),
            h('th', null, t('columnTitle')),
            h('th', null, t('columnDsh')),
            h('th', null, t('columnStatus')),
            h('th', null, t('columnImported')))),
          h('tbody', null, status.mappings.map((row, index) => h('tr', { key: `${row.source}-${row.sourceId}-${index}` },
            h('td', null, h('code', null, row.source)),
            h('td', { title: row.sourceTitle ?? '' }, row.title || row.sourceTitle || t('noMappings')),
            h('td', null, h('code', null, String(row.dshSessionId).slice(0, 18))),
            h('td', null, row.missing === true
              ? t('statusMissing')
              : row.status === 'current'
                ? t('statusCurrent')
                : row.status === 'ignored' ? t('statusIgnored') : t('statusSuperseded')),
            h('td', null, formatTime(row.importedAt)))))))
    }

    /** The page. */
    function SessionImportPage() {
      const [status, setStatus] = useState(null)
      const [error, setError] = useState(null)
      const [loading, setLoading] = useState(true)
      const [syncing, setSyncing] = useState(false)
      const [selected, setSelected] = useState({ agy: true, pi: true })
      const syncingRef = useRef(false)

      const t = useCallback((key, values) => fill(translate(key), values ?? {}), [])
      const load = useCallback(async scan => {
        try {
          const next = await call('status', undefined, scan)
          setStatus(next)
          setError(null)
          return next
        } catch (failure) {
          setError(failure?.message ?? 'internal')
          return null
        } finally {
          setLoading(false)
        }
      }, [])

      useEffect(() => {
        syncingRef.current = syncing
      }, [syncing])

      useEffect(() => {
        void load(true)
      }, [load])

      useEffect(() => {
        const remote = clientCtx?.get?.('remote')
        if (typeof remote?.$on !== 'function') return undefined
        return remote.$on('api-session/removed', () => {
          if (!syncingRef.current) void load(true)
        })
      }, [load])

      useEffect(() => {
        if (!syncing) return undefined
        let active = true
        const timer = setInterval(async () => {
          const next = await load(false)
          if (!active) return
          if (next !== null && next.running === false) {
            setSyncing(false)
            void load(true)
            try {
              await clientCtx?.get('sessions')?.refresh?.()
            } catch {
              // A failed refresh only delays the sidebar update.
            }
          }
        }, POLL_MS)
        return () => {
          active = false
          clearInterval(timer)
        }
      }, [syncing, load])

      const startSync = useCallback(async () => {
        const sources = ['agy', 'pi'].filter(source => selected[source])
        if (sources.length === 0) return
        setError(null)
        try {
          const result = await call('sync', { sources })
          if (result?.started === true) {
            setSyncing(true)
            setStatus(previous => previous === null ? previous : {
              ...previous,
              running: true,
              progress: { phase: 'scanning', done: 0, total: 0, current: '' },
            })
            await load(false)
          } else {
            setError(result?.reason ?? 'busy')
          }
        } catch (failure) {
          setError(failure?.message ?? 'internal')
        }
      }, [selected, load])

      const toggle = source => setSelected(previous => ({ ...previous, [source]: !previous[source] }))
      const progress = status?.progress ?? { phase: 'idle', done: 0, total: 0, current: '' }
      const percent = progress.total > 0 ? Math.min(100, Math.round(progress.done / progress.total * 100)) : 0

      return h('div', { className: 'dsh-si-page' },
        h('style', { 'data-plugin': 'dsh-session-import', 'data-plugin-css': 'dsh-session-import' }, CSS),
        h('header', { className: 'dsh-si-header' },
          h('div', null,
            h('h2', { className: 'dsh-si-title' }, t('panelTitle')),
            h('p', { className: 'dsh-si-subtitle' }, t('panelSubtitle'))),
          h('div', { className: 'dsh-si-actions' },
            h('span', { className: 'dsh-si-muted' }, t('selectSources')),
            h('label', { className: 'dsh-si-check' },
              h('input', { type: 'checkbox', checked: selected.agy, onChange: () => toggle('agy') }),
              t('sourceAgy')),
            h('label', { className: 'dsh-si-check' },
              h('input', { type: 'checkbox', checked: selected.pi, onChange: () => toggle('pi') }),
              t('sourcePi')),
            h('button', {
              type: 'button', className: 'dsh-si-btn', disabled: loading || syncing,
              onClick: () => void load(true),
            }, t('refresh')),
            h('button', {
              type: 'button', className: 'dsh-si-btn', 'data-variant': 'primary',
              disabled: syncing || (!selected.agy && !selected.pi),
              onClick: () => void startSync(),
            }, syncing ? t('syncing') : t('syncNow')))),

        h('div', { className: 'dsh-si-body' },
          error === null
            ? null
            : h('div', { className: 'dsh-si-banner', role: 'alert' },
              h('span', null, error.startsWith('network') ? t('networkFailed') : t('loadFailed', { code: error })),
              h('button', {
                type: 'button', className: 'dsh-si-btn', 'data-size': 'sm',
                onClick: () => setError(null),
              }, t('closeBanner'))),

          syncing
            ? h('section', { className: 'dsh-si-card dsh-si-progress' },
              h('div', { className: 'dsh-si-progress-head' },
                h('strong', null, progress.phase === 'scanning' ? t('progressScanning') : t('progressImporting', { done: progress.done, total: progress.total })),
                progress.current === '' ? null : h('span', { className: 'dsh-si-muted' }, t('progressCurrent', { current: progress.current }))),
              h('div', { className: 'dsh-si-bar' }, h('div', { className: 'dsh-si-bar-fill', style: { width: `${percent}%` } })))
            : null,

          h('section', { className: 'dsh-si-section' },
            h('div', { className: 'dsh-si-sources' },
              ...(status?.sources ?? []).map(source => h(SourceCard, { key: source.id, source, t })))),

          h('section', { className: 'dsh-si-section' },
            h('h3', null, t('lastSync')),
            h(LastSync, { lastSync: status?.lastSync, t })),

          h('section', { className: 'dsh-si-section' },
            h('div', { className: 'dsh-si-section-head' },
              h('h3', null, t('mappingsHeading')),
              h('span', { className: 'dsh-si-muted' }, t('mappingCount', { count: status?.mappingCount ?? 0 }))),
            h(MappingTable, { status: status ?? { mappings: [] }, t })),

          h('section', { className: 'dsh-si-section dsh-si-notes' },
            h('h3', null, t('notesHeading')),
            h('p', null, t('noteMapping')),
            h('p', null, t('notePrefix')),
            h('p', null, t('noteLimits')))))
    }

    const CSS = `
.dsh-si-page { display:flex; flex-direction:column; height:100%; min-height:0; background:var(--dsw-alias-bg-base,#fff); color:var(--dsw-alias-label-primary,#111); }
.dsh-si-header { display:flex; align-items:flex-start; justify-content:space-between; gap:18px; padding:18px 22px 18px calc(22px + var(--dsh-frame-leading-clearance,0px)); border-bottom:0.5px solid var(--dsw-alias-border-l4,rgba(128,128,128,.2)); flex-wrap:wrap; }
.dsh-si-title { margin:0; font-size:18px; line-height:24px; font-weight:600; }
.dsh-si-subtitle { margin:3px 0 0; font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary,#666); }
.dsh-si-actions { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.dsh-si-check { display:inline-flex; align-items:center; gap:4px; font-size:12px; color:var(--dsw-alias-label-secondary,#555); }
.dsh-si-btn { height:28px; padding:0 10px; border-radius:var(--dsw-radius-sm,6px); border:0.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.3)); background:var(--dsw-alias-bg-layer-1,#fafafa); color:var(--dsw-alias-label-primary,#111); font:inherit; font-size:12px; cursor:pointer; }
.dsh-si-btn:hover { background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06)); }
.dsh-si-btn[data-variant="primary"] { background:var(--dsw-alias-button-primary-fill,#111); color:var(--dsw-alias-label-primary-foreground,#fff); border-color:transparent; }
.dsh-si-btn:disabled { opacity:.5; cursor:default; }
.dsh-si-btn[data-size="sm"] { height:24px; padding:0 8px; }
.dsh-si-body { flex:1; min-height:0; overflow:auto; padding:18px 22px 28px; display:flex; flex-direction:column; gap:20px; }
.dsh-si-section { display:flex; flex-direction:column; gap:10px; }
.dsh-si-section h3 { margin:0; font-size:13px; font-weight:600; color:var(--dsw-alias-label-secondary,#555); }
.dsh-si-section-head { display:flex; align-items:baseline; justify-content:space-between; gap:12px; }
.dsh-si-sources { display:grid; grid-template-columns:repeat(auto-fit,minmax(240px,1fr)); gap:12px; }
.dsh-si-card { border:0.5px solid var(--dsw-alias-border-l4,rgba(128,128,128,.2)); border-radius:var(--dsw-radius-lg,10px); background:var(--dsw-alias-bg-layer-1,#fafafa); padding:14px; }
.dsh-si-card-head { display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:10px; }
.dsh-si-state { font-size:11px; padding:1px 7px; border-radius:999px; background:var(--dsw-alias-bg-layer-3,#eee); color:var(--dsw-alias-label-secondary,#555); }
.dsh-si-state[data-ok="true"] { color:var(--dsw-alias-state-success-primary,#177245); background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#177245) 12%, transparent); }
.dsh-si-state[data-ok="false"] { color:var(--dsw-alias-state-error-primary,#a12626); background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#a12626) 12%, transparent); }
.dsh-si-stats { display:grid; grid-template-columns:repeat(auto-fit,minmax(54px,1fr)); gap:8px; margin:0; }
.dsh-si-stats dt { font-size:11px; color:var(--dsw-alias-label-tertiary,#888); }
.dsh-si-stats dd { margin:2px 0 0; font-size:18px; font-weight:600; }
.dsh-si-path { margin:10px 0 0; font-size:11px; color:var(--dsw-alias-label-tertiary,#888); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.dsh-si-muted { color:var(--dsw-alias-label-tertiary,#888); font-size:12px; }
.dsh-si-progress { display:flex; flex-direction:column; gap:8px; }
.dsh-si-progress-head { display:flex; align-items:baseline; justify-content:space-between; gap:12px; font-size:12px; }
.dsh-si-bar { height:6px; border-radius:999px; background:var(--dsw-alias-bg-layer-3,#eee); overflow:hidden; }
.dsh-si-bar-fill { height:100%; background:var(--dsw-alias-brand-primary,#111); transition:width .25s ease; }
.dsh-si-last { display:flex; flex-direction:column; gap:8px; }
.dsh-si-last-head { display:flex; align-items:center; gap:10px; }
.dsh-si-chips { display:flex; flex-wrap:wrap; gap:6px; }
.dsh-si-chips span { font-size:11px; padding:2px 8px; border-radius:999px; background:var(--dsw-alias-bg-layer-2,#f1f1f1); color:var(--dsw-alias-label-secondary,#555); }
.dsh-si-issues { font-size:12px; color:var(--dsw-alias-label-error,#a12626); }
.dsh-si-issues ul { margin:4px 0 0; padding-left:18px; }
.dsh-si-banner { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:10px 12px; border-radius:var(--dsw-radius-md,8px); background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#a12626) 10%, transparent); color:var(--dsw-alias-label-error,#a12626); font-size:12px; }
.dsh-si-table-wrap { overflow:auto; border:0.5px solid var(--dsw-alias-border-l4,rgba(128,128,128,.2)); border-radius:var(--dsw-radius-md,8px); }
.dsh-si-table { width:100%; border-collapse:collapse; font-size:12px; min-width:560px; }
.dsh-si-table th, .dsh-si-table td { text-align:left; padding:7px 10px; border-bottom:0.5px solid var(--dsw-alias-border-l4,rgba(128,128,128,.15)); white-space:nowrap; max-width:280px; overflow:hidden; text-overflow:ellipsis; }
.dsh-si-table th { color:var(--dsw-alias-label-tertiary,#888); font-weight:500; background:var(--dsw-alias-bg-layer-2,#f6f6f6); }
.dsh-si-table code { font-size:11px; color:var(--dsw-alias-label-secondary,#555); }
.dsh-si-notes p { margin:0; font-size:12px; line-height:1.6; color:var(--dsw-alias-label-secondary,#666); }
@media (max-width:720px) { .dsh-si-header { padding:12px 14px 12px calc(14px + var(--dsh-frame-leading-clearance,0px)); } .dsh-si-body { padding:14px; } .dsh-si-stats { grid-template-columns:repeat(2,minmax(0,1fr)); } }
`

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        clientCtx = ctx
        translate = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'session-import: dictionaries')
        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 30,
          locale: NS,
          label: () => translate('panelTitle'),
        }, SessionImportIcon)), 'session-import: sidebar entry')
        ctx.effect(() => ctx.slots.inject('main', function* () {
          yield ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS }, SessionImportPage)
        }), 'session-import: page')
      },
    }
  },
})
