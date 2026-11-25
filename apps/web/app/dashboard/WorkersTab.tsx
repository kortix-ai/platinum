'use client';
// WORKERS — the folder a cell boots from, deployed through the API. The SAME
// chrome as the Sandboxes list, built from the SAME primitives (passed in via
// `ui` from page.tsx so nothing here invents a style): search box, framed
// data-table with the grayscale header, badge pills, skeleton rows, empty
// state, pager, and a row click that opens the shared Drawer with the full
// picture — every uploaded version (activate with one click), and the cells
// serving the worker with their state and actions. Nothing here asks anyone
// to type a version.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ToneBadge } from '@/components/tone-badge';
import { reportPageError } from '@/lib/page-error';
import { Alert as UiAlert } from '@/components/ui/feedback';
import { InlineError } from '@/components/inline-error';
import { Button } from '@/components/ui/button';
import { Frame } from '@/components/ui/data';
const h = React.createElement as any;

/** Newest first; the active version wins a tie so it is never buried. */
export function orderVersions(versions: any[]): any[] {
  return [...(versions || [])].sort((a, b) =>
    (b.uploaded_at ?? '').localeCompare(a.uploaded_at ?? '') || Number(!!b.active) - Number(!!a.active) || String(a.version).localeCompare(String(b.version)));
}

/** What an activation means for the cells that are running right now. */
export function activationHint(name: string, r: any): string {
  const n = Array.isArray(r?.cells) ? r.cells.length : 0;
  // restart_required is true only from a control plane older than celld 0.6.
  if (r?.restart_required && n) return `${name} → ${r.version} — restart ${n} cell${n === 1 ? '' : 's'} to load it (celld reads the version at boot)`;
  if (n) return `${name} → ${r?.version} — ${n} running cell${n === 1 ? '' : 's'} adopt${n === 1 ? 's' : ''} it within 30 s`;
  return `${name} → ${r?.version}`;
}

/**
 * The search box's decision, the way the Sandboxes list narrows its page:
 * case-insensitive, whitespace-trimmed. A worker matches when the query is a
 * substring of its name or script, or a PREFIX of its active version (versions
 * are hashes — someone types the first few characters they see in a deploy log).
 * An empty query keeps every row.
 */
export function filterWorkers(rows: any[], query: string): any[] {
  const list = Array.isArray(rows) ? rows : [];
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return list;
  return list.filter((w) =>
    String(w?.name ?? '').toLowerCase().includes(q) ||
    String(w?.script_name ?? '').toLowerCase().includes(q) ||
    String(w?.version ?? '').toLowerCase().startsWith(q));
}

