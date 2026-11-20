'use client';
// VOLUMES — persistent files that outlive any sandbox. The list is the
// Sandboxes table (same primitives, handed over via `ui` from page.tsx). A row
// opens the shared Drawer: the volume's numbers and live mounts on the left, and
// a workspace on the right with the file browser (served by the volume's
// gateway, so it works with no sandbox running) and the commit timeline.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { InlineError } from '@/components/inline-error';
import { BusyLabel } from '@/components/busy-label';
import { PaneTabs } from '@/components/pane-tabs';
import { PlatinumSelect } from '@/components/platinum-select';
import { useIsMobile } from '@/lib/use-is-mobile';
import {
  attachMountUrl, buildAttach, collectDrop, commitAuthor, detachMountUrl, mountErrorText, suggestMountPath, commitKindLabel, commitResultLine, fmtVolBytes, hashChunks, joinVolPath,
  looksBinary, normalizeVolPath, planBatches, previewKind, shortCommit, uploadPlan, volBase, volCrumbs,
  volErrorText, volFileUrl, volPath, volQuery, volumeNameError, VOL_PREVIEW_TEXT_BYTES,
  type HashedItem, type UploadPhase,
} from '@/lib/volumes';
const h = React.createElement as any;

const plural = (n: number, one: string, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const absTime = (d: any) => { try { return d ? new Date(d).toLocaleString() : ''; } catch { return ''; } };
/** Re-throw a failed call with the code and holders in the message, for confirm()'s inline error. */
const rethrow = (e: any): never => { throw new Error(volErrorText(e)); };
const TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

// ── empty-state art ──────────────────────────────────────────────────────────
// Three stacked slabs (the volume) with a single block settling into the top
// one: the thing a commit does. Reads the .ea palette the EmptyState wrapper
// declares, so it flips with the theme; the falling block is the one accent.
const ART_CSS = `
@keyframes vol-drop { 0% { transform: translateY(-20px); opacity: 0 } 18% { opacity: 1 } 58% { transform: translateY(0); opacity: 1 } 78%, 100% { transform: translateY(0); opacity: 0 } }
@keyframes vol-glow { 0%, 52% { opacity: 0 } 62% { opacity: .9 } 100% { opacity: 0 } }
.vol-drop { animation: vol-drop 3.4s cubic-bezier(.3,.7,.3,1) infinite; }
.vol-glow { animation: vol-glow 3.4s ease-out infinite; }
@media (prefers-reduced-motion: reduce) { .vol-drop, .vol-glow { animation: none; } .vol-drop { opacity: 0 } }
`;
function slab(y: number, depth: number, top: string, key: string) {
  const s = (fill: string, stroke = '--ea-line') => ({ fill: `var(${fill})`, stroke: `var(${stroke})`, strokeWidth: 1 });
  return h('g', { key },
    h('polygon', { points: `34,${y} 70,${y + 18} 70,${y + 18 + depth} 34,${y + depth}`, style: s('--ea-left') }),
    h('polygon', { points: `106,${y} 70,${y + 18} 70,${y + 18 + depth} 106,${y + depth}`, style: s('--ea-mid') }),
    h('polygon', { points: `70,${y - 18} 106,${y} 70,${y + 18} 34,${y}`, style: s(top) }),
  );
}
export function VolumeArt() {
  const yc = 20;   // the block's top-face centre when it has landed on the top slab
  return h('svg', { width: 140, height: 104, viewBox: '0 -10 140 104', fill: 'none', 'aria-hidden': true },
    h('style', null, ART_CSS),
    slab(64, 8, '--ea-mid', 'a'),
    slab(48, 8, '--ea-mid', 'b'),
    slab(32, 8, '--ea-top', 'c'),
    h('polygon', { className: 'vol-glow', points: `70,${yc + 4} 86,${yc + 12} 70,${yc + 20} 54,${yc + 12}`, style: { fill: 'none', stroke: 'var(--ea-accent)', strokeWidth: 1 } }),
    h('g', { className: 'vol-drop' },
      h('polygon', { points: `60,${yc} 70,${yc + 5} 70,${yc + 15} 60,${yc + 10}`, style: { fill: 'var(--ea-p-face)', stroke: 'var(--ea-p-line)', strokeWidth: 1 } }),
      h('polygon', { points: `80,${yc} 70,${yc + 5} 70,${yc + 15} 80,${yc + 10}`, style: { fill: 'var(--ea-accent)', stroke: 'var(--ea-accent)', strokeWidth: 1, fillOpacity: 0.55 } }),
      h('polygon', { points: `70,${yc - 5} 80,${yc} 70,${yc + 5} 60,${yc}`, style: { fill: 'var(--ea-top)', stroke: 'var(--ea-p-line)', strokeWidth: 1 } }),
    ),
  );
}

// Used-of-limit meter. Amber from 80 %, red from 95 %.
function Meter({ used, limit, width = 64 }: { used: number; limit: number; width?: number }) {
  const pct = limit > 0 ? Math.min(1, Math.max(0, used / limit)) : 0;
  const tone = pct >= 0.95 ? 'bg-red-400' : pct >= 0.8 ? 'bg-amber-400' : 'bg-zinc-300';
  return h('span', { className: 'inline-block h-[3px] bg-zinc-800 align-middle', style: { width }, title: `${(pct * 100).toFixed(pct < 0.1 ? 1 : 0)}% of ${fmtVolBytes(limit)}` },
    h('span', { className: `block h-full ${tone}`, style: { width: `${Math.max(pct > 0 ? 2 : 0, pct * 100)}%` } }));
}

// ── list ─────────────────────────────────────────────────────────────────────

// Pages of 100 fetched at once. An org with more than this pages on demand and
// searches on the server, and the table says how many it is showing.
const LIST_PAGES = 10;
async function fetchVolumes(api: any, opts: { before?: string | null; q?: string }): Promise<{ rows: any[]; cursor: string | null }> {
  const rows: any[] = [];
  let cursor: string | null = opts.before ?? null;
  for (let i = 0; i < LIST_PAGES; i++) {
    const r: any = await api.get('/v1/volumes' + volQuery({ limit: 100, before: cursor, q: opts.q || undefined }), { quiet: true });
    rows.push(...(r?.volumes || []));
    cursor = r?.next_cursor || null;
    if (!cursor) break;
  }
  return { rows, cursor };
}
const mergeRows = (a: any[], b: any[]) => { const seen = new Set(a.map(v => v.id)); return [...a, ...b.filter(v => !seen.has(v.id))]; };

// What storage cost over the last 30 days, per volume, from the volume meter's
// daily receipts. Metered, not debited: the meter runs whether or not the org
// is charged, and the title says which. Members without billing access get no
// numbers, and the table simply has no costs to show.
const COST_DAYS = 30;
type VolCosts = { byId: Map<string, number>; total: number; charged: boolean };
async function fetchVolumeCosts(api: any): Promise<VolCosts> {
  const r: any = await api.get('/v1/billing/volume-usage' + volQuery({ since_ms: Date.now() - COST_DAYS * 86_400_000, limit: 1000 }), { quiet: true });
  const byId = new Map<string, number>();
  for (const x of r?.resources || []) {
    if (x.resource_kind === 'volume') byId.set(x.resource_id, (byId.get(x.resource_id) ?? 0) + Number(x.metered_micros ?? 0));
  }
  return { byId, total: Number(r?.total_metered_micros ?? 0), charged: Number(r?.total_debited_micros ?? 0) + Number(r?.total_pending_micros ?? 0) > 0 };
}
/** Dollars from micro-dollars. Storage costs are small: cents get four places. */
function fmtCost(micros: number): string {
  const usd = micros / 1e6;
  if (usd === 0) return '$0';
  if (usd < 0.0001) return '<$0.0001';
  if (usd < 1) return '$' + usd.toFixed(4);
  return '$' + usd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
const costTitle = (c: VolCosts | null) => c && !c.charged
  ? `Storage metered over the last ${COST_DAYS} days. This organization is not being charged for it.`
  : `Storage cost over the last ${COST_DAYS} days.`;


export function VolumesTab({ api, ui }: { api: any; ui: any }) {
  const { SortTh, useSorted, usePaged, TablePager, SearchInput, SkelRows, rowMemo, remRows, EmptyState, IconBtn, confirm, toast, fmtDate } = ui;
  const [vols, setVols] = useState<any[] | null>(null);
  const [limits, setLimits] = useState<any | null>(null);
  const [costs, setCosts] = useState<VolCosts | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [err, setErr] = useState('');
  // Cursor of the next page of the whole list, null once every volume is loaded.
  const [more, setMore] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  // With pages left to load, a search runs on the server over every volume.
  const [found, setFound] = useState<{ q: string; rows: any[]; cursor: string | null } | null>(null);
  // Bumped by every reload: a reload drops the found rows, so the active
  // search must run again even when api, q and serverSearch are unchanged.
  const [listGen, setListGen] = useState(0);
  const q = query.trim();
  const serverSearch = !!more && !!q;
  const visible = useMemo(() => {
    const rows = serverSearch ? (found?.q === q ? found.rows : []) : (() => {
      const ql = q.toLowerCase();
      return (vols || []).filter(v => !ql || String(v.name).toLowerCase().includes(ql) || String(v.id).toLowerCase().startsWith(ql));
    })();
    // The cost rides on the row so the column sorts like any other.
    return costs ? rows.map(v => ({ ...v, cost_micros: costs.byId.get(v.id) ?? 0 })) : rows;
  }, [vols, q, serverSearch, found, costs]);
  useEffect(() => {
    if (!serverSearch) return;
    let alive = true;
    const t = setTimeout(async () => {
      try {
        const r = await fetchVolumes(api, { q });
        if (alive) setFound({ q, ...r });
      } catch (e: any) { if (alive) setErr(volErrorText(e)); }
    }, 300);
    return () => { alive = false; clearTimeout(t); };
  }, [api, q, serverSearch, listGen]);
  const { sorted, sort, onSort } = useSorted(visible, 'created_at', 'desc');
  const pg = usePaged(sorted, 25, `${sort.key}:${sort.dir}:${query}`);
  if (vols) remRows('vol', vols.length);

  const load = useCallback(async () => {
    setRefreshing(true);
    // Limits ride alongside the list instead of after it: a round trip saved.
    api.get('/v1/volumes/limits', { quiet: true }).then(setLimits).catch(() => {});
    fetchVolumeCosts(api).then(setCosts).catch(() => {});
    try {
      // The newest pages; the table sorts and searches them client-side.
      const r = await fetchVolumes(api, {});
      setVols(r.rows); setMore(r.cursor); setFound(null); setListGen(g => g + 1); setErr('');
    } catch (e: any) { setErr(volErrorText(e)); setVols(v => v ?? []); }
    finally { setRefreshing(false); }
  }, [api]);
  useEffect(() => { load(); }, [load]);
  const loadMore = async () => {
    if (loadingMore) return;
    setLoadingMore(true);
    try {
      if (serverSearch && found?.cursor) {
        const r = await fetchVolumes(api, { q: found.q, before: found.cursor });
        setFound(f => f && f.q === found.q ? { q: f.q, rows: mergeRows(f.rows, r.rows), cursor: r.cursor } : f);
      } else if (more) {
        const r = await fetchVolumes(api, { before: more });
        setVols(vs => mergeRows(vs || [], r.rows)); setMore(r.cursor);
      }
    } catch (e: any) { toast.error(volErrorText(e)); }
    finally { setLoadingMore(false); }
  };

  const atCap = !!limits && limits.max_volumes != null && (limits.used_volumes ?? vols?.length ?? 0) >= limits.max_volumes;
  const [creating, setCreating] = useState(false);
  const create = () => setCreating(true);
  const created = (row: any) => {
    setCreating(false);
    toast.success(`Created ${row.name}`);
    pickerForget('vols');
    // Open it now from the created row; the list catches up behind the drawer.
    setVols(vs => vs && !vs.some(x => x.id === row.id) ? [row, ...vs] : vs);
    setOpen(row.id);
    load();
  };
  const del = async (v: any) => {
    const ok = await confirm({
      title: `Delete ${v.name}?`,
      body: 'Every file and every commit in this volume is deleted. This cannot be undone. A mounted volume cannot be deleted: unmount it first.',
      confirmWord: v.name, danger: true, confirmLabel: 'Delete volume',
      action: () => api.del(volPath(v.id), { quiet: true }).catch(rethrow),
    });
    if (!ok) return;
    toast.success(`Deleted ${v.name}`);
    pickerForget('vols');
    setVols(vs => vs && vs.filter(x => x.id !== v.id));
    load();
  };

  const headerCreateHidden = (vols === null || vols.length === 0) && !err;
  return h(React.Fragment, null,
    h('div', { className: 'flex flex-wrap items-center gap-2 mb-4' },
      h('div', { className: 'flex-1 min-w-[260px]' },
        h(SearchInput, { value: query, onChange: setQuery, placeholder: 'search volumes…' }),
      ),
      limits?.max_volumes != null && h('span', { className: 'text-[12px] text-zinc-500 tabular-nums px-1', title: 'volumes this organization can keep' },
        `${limits.used_volumes ?? vols?.length ?? 0} of ${limits.max_volumes} volumes`),
      costs && costs.total > 0 && h('span', { className: 'text-[12px] text-zinc-500 tabular-nums px-1', title: costTitle(costs) },
        `${fmtCost(costs.total)} · ${COST_DAYS} days`),
      h(IconBtn, { icon: 'refresh', label: refreshing ? 'refreshing…' : 'refresh', onClick: load, disabled: refreshing }),
      // The empty state carries the one "New volume" (see the browsers tab).
      h('button', {
        className: 'btn-primary' + (headerCreateHidden ? ' invisible' : ''), onClick: create, disabled: atCap,
        'aria-hidden': headerCreateHidden || undefined, tabIndex: headerCreateHidden ? -1 : undefined,
        title: atCap ? `This organization has reached its ${limits.max_volumes}-volume limit` : undefined,
      }, 'New volume'),
    ),

    err && h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[13px] px-3 py-2 mb-4' }, err),

    h('div', { className: 'frame overflow-x-auto' },
      h('table', { className: 'w-full data-table table-fixed' },
        // Set widths so the columns line up row to row and spread across a
        // wide screen instead of the name taking all the slack.
        h('colgroup', null,
          h('col', null),
          h('col', { className: 'w-[150px] sm:w-[22%]' }),
          h('col', { className: 'w-[96px] sm:w-[11%]' }),
          h('col', { className: 'hidden lg:table-column lg:w-[11%]' }),
          h('col', { className: 'hidden sm:table-column sm:w-[15%]' }),
          h('col', { className: 'hidden md:table-column md:w-[15%]' }),
          h('col', { className: 'w-[52px]' })),
        h('thead', { className: 'bg-zinc-950 text-zinc-500' },
          h('tr', null,
            h(SortTh, { sort, onSort, k: 'name', label: 'volume' }),
            h(SortTh, { sort, onSort, k: 'logical_bytes', label: 'used' }),
            h(SortTh, { sort, onSort, k: 'live_mounts', label: 'mounts' }),
            h(SortTh, { sort, onSort, k: 'cost_micros', label: `cost · ${COST_DAYS}d`, className: 'hidden lg:table-cell' }),
            h(SortTh, { sort, onSort, k: 'last_commit_at', label: 'last commit', className: 'hidden sm:table-cell' }),
            h(SortTh, { sort, onSort, k: 'created_at', label: 'created', className: 'hidden md:table-cell' }),
            h('th', { className: 'text-right' }, ''),
          ),
        ),
        h('tbody', { className: 'divide-y divide-zinc-900' },
          vols === null
            ? SkelRows([{ w: 160 }, { w: 120 }, { type: 'badge', w: 40 }, { w: 56, cls: 'hidden lg:table-cell' }, { w: 70, cls: 'hidden sm:table-cell' }, { w: 70, cls: 'hidden md:table-cell' }, { type: 'btns', n: 1, cls: 'text-right' }], rowMemo('vol', 3))
            : sorted.length === 0
              ? h('tr', null, h('td', { colSpan: 7, className: 'py-10 text-center' },
                  err
                    ? h('span', { className: 'text-zinc-500 text-[13px]' }, 'Volumes could not be loaded. Refresh to try again.')
                    : vols.length === 0
                    ? h(EmptyState, {
                        art: h(VolumeArt), delay: -1.1,
                        title: 'No volumes yet.',
                        hint: 'A volume keeps files across sandboxes. Mount it when you create a sandbox, or upload files here.',
                        action: h('button', { className: 'btn-primary', onClick: create, disabled: atCap }, 'New volume'),
                      })
                    : h('span', { className: 'text-zinc-500' }, serverSearch && found?.q !== q ? 'searching…' : 'no matches')))
              : pg.slice.map((v: any) => {
                  const mounts = Number(v.live_mounts ?? 0);
                  return h('tr', { key: v.id, onClick: () => setOpen(v.id), className: 'cursor-pointer hover:bg-zinc-900/40' },
                    h('td', { className: 'text-[13px] min-w-0' },
                      h('div', { className: 'truncate text-zinc-100', title: v.name }, v.name),
                      h('div', { className: 'hidden sm:block truncate text-zinc-600 font-mono text-[11px]', title: v.id }, v.id)),
                    h('td', { className: 'whitespace-nowrap' },
                      h('div', { className: 'flex items-center gap-2.5' },
                        h('span', { className: 'tabular-nums text-zinc-300 text-[13px] w-[72px] shrink-0' }, fmtVolBytes(v.logical_bytes ?? 0)),
                        v.size_limit_bytes ? h('span', { className: 'hidden sm:inline-flex' }, h(Meter, { used: v.logical_bytes ?? 0, limit: v.size_limit_bytes })) : null)),
                    h('td', { className: 'whitespace-nowrap' },
                      mounts > 0
                        ? h('span', { className: 'badge b-run', title: 'sandboxes that have it mounted now' }, plural(mounts, 'mount'))
                        : h('span', { className: 'text-zinc-600 text-[13px]' }, '0')),
                    h('td', { className: 'hidden lg:table-cell tabular-nums text-[13px] whitespace-nowrap', title: costTitle(costs) },
                      costs ? h('span', { className: v.cost_micros > 0 ? 'text-zinc-300' : 'text-zinc-600' }, fmtCost(v.cost_micros ?? 0)) : h('span', { className: 'text-zinc-700' }, '—')),
                    h('td', { className: 'hidden sm:table-cell text-zinc-400 text-[13px] whitespace-nowrap', title: absTime(v.last_commit_at) },
                      v.last_commit_at ? fmtDate(v.last_commit_at) : h('span', { className: 'text-zinc-600' }, 'never')),
                    h('td', { className: 'hidden md:table-cell text-zinc-500 text-[13px] whitespace-nowrap', title: absTime(v.created_at) }, fmtDate(v.created_at)),
                    h('td', { className: 'text-right whitespace-nowrap', onClick: (e: any) => e.stopPropagation() },
                      h(IconBtn, { icon: 'trash', label: mounts > 0 ? 'unmount it from every sandbox first' : 'delete', danger: true, disabled: mounts > 0, onClick: () => del(v) })),
                  );
                }),
        ),
      ),
    ),
    vols && vols.length > 0 && h(TablePager, { ...pg, noun: 'volume', nounPlural: 'volumes' }),
    // Never a silent cap: say what is loaded, and load the rest on demand.
    vols && (serverSearch ? found?.q === q && found.cursor : more) && h('div', { className: 'flex flex-wrap items-center gap-3 mt-3 text-[12px] text-zinc-500' },
      h('span', null, serverSearch
        ? `Showing the first ${plural(found!.rows.length, 'match', 'matches')}.`
        : `Showing the newest ${plural(vols.length, 'volume')}${limits?.used_volumes != null ? ` of ${Number(limits.used_volumes).toLocaleString()}` : ''}. Search finds any volume.`),
      h('button', { className: 'btn-ghost', onClick: loadMore, disabled: loadingMore }, loadingMore ? 'Loading…' : 'Load more')),

    creating ? h(CreateVolumeModal, { api, ui, onClose: () => setCreating(false), onCreated: created }) : null,
    open ? h(VolumeDetail, { key: open, api, ui, volume: open, costs, initial: vols?.find(x => x.id === open) ?? null, onClose: () => setOpen(null), onChanged: load, onOpen: (v: string) => { load(); setOpen(v); } }) : null,
  );
}

// ── detail drawer ────────────────────────────────────────────────────────────

function VolumeDetail({ api, ui, volume, costs, initial, onClose, onChanged, onOpen }: any) {
  const { Drawer, fmtDate } = ui;
  const mobile = useIsMobile();
  // The list row has the same shape as GET /v1/volumes/:id: the drawer paints
  // from it at once and the fetch below only freshens it.
  const [v, setV] = useState<any | null>(initial ?? null);
  const [err, setErr] = useState('');
  const [tabState, setTab] = useState<string | null>(null);
  // Files first everywhere: the browser is what a volume is opened for.
  const tab = tabState ?? 'files';
  const [at, setAt] = useState<string | null>(null);     // a commit the file browser is pinned to; null = head
  const [nonce, setNonce] = useState(0);                   // bumps after every commit this drawer makes

  const load = useCallback(async () => {
    try { setV(await api.get(volPath(volume), { quiet: true })); setErr(''); }
    catch (e: any) { setErr(volErrorText(e)); }
  }, [api, volume]);
  useEffect(() => { load(); }, [load, nonce]);
  // A mounted sandbox commits on its own; follow the head while the page is
  // visible so the files and history show its writes without a manual refresh.
  useEffect(() => {
    const t = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 5000);
    return () => clearInterval(t);
  }, [load]);
  const head = v?.head_commit_id ?? null;
  const committed = useCallback(() => { setAt(null); setNonce(n => n + 1); onChanged?.(); }, [onChanged]);
  const vid = v?.id || volume;

  const kv = (label: string, val: any, title?: string) => h('div', { key: label, className: 'flex items-center justify-between gap-4 py-1.5 text-[12.5px]' },
    h('span', { className: 'text-zinc-500 shrink-0' }, label),
    h('span', { className: 'flex items-center min-w-0 justify-end text-zinc-200', title }, h('span', { className: 'truncate' }, val)));
  const skel = (w: number) => h('span', { className: 'skeleton skel-line', style: { width: w + 'px' } });

  const details = h('div', {
    className: mobile ? 'flex-1 min-h-0 overflow-y-auto p-5' : 'w-full md:w-[360px] md:shrink-0 overflow-y-auto md:border-r border-zinc-900 p-5',
  },
    err && h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[12px] px-3 py-2 mb-3' }, err),
    h('div', { className: 'min-w-0' },
      h('div', { className: 'text-zinc-100 text-[15px] font-medium truncate' }, v?.name ?? volume),
      h('div', { className: 'text-zinc-600 text-[11px] font-mono mt-0.5 truncate' }, v?.id ?? ''),
    ),
    v === null
      ? h('div', { className: 'space-y-3 pt-4' }, skel(240), skel(200), skel(220))
      : h('div', { className: 'border-t border-zinc-900 pt-3 mt-3' },
          h('div', { className: 'flex items-baseline justify-between gap-3 mb-2' },
            h('span', { className: 'text-zinc-100 text-[20px] tabular-nums' }, fmtVolBytes(v.logical_bytes ?? 0)),
            v.size_limit_bytes ? h('span', { className: 'text-zinc-500 text-[12px] tabular-nums' }, `of ${fmtVolBytes(v.size_limit_bytes)}`) : null),
          v.size_limit_bytes ? h('div', { className: 'mb-3' }, h(Meter, { used: v.logical_bytes ?? 0, limit: v.size_limit_bytes, width: '100%' as any })) : null,
          kv('Created', fmtDate(v.created_at), absTime(v.created_at)),
          kv('Last commit', v.last_commit_at ? fmtDate(v.last_commit_at) : 'never', absTime(v.last_commit_at)),
          costs ? kv(`Cost, last ${COST_DAYS} days`, fmtCost(costs.byId.get(v.id) ?? 0), costTitle(costs)) : null,
          h(SyncModeRow, { api, ui, v, onChanged: (nv: any) => { setV(nv); onChanged?.(); } }),
        ),
    h(MountsSection, { api, ui, vol: vid, volName: v?.name, nonce, onChanged: committed }),
  );

  const tabs = [
    mobile ? { id: 'overview', label: 'Overview' } : null,
    { id: 'files', label: 'Files' },
    { id: 'history', label: v?.sync_mode === 'drive' ? 'Versions' : 'History' },
  ];
  const workspace = h('div', { className: (mobile ? 'flex ' : 'hidden md:flex bg-zinc-950 ') + 'flex-1 min-h-0 min-w-0 flex-col' },
    h(PaneTabs, { tabs, active: tab, onSelect: setTab }),
    tab === 'overview'
      ? details
      : tab === 'files'
        ? h(FileBrowser, { key: 'files-' + vid + (at || ''), api, ui, vol: vid, at, head, onLatest: () => setAt(null), onCommitted: committed })
        : v?.sync_mode === 'drive'
          ? h(DriveVersions, { key: 'ver-' + vid, api, ui, vol: vid, head, nonce, onCommitted: committed,
              onBrowse: (id: string) => { setAt(id === v?.head_commit_id ? null : id); setTab('files'); } })
          : h(History, { key: 'hist-' + vid, api, ui, vol: vid, head, nonce, onCommitted: committed, onForked: onOpen,
              onBrowse: (id: string) => { setAt(id === v?.head_commit_id ? null : id); setTab('files'); } }),
  );

  return h(Drawer, { title: 'Volume', subtitle: v?.name, onClose, width: 'min(1180px, 94vw)', flush: true },
    mobile ? workspace : h(React.Fragment, null, details, workspace));
}

// ── live mounts ──────────────────────────────────────────────────────────────

const stateTone = (s: string) => s === 'mounted' ? 'b-run' : s === 'lost' || s === 'failed' ? 'b-err' : 'b-stop';
const modeBadge = (m: any) => h('span', { className: 'badge ' + (m.read_only ? 'b-arch' : 'b-mut'), title: m.read_only ? 'read-only' : 'read/write' }, m.read_only ? 'RO' : 'RW');

/**
 * Asks, then detaches one mount. A read/write mount commits its pending writes
 * first. Errors land in a toast; resolves true when the mount is gone.
 */
async function detachMount(api: any, ui: any, m: any, onBusy?: (id: string | null) => void): Promise<boolean> {
  const { confirm, toast } = ui;
  const ok = await confirm({
    title: `Unmount ${m.mount_path}?`,
    subtitle: m.volume_name ? `${m.volume_name} · ${m.sandbox_id}` : m.sandbox_id,
    body: m.read_only
      ? 'The sandbox loses the folder. Nothing is written to the volume.'
      : 'Pending writes are committed first, then the sandbox loses the folder. Processes holding files open there block the unmount.',
    confirmLabel: 'Unmount', danger: true,
  });
  if (!ok) return false;
  onBusy?.(m.id);
  try {
    const r = await api.del(detachMountUrl(m.sandbox_id, m.id, !!m.read_only), { quiet: true });
    toast.success(r?.commit ? commitResultLine(`Unmounted ${m.mount_path}`, r.commit) : `Unmounted ${m.mount_path}`);
    return true;
  } catch (e: any) {
    toast.error(mountErrorText(e));
    return false;
  } finally { onBusy?.(null); }
}

/** One mount as a list row: path, mode, state, and the Unmount action. `label` is the sandbox or the volume. */
function MountRowItem({ m, label, busy, onUnmount }: { m: any; label: string; busy: boolean; onUnmount: () => void }) {
  return h('li', { className: 'py-2.5' },
    h('div', { className: 'flex items-center gap-2 min-w-0' },
      h('span', { className: 'font-mono text-[12px] text-zinc-200 truncate', title: m.mount_path }, m.mount_path),
      modeBadge(m),
      m.state !== 'mounted' && h('span', { className: 'badge ' + stateTone(m.state) }, m.state),
      h('button', { className: 'btn-ghost danger text-[11px] ml-auto shrink-0', onClick: onUnmount, disabled: busy || m.state === 'detaching' || m.state === 'unmounting' },
        busy ? 'Unmounting…' : 'Unmount')),
    h('div', { className: 'flex items-center gap-2 mt-0.5 text-[11px] text-zinc-500 min-w-0' },
      h('span', { className: 'font-mono truncate', title: label }, label),
      m.subdir && m.subdir !== '/' && h('span', { className: 'truncate', title: 'the part of the volume this mount sees' }, 'sees ', h('span', { className: 'font-mono text-zinc-400' }, m.subdir)),
      m.unflushed
        ? h('span', { className: 'text-amber-300 shrink-0', title: 'writes the sandbox committed that have not reached storage yet' }, 'unflushed')
        : m.dirty_bytes > 0
          ? h('span', { className: 'text-zinc-400 shrink-0 tabular-nums', title: 'written in the sandbox, not committed yet' }, `${fmtVolBytes(m.dirty_bytes)} uncommitted`)
          : null),
  );
}

/** Re-runs `fn` every 5 s while the page is visible: mount state moves on its own (pending → mounted, dirty → clean). */
function usePoll(fn: () => void) {
  useEffect(() => {
    const t = setInterval(() => { if (document.visibilityState === 'visible') fn(); }, 5000);
    return () => clearInterval(t);
  }, [fn]);
}

function MountsSection({ api, ui, vol, volName, nonce, onChanged }: any) {
  const [mounts, setMounts] = useState<any[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [attaching, setAttaching] = useState(false);
  const load = useCallback(async () => {
    try { setMounts((await api.get(volPath(vol, '/mounts'), { quiet: true }))?.mounts || []); }
    catch { setMounts(m => m ?? []); }
  }, [api, vol]);
  useEffect(() => { load(); }, [load, nonce]);
  usePoll(load);
  useEffect(() => { pickerOptions(api, 'sbx').catch(() => {}); }, [api]);

  // A detach that answered is gone: drop its row now rather than on the next read.
  const unmount = async (m: any) => {
    if (await detachMount(api, ui, m, setBusy)) { setMounts(ms => ms && ms.filter(x => x.id !== m.id)); onChanged?.(); }
    load();
  };

  return h('div', { className: 'border-t border-zinc-900 pt-3 mt-3' },
    h('div', { className: 'flex items-center gap-2 mb-1.5' },
      h('div', { className: 'text-[10px] uppercase tracking-wider text-zinc-600' }, 'Live mounts'),
      mounts && mounts.length > 0 && h('span', { className: 'text-[11px] text-zinc-600 tabular-nums' }, mounts.length),
      h('button', { className: 'btn-ghost text-[11px] ml-auto', onClick: () => setAttaching(true) }, 'Mount to sandbox')),
    mounts === null
      ? h('div', { className: 'space-y-2 py-1' }, h('span', { className: 'skeleton skel-line', style: { width: '220px' } }))
      : mounts.length === 0
        ? h('div', { className: 'text-[12px] text-zinc-600 py-1.5' }, 'No sandbox has this volume mounted.')
        : h('ul', { className: 'divide-y divide-zinc-900' },
            mounts.map((m: any) => h(MountRowItem, { key: m.id, m, label: m.sandbox_id, busy: busy === m.id, onUnmount: () => unmount(m) }))),
    attaching && h(AttachModal, {
      api, ui, volume: { id: vol, name: volName || vol },
      onClose: () => setAttaching(false),
      onDone: (row?: any) => {
        setAttaching(false);
        if (row?.id) setMounts(ms => ms && !ms.some(x => x.id === row.id) ? [...ms, row] : ms);
        load(); onChanged?.();
      },
    }),
  );
}

/**
 * The Volumes section of a sandbox's detail panel: what it has mounted, with
 * Unmount, and Attach volume while it runs. Reads `volume_mounts` from
 * GET /v1/sandboxes/:id.
 */
export function SandboxVolumes({ api, ui, sandbox }: { api: any; ui: any; sandbox: any }) {
  const [mounts, setMounts] = useState<any[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [attaching, setAttaching] = useState(false);
  const running = sandbox.state === 'running';
  const load = useCallback(async () => {
    try { setMounts((await api.get(`/v1/sandboxes/${encodeURIComponent(sandbox.id)}`, { quiet: true }))?.volume_mounts || []); }
    catch { setMounts(m => m ?? []); }
  }, [api, sandbox.id]);
  useEffect(() => { load(); }, [load, sandbox.state]);
  usePoll(load);
  useEffect(() => { pickerOptions(api, 'vols').catch(() => {}); }, [api]);

  const unmount = async (m: any) => {
    if (await detachMount(api, ui, m, setBusy)) setMounts(ms => ms && ms.filter(x => x.id !== m.id));
    load();
  };

  return h('div', { className: 'border-t border-zinc-900 pt-3 mt-3' },
    h('div', { className: 'flex items-center gap-2 mb-1.5' },
      h('div', { className: 'text-[10px] uppercase tracking-wider text-zinc-600' }, 'Volumes'),
      mounts && mounts.length > 0 && h('span', { className: 'text-[11px] text-zinc-600 tabular-nums' }, mounts.length),
      h('button', {
        className: 'btn-ghost text-[11px] ml-auto', onClick: () => setAttaching(true), disabled: !running,
        title: running ? undefined : 'Start the sandbox to attach a volume',
      }, 'Attach volume')),
    mounts === null
      ? h('div', { className: 'space-y-2 py-1' }, h('span', { className: 'skeleton skel-line', style: { width: '200px' } }))
      : mounts.length === 0
        ? h('div', { className: 'text-[12px] text-zinc-600 py-1.5' }, 'No volumes mounted.')
        : h('ul', { className: 'divide-y divide-zinc-900' },
            mounts.map((m: any) => h(MountRowItem, { key: m.id, m, label: m.volume_name || m.volume_id, busy: busy === m.id, onUnmount: () => unmount(m) }))),
    attaching && h(AttachModal, {
      api, ui, sandbox, taken: (mounts || []).map((m: any) => m.mount_path),
      onClose: () => setAttaching(false),
      onDone: (row?: any) => {
        setAttaching(false);
        if (row?.id) setMounts(ms => ms && !ms.some(x => x.id === row.id) ? [...ms, row] : ms);
        load();
      },
    }),
  );
}

const fieldCls = 'input w-full';
const labelCls = 'block text-[11px] uppercase tracking-wider text-zinc-500 mb-1.5';

// The attach picker's choices, fetched once and shared for a few seconds: the
// drawer starts the fetch as it opens, so the picker usually opens filled.
const PICKER_TTL_MS = 15_000;
const pickerCache = new Map<string, { at: number; p: Promise<{ id: string; label: string; name: string }[]> }>();
function pickerForget(kind: 'sbx' | 'vols') { pickerCache.delete(kind); }
function pickerOptions(api: any, kind: 'sbx' | 'vols') {
  const hit = pickerCache.get(kind);
  if (hit && Date.now() - hit.at < PICKER_TTL_MS) return hit.p;
  const p = (async () => {
    if (kind === 'sbx') {
      const r = await api.get('/v1/sandboxes' + volQuery({ state: 'running', limit: 200, paginated: 'true' }), { quiet: true });
      const rows = (Array.isArray(r) ? r : r?.rows || []).filter((s: any) => (s.runtime || 'microvm') !== 'cell');
      return rows.map((s: any) => ({ id: s.id, name: s.name || s.id, label: s.name ? `${s.name} · ${s.id}` : s.id }));
    }
    const r = await fetchVolumes(api, {});
    // More than one load holds: the picker offers a search over all of them.
    return Object.assign(r.rows.map(v => ({ id: v.id, name: v.name, label: v.name })), { more: !!r.cursor });
  })();
  pickerCache.set(kind, { at: Date.now(), p });
  p.catch(() => { if (pickerCache.get(kind)?.p === p) pickerCache.delete(kind); });
  return p;
}

/**
 * Mount a volume into a running sandbox. Opened from a volume (pick the
 * sandbox) or from a sandbox (pick the volume). API errors go to a toast and
 * the form stays open to fix and retry.
 */
function AttachModal({ api, ui, volume, sandbox, taken = [], onClose, onDone }: {
  api: any; ui: any; volume?: { id: string; name: string }; sandbox?: any; taken?: string[]; onClose: () => void; onDone: (row?: any) => void;
}) {
  const { Modal, toast } = ui;
  // The side that is not fixed: running sandboxes for a volume, volumes for a sandbox.
  const [options, setOptions] = useState<{ id: string; label: string; name: string }[] | null>(null);
  const [pick, setPick] = useState('');
  const [mountPath, setMountPath] = useState(() => taken.some(t => normalizeVolPath(t) === '/data') ? '' : '/data');
  const [readOnly, setReadOnly] = useState(false);
  const [subdir, setSubdir] = useState('');
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);
  const [moreOptions, setMoreOptions] = useState(false);
  const [optQuery, setOptQuery] = useState('');

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const opts = await pickerOptions(api, volume ? 'sbx' : 'vols');
        if (alive) { setOptions(opts); setMoreOptions(!!(opts as any).more); }
      } catch (e: any) { if (alive) { setOptions([]); toast.error(mountErrorText(e)); } }
    })();
    return () => { alive = false; };
  }, [api, volume, toast]);
  // An org with more volumes than the picker loaded: find the rest by name.
  useEffect(() => {
    const q = optQuery.trim();
    if (!moreOptions) return;
    let alive = true;
    const t = setTimeout(async () => {
      try {
        if (!q) { const opts = await pickerOptions(api, 'vols'); if (alive) setOptions(opts); return; }
        const r = await fetchVolumes(api, { q });
        if (alive) { setOptions(r.rows.map(v => ({ id: v.id, name: v.name, label: v.name }))); setPick(''); }
      } catch (e: any) { if (alive) toast.error(mountErrorText(e)); }
    }, 300);
    return () => { alive = false; clearTimeout(t); };
  }, [api, optQuery, moreOptions, toast]);
  // First option by default; the path follows the volume when /data is taken.
  useEffect(() => {
    if (!options?.length || pick) return;
    setPick(options[0].id);
    if (!volume && !mountPath) setMountPath(suggestMountPath(options[0].name, taken));
  }, [options, pick, volume, mountPath, taken]);

  const volId = volume ? volume.id : pick;
  const sbxId = sandbox ? sandbox.id : pick;
  const plan = buildAttach({ volume: volId, mountPath, readOnly, subdir }, taken);
  const picked = options?.find(o => o.id === pick);

  const submit = async () => {
    setTouched(true);
    if (!sbxId || !plan.body || busy) return;
    setBusy(true);
    try {
      const row = await api.post(attachMountUrl(sbxId), plan.body, { quiet: true });
      const what = volume ? volume.name : picked?.name ?? volId;
      const where = sandbox ? '' : ` in ${picked?.name ?? sbxId}`;
      toast.success(row?.state === 'mounted'
        ? `Mounted ${what} at ${plan.body.mount_path}${where}`
        : `Mounting ${what} at ${plan.body.mount_path}${where}. It shows as mounted when the sandbox is ready.`);
      onDone(row);
    } catch (e: any) {
      toast.error(mountErrorText(e));
    } finally { setBusy(false); }
  };

  const noOptions = options !== null && options.length === 0;
  const footer = h(React.Fragment, null,
    h('button', { className: 'btn-ghost', onClick: onClose, disabled: busy }, 'Cancel'),
    h('button', { className: 'btn-primary', onClick: submit, disabled: busy || !sbxId || !plan.body }, busy ? 'Mounting…' : 'Mount'));

  return h(Modal, {
    title: volume ? `Mount ${volume.name}` : 'Attach volume',
    subtitle: sandbox ? (sandbox.name ? `${sandbox.name} · ${sandbox.id}` : sandbox.id) : 'into a running sandbox',
    onClose: () => { if (!busy) onClose(); }, footer,
  },
    h('div', { className: 'flex flex-col gap-4' },
      h('div', null,
        h('label', { className: labelCls }, volume ? 'Sandbox' : 'Volume'),
        moreOptions && h('input', {
          value: optQuery, onChange: (e: any) => setOptQuery(e.target.value), placeholder: 'search all volumes…',
          'aria-label': 'search volumes', spellCheck: false, autoComplete: 'off', className: fieldCls + ' mb-2',
        }),
        options === null
          ? h('div', { className: 'skeleton', style: { height: 36 } })
          : noOptions
            ? h('div', { className: 'text-[12px] text-zinc-500 py-2' }, volume ? 'No sandbox is running. Start one, then mount the volume.' : 'This organization has no volumes yet. Create one in Volumes.')
            : h(PlatinumSelect, {
                value: pick, onChange: (e: any) => setPick(e.target.value), className: fieldCls,
                'aria-label': volume ? 'sandbox' : 'volume',
              }, options.map(o => h('option', { key: o.id, value: o.id }, o.label)))),
      h('div', null,
        h('label', { className: labelCls, htmlFor: 'attach-path' }, 'Mount path'),
        h('div', { className: 'flex items-center gap-1.5' },
          h('input', {
            id: 'attach-path', value: mountPath, onChange: (e: any) => setMountPath(e.target.value), onBlur: () => setTouched(true),
            onKeyDown: (e: any) => { if (e.key === 'Enter') submit(); },
            placeholder: '/data', spellCheck: false, autoComplete: 'off', autoFocus: true, className: fieldCls + ' font-mono',
          }),
          h('button', {
            type: 'button', 'aria-pressed': readOnly, onClick: () => setReadOnly(r => !r),
            title: readOnly ? 'Read-only: the sandbox cannot write here' : 'Read/write: the sandbox commits its writes back',
            className: 'h-9 w-12 shrink-0 text-[11px] font-mono border transition-colors ' +
              (readOnly ? 'border-sky-900/70 bg-sky-950/20 text-sky-200' : 'border-zinc-800 text-zinc-400 hover:text-zinc-200'),
          }, readOnly ? 'RO' : 'RW'))),
      h('div', null,
        h('label', { className: labelCls, htmlFor: 'attach-subdir' }, 'Subdir'),
        h('input', {
          id: 'attach-subdir', value: subdir, onChange: (e: any) => setSubdir(e.target.value),
          onKeyDown: (e: any) => { if (e.key === 'Enter') submit(); },
          placeholder: '/ (whole volume)', spellCheck: false, autoComplete: 'off', className: fieldCls + ' font-mono',
          title: 'A folder inside the volume to mount instead of all of it',
        })),
      plan.error && options !== null && !noOptions && (touched || mountPath)
        ? h('div', { className: 'text-[12px] text-amber-400' }, plan.error)
        : h('div', { className: 'text-[12px] text-zinc-500 leading-relaxed' },
            readOnly
              ? 'The sandbox sees the volume as it is now. Run pt vol pull inside it for newer commits.'
              : 'Writes reach the volume when the sandbox commits: every few seconds, on sync, and on unmount.',
            subdir.trim() && subdir.trim() !== '/' ? ' A missing subdir is created.' : ''),
    ),
  );
}

