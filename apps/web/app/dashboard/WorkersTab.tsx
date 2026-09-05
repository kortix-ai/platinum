'use client';
// WORKERS — the folder a cell boots from, deployed through the API. The SAME
// chrome as the Sandboxes list, built from the SAME primitives (passed in via
// `ui` from page.tsx so nothing here invents a style): search box, framed
// data-table with the grayscale header, badge pills, skeleton rows, empty
// state, pager, and a row click that opens the shared Drawer with the full
// picture — every uploaded version (activate with one click), and the cells
// serving the worker with their state and actions. Nothing here asks anyone
// to type a version.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
const h = React.createElement as any;

/** Newest first; the active version wins a tie so it is never buried. */
export function orderVersions(versions: any[]): any[] {
  return [...(versions || [])].sort((a, b) =>
    (b.uploaded_at ?? '').localeCompare(a.uploaded_at ?? '') || Number(!!b.active) - Number(!!a.active) || String(a.version).localeCompare(String(b.version)));
}

/** What an activation means for the cells that are running right now. */
export function activationHint(name: string, r: any): string {
  const n = Array.isArray(r?.cells) ? r.cells.length : 0;
  if (r?.restart_required && n) return `${name} → ${r.version} — restart ${n} cell${n === 1 ? '' : 's'} to load it (celld reads the version at boot)`;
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
    catch (e: any) { setErr(String(e?.message || e)); setWorkers((w) => w ?? []); }
    finally { setRefreshing(false); }
  }, [api]);
  useEffect(() => { load(); }, [load]);

  return h(React.Fragment, null,
    // Toolbar — the Sandboxes row: full-width search, then the controls. There is
    // no "+ New worker": a worker is created by `pt worker deploy`, so that hint
    // sits where the primary button would.
    h('div', { className: 'flex flex-wrap items-center gap-2 mb-4' },
      h('div', { className: 'flex-1 min-w-[260px]' },
        h(SearchInput, { value: query, onChange: setQuery, placeholder: 'search workers…' }),
      ),
      h('span', { className: 'text-[12px] text-zinc-500 whitespace-nowrap hidden sm:inline' }, 'deploy with `pt worker deploy` — no storage credentials'),
      h(IconBtn, { icon: 'refresh', label: refreshing ? 'refreshing…' : 'refresh', onClick: load, disabled: refreshing }),
    ),

    err && h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[13px] px-3 py-2 mb-4' }, err),

    h('div', { className: 'frame overflow-x-auto' },
      h('table', { className: 'w-full data-table' },
        h('thead', { className: 'bg-zinc-950 text-zinc-500' },
          h('tr', null,
            h(SortTh, { sort, onSort, k: 'name',        label: 'worker' }),
            h(SortTh, { sort, onSort, k: 'script_name', label: 'script' }),
            h(SortTh, { sort, onSort, k: 'version',     label: 'version' }),
            h(SortTh, { sort, onSort, k: 'cells',       label: 'cells', align: 'right' }),
          ),
        ),
        h('tbody', { className: 'divide-y divide-zinc-900' },
          workers === null
            ? SkelRows([{ w: 180 }, { w: 140 }, { w: 150 }, { type: 'badge', w: 56, cls: 'text-right' }], rowMemo('wrk'))
            : sorted.length === 0
              ? h('tr', null, h('td', { colSpan: 4, className: 'py-10 text-center' },
                  workers.length === 0
                    ? h(EmptyState, {
                        art: EaArt.radar(),
                        title: 'No workers yet.',
                        hint: '`pt worker deploy` in a wrangler project creates the first one; a cell created with `worker: <name>` boots from it.',
                      })
                    : h('span', { className: 'text-zinc-500' }, 'no matches'),
                ))
              : pg.slice.map((w: any) => {
                const cells = Number(w.cells ?? 0);
                return h('tr', {
                  key: w.name,
                  onClick: () => setOpen(w.name),
                  className: 'cursor-pointer hover:bg-zinc-900/40',
                },
                  h('td', { className: 'text-[13px] max-w-[300px]' },
                    h('div', { className: 'truncate text-zinc-100 font-mono', title: w.name }, w.name)),
                  h('td', { className: 'text-zinc-400 text-[13px] font-mono max-w-[190px]' },
                    h('div', { className: 'truncate', title: w.script_name || '' }, w.script_name || '—')),
                  h('td', { className: 'text-zinc-300 text-[13px] font-mono whitespace-nowrap' },
                    w.version
                      ? h('span', { title: 'active version' }, w.version)
                      : h('span', { className: 'badge ' + stateColour('stopped'), title: 'no version has been activated yet' }, 'never activated')),
                  h('td', { className: 'text-right whitespace-nowrap' },
                    h('span', { className: 'badge ' + (cells > 0 ? stateColour('running') : stateColour('stopped')), title: 'cells booting from this worker (any state)' },
                      plural(cells, 'cell'))),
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
  const running = (cells || []).filter((c: any) => c.state === 'running').length;
  const total = cells ? cells.length : (detail?.cells || []).length;

  // The SandboxDetail drawer's own building blocks — same classes, same rhythm.
  const kv = (label: string, val: any, opts?: { mono?: boolean }) => h('div', { key: label, className: 'flex items-center justify-between gap-4 py-1.5 text-[12.5px]' },
    h('span', { className: 'text-zinc-500 shrink-0' }, label),
    h('span', { className: 'flex items-center min-w-0 justify-end ' + (opts?.mono ? 'font-mono text-zinc-300 text-[12px]' : 'text-zinc-200') },
      h('span', { className: 'truncate' }, val ?? h('span', { className: 'text-zinc-600' }, '—'))));
  const section = (title: string | null, body: any) => h('div', { className: 'border-t border-zinc-900 pt-3 mt-3' },
    title ? h('div', { className: 'text-[10px] uppercase tracking-wider text-zinc-600 mb-1.5' }, title) : null, body);
  const skelLine = (w: number) => h('span', { className: 'skeleton skel-line', style: { width: w + 'px' } });
  const table = (head: any[], body: any) => h('div', { className: 'frame overflow-x-auto' },
    h('table', { className: 'w-full data-table' },
      h('thead', { className: 'bg-zinc-950 text-zinc-500' }, h('tr', null, ...head)),
      h('tbody', { className: 'divide-y divide-zinc-900' }, body)));
  const th = (label: string, right = false) => h('th', { key: label || '·', className: right ? 'text-right' : 'text-left' }, label);
  const emptyRow = (cols: number, text: string) => h('tr', null, h('td', { colSpan: cols, className: 'py-8 text-center text-zinc-500 text-[12px]' }, text));

  const body = h('div', null,
    err ? h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[12px] px-3 py-2 mb-3' }, err) : null,
    detail === null
      ? h('div', { className: 'space-y-3 py-1' }, skelLine(260), skelLine(200), skelLine(180), skelLine(220))
      : h('div', null,
          kv('worker', name, { mono: true }),
          kv('script', detail?.script_name, { mono: true }),
          kv('active version', detail?.version, { mono: true }),
          kv('folder', detail?.prefix, { mono: true }),
          kv('cells', h('span', { className: 'inline-flex items-center gap-1' },
            h('span', { className: 'badge ' + (running > 0 ? stateColour('running') : stateColour('stopped')) }, `${running} running`),
            h('span', { className: 'badge ' + stateColour('stopped') }, `${total} total`)))),

    section('versions', table(
      [th('version'), th('script'), th('size'), th('uploaded'), th('', true)],
      versions === null
        ? SkelRows([{ w: 150 }, { w: 120 }, { w: 60 }, { w: 130 }, { type: 'btns', n: 1, cls: 'text-right' }], 3)
        : ordered.length === 0
          ? emptyRow(5, 'nothing uploaded yet — `pt worker deploy` in the project uploads and activates the first version')
          : ordered.map((v: any) => h('tr', { key: v.version },
              h('td', { className: 'font-mono text-zinc-200 text-[13px]' }, v.version),
              h('td', { className: 'font-mono text-zinc-400 text-[13px]' }, v.script_name || '—'),
              h('td', { className: 'tabular-nums text-zinc-400 text-[13px] whitespace-nowrap' }, fmtBytes(v.bytes)),
              h('td', { className: 'text-zinc-400 text-[13px] whitespace-nowrap' }, v.uploaded_at ? (fmtDate ? fmtDate(v.uploaded_at) : v.uploaded_at) : h('span', { className: 'text-zinc-600' }, '—')),
              h('td', { className: 'text-right whitespace-nowrap' }, v.active
                ? h('span', { className: 'badge ' + stateColour('running') }, 'active')
                : h('button', { className: 'btn-secondary text-[12px]', disabled: !!busy, onClick: () => activate(v.version) },
                    busy === `activate:${v.version}` ? 'activating…' : 'activate')))))),

    section('cells', table(
      [th('cell'), th('state'), th('created'), th('actions', true)],
      cells === null
        ? SkelRows([{ w: 200 }, { type: 'badge' }, { w: 130 }, { type: 'btns', n: 2, cls: 'text-right' }], Math.max(1, Math.min(6, total || 2)))
        : cells.length === 0
          ? emptyRow(4, 'no cells — `POST /v1/sandboxes {"runtime":"cell","worker":"' + name + '"}` boots one from the active version')
          : cells.map((c: any) => {
              const isRunning = c.state === 'running';
              const created = c.created_at || c.createdAt;
              return h('tr', { key: c.id },
                h('td', { className: 'text-[13px] max-w-[300px]' },
                  h('div', { title: (c.name ? c.name + '  ·  ' : '') + c.id, className: 'truncate ' + (c.name ? 'text-zinc-100' : 'text-zinc-400 font-mono text-[12px]') }, c.name || c.id)),
                h('td', null, h('span', { className: 'badge ' + stateColour(c.state) }, c.state || '?')),
                h('td', { className: 'text-zinc-500 text-[13px] whitespace-nowrap' }, created ? (fmtDate ? fmtDate(created) : created) : h('span', { className: 'text-zinc-600' }, '—')),
                // Start/stop toggle on EVERY row so the column never shifts, then
                // delete — the Sandboxes list's action column, minus the terminal.
                h('td', { className: 'text-right whitespace-nowrap' },
                  isRunning
                    ? h(IconBtn, { icon: 'pause',  label: busy === `stop:${c.id}` ? 'stopping…' : 'stop',  disabled: !!busy, onClick: () => cellAction(c, 'stop') })
                    : h(IconBtn, { icon: 'resume', label: busy === `start:${c.id}` ? 'starting…' : (['stopped', 'archived'].includes(c.state) ? 'start' : `cannot start while ${c.state || 'in transition'}`), disabled: !!busy || !['stopped', 'archived'].includes(c.state), onClick: () => cellAction(c, 'start') }),
                  h(IconBtn, { icon: 'trash', label: busy === `delete:${c.id}` ? 'deleting…' : 'delete', danger: true, disabled: !!busy, onClick: () => cellAction(c, 'delete') })));
            }))),

    detail?.version && running > 0
      ? h('div', { className: 'mt-4 text-[11px] text-zinc-600' }, 'celld 0.3.0 reads the active version when a cell boots: after activating a new version, stop and start the cells above to load it.')
      : null,
  );
  return h(Drawer, { title: 'Worker details', subtitle: name, onClose, width: 'min(980px, 92vw)' }, body);
}