const fmtBytes = (n: any) => (typeof n !== 'number' ? '—' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;
/** A command or literal inside a sentence — the dashboard's inline code, never backticks in prose. */
const code = (s: string) => h('code', { className: 'font-mono text-[12px] text-zinc-300 bg-zinc-900 px-1 py-0.5' }, s);

// ── cell logs — GET /v1/sandboxes/{id}/logs ──────────────────────────────
// The route's own bounds (apps/api/src/sandboxLogs.ts: DEFAULT_TAIL, MAX_TAIL).
// The client clamps so a request never earns a 400 for its tail.
export const LOG_TAIL_DEFAULT = 200;
export const LOG_TAIL_MAX = 2000;
export const LOG_TAILS = [200, 1000, 2000];
/** What a cell has before the first answer names its files; the answer's `sources` replaces it. */
export const CELL_LOG_SOURCES = ['celld', 'boot'];

export type LogsResponse = { source: string; path: string; sources: string[]; exists: boolean; lines: string[]; truncated: boolean };

/**
 * The query string for a log read. No source → the server picks (celld for a
 * cell), so the key is omitted rather than sent empty. The tail is always
 * explicit, an integer in [1, LOG_TAIL_MAX]; anything unusable (NaN, null,
 * '') means the default.
 */
export function logsQuery(source?: string | null, tail?: number | string | null): string {
  const src = String(source ?? '').trim();
  const raw = tail === null || tail === undefined || tail === '' ? NaN : Number(tail);
  const n = Number.isFinite(raw) ? Math.min(LOG_TAIL_MAX, Math.max(1, Math.floor(raw))) : LOG_TAIL_DEFAULT;
  return (src ? `?source=${encodeURIComponent(src)}&` : '?') + `tail=${n}`;
}

/**
 * The sandbox drawer's workspace tabs, by what the box can do. A cell (runtime
 * 'cell') has no terminal, files or snapshots — the runtime gate answers
 * 501 for those routes — so it gets Logs where Terminal would be and nothing
 * that would 501. Mobile prepends Overview (the details column becomes a tab).
 */
export function detailTabs(o: { isCell: boolean; mobile: boolean }): { id: string; label: string }[] {
  return [
    o.mobile ? { id: 'overview', label: 'Overview' } : null,
    ...(o.isCell
      ? [{ id: 'logs', label: 'Logs' }]
      : [{ id: 'terminal', label: 'Terminal' }, { id: 'files', label: 'Files' }]),
    { id: 'ports', label: 'Network' },
    o.isCell ? null : { id: 'snapshots', label: 'Snapshots' },
    { id: 'settings', label: 'Settings' },
  ].filter(Boolean) as { id: string; label: string }[];
}
/** The tab a freshly opened drawer shows: the details on a phone, else the thing the box is for. */
export const defaultDetailTab = (o: { isCell: boolean; mobile: boolean }): string => (o.mobile ? 'overview' : o.isCell ? 'logs' : 'terminal');

/** The tab to show: the one asked for when this box has it, else the default. */
export function resolveDetailTab(wanted: string | null, o: { isCell: boolean; mobile: boolean }): string {
  return wanted && detailTabs(o).some((t) => t.id === wanted) ? wanted : defaultDetailTab(o);
}

/** Whether a 409's `state` is one the start action can act on. */
export const canStartFrom = (state: any) => ['stopped', 'archived'].includes(String(state ?? 'stopped'));

/**
 * The line under an empty log block when the read failed — by status, in the
 * operator's words. 409 is not an error: the files are append-only, so the
 * history is there once the cell runs again.
 */
export function describeLogsError(status: number | undefined, body: any): string {
  const b = body && typeof body === 'object' ? body : {};
  switch (status) {
    case 409: {
      const state = String(b.state ?? 'stopped');
      return canStartFrom(state)
        ? `cell is ${state} — start it to read its logs`
        : `cell is ${state} — its logs are readable once it is running`;
    }
    case 400:
      return Array.isArray(b.sources) && b.sources.length
        ? `unknown log source — this cell has: ${b.sources.join(', ')}`
        : `bad request${b.error ? ` — ${b.error}` : ''}`;
    case 404: return 'cell not found — it may have been deleted';
    case 501: return "this cell's host cannot read logs yet (runtime_capability_unsupported)";
    case 429: return 'rate limited — wait a moment, then refresh';
    case 502: return 'the cell could not run the log read — refresh to try again';
    case 504: return 'the cell took too long to answer — refresh to try again';
    default:
      return typeof b.error === 'string' && b.error ? b.error : typeof body === 'string' && body ? body : status ? `HTTP ${status}` : 'request failed';
  }
}

/** The heading over the block: which file, how many lines, whether older lines were cut. */
export function logsTitle(res: Partial<LogsResponse> | null | undefined): string {
  if (!res) return '';
  const src = res.source || 'log';
  const where = res.path ? ` · ${res.path}` : '';
  if (res.exists === false) return `${src}${where} · no log file yet`;
  const n = Array.isArray(res.lines) ? res.lines.length : 0;
  if (n === 0) return `${src}${where} · empty`;
  return `${src}${where} · ${res.truncated ? `last ${plural(n, 'line')} — older lines cut` : plural(n, 'line')}`;
}

export function WorkersTab({ api, ui }: { api: any; ui: any }) {
  const { SortTh, useSorted, usePaged, TablePager, SearchInput, SkelRows, rowMemo, remRows, EmptyState, EaArt, IconBtn, Drawer, toast, confirm, fmtDate, stateColour } = ui;
  const [workers, setWorkers] = useState<any[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const visible = useMemo(() => filterWorkers(workers || [], query), [workers, query]);
  const { sorted, sort, onSort } = useSorted(visible, 'name', 'asc');
  const pg = usePaged(sorted, 25, `${sort.key}:${sort.dir}:${query}`);
  if (workers) remRows('wrk', workers.length);   // so the next load's skeleton matches this row count

  const load = useCallback(async () => {
    setRefreshing(true);
    try { setWorkers((await api.get('/v1/workers'))?.workers || []); setErr(''); }
    catch (e: any) { setErr(reportPageError(e, String(e?.message || e))); setWorkers((w) => w ?? []); }
    finally { setRefreshing(false); }
  }, [api]);
  useEffect(() => { load(); }, [load]);

  return h(React.Fragment, null,
    // Toolbar — the Sandboxes row: full-width search, then the controls. There is
    // no "+ New worker": a worker is created by deploying a project (the empty
    // state below shows the command); nothing else sits where the button would.
    h('div', { className: 'flex flex-wrap items-center gap-2 mb-4' },
      h('div', { className: 'w-full sm:w-[360px] sm:mr-auto' },
        h(SearchInput, { value: query, onChange: setQuery, placeholder: 'Search by name, script or version' }),
      ),
      workers && workers.length > 0 && h('span', { className: 'text-[12.5px] text-zinc-500 tabular-nums mr-1' },
        query.trim() ? `${visible.length} of ${plural(workers.length, 'worker')}` : plural(workers.length, 'worker')),
      h(IconBtn, { icon: 'refresh', label: refreshing ? 'Refreshing…' : 'Refresh', onClick: load, disabled: refreshing }),
    ),


    h(Frame, { className: 'overflow-x-auto' },
      h('table', { className: 'w-full data-table' },
        h('thead', { className: 'bg-zinc-950 text-zinc-500' },
          h('tr', null,
            h(SortTh, { sort, onSort, k: 'name',        label: 'worker' }),
            h('th', { className: 'text-left', scope: 'col' }, 'status'),
            h(SortTh, { sort, onSort, k: 'version',     label: 'active version' }),
            h(SortTh, { sort, onSort, k: 'cells',       label: 'cells', align: 'right' }),
          ),
        ),
        h('tbody', { className: 'divide-y divide-zinc-900' },
          workers === null
            ? SkelRows([{ w: 180 }, { type: 'badge' }, { w: 150 }, { w: 24, cls: 'text-right' }], rowMemo('wrk'))
            : sorted.length === 0
              ? h('tr', null, h('td', { colSpan: 4, className: 'py-10 text-center' },
                  workers.length === 0
                    ? h(EmptyState, {
                        art: EaArt.radar(),
                        title: 'No workers yet',
                        // Commands are <code>, never backticks in prose: the old hint rendered
                        // the backticks literally.
                        hint: h(React.Fragment, null,
                          'Run ', code('pt worker deploy'), ' in a wrangler project. It uploads the bundle through the API and activates it.',
                          h('br'), 'A cell created with ', code('worker: <name>'), ' boots from that worker.'),
                      })
                    : h('span', { className: 'text-zinc-500 text-[13px]' }, 'No worker matches that search.'),
                ))
              : pg.slice.map((w: any) => {
                const cells = Number(w.cells ?? 0);
                return h('tr', {
                  key: w.name,
                  onClick: () => setOpen(w.name),
                  className: 'cursor-pointer hover:bg-zinc-900/40',
                },
                  // The script under the name only when it differs (a worker is named after its script).
                  h('td', { className: 'text-[13px] max-w-[340px]' },
                    h('div', { className: 'truncate text-zinc-100', title: w.name }, w.name),
                    !w.script_name || w.script_name !== w.name
                      ? h('div', { className: 'truncate text-zinc-500 text-[12px]', title: w.script_name || undefined }, w.script_name ? `Script ${w.script_name}` : 'No script deployed')
                      : null),
                  h('td', { className: 'whitespace-nowrap' },
                    h(ToneBadge, { cls: w.version ? stateColour('running') : stateColour('stopped') }, w.version ? 'Active' : 'Not activated')),
                  h('td', { className: 'text-zinc-300 text-[12.5px] font-mono whitespace-nowrap' },
                    w.version || h('span', { className: 'text-zinc-600' }, '—')),
                  // A count, not a coloured badge: it includes stopped cells, so green would claim they run.
                  h('td', { className: 'text-right whitespace-nowrap tabular-nums text-[13px] ' + (cells > 0 ? 'text-zinc-200' : 'text-zinc-600') }, cells),
                );
              }),
        ),
      ),
    ),
    // Hidden by TablePager itself when everything fits on one page.
    workers && workers.length > 0 && h(TablePager, { ...pg, noun: 'worker', nounPlural: 'workers' }),

    open ? h(WorkerDetail, { api, name: open, ui, onClose: () => setOpen(null), onChanged: load }) : null,
  );
}

function WorkerDetail({ api, name, ui, onClose, onChanged }: any) {
  const { Drawer, IconBtn, SkelRows, toast, confirm, fmtDate, stateColour } = ui;
  const [detail, setDetail] = useState<any | null>(null);
  const [versions, setVersions] = useState<any[] | null>(null);
  const [cells, setCells] = useState<any[] | null>(null);
  const [busy, setBusy] = useState<string>('');
  const [err, setErr] = useState('');
  const [logsFor, setLogsFor] = useState<string | null>(null);   // the cell whose logs panel is open below the table

  const load = useCallback(async () => {
    setErr('');
    const [d, v] = await Promise.all([
      api.get(`/v1/workers/${encodeURIComponent(name)}`).catch((e: any) => { setErr(String(e?.message || e)); return null; }),
      api.get(`/v1/workers/${encodeURIComponent(name)}/versions`).catch(() => ({ versions: [] })),
    ]);
    setDetail(d); setVersions(v?.versions || []);
    // The cells' own rows: state and creation time, the way the Sandboxes page has them.
    const ids: string[] = (d?.cells || []).map((c: any) => c.id);
    const rows = await Promise.all(ids.map((id) => api.get(`/v1/sandboxes/${id}`).catch(() => ({ id, state: (d.cells.find((c: any) => c.id === id) || {}).state }))));
    setCells(rows);
  }, [api, name]);
  useEffect(() => { setDetail(null); setVersions(null); setCells(null); load(); }, [load]);

  const act = async (label: string, fn: () => Promise<any>, after?: (r: any) => void) => {
    setBusy(label); setErr('');
    try { const r = await fn(); after?.(r); await load(); onChanged?.(); }
    catch (e: any) { setErr(String(e?.message || e)); }
    finally { setBusy(''); }
  };
  const activate = (version: string) => act(`activate:${version}`,
    () => api.post(`/v1/workers/${encodeURIComponent(name)}/activate`, { version }),
    (r) => toast?.(activationHint(name, r)));
  const cellAction = async (c: any, what: 'start' | 'stop' | 'delete') => {
    if (what === 'delete' && !(await confirm?.({ title: `Delete cell ${c.id}?`, body: 'Its state stays in the bucket; the cell itself is gone.', confirmLabel: 'Delete', danger: true }))) return;
    await act(`${what}:${c.id}`, () => what === 'delete' ? api.del(`/v1/sandboxes/${c.id}`) : api.post(`/v1/sandboxes/${c.id}/${what}`, {}));
  };

  const ordered = useMemo(() => orderVersions(versions || []), [versions]);
  // A worker's versions normally share its script; the column shows only when one differs.
  const mixedScripts = ordered.some((v: any) => v.script_name && v.script_name !== (detail?.script_name || name));
  const running = (cells || []).filter((c: any) => c.state === 'running').length;
  const total = cells ? cells.length : (detail?.cells || []).length;
  // Resolved against the CURRENT rows, so a deleted cell's panel goes with its row.
  const logCell = logsFor ? (cells || []).find((c: any) => c.id === logsFor) : null;

  // The SandboxDetail drawer's own building blocks — same classes, same rhythm.
  const kv = (label: string, val: any, opts?: { mono?: boolean }) => h('div', { key: label, className: 'flex items-center justify-between gap-4 py-1.5 text-[12.5px]' },
    h('span', { className: 'text-zinc-500 shrink-0' }, label),
    h('span', { className: 'flex items-center min-w-0 justify-end ' + (opts?.mono ? 'font-mono text-zinc-300 text-[12px]' : 'text-zinc-200') },
      h('span', { className: 'truncate' }, val ?? h('span', { className: 'text-zinc-600' }, '—'))));
  // A card per section: a head row (title, count) over a table that runs edge to edge, the Runners pages' card.
  const section = (title: string, body: any, meta?: any, bare = false) => bare
    ? h('section', { className: 'mt-5', 'aria-label': title }, body)
    : h(Frame, { render: h('section'), className: 'mt-5 overflow-hidden', 'aria-label': title },
        h('div', { className: 'flex items-center gap-2 min-h-[44px] px-[14px] border-b border-zinc-900' },
          h('h3', { className: 'text-[13px] font-medium text-zinc-200 m-0' }, title),
          meta != null ? h('span', { className: 'text-[12px] text-zinc-500 tabular-nums' }, meta) : null),
        body);
  const skelLine = (w: number) => h('span', { className: 'skeleton skel-line', style: { width: w + 'px' } });
  const stat = (label: string, value: any, sub?: any) => h('div', { key: label, className: 'px-4 py-3 min-w-0' },
    h('div', { className: 'text-[12px] text-zinc-500' }, label),
    h('div', { className: 'mt-1 text-[18px] leading-7 text-zinc-100 truncate' }, value),
    sub ? h('div', { className: 'text-[12px] text-zinc-500 truncate' }, sub) : null);
  const table = (head: any[], body: any) => h('div', { className: 'overflow-x-auto' },
    h('table', { className: 'w-full data-table' },
      h('thead', { className: 'text-zinc-500' }, h('tr', null, ...head)),
      h('tbody', { className: 'divide-y divide-zinc-900' }, body)));
  const th = (label: string, right = false) => h('th', { key: label || '·', className: right ? 'text-right' : 'text-left' }, label);
  const emptyRow = (cols: number, text: any) => h('tr', null, h('td', { colSpan: cols, className: 'py-8 text-center text-zinc-500 text-[12px]' }, text));

  const body = h('div', null,
    h(InlineError, { msg: err, busy: !!busy, alert: true, className: 'mb-3' }),
    detail === null
      ? h('div', { className: 'space-y-3 py-1' }, skelLine(260), skelLine(200), skelLine(180), skelLine(220))
      : h(Frame, { className: 'grid grid-cols-1 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-zinc-900' },
          stat('Active version', detail?.version
            ? h('span', { className: 'font-mono text-[14px]' }, detail.version)
            : h(ToneBadge, { cls: stateColour('stopped') }, 'Not activated'),
            detail?.script_name && detail.script_name !== name ? `Script ${detail.script_name}` : null),
          stat('Cells', h('span', { className: 'tabular-nums' }, `${running} running`), `${total} in all`),
          stat('Folder', detail?.prefix ? h('span', { className: 'font-mono text-[13px]', title: detail.prefix }, detail.prefix) : h('span', { className: 'text-zinc-600' }, '—'))),

    section('Versions', table(
      [th('version'), ...(mixedScripts ? [th('script')] : []), th('size'), th('uploaded'), th('', true)],
      versions === null
        ? SkelRows([{ w: 150 }, { w: 60 }, { w: 130 }, { type: 'btns', n: 1, cls: 'text-right' }], 3)
        : ordered.length === 0
          ? emptyRow(5, h(React.Fragment, null, 'Nothing uploaded yet. Run ', code('pt worker deploy'), ' in the project to upload and activate the first version.'))
          : ordered.map((v: any) => h('tr', { key: v.version },
              h('td', { className: 'font-mono text-zinc-200 text-[13px]' }, v.version),
              mixedScripts ? h('td', { className: 'font-mono text-zinc-400 text-[13px]' }, v.script_name || '—') : null,
              h('td', { className: 'tabular-nums text-zinc-400 text-[13px] whitespace-nowrap' }, fmtBytes(v.bytes)),
              h('td', { className: 'text-zinc-400 text-[13px] whitespace-nowrap' }, v.uploaded_at ? (fmtDate ? fmtDate(v.uploaded_at) : v.uploaded_at) : h('span', { className: 'text-zinc-600' }, '—')),
              h('td', { className: 'text-right whitespace-nowrap' }, v.active
                ? h(ToneBadge, { cls: stateColour('running') }, 'Active')
                : h(Button, { variant: 'secondary', size: 'sm', disabled: !!busy, onClick: () => activate(v.version) },
                    busy === `activate:${v.version}` ? 'Activating…' : 'Activate'))))), versions ? ordered.length : null),

    section('Cells', table(
      [th('cell'), th('state'), th('created'), th('actions', true)],
      cells === null
        ? SkelRows([{ w: 200 }, { type: 'badge' }, { w: 130 }, { type: 'btns', n: 3, cls: 'text-right' }], Math.max(1, Math.min(6, total || 2)))
        : cells.length === 0
          ? emptyRow(4, h(React.Fragment, null, 'No cells. ', code(`POST /v1/sandboxes {"runtime":"cell","worker":"${name}"}`), ' boots one from the active version.'))
          : cells.map((c: any) => {
              const isRunning = c.state === 'running';
              const created = c.created_at || c.createdAt;
              return h('tr', { key: c.id, className: logsFor === c.id ? 'bg-zinc-900/40' : undefined },
                h('td', { className: 'text-[13px] max-w-[300px]' },
                  h('div', { title: (c.name ? c.name + '  ·  ' : '') + c.id, className: 'truncate ' + (c.name ? 'text-zinc-100' : 'text-zinc-400 font-mono text-[12px]') }, c.name || c.id)),
                h('td', null, h(ToneBadge, { cls: stateColour(c.state) }, c.state || '?')),
                h('td', { className: 'text-zinc-500 text-[13px] whitespace-nowrap' }, created ? (fmtDate ? fmtDate(created) : created) : h('span', { className: 'text-zinc-600' }, '—')),
                // Logs, then the start/stop toggle, on EVERY row so the column never
                // shifts, then delete — the Sandboxes list's action column, with the
                // log read where its terminal sits. Logs stays enabled on a stopped
                // cell: the panel says so and offers the start.
                h('td', { className: 'text-right whitespace-nowrap' },
                  // A labelled button, not an icon: the log read is the one thing an
                  // operator opens a cell for (a cell has no terminal), so it is named.
                  h(Button, {
                    variant: logsFor === c.id ? 'primary' : 'secondary', size: 'sm', className: 'mr-1', 'aria-pressed': logsFor === c.id,
                    title: 'The cell\'s celld and boot logs, below the table', onClick: () => setLogsFor(logsFor === c.id ? null : c.id),
                  }, logsFor === c.id ? 'Hide logs' : 'Logs'),
                  isRunning
                    ? h(IconBtn, { icon: 'pause',  label: busy === `stop:${c.id}` ? 'Stopping…' : 'Stop cell',  disabled: !!busy, onClick: () => cellAction(c, 'stop') })
                    : h(IconBtn, { icon: 'resume', label: busy === `start:${c.id}` ? 'Starting…' : (['stopped', 'archived'].includes(c.state) ? 'Start cell' : `Cannot start while ${c.state || 'in transition'}`), disabled: !!busy || !['stopped', 'archived'].includes(c.state), onClick: () => cellAction(c, 'start') }),
                  h(IconBtn, { icon: 'trash', label: busy === `delete:${c.id}` ? 'Deleting…' : 'Delete cell', danger: true, disabled: !!busy, onClick: () => cellAction(c, 'delete') })));
            })), cells ? `${running} running of ${cells.length}` : null),

    // One cell's logs, under the table that named it. Keyed on the cell so
    // picking another row starts the panel over (its own source and tail).
    logCell
      ? section('Logs', h(CellLogs, {
          key: logCell.id, api, ui, cell: logCell, busy,
          onStart: () => cellAction(logCell, 'start'),
          onClose: () => setLogsFor(null),
        }), null, true)
      : null,

    detail?.version && running > 0
      ? h('div', { className: 'mt-4 text-[11px] text-zinc-600' }, 'Running cells pick up the active version within 30 s, without a restart. A cell on a template older than celld 0.6 loads it at its next boot.')
      : null,
  );
  return h(Drawer, { title: name, subtitle: detail?.version ? null : 'No active version', onClose, width: 'min(880px, 92vw)' }, body);
}

// The per-cell log panel — GET /v1/sandboxes/{id}/logs rendered the way the
// onboarding CodeBlock renders code: a black framed <pre>, newest line at the
// bottom. Source tabs and the tail are the shared Segmented; refresh is a
// click, auto-refresh (5 s) is off by default — reading a log does not keep an
// idle cell awake, so nothing here polls unless asked to.
export function CellLogs({ api, cell, ui, busy, onStart, onClose }: any) {
  const { Segmented, IconBtn } = ui;
  const [source, setSource] = useState<string | null>(null);   // null → the server's default (celld for a cell)
  const [tail, setTail] = useState<number>(LOG_TAIL_DEFAULT);
  const [auto, setAuto] = useState(false);
  const [res, setRes] = useState<LogsResponse | null>(null);
  const [fail, setFail] = useState<{ status?: number; body?: any } | null>(null);
  const [sources, setSources] = useState<string[]>(CELL_LOG_SOURCES);   // replaced by the first answer's list
  const [loading, setLoading] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const preRef = useRef<HTMLPreElement | null>(null);
  const stick = useRef(true);        // follow the newest line until the operator scrolls up to read
  const inflight = useRef(false);    // the 5 s tick skips a beat rather than stacking reads
  const seq = useRef(0);             // a tab/tail change supersedes the read in flight

  const load = useCallback(async () => {
    const my = ++seq.current;
    inflight.current = true; setLoading(true);
    try {
      // quiet: the panel renders the failure itself — the API helper's toast would double it.
      const r = await api.get(`/v1/sandboxes/${encodeURIComponent(cell.id)}/logs${logsQuery(source, tail)}`, { quiet: true });
      if (my !== seq.current) return;
      setRes(r); setFail(null);
      if (Array.isArray(r?.sources) && r.sources.length) setSources(r.sources);
    } catch (e: any) {
      if (my !== seq.current) return;
      setFail({ status: e?.status, body: e?.body });
      if (Array.isArray(e?.body?.sources) && e.body.sources.length) setSources(e.body.sources);   // a 400 names the real ones
    } finally {
      if (my === seq.current) { inflight.current = false; setLoading(false); }
    }
  }, [api, cell.id, source, tail]);

  // A new file or a new tail is a new read: drop what is shown, follow the tail again.
  useEffect(() => { stick.current = true; setRes(null); setFail(null); load(); }, [load]);
  // The cell came up (its row reloaded after a start): the 409 panel is stale.
  useEffect(() => { if (cell.state === 'running' && fail?.status === 409) load(); }, [cell.state]);
  useEffect(() => {
    if (!auto) return;
    const t = setInterval(() => { if (!inflight.current) load(); }, 5000);
    return () => clearInterval(t);
  }, [auto, load]);
  useEffect(() => { rootRef.current?.scrollIntoView?.({ block: 'nearest' }); }, [cell.id]);
  useEffect(() => {
    const el = preRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [res]);
  const onScroll = () => {
    const el = preRef.current;
    if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  };

  const stopped = fail?.status === 409;
  const lines = res?.lines || [];
  // One segment's look, for the on/off control beside the Segmented strips.
  const segBtn = 'frame px-3 py-1 leading-5 text-[12px] whitespace-nowrap transition-colors ';
  const skelLine = (w: number, k: number) => h('span', { key: k, className: 'skeleton skel-line', style: { width: w + 'px' } });

  return h('div', { ref: rootRef },
    h('div', { className: 'flex flex-wrap items-center gap-2 mb-2' },
      h('span', { className: 'font-mono text-[12px] text-zinc-300 truncate max-w-[240px]', title: cell.id }, cell.name || cell.id),
      res?.source ? h(ToneBadge, { cls: 'b-arch' }, res.source) : null,
      h('span', { className: 'flex-1' }),
      h(Segmented, { ariaLabel: 'log file', options: sources.map((s) => ({ key: s, label: s })), value: source ?? res?.source ?? sources[0], onChange: setSource }),
      h(Segmented, { ariaLabel: 'lines', options: LOG_TAILS.map((n) => ({ key: n, label: String(n) })), value: tail, onChange: setTail }),
      h('button', {
        type: 'button', 'aria-pressed': auto, onClick: () => setAuto(!auto), title: auto ? 'auto-refresh is on — every 5 s' : 'refresh every 5 s while on',
        className: segBtn + (auto ? 'seg-on' : 'text-zinc-400 hover:text-zinc-100'),
      }, auto ? 'auto · 5 s' : 'auto'),
      h(IconBtn, { icon: 'refresh', label: loading ? 'refreshing…' : 'refresh', onClick: load, disabled: loading }),
      h(IconBtn, { icon: 'close', label: 'close logs', onClick: onClose }),
    ),

    stopped
      // Not an error: the files are append-only, so the history is there once it runs again.
      ? h(Frame, { className: 'bg-black px-4 py-6 text-center' },
          h('div', { className: 'text-zinc-300 text-[13px]' }, describeLogsError(409, fail?.body)),
          h('div', { className: 'text-zinc-600 text-[11px] mt-1' }, 'the log files are append-only — what was written is still there once it runs'),
          canStartFrom(fail?.body?.state)
            ? h(Button, {
                variant: 'primary', className: 'mt-3', disabled: !!busy,
                onClick: async () => { await onStart?.(); load(); },
              }, busy === `start:${cell.id}` ? 'starting…' : 'start cell')
            : null)
      : h(React.Fragment, null,
          fail ? h(UiAlert, { variant: 'destructive', className: 'mb-2' }, describeLogsError(fail.status, fail.body)) : null,
          res === null
            ? (fail ? null : h(Frame, { className: 'bg-black px-3 py-3 space-y-3' }, skelLine(320, 0), skelLine(260, 1), skelLine(410, 2), skelLine(180, 3)))
            : h(React.Fragment, null,
                h('div', { className: 'flex items-center justify-between gap-3 text-[11px] text-zinc-500 font-mono mb-1' },
                  h('span', { className: 'truncate' }, logsTitle(res)),
                  res.truncated
                    ? h('span', { className: 'text-zinc-600 shrink-0' }, tail < LOG_TAIL_MAX ? 'older lines cut — raise the tail to see more' : `older lines cut — ${LOG_TAIL_MAX} is the most one read returns`)
                    : null),
                h(Frame, {
                  render: h('pre', { ref: preRef }), onScroll,
                  className: 'bg-black font-mono text-[12px] leading-5 text-zinc-200 px-3 py-2 overflow-auto whitespace-pre',
                  style: { maxHeight: 380, minHeight: 120 },
                },
                  res.exists === false
                    ? h('span', { className: 'text-zinc-600' }, 'no log file yet — the cell has not written to this one')
                    : lines.length === 0
                      ? h('span', { className: 'text-zinc-600' }, 'the file is empty')
                      : lines.join('\n')))),
  );
}