// ── file browser ─────────────────────────────────────────────────────────────

const FolderGlyph = () => h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinejoin: 'round', 'aria-hidden': true },
  h('path', { d: 'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z' }));
const FileGlyph = () => h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinejoin: 'round', 'aria-hidden': true },
  h('path', { d: 'M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z' }), h('path', { d: 'M14 2v4a2 2 0 0 0 2 2h4' }));
const LinkGlyph = () => h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', 'aria-hidden': true },
  h('path', { d: 'M9 17H7A5 5 0 0 1 7 7h2' }), h('path', { d: 'M15 7h2a5 5 0 1 1 0 10h-2' }), h('path', { d: 'M8 12h8' }));

const phaseLine = (p: UploadPhase) =>
  p.phase === 'hashing' ? `Reading ${p.done.toLocaleString()} of ${plural(p.total, 'file')}`
  : p.phase === 'planning' ? 'Checking which blocks the volume already has'
  : p.phase === 'uploading' ? (p.total === 0 ? 'Every block is already stored' : `Sending ${p.done.toLocaleString()} of ${plural(p.total, 'block')} · ${fmtVolBytes(p.bytes ?? 0)}`)
  : 'Committing';

function FileBrowser({ api, ui, vol, at, head, onLatest, onCommitted }: any) {
  const { SkelRows, IconBtn, Ico, confirm, toast, fmtDate } = ui;
  const [cwd, setCwd] = useState('/');
  const [rows, setRows] = useState<any[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const [prog, setProg] = useState<UploadPhase | null>(null);
  const [drag, setDrag] = useState(false);
  const [preview, setPreview] = useState<any | null>(null);
  const dragDepth = useRef(0);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const dirInput = useRef<HTMLInputElement | null>(null);
  const readOnly = !!at;
  const busy = !!prog;

  const fetchPage = useCallback(async (dir: string, after: string | null) =>
    api.get(volPath(vol, '/files') + volQuery({ path: dir, limit: 1000, cursor: after, at }), { quiet: true }), [api, vol, at]);

  const load = useCallback(async () => {
    try {
      const r = await fetchPage(cwd, null);
      setRows(r?.entries || []); setCursor(r?.next_cursor || null); setErr('');
    } catch (e: any) {
      const code = e?.body?.code;
      // A folder that another writer removed, or that does not exist at the
      // pinned commit: fall back to the root instead of stranding the view.
      if (cwd !== '/' && (code === 'path_not_found' || code === 'not_a_directory')) { setCwd('/'); return; }
      setErr(volErrorText(e)); setRows([]); setCursor(null);
    }
  }, [fetchPage, cwd]);
  useEffect(() => { setRows(null); load(); }, [load]);
  // The head moved (a sandbox commit, another tab): re-read in place, no skeleton.
  const seenHead = useRef(head);
  useEffect(() => {
    if (at || !head || head === seenHead.current) return;
    const first = seenHead.current === null;   // the volume's first read, not a move
    seenHead.current = head;
    if (first) return;
    if (!prog) load();
  }, [head, at, prog, load]);
  const more = async () => {
    try { const r = await fetchPage(cwd, cursor); setRows(rs => [...(rs || []), ...(r?.entries || [])]); setCursor(r?.next_cursor || null); }
    catch (e: any) { toast.error(volErrorText(e)); }
  };

  // The volume is an ext4 image, so its root carries lost+found. It is not a
  // user file; listing it only invites a delete the filesystem needs.
  const sorted = useMemo(() => (rows || []).filter(e => !(e.path === '/lost+found' && e.type === 'dir')).sort((a, b) =>
    (Number(b.type === 'dir') - Number(a.type === 'dir')) || volBase(a.path).localeCompare(volBase(b.path), undefined, { numeric: true })), [rows]);

  const afterCommit = (verb: string, r: any) => { toast.success(commitResultLine(verb, r)); load(); onCommitted?.(); };

  // ── upload ──
  const upload = async (list: { file: File; rel: string }[], dirs: string[] = []) => {
    if (readOnly || busy || (!list.length && !dirs.length)) return;
    const base = cwd;
    try {
      const hashed: HashedItem[] = [];
      setProg({ phase: 'hashing', done: 0, total: list.length });
      for (const it of list) {
        hashed.push({ file: it.file, path: joinVolPath(base, it.rel), blocks: await hashChunks(it.file) });
        setProg({ phase: 'hashing', done: hashed.length, total: list.length });
      }
      const batches = planBatches(hashed);
      if (!batches.length) batches.push([]);
      let overwrite = false, last: any = null;
      for (let i = 0; i < batches.length; i++) {
        try {
          last = await uploadPlan(api, vol, batches[i], i === 0 ? dirs.map(d => joinVolPath(base, d)) : [], overwrite, setProg);
        } catch (e: any) {
          if (!overwrite && e?.body?.code === 'path_exists') {
            const paths: string[] = e.body.paths || (e.body.path ? [e.body.path] : []);
            setProg(null);
            const ok = await confirm({
              title: paths.length === 1 ? 'Replace 1 existing file?' : `Replace ${paths.length.toLocaleString()} existing files?`,
              body: paths.slice(0, 8).join('\n') + (paths.length > 8 ? `\n…and ${(paths.length - 8).toLocaleString()} more` : '') +
                '\n\nThe current versions stay in the volume history.',
              confirmLabel: 'Replace', danger: true,
            });
            if (!ok) { toast.info('Upload cancelled'); return; }
            overwrite = true; i--; continue;
          }
          throw e;
        }
      }
      const n = list.length;
      afterCommit(n ? `Uploaded ${plural(n, 'file')}` : `Created ${plural(dirs.length, 'folder')}`, last);
    } catch (e: any) {
      toast.error(volErrorText(e));
    } finally { setProg(null); }
  };
  const fromInput = (files: FileList | null) => {
    const list = Array.from(files || []).map(f => ({ file: f, rel: (f as any).webkitRelativePath || f.name }));
    upload(list);
  };
  const onDrop = async (e: any) => {
    e.preventDefault(); dragDepth.current = 0; setDrag(false);
    if (readOnly) return;
    try { const { files, dirs } = await collectDrop(e.dataTransfer); upload(files, dirs); }
    catch (x: any) { toast.error(String(x?.message || x)); }
  };
  const carriesFiles = (e: any) => Array.from(e.dataTransfer?.types || []).includes('Files');
  const dragHandlers = readOnly ? {} : {
    onDragEnter: (e: any) => { if (!carriesFiles(e)) return; e.preventDefault(); dragDepth.current++; setDrag(true); },
    // Every dragover must be cancelled or the browser refuses the drop.
    onDragOver: (e: any) => { if (carriesFiles(e)) e.preventDefault(); },
    onDragLeave: () => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDrag(false); },
    onDrop,
  };

  // ── mutations ──
  const newFolder = async () => {
    const name = await confirm({
      title: 'New folder', subtitle: cwd,
      input: { label: 'Name', placeholder: 'reports', validate: (s: string) => !s.trim() ? 'Enter a name.' : /[/\0]/.test(s) ? 'A name cannot contain /.' : s.trim() === '.' || s.trim() === '..' ? 'Pick another name.' : null },
      confirmLabel: 'Create folder',
    });
    if (name) upload([], [name]);
  };
  const rename = async (entry: any) => {
    let result: any = null;
    const dst = await confirm({
      title: `Rename or move ${entry.type === 'dir' ? 'folder' : 'file'}`,
      subtitle: entry.path,
      input: {
        label: 'New path', defaultValue: entry.path,
        selection: (() => {
          const start = entry.path.length - volBase(entry.path).length;
          const dot = entry.type === 'dir' ? -1 : entry.path.lastIndexOf('.');
          return [start, dot > start ? dot : entry.path.length];
        })(),
        validate: (s: string) => !s.trim().startsWith('/') ? 'Use an absolute path, like /docs/a.txt.' : normalizeVolPath(s) === '/' ? 'Pick a path below /.' : null,
      },
      confirmLabel: 'Move',
      action: async (s: string) => {
        const to = normalizeVolPath(s);
        if (to === entry.path) return;
        result = await api.post(volPath(vol, '/files/move'), { src: entry.path, dst: to, overwrite: false }, { quiet: true }).catch(rethrow);
      },
    });
    if (dst && result) afterCommit(`Moved to ${normalizeVolPath(dst)}`, result);
  };
  const remove = async (entry: any) => {
    const dir = entry.type === 'dir';
    let result: any = null;
    const ok = await confirm({
      title: dir ? `Delete ${volBase(entry.path)} and everything in it?` : `Delete ${volBase(entry.path)}?`,
      body: entry.path + '\n\nSandboxes that have the volume mounted keep their copy until they pull. The deleted version stays in the volume history.',
      confirmLabel: 'Delete', danger: true,
      action: async () => { result = await api.del(volPath(vol, '/files') + volQuery({ path: entry.path, recursive: dir ? 'true' : undefined }), { quiet: true }).catch(rethrow); },
    });
    if (ok) afterCommit(`Deleted ${volBase(entry.path)}`, result);
  };

  const crumbs = volCrumbs(cwd);
  const th = (label: string, cls = '') => h('th', { className: cls }, label);
  const hidden = (ref: any, dir: boolean) => h('input', {
    type: 'file', multiple: true, ref, style: { display: 'none' },
    ...(dir ? { webkitdirectory: '', directory: '' } : {}),
    onChange: (e: any) => { fromInput(e.target.files); e.target.value = ''; },
  });

  return h('div', { className: 'relative flex flex-col flex-1 min-h-0', ...dragHandlers },
    hidden(fileInput, false), hidden(dirInput, true),
    // Pinned to an older commit: say so, and show the way back.
    readOnly && h('div', { className: 'flex items-center gap-3 px-4 py-2 border-b border-zinc-900 text-[12px] bg-zinc-900/40' },
      h('span', { className: 'text-zinc-400' }, 'Viewing commit ', h('span', { className: 'font-mono text-zinc-200' }, shortCommit(at)), '. Files are read-only here.'),
      h('button', { className: 'btn-ghost text-[12px] ml-auto', onClick: onLatest }, 'Back to latest')),
    h('div', { className: 'flex flex-wrap items-center gap-2 px-4 py-2.5 border-b border-zinc-900' },
      h('nav', { className: 'flex items-center gap-0.5 text-[12px] font-mono flex-wrap min-w-0 flex-1 ' + (readOnly ? '' : 'basis-full sm:basis-0'), 'aria-label': 'folder path' },
        crumbs.map((c, i) => {
          const last = i === crumbs.length - 1;
          return h(React.Fragment, { key: c.path },
            i > 1 ? h('span', { className: 'text-zinc-700' }, '/') : null,
            h('button', {
              type: 'button', onClick: () => setCwd(c.path), disabled: last, 'aria-current': last ? 'location' : undefined,
              className: 'px-1 py-0.5 ' + (last ? 'text-zinc-100 cursor-default' : 'text-zinc-500 hover:text-zinc-200'),
            }, c.label));
        })),
      h('div', { className: 'flex items-center gap-1 shrink-0 ml-auto' },
        !readOnly && h(React.Fragment, null,
          h('button', { className: 'btn-ghost text-[12px]', onClick: newFolder, disabled: busy }, 'New folder'),
          h('button', { className: 'btn-ghost text-[12px]', onClick: () => dirInput.current?.click(), disabled: busy }, 'Upload folder'),
          h('button', { className: 'btn-secondary text-[12px]', onClick: () => fileInput.current?.click(), disabled: busy }, 'Upload files')),
        h(IconBtn, { icon: 'refresh', label: 'refresh', onClick: load, disabled: busy })),
    ),
    prog && h('div', { className: 'px-4 py-2 border-b border-zinc-900 text-[12px] text-zinc-400', role: 'status', 'aria-live': 'polite' },
      h('div', { className: 'flex items-center justify-between gap-3 mb-1.5' },
        h('span', null, phaseLine(prog)),
        prog.total > 0 && prog.phase !== 'planning' && prog.phase !== 'committing' && h('span', { className: 'tabular-nums text-zinc-500' }, `${Math.floor((prog.done / prog.total) * 100)}%`)),
      h('div', { className: 'h-[2px] bg-zinc-800 overflow-hidden' },
        h('div', {
          className: 'h-full bg-zinc-200 transition-[width] duration-200',
          style: { width: prog.phase === 'committing' ? '100%' : prog.total ? `${(prog.done / prog.total) * 100}%` : '100%', opacity: prog.phase === 'planning' ? 0.4 : 1 },
        }))),
    err && h('div', { className: 'mx-4 mt-3 frame border-red-900/60 bg-red-950/20 text-red-300 text-[12px] px-3 py-2' }, err),

    h('div', { className: 'flex-1 min-h-0 overflow-y-auto' },
      h('table', { className: 'w-full data-table table-fixed' },
        h('thead', { className: 'bg-zinc-950 text-zinc-500 sticky top-0 z-[1]' },
          h('tr', null, th('name'), th('size', 'text-right w-[92px]'), th('modified', 'hidden sm:table-cell w-[124px]'), th('', 'text-right w-[108px]'))),
        h('tbody', { className: 'divide-y divide-zinc-900' },
          rows === null
            ? SkelRows([{ w: 200 }, { w: 60, num: true }, { w: 80, cls: 'hidden sm:table-cell' }, { type: 'btns', n: 3, cls: 'text-right' }], 6)
            : sorted.length === 0
              ? (err ? null : h('tr', null, h('td', { colSpan: 4, className: 'py-14 text-center text-[12px] text-zinc-500' },
                  readOnly ? 'This folder was empty at that commit.'
                  : h(React.Fragment, null,
                      h('div', { className: 'text-zinc-300 text-[13px] mb-1' }, cwd === '/' ? 'This volume is empty.' : 'This folder is empty.'),
                      'Drop files or folders here, or use Upload files.'))))
              : sorted.map((e: any) => {
                  const name = volBase(e.path);
                  const isDir = e.type === 'dir';
                  const open = () => isDir ? setCwd(e.path) : e.type === 'file' ? setPreview(e) : null;
                  return h('tr', { key: e.path, className: 'group hover:bg-zinc-900/40' },
                    h('td', { className: 'text-[13px] min-w-0' },
                      h('button', {
                        type: 'button', onClick: open, disabled: e.type !== 'file' && !isDir,
                        className: 'flex items-center gap-2 min-w-0 max-w-full text-left ' + (isDir ? 'text-zinc-100 hover:text-white' : 'text-zinc-300 hover:text-zinc-100'),
                        title: e.type === 'symlink' ? `${e.path} (symlink)` : e.path,
                      },
                        h('span', { className: 'shrink-0 ' + (isDir ? 'text-zinc-400' : 'text-zinc-600') }, isDir ? h(FolderGlyph) : e.type === 'symlink' ? h(LinkGlyph) : h(FileGlyph)),
                        h('span', { className: 'truncate' }, name))),
                    h('td', { className: 'text-right text-zinc-500 text-[12px] tabular-nums whitespace-nowrap' }, isDir ? '' : fmtVolBytes(e.size)),
                    h('td', { className: 'hidden sm:table-cell text-zinc-500 text-[12px] whitespace-nowrap', title: e.mtime ? absTime(e.mtime) : '' }, e.mtime ? fmtDate(e.mtime) : ''),
                    h('td', { className: 'text-right whitespace-nowrap' },
                      e.type === 'file'
                        ? h('a', {
                            className: 'icon-btn', href: volFileUrl(vol, e.path, at), download: name,
                            title: `download (${fmtVolBytes(e.size)})`, 'aria-label': `download ${name}`,
                          }, Ico.download())
                        // Holds the download's slot so every row's actions line up.
                        : h('span', { className: 'icon-btn invisible', 'aria-hidden': true }, Ico.download()),
                      !readOnly && h(IconBtn, { icon: 'edit', label: 'rename or move', onClick: () => rename(e), disabled: busy }),
                      !readOnly && h(IconBtn, { icon: 'trash', label: 'delete', danger: true, onClick: () => remove(e), disabled: busy })),
                  );
                }),
        ),
      ),
      cursor && h('div', { className: 'p-3 text-center' }, h('button', { className: 'btn-secondary text-[12px]', onClick: more }, 'Load more')),
      !readOnly && sorted.length > 0 && h('div', { className: 'px-4 py-3 text-[11px] text-zinc-600 [@media(hover:none)]:hidden' },
        'Drop files or folders anywhere here to upload them into ', h('span', { className: 'font-mono' }, cwd), '.'),
    ),

    drag && h('div', { className: 'absolute inset-2 z-10 border border-dashed border-zinc-400 bg-zinc-950/85 flex flex-col items-center justify-center gap-1 pointer-events-none' },
      h('div', { className: 'text-zinc-100 text-[14px]' }, 'Drop to upload'),
      h('div', { className: 'text-zinc-500 text-[12px] font-mono' }, cwd)),

    preview && h(FilePreview, { ui, vol, at, entry: preview, onClose: () => setPreview(null) }),
  );
}

