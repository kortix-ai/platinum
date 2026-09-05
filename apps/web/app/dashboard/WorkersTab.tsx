'use client';
// WORKERS — the folder a cell boots from, deployed through the API. The SAME
// shape as the Sandboxes page: header, sortable table, empty state, and a row
// click that opens the shared Drawer with the full picture — every uploaded
// version (activate with one click), and the cells serving the worker with
// their state and actions. Nothing here asks anyone to type a version.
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

const fmtBytes = (n: any) => (typeof n !== 'number' ? '—' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

export function WorkersTab({ api, ui }: { api: any; ui: any }) {
  const { SortTh, useSorted, EmptyState, EaArt, IconBtn, Drawer, toast, confirm, fmtDate } = ui;
  const [workers, setWorkers] = useState<any[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const { sorted, sort, onSort } = useSorted(workers || [], 'name', 'asc');

  const load = useCallback(async () => {
    setRefreshing(true);
    try { setWorkers((await api.get('/v1/workers'))?.workers || []); setErr(''); }
    catch (e: any) { setErr(String(e?.message || e)); setWorkers((w) => w ?? []); }
    finally { setRefreshing(false); }
  }, [api]);
  useEffect(() => { load(); }, [load]);

  const dot = (w: any) => h('span', {
    className: `inline-block w-2 h-2 rounded-full mr-2 ${w.version ? 'bg-emerald-400' : 'bg-zinc-600'}`,
    title: w.version ? 'a version is active' : 'never activated',
  });
  const skeleton = h('tbody', null, [0, 1, 2].map((i) => h('tr', { key: i, className: 'animate-pulse' },
    [180, 120, 160, 40].map((w, j) => h('td', { key: j, className: 'py-2 pr-3' }, h('div', { className: 'h-3 rounded bg-zinc-800', style: { width: w } }))))));

  return h('div', { className: 'space-y-4' },
    h('div', { className: 'flex items-center justify-between' },
      h('div', { className: 'flex items-baseline gap-3' },
        h('h2', { className: 'text-[15px] font-medium text-zinc-100' }, 'Workers'),
        workers ? h('span', { className: 'text-[12px] text-zinc-500 tabular-nums' }, `${workers.length} total`) : null),
      h('div', { className: 'flex items-center gap-3' },
        h('span', { className: 'text-[12px] text-zinc-500' }, 'deploy with `pt worker deploy` — no storage credentials'),
        h(IconBtn, { icon: 'refresh', label: refreshing ? 'refreshing…' : 'refresh', onClick: load, disabled: refreshing }))),
    err ? h('div', { className: 'text-[12px] text-red-400' }, err) : null,
    workers && workers.length === 0
      ? h(EmptyState, { art: EaArt.radar(), title: 'No workers yet.',
          hint: '`pt worker deploy` in a wrangler project creates the first one; a cell created with `worker: <name>` boots from it.' })
      : h('div', { className: 'table-scroll' }, h('table', { className: 'w-full text-[13px] data-table' },
        h('thead', { className: 'text-zinc-500' }, h('tr', { className: 'text-left' },
          h(SortTh, { sort, onSort, k: 'name',        label: 'worker' }),
          h(SortTh, { sort, onSort, k: 'script_name', label: 'script' }),
          h(SortTh, { sort, onSort, k: 'version',     label: 'version' }),
          h(SortTh, { sort, onSort, k: 'cells',       label: 'cells', align: 'right' }))),
        workers === null ? skeleton : h('tbody', { className: 'divide-y divide-zinc-900' }, sorted.map((w: any) =>
          h('tr', { key: w.name, className: 'cursor-pointer hover:bg-zinc-900/40', onClick: () => setOpen(w.name) },
            h('td', { className: 'py-2 pr-3 text-zinc-100 font-mono' }, dot(w), w.name),
            h('td', { className: 'py-2 pr-3 text-zinc-400 font-mono' }, w.script_name || '—'),
            h('td', { className: 'py-2 pr-3 text-zinc-300 font-mono' }, w.version || h('span', { className: 'text-zinc-600' }, 'never activated')),
            h('td', { className: 'py-2 pr-3 text-right tabular-nums text-zinc-400' }, String(w.cells ?? 0))))))),
    open ? h(WorkerDetail, { api, name: open, Drawer, toast, confirm, fmtDate, onClose: () => setOpen(null), onChanged: load }) : null,
  );
}

function WorkerDetail({ api, name, Drawer, toast, confirm, fmtDate, onClose, onChanged }: any) {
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
  const kv = (label: string, val: any) => h('div', { key: label, className: 'flex items-center justify-between gap-4 py-1.5 text-[12.5px]' },
    h('span', { className: 'text-zinc-500 shrink-0' }, label),
    h('span', { className: 'text-zinc-200 font-mono truncate' }, val ?? h('span', { className: 'text-zinc-600' }, '—')));
  const section = (title: string, body: any) => h('div', { className: 'border-t border-zinc-900 pt-3 mt-4' },
    h('div', { className: 'text-[10px] uppercase tracking-wider text-zinc-600 mb-2' }, title), body);
  const badge = (text: string, cls: string) => h('span', { className: `inline-flex items-center border px-2 py-0.5 text-[11px] ${cls}` }, text);
  const stateCls = (s: string) => s === 'running' ? 'border-emerald-900 text-emerald-300' : s === 'stopped' ? 'border-zinc-700 text-zinc-300' : 'border-amber-900 text-amber-300';
  const pulse = (w: number) => h('div', { className: 'h-3 rounded bg-zinc-800 animate-pulse', style: { width: w } });

  const body = h('div', { className: 'p-5 overflow-y-auto' },
    err ? h('div', { className: 'text-[12px] text-red-400 mb-3' }, err) : null,
    detail === null ? h('div', { className: 'space-y-2' }, pulse(260), pulse(200), pulse(180)) : h(React.Fragment, null,
      kv('worker', name),
      kv('script', detail?.script_name),
      kv('active version', detail?.version),
      kv('folder', detail?.prefix),
      kv('cells', String((detail?.cells || []).length))),
    section('versions', versions === null ? pulse(320) : ordered.length === 0
      ? h('div', { className: 'text-[12px] text-zinc-500' }, 'nothing uploaded yet — `pt worker deploy` in the project uploads and activates the first version')
      : h('table', { className: 'w-full text-[12.5px] data-table' },
          h('thead', { className: 'text-zinc-500' }, h('tr', { className: 'text-left' },
            h('th', { className: 'py-1 pr-3 font-normal' }, 'version'), h('th', { className: 'py-1 pr-3 font-normal' }, 'script'),
            h('th', { className: 'py-1 pr-3 font-normal' }, 'size'), h('th', { className: 'py-1 pr-3 font-normal' }, 'uploaded'), h('th', { className: 'py-1 pr-3 font-normal text-right' }, ''))),
          h('tbody', { className: 'divide-y divide-zinc-900' }, ordered.map((v: any) => h('tr', { key: v.version },
            h('td', { className: 'py-1.5 pr-3 font-mono text-zinc-200' }, v.version),
            h('td', { className: 'py-1.5 pr-3 font-mono text-zinc-400' }, v.script_name || '—'),
            h('td', { className: 'py-1.5 pr-3 tabular-nums text-zinc-400' }, fmtBytes(v.bytes)),
            h('td', { className: 'py-1.5 pr-3 text-zinc-400 whitespace-nowrap' }, v.uploaded_at ? (fmtDate ? fmtDate(v.uploaded_at) : v.uploaded_at) : '—'),
            h('td', { className: 'py-1.5 pr-3 text-right' }, v.active
              ? badge('active', 'border-emerald-900 text-emerald-300')
              : h('button', { className: 'btn text-[12px]', disabled: !!busy, onClick: () => activate(v.version) }, busy === `activate:${v.version}` ? 'activating…' : 'activate'))))))),
    section('cells', cells === null ? pulse(280) : cells.length === 0
      ? h('div', { className: 'text-[12px] text-zinc-500' }, 'no cells — `POST /v1/sandboxes {"runtime":"cell","worker":"' + name + '"}` boots one from the active version')
      : h('table', { className: 'w-full text-[12.5px] data-table' },
          h('thead', { className: 'text-zinc-500' }, h('tr', { className: 'text-left' },
            h('th', { className: 'py-1 pr-3 font-normal' }, 'cell'), h('th', { className: 'py-1 pr-3 font-normal' }, 'state'),
            h('th', { className: 'py-1 pr-3 font-normal' }, 'created'), h('th', { className: 'py-1 pr-3 font-normal text-right' }, ''))),
          h('tbody', { className: 'divide-y divide-zinc-900' }, cells.map((c: any) => h('tr', { key: c.id },
            h('td', { className: 'py-1.5 pr-3 font-mono text-zinc-200' }, c.name ? h(React.Fragment, null, c.name, h('span', { className: 'text-zinc-600 ml-2 text-[11px]' }, c.id)) : c.id),
            h('td', { className: 'py-1.5 pr-3' }, badge(c.state || '—', stateCls(c.state))),
            h('td', { className: 'py-1.5 pr-3 text-zinc-400 whitespace-nowrap' }, c.created_at || c.createdAt ? (fmtDate ? fmtDate(c.created_at || c.createdAt) : (c.created_at || c.createdAt)) : '—'),
            h('td', { className: 'py-1.5 pr-3 text-right whitespace-nowrap' },
              c.state === 'running'
                ? h('button', { className: 'btn text-[12px] mr-2', disabled: !!busy, onClick: () => cellAction(c, 'stop') }, busy === `stop:${c.id}` ? 'stopping…' : 'stop')
                : h('button', { className: 'btn text-[12px] mr-2', disabled: !!busy || !['stopped', 'archived'].includes(c.state), onClick: () => cellAction(c, 'start') }, busy === `start:${c.id}` ? 'starting…' : 'start'),
              h('button', { className: 'btn text-[12px] text-red-300', disabled: !!busy, onClick: () => cellAction(c, 'delete') }, busy === `delete:${c.id}` ? 'deleting…' : 'delete'))))))),
    detail?.version && (cells || []).some((c: any) => c.state === 'running')
      ? h('div', { className: 'mt-4 text-[11px] text-zinc-600' }, 'celld 0.3.0 reads the active version when a cell boots: after activating a new version, stop and start the cells above to load it.')
      : null,
  );
  return h(Drawer, { title: 'Worker details', subtitle: name, onClose, width: 'min(980px, 92vw)' }, body);
}
