'use client';
/* eslint-disable @typescript-eslint/no-explicit-any */
// WORKERS — the folder a cell boots from, deployed through the API. Same shape
// as the Sandboxes page (header, sortable table, empty state, row detail): the
// two questions a deploy leaves open are which version is live and which cells
// still need a restart to pick it up (celld 0.3.0 loads at start).
import React, { useCallback, useEffect, useState } from 'react';
const h = React.createElement as any;

export function WorkersTab({ api, ui }: { api: any; ui: any }) {
  const { SortTh, useSorted, EmptyState, EaArt, IconBtn, toast } = ui;
  const [workers, setWorkers] = useState<any[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [detail, setDetail] = useState<any | null>(null);
  const [version, setVersion] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const { sorted, sort, onSort } = useSorted(workers || [], 'name', 'asc');

  const load = useCallback(async () => {
    setRefreshing(true);
    try { setWorkers((await api.get('/v1/workers'))?.workers || []); setErr(''); }
    catch (e: any) { setErr(String(e?.message || e)); setWorkers((w) => w ?? []); }
    finally { setRefreshing(false); }
  }, [api]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (!open) { setDetail(null); return; }
    setDetail(null);
    api.get(`/v1/workers/${encodeURIComponent(open)}`).then(setDetail).catch(() => setDetail(null));
  }, [api, open]);

  const activate = async (name: string) => {
    if (!/^[0-9a-f]{16}$/.test(version)) { setErr('a version is 16 hex characters — from `pt worker deploy` or POST /v1/workers/<name>/versions'); return; }
    setBusy(true); setErr('');
    try {
      const r = await api.post(`/v1/workers/${encodeURIComponent(name)}/activate`, { version });
      toast?.(`${name} → ${r.version}${r.restart_required && r.cells?.length ? ` — restart ${r.cells.length} cell(s) to load it` : ''}`);
      setVersion(''); setDetail(r); load();
    } catch (e: any) { setErr(String(e?.message || e)); }
    finally { setBusy(false); }
  };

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
        workers === null ? skeleton : h('tbody', { className: 'divide-y divide-zinc-900' }, sorted.map((w: any) => h(React.Fragment, { key: w.name },
          h('tr', { className: `cursor-pointer hover:bg-zinc-900/40 ${open === w.name ? 'bg-zinc-900/60' : ''}`, onClick: () => setOpen(open === w.name ? null : w.name) },
            h('td', { className: 'py-2 pr-3 text-zinc-100 font-mono' }, dot(w), w.name),
            h('td', { className: 'py-2 pr-3 text-zinc-400 font-mono' }, w.script_name || '—'),
            h('td', { className: 'py-2 pr-3 text-zinc-300 font-mono' }, w.version || h('span', { className: 'text-zinc-600' }, 'never activated')),
            h('td', { className: 'py-2 pr-3 text-right tabular-nums text-zinc-400' }, String(w.cells ?? 0))),
          open === w.name ? h('tr', null, h('td', { colSpan: 4, className: 'py-2 pr-3' },
            h('div', { className: 'rounded border border-zinc-800 p-3 space-y-2' },
              detail === null ? h('div', { className: 'text-[12px] text-zinc-500 animate-pulse' }, 'loading…') : h(React.Fragment, null,
                h('div', { className: 'text-[12px] text-zinc-400' }, detail?.prefix ? `active: ${detail.prefix}` : 'no active version'),
                h('div', { className: 'text-[12px] text-zinc-500' }, 'cells: ',
                  (detail?.cells || []).length === 0 ? 'none' : (detail.cells as any[]).map((c: any) => h('span', { key: c.id, className: 'font-mono mr-2' }, `${c.id} (${c.state})`)))),
              h('div', { className: 'flex items-center gap-2' },
                h('input', { value: version, onChange: (e: any) => setVersion(e.target.value.trim()), placeholder: 'version (16 hex)', spellCheck: false, className: 'input font-mono text-[12px]', style: { width: 220 } }),
                h('button', { className: 'btn text-[12px]', disabled: busy, onClick: () => activate(w.name) }, busy ? 'activating…' : 'activate'),
                h('span', { className: 'text-[11px] text-zinc-600' }, 'on celld 0.3.0 the cells above must be restarted afterwards'))),
          )) : null,
        ))))),
  );
}