// Small text and images render inline. Everything else offers the download,
// which streams straight to disk at any size.
function FilePreview({ ui, vol, at, entry, onClose }: any) {
  const { Modal, Ico, fmtDate } = ui;
  const name = volBase(entry.path);
  const kind = previewKind(name, entry.size ?? 0);
  const [state, setState] = useState<{ text?: string; img?: string; binary?: boolean; err?: string } | null>(null);
  useEffect(() => {
    let alive = true, objUrl = '';
    (async () => {
      if (!kind) { setState({}); return; }
      try {
        const url = volFileUrl(vol, entry.path, at);
        const image = kind === 'image';
        const r = await fetch(url, { credentials: 'include', headers: image || !entry.size ? {} : { Range: `bytes=0-${VOL_PREVIEW_TEXT_BYTES - 1}` } });
        if (!r.ok) {
          const t = await r.text(); let body: any = t; try { body = JSON.parse(t); } catch {}
          throw Object.assign(new Error(typeof body === 'string' ? body : body?.error || `HTTP ${r.status}`), { body });
        }
        if (image) { objUrl = URL.createObjectURL(await r.blob()); if (alive) setState({ img: objUrl }); return; }
        const bytes = new Uint8Array(await r.arrayBuffer()).subarray(0, VOL_PREVIEW_TEXT_BYTES);
        if (looksBinary(bytes)) { if (alive) setState({ binary: true }); return; }
        if (alive) setState({ text: new TextDecoder('utf-8', { fatal: false }).decode(bytes) });
      } catch (e: any) { if (alive) setState({ err: volErrorText(e) }); }
    })();
    return () => { alive = false; if (objUrl) URL.revokeObjectURL(objUrl); };
  }, [vol, entry.path, entry.size, at, kind]);
  const truncated = state?.text != null && (entry.size ?? 0) > VOL_PREVIEW_TEXT_BYTES;
  const download = h('a', { className: 'btn-secondary text-[12px] inline-flex items-center gap-1.5', href: volFileUrl(vol, entry.path, at), download: name },
    Ico.download(), `Download ${fmtVolBytes(entry.size)}`);
  return h(Modal, {
    title: name, subtitle: `${entry.path} · ${fmtVolBytes(entry.size)}${entry.mtime ? ' · modified ' + fmtDate(entry.mtime) : ''}`,
    onClose, wide: true,
    footer: h(React.Fragment, null, download, h('button', { className: 'btn-primary', onClick: onClose }, 'Close')),
  },
    state === null
      ? h('div', { className: 'skeleton', style: { height: 240 } })
      : state.err
        ? h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[12px] px-3 py-2' }, state.err)
        : state.img
          ? h('div', { className: 'flex items-center justify-center bg-zinc-950 frame p-3', style: { minHeight: 200 } },
              h('img', { src: state.img, alt: name, className: 'max-w-full', style: { maxHeight: '62vh', objectFit: 'contain' } }))
          : state.text != null
            ? h('div', null,
                h('pre', { className: 'frame bg-zinc-950 text-zinc-300 text-[12px] leading-[1.55] font-mono p-3 overflow-auto whitespace-pre', style: { maxHeight: '62vh' } }, state.text || ' '),
                truncated && h('div', { className: 'text-[11px] text-zinc-500 mt-2' }, `Showing the first ${fmtVolBytes(VOL_PREVIEW_TEXT_BYTES)}. Download the file to see all of it.`))
            : h('div', { className: 'py-10 text-center text-[12px] text-zinc-500' },
                state.binary ? 'This file is binary. Download it to open it.' : 'No preview for this file type. Download it to open it.'),
  );
}

// ── commit history ───────────────────────────────────────────────────────────

// The timeline node. Head is solid; a merged commit is split (it was laid over
// someone else's newer head); a restore is a ring with a notch; init/fork are hollow.
function CommitNode({ kind, head }: { kind: string; head: boolean }) {
  const ring = head ? 'var(--color-zinc-100, #f4f4f5)' : 'var(--color-zinc-500, #71717a)';
  return h('svg', { width: 13, height: 13, viewBox: '0 0 13 13', 'aria-hidden': true, className: 'block' },
    h('circle', { cx: 6.5, cy: 6.5, r: 5, fill: 'var(--color-zinc-950, #09090b)', stroke: ring, strokeWidth: 1.4 }),
    head ? h('circle', { cx: 6.5, cy: 6.5, r: 2.6, fill: ring }) : null,
    !head && kind === 'merge' ? h('path', { d: 'M6.5 1.5 A5 5 0 0 1 6.5 11.5 Z', fill: ring }) : null,
    !head && kind === 'restore' ? h('path', { d: 'M4 6.5 H9', stroke: ring, strokeWidth: 1.4 }) : null,
  );
}

/** A commit by its first tag when it has one, else its short id. */
const commitName = (c: any) => (c?.tags?.[0] as string | undefined) ?? shortCommit(c?.id);

function History({ api, ui, vol, head, nonce, onCommitted, onForked, onBrowse }: any) {
  const { confirm, toast, fmtDate } = ui;
  const [commits, setCommits] = useState<any[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const [open, setOpen] = useState<Record<string, any>>({});   // commit id → its overwritten list (or 'loading')
  const byId = useMemo(() => new Map((commits || []).map((c: any) => [c.id, c])), [commits]);

  const load = useCallback(async () => {
    try {
      const r = await api.get(volPath(vol, '/commits') + volQuery({ limit: 50 }), { quiet: true });
      setCommits(r?.commits || []); setCursor(r?.next_cursor || null); setErr('');
    } catch (e: any) { setErr(volErrorText(e)); setCommits(c => c ?? []); }
  }, [api, vol]);
  useEffect(() => { load(); }, [load, nonce, head]);
  const more = async () => {
    try {
      const r = await api.get(volPath(vol, '/commits') + volQuery({ limit: 50, before: cursor }), { quiet: true });
      setCommits(c => [...(c || []), ...(r?.commits || [])]); setCursor(r?.next_cursor || null);
    } catch (e: any) { toast.error(volErrorText(e)); }
  };

  const toggleSuperseded = async (c: any) => {
    if (open[c.id]) { setOpen(o => { const n = { ...o }; delete n[c.id]; return n; }); return; }
    setOpen(o => ({ ...o, [c.id]: 'loading' }));
    try {
      const d = await api.get(volPath(vol, `/commits/${encodeURIComponent(c.id)}`), { quiet: true });
      setOpen(o => ({ ...o, [c.id]: d?.overwritten || [] }));
    } catch (e: any) { setOpen(o => ({ ...o, [c.id]: { err: volErrorText(e) } })); }
  };

  const tag = async (c: any) => {
    const name = await confirm({
      title: 'Tag commit', subtitle: c.id,
      body: 'A tag names a commit so you can restore or fork from it later. An existing tag with this name moves here.',
      input: { label: 'Tag', placeholder: 'v1', validate: (s: string) => TAG_RE.test(s.trim()) ? null : 'Use letters, digits, dot, dash or underscore.' },
      confirmLabel: 'Tag',
      action: (t: string) => api.put(volPath(vol, `/tags/${encodeURIComponent(t)}`), JSON.stringify({ commit: c.id }),
        { quiet: true, headers: { 'content-type': 'application/json' } }).catch(rethrow),
    });
    if (name) { toast.success(`Tagged ${shortCommit(c.id)} as ${name}`); load(); }
  };
  const untag = async (t: string) => {
    const ok = await confirm({ title: `Remove tag ${t}?`, body: 'The commit itself stays.', confirmLabel: 'Remove tag',
      action: () => api.del(volPath(vol, `/tags/${encodeURIComponent(t)}`), { quiet: true }).catch(rethrow) });
    if (ok) { toast.success(`Removed tag ${t}`); load(); }
  };
  const restore = async (c: any) => {
    let result: any = null;
    const ok = await confirm({
      title: `Restore to ${commitName(c)}?`,
      subtitle: absTime(c.created_at),
      body: 'The volume goes back to its files as of this commit, as a new commit on top. Nothing is lost: the current files stay in history. Mounted sandboxes see the change when they pull.',
      confirmLabel: 'Restore',
      action: async () => { result = await api.post(volPath(vol, '/restore'), { to: c.id }, { quiet: true }).catch(rethrow); },
    });
    if (ok) { toast.success(`Restored to ${commitName(c)}`); onCommitted?.(); }
  };
  const fork = async (c: any) => {
    const name = await confirm({
      title: 'Fork into a new volume', subtitle: `from ${commitName(c)}`,
      body: 'The new volume starts with these files and its own history. No data is copied, so it is ready at once.',
      input: { label: 'New volume name', placeholder: 'data-copy', validate: (s: string) => (s.trim() ? volumeNameError(s) : 'Enter a name.') },
      confirmLabel: 'Fork',
      action: (n: string) => api.post(volPath(vol, '/fork'), { name: n, at: c.id }, { quiet: true }).catch(rethrow),
    });
    if (!name) return;
    toast.success(`Forked into ${name}`);
    if (onForked) onForked(name); else onCommitted?.();
  };

  if (commits === null) return h('div', { className: 'p-5 space-y-5' },
    ...[220, 180, 240, 200].map((w, i) => h('div', { key: i, className: 'flex gap-3' },
      h('span', { className: 'skeleton', style: { width: 13, height: 13, borderRadius: 999 } }),
      h('div', { className: 'space-y-2' }, h('span', { className: 'skeleton skel-line block', style: { width: w } }), h('span', { className: 'skeleton skel-line block', style: { width: w * 0.6 } })))));

  return h('div', { className: 'flex-1 min-h-0 overflow-y-auto px-5 py-4' },
    err && h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[12px] px-3 py-2 mb-3' }, err),
    commits.length === 0 && !err
      ? h('div', { className: 'py-10 text-center text-[12px] text-zinc-500' }, 'No commits yet.')
      : h('ol', { className: 'relative' },
          commits.map((c: any, i: number) => {
            const isHead = c.id === head;
            const who = commitAuthor(c.author);
            const s = c.stats || {};
            // A restore records its target as base_id.
            const target = c.kind === 'restore' && c.base_id ? byId.get(c.base_id) ?? { id: c.base_id } : null;
            const changed = Number(s.changed_paths ?? 0), deleted = Number(s.deleted_paths ?? 0);
            const replaced = Number(c.overwritten_count ?? 0);
            const sup = open[c.id];
            const last = i === commits.length - 1 && !cursor;
            return h('li', { key: c.id, className: 'relative pl-7 pb-5 group' },
              // the rail: a hairline from this node down to the next
              !last && h('span', { className: 'absolute left-[6px] top-[15px] bottom-0 w-px bg-zinc-800', 'aria-hidden': true }),
              h('span', { className: 'absolute left-0 top-[3px]' }, h(CommitNode, { kind: c.kind, head: isHead })),
              h('div', { className: 'flex flex-wrap items-center gap-x-2 gap-y-1' },
                h('span', { className: 'text-[13px] ' + (isHead ? 'text-zinc-100' : 'text-zinc-300') }, commitKindLabel(c.kind)),
                target && h('span', { className: 'text-[12px] text-zinc-500' }, 'to ',
                  h('button', { type: 'button', className: 'font-mono text-zinc-300 hover:text-zinc-100', onClick: () => onBrowse(target.id), title: `browse ${target.id}` }, commitName(target))),
                who.via && h('span', { className: 'text-[12px] text-zinc-500' }, who.via),
                who.detail && who.kind === 'sandbox' && h('span', { className: 'font-mono text-[11px] text-zinc-400 truncate max-w-[180px]', title: who.detail }, who.detail),
                isHead && h('span', { className: 'badge b-run', title: 'the files the volume serves now' }, 'current'),
                (c.tags || []).map((t: string) => h('span', { key: t, className: 'badge b-arch inline-flex items-center gap-1', style: { textTransform: 'none' }, title: `tag ${t}` },
                  t, h('button', { type: 'button', className: 'text-zinc-500 hover:text-zinc-100 leading-none', onClick: () => untag(t), 'aria-label': `remove tag ${t}`, title: 'remove tag' }, '×'))),
                h('span', { className: 'text-[12px] text-zinc-500 ml-auto whitespace-nowrap', title: absTime(c.created_at) }, fmtDate(c.created_at)),
              ),
              h('div', { className: 'flex flex-wrap items-center gap-x-3 gap-y-1 mt-1 text-[12px] text-zinc-500' },
                h('span', { className: 'font-mono text-zinc-600', title: c.id }, shortCommit(c.id)),
                // Path counts for commits that edit files; a restore, fork or
                // create swaps the whole tree and records none.
                !['init', 'fork', 'restore'].includes(c.kind) && h('span', { className: 'tabular-nums' },
                  changed || deleted
                    ? [changed ? plural(changed, 'path') + ' changed' : null, deleted ? `${deleted.toLocaleString()} deleted` : null].filter(Boolean).join(', ')
                    : 'no changes'),
                h('span', { className: 'tabular-nums', title: 'space the volume used after this commit' }, fmtVolBytes(c.logical_bytes ?? 0)),
              ),
              replaced > 0 && h('div', { className: 'mt-1.5 text-[12px]' },
                h('button', { type: 'button', className: 'text-amber-300/90 hover:text-amber-200', onClick: () => toggleSuperseded(c), 'aria-expanded': !!sup },
                  `Replaced ${plural(replaced, 'newer path')} from another writer`, h('span', { className: 'text-zinc-500 ml-1.5' }, sup ? 'hide' : 'show')),
                sup && h('div', { className: 'mt-1.5 frame bg-zinc-950 max-h-48 overflow-y-auto' },
                  sup === 'loading'
                    ? h('div', { className: 'p-2' }, h('span', { className: 'skeleton skel-line', style: { width: 180 } }))
                    : sup.err
                      ? h('div', { className: 'p-2 text-red-300' }, sup.err)
                      : h('ul', { className: 'divide-y divide-zinc-900' },
                          (sup as any[]).map((o: any) => h('li', { key: o.path, className: 'flex items-center justify-between gap-3 px-2.5 py-1.5' },
                            h('span', { className: 'font-mono text-zinc-300 truncate', title: o.path }, o.path),
                            h('span', { className: 'text-zinc-500 shrink-0' },
                              o.reason === 'resurrected' ? 'brought back' : o.reason === 'type_change' ? 'file/folder swap' : 'newer version replaced'))),
                          replaced > (sup as any[]).length && h('li', { className: 'px-2.5 py-1.5 text-zinc-500' }, `…and ${(replaced - (sup as any[]).length).toLocaleString()} more`)))),
              // Actions show on hover or focus with a pointer, and always on touch.
              h('div', { className: 'flex flex-wrap items-center gap-1 mt-1.5 -ml-2 transition-opacity [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:focus-within:opacity-100' },
                h('button', { className: 'btn-ghost text-[12px]', onClick: () => onBrowse(c.id) }, 'Browse files'),
                h('button', { className: 'btn-ghost text-[12px]', onClick: () => tag(c) }, 'Tag'),
                !isHead && h('button', { className: 'btn-ghost text-[12px]', onClick: () => restore(c) }, 'Restore'),
                h('button', { className: 'btn-ghost text-[12px]', onClick: () => fork(c) }, 'Fork'),
              ),
            );
          })),
    cursor && h('div', { className: 'pl-7' }, h('button', { className: 'btn-secondary text-[12px]', onClick: more }, 'Load older commits')),
  );
}

// ── sync mode ───────────────────────────────────────────────────────────────

const SYNC_MODES = [
  { id: 'drive', label: 'Drive', points: ['Automatic', 'Instant', 'Keeps both'],
    blurb: 'Syncs automatically: every sandbox sees changes within seconds, and a file two changed is kept twice.' },
  { id: 'git', label: 'Git', points: ['Commit', 'Pull', 'History'],
    blurb: 'You commit and pull: sandboxes see changes when they pull, and the last commit wins a file two changed.' },
] as const;

function SyncModePicker({ value, onChange }: { value: string; onChange: (m: string) => void }) {
  return h('div', { role: 'radiogroup', 'aria-label': 'Sync mode', className: 'grid grid-cols-1 sm:grid-cols-2 gap-2' },
    SYNC_MODES.map(m => {
      const on = value === m.id;
      return h('button', {
        key: m.id, type: 'button', role: 'radio', 'aria-checked': on, onClick: () => onChange(m.id),
        className: 'text-left flex flex-col justify-start h-full border px-3 py-2.5 transition-colors ' +
          (on ? 'border-zinc-300 bg-zinc-900/60' : 'border-zinc-800 hover:border-zinc-600'),
      },
        h('div', { className: 'ea flex justify-center py-2 mb-1.5 border-b border-zinc-900' }, m.id === 'drive' ? h(DriveArt) : h(GitArt)),
        h('div', { className: 'flex items-center gap-2 text-[13px] text-zinc-100' },
          h('span', { className: 'inline-block h-2.5 w-2.5 rounded-full border ' + (on ? 'border-zinc-200 bg-zinc-200' : 'border-zinc-600') }),
          m.label, m.id === 'drive' ? h('span', { className: 'text-[10px] uppercase tracking-wider text-zinc-500' }, 'default') : null),
        h('div', { className: 'mt-2 flex flex-wrap gap-1.5', title: m.blurb },
          m.points.map(pt => h('span', { key: pt, className: 'px-1.5 py-0.5 text-[10.5px] leading-none border border-violet-400/30 bg-violet-400/10 text-violet-200' }, pt))));
    }));
}

function CreateVolumeModal({ api, ui, onClose, onCreated }: any) {
  const { Modal } = ui;
  const [name, setName] = useState('');
  const [mode, setMode] = useState('drive');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const nameErr = name.trim() ? volumeNameError(name.trim()) : 'Enter a name.';
  const submit = async () => {
    if (nameErr || busy) return;
    setBusy(true); setErr('');
    try { onCreated(await api.post('/v1/volumes', { name: name.trim(), sync_mode: mode }, { quiet: true })); }
    catch (e: any) { setErr(volErrorText(e)); setBusy(false); }
  };
  const footer = h(React.Fragment, null,
    h('button', { className: 'btn-ghost', onClick: onClose, disabled: busy }, 'Cancel'),
    h('button', { className: 'btn-primary', onClick: submit, disabled: busy || !!nameErr }, h(BusyLabel, { busy, idle: 'Create volume', working: 'Creating…' })));
  return h(Modal, { title: 'New volume', subtitle: 'Sandboxes mount it as a folder, and the files stay after every sandbox is gone.', onClose: () => { if (!busy) onClose(); }, footer },
    h('div', { className: 'flex flex-col gap-4' },
      h('div', null,
        h('label', { className: labelCls, htmlFor: 'vol-name' }, 'Name'),
        h('input', {
          id: 'vol-name', value: name, onChange: (e: any) => setName(e.target.value), maxLength: 63, autoFocus: true,
          onKeyDown: (e: any) => { if (e.key === 'Enter') submit(); },
          placeholder: 'data', spellCheck: false, autoComplete: 'off', className: fieldCls + ' font-mono',
        }),
        name.trim() && nameErr ? h('div', { className: 'text-[12px] text-amber-400 mt-1.5' }, nameErr) : null),
      h('div', null,
        h('div', { className: labelCls }, 'Sync'),
        h(SyncModePicker, { value: mode, onChange: setMode })),
      h(InlineError, { msg: err, busy, className: 'text-[12px] text-red-300' })));
}

function SyncModeRow({ api, ui, v, onChanged }: any) {
  const { confirm, toast } = ui;
  const mode = v.sync_mode === 'drive' ? 'drive' : 'git';
  const other = mode === 'drive' ? 'git' : 'drive';
  const label = SYNC_MODES.find(m => m.id === mode)!.label;
  const switchMode = async () => {
    let row: any = null;
    const ok = await confirm({
      title: `Switch ${v.name} to ${SYNC_MODES.find(m => m.id === other)!.label}?`,
      body: SYNC_MODES.find(m => m.id === other)!.blurb + ' Mounted sandboxes follow the new mode from their next change.',
      confirmLabel: 'Switch',
      action: () => api.patch(volPath(v.id), { sync_mode: other }, { quiet: true }).then((r: any) => { row = r; }).catch(rethrow),
    });
    if (!ok || !row) return;
    toast.success(`${v.name} now syncs like ${other === 'drive' ? 'a drive' : 'git'}`);
    onChanged(row);
  };
  return h('div', { className: 'flex items-center justify-between gap-4 py-1.5 text-[12.5px]' },
    h('span', { className: 'text-zinc-500 shrink-0' }, 'Sync'),
    h('span', { className: 'flex items-center gap-2 text-zinc-200' },
      h('span', { title: SYNC_MODES.find(m => m.id === mode)!.blurb }, label),
      h('button', { className: 'btn-ghost text-[11px]', onClick: switchMode }, 'Switch')));
}

// ── sync mode art ───────────────────────────────────────────────────────────
// Same grayscale as the empty state with the violet accent, theme via .ea.


/** Drive: the volume. */
function DriveArt() {
  return h('svg', { width: 112, height: 64, viewBox: '10 2 120 76', fill: 'none', 'aria-hidden': true },
    slab(52, 8, '--ea-mid', 'a'),
    slab(38, 8, '--ea-mid', 'b'),
    slab(24, 8, '--ea-top', 'c'),
  );
}

/** Git: the branch mark, a line with a branch leaving it and joining back. */
function GitArt() {
  const node = (cx: number, cy: number, key: string, accent = false) => h('circle', {
    key, cx, cy, r: 6.5,
    style: { fill: 'var(--ea-top)', stroke: accent ? 'var(--ea-accent)' : 'var(--ea-p-line)', strokeWidth: 1.6 },
  });
  const line = { stroke: 'var(--ea-p-line)', strokeWidth: 1.6, strokeLinecap: 'round' as const };
  return h('svg', { width: 112, height: 64, viewBox: '10 2 120 76', fill: 'none', 'aria-hidden': true },
    h('line', { x1: 58, y1: 22, x2: 58, y2: 58, style: line }),
    h('path', { d: 'M 82 32 C 82 46, 58 42, 58 54', style: { ...line, stroke: 'var(--ea-accent)', strokeOpacity: 0.8 } }),
    node(58, 16, 'top'), node(58, 64, 'base'), node(82, 26, 'branch', true),
  );
}

// ── drive versions ──────────────────────────────────────────────────────────
// A drive volume saves every few seconds while something writes. Its history
// reads like a drive's: versions grouped into editing sessions (one writer,
// no gap longer than VERSION_GAP_MS), each restorable or browsable.

const VERSION_GAP_MS = 10 * 60 * 1000;
const isEdit = (kind: string) => !['init', 'restore', 'fork', 'import'].includes(kind);

function DriveVersions({ api, ui, vol, head, nonce, onCommitted, onBrowse }: any) {
  const { confirm, toast, fmtDate } = ui;
  const [commits, setCommits] = useState<any[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const load = useCallback(async () => {
    try {
      const r = await api.get(volPath(vol, '/commits') + volQuery({ limit: 200 }), { quiet: true });
      setCommits(r?.commits || []); setCursor(r?.next_cursor || null); setErr('');
    } catch (e: any) { setErr(volErrorText(e)); setCommits(c => c ?? []); }
  }, [api, vol]);
  useEffect(() => { load(); }, [load, nonce, head]);
  const more = async () => {
    try {
      const r = await api.get(volPath(vol, '/commits') + volQuery({ limit: 200, before: cursor }), { quiet: true });
      setCommits(c => [...(c || []), ...(r?.commits || [])]); setCursor(r?.next_cursor || null);
    } catch (e: any) { toast.error(volErrorText(e)); }
  };
  const versions = useMemo(() => {
    const out: { top: any; oldest: any; files: number; saves: number; who: ReturnType<typeof commitAuthor> }[] = [];
    for (const c of commits || []) {
      const who = commitAuthor(c.author);
      const s = c.stats || {};
      const files = Number(s.changed_paths ?? 0) + Number(s.deleted_paths ?? 0);
      const g = out[out.length - 1];
      const t = new Date(c.created_at).getTime();
      const sameSession = g && g.who.via === who.via && g.who.detail === who.detail && isEdit(c.kind) && isEdit(g.top.kind)
        && new Date(g.oldest.created_at).getTime() - t <= VERSION_GAP_MS;
      if (sameSession) { g.oldest = c; g.files += files; g.saves++; }
      else out.push({ top: c, oldest: c, files, saves: 1, who });
    }
    return out;
  }, [commits]);
  const restore = async (c: any) => {
    const ok = await confirm({
      title: 'Restore this version?', subtitle: absTime(c.created_at),
      body: 'The volume goes back to its files as of this version. Every mounted sandbox picks it up within seconds. Nothing is lost: today\'s files stay a version you can restore.',
      confirmLabel: 'Restore',
      action: () => api.post(volPath(vol, '/restore'), { to: c.id }, { quiet: true }).catch(rethrow),
    });
    if (ok) { toast.success('Restored'); onCommitted?.(); }
  };
  const label = (k: string) => k === 'restore' ? 'Restored an earlier version' : k === 'fork' ? 'Copied from another volume' : k === 'init' ? 'Created' : k === 'import' ? 'Imported' : 'Edited';

  if (commits === null) return h('div', { className: 'p-5 space-y-5' },
    ...[220, 180, 240].map((w, i) => h('span', { key: i, className: 'skeleton skel-line block', style: { width: w } })));
  return h('div', { className: 'flex-1 min-h-0 overflow-y-auto px-5 py-4' },
    err && h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[12px] px-3 py-2 mb-3' }, err),
    h('ul', { className: 'divide-y divide-zinc-900' },
      versions.map((g, i) => {
        const current = g.top.id === head;
        return h('li', { key: g.top.id, className: 'flex items-center gap-3 py-2.5 group' },
          h('div', { className: 'min-w-0 flex-1' },
            h('div', { className: 'flex items-center gap-2 text-[13px]' },
              h('span', { className: current ? 'text-zinc-100' : 'text-zinc-300' }, label(g.top.kind)),
              current && h('span', { className: 'badge b-run' }, 'current'),
              h('span', { className: 'text-[12px] text-zinc-500 ml-auto whitespace-nowrap', title: absTime(g.top.created_at) }, fmtDate(g.top.created_at))),
            h('div', { className: 'flex flex-wrap items-center gap-x-3 mt-0.5 text-[12px] text-zinc-500' },
              g.who.via && h('span', null, g.who.via, g.who.detail && g.who.kind === 'sandbox' ? h('span', { className: 'font-mono text-zinc-400 ml-1' }, g.who.detail) : null),
              isEdit(g.top.kind) && h('span', { className: 'tabular-nums' }, g.files ? plural(g.files, 'change') : 'no changes'),
              g.saves > 1 && h('span', { className: 'tabular-nums text-zinc-600' }, `${g.saves} saves`),
              h('span', { className: 'tabular-nums' }, fmtVolBytes(g.top.logical_bytes ?? 0)))),
          h('div', { className: 'flex items-center justify-end gap-1.5 shrink-0 w-[150px] opacity-100 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100' },
            h('button', { className: 'btn-ghost text-[11px]', onClick: () => onBrowse(g.top.id) }, 'View files'),
            !current && h('button', { className: 'btn-ghost text-[11px]', onClick: () => restore(g.top) }, 'Restore')));
      })),
    cursor && h('div', { className: 'pt-3' }, h('button', { className: 'btn-ghost text-[12px]', onClick: more }, 'Older versions')));
}
