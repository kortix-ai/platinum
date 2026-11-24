'use client';
// VOLUMES — persistent files that outlive any sandbox. Three views in the tab:
// the list (search, the volumes with their bucket, size, mounts and last
// change), a guided create (name, an optional bucket, review; a live preview
// of the volume and its mount snippet beside it), and a volume's workbench
// (a folder tree, the file browser served without a sandbox, and a rail with
// its size, dates, bucket and live mounts). Block volumes add a Versions tab.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Cube as Box,
  Calendar,
  CaretDown as ChevronDown,
  CaretRight as ChevronRight,
  CheckCircle as CircleCheck,
  Clock,
  CloudArrowDown as CloudDownload,
  Code,
  Package as Container,
  CopySimple as Copy,
  Database,
  DotsThree as Ellipsis,
  Eye,
  File as FileIcon,
  FileArchive,
  FileAudio,
  FileCode,
  FileImage,
  FileCode as FileJson,
  FileCsv as FileSpreadsheet,
  FileText,
  FileVideo,
  Folder,
  FolderOpen,
  FolderPlus,
  ArrowElbowLeftUp as FolderUp,
  Globe,
  HardDrive,
  ClockCounterClockwise as HistoryIcon,
  Link as LinkIcon,
  MapPin,
  PencilSimple as Pencil,
  Plug,
  Plus,
  ArrowClockwise as RefreshCw,
  ShareNetwork as Share2,
  TerminalWindow as SquareTerminal,
  Trash as Trash2,
  UploadSimple as Upload,
  X,
} from '@phosphor-icons/react';
import { InlineError } from '@/components/inline-error';
import { BusyLabel } from '@/components/busy-label';
import { PlatinumSelect } from '@/components/platinum-select';
import { AddIcon } from '@/components/add-icon';
import { ProviderLogo } from '@/components/provider-logos';
import { BucketFields, RailSection, SourceChip, SourceSection, type TestState } from './VolumeSource';
import {
  attachMountUrl, buildAttach, collectDrop, commitAuthor, detachMountUrl, mountErrorText, suggestMountPath, commitKindLabel, commitResultLine, fmtVolBytes, hashChunks, joinVolPath,
  looksBinary, mountSnippet, normalizeVolPath, planBatches, previewKind, sandboxInitials, shortCommit, toneIndex, uploadPlan, volAncestors, volBase, volCrumbs,
  volErrorText, volFileUrl, volPath, volQuery, volumeNameError, VOL_PREVIEW_TEXT_BYTES, VOL_SUGGESTED_MOUNT, SOURCE_PROVIDERS,
  type HashedItem, type UploadPhase, emptySourceForm, sourceBody, sourceFormError, sourceLabel, sourceProviderLabel, type SourceForm,
} from '@/lib/volumes';
const h = React.createElement as any;

const plural = (n: number, one: string, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const absTime = (d: any) => { try { return d ? new Date(d).toLocaleString() : ''; } catch { return ''; } };
/** Re-throw a failed call with the code and holders in the message, for confirm()'s inline error. */
const rethrow = (e: any): never => { throw new Error(volErrorText(e)); };
const TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const isShared = (v: any) => v?.type === 'sharedfs';
/** One Phosphor icon at the dashboard's size. */
const ic = (Icon: any, size = 14, cls = '') => h(Icon, { size, className: 'shrink-0 ' + cls, 'aria-hidden': true });

async function copyText(text: string, toast: any, what = 'Copied') {
  try { await navigator.clipboard.writeText(text); toast.success(what); }
  catch { toast.error('Copy failed. Select the text and copy it.'); }
}

// ── empty-state art ──────────────────────────────────────────────────────────
// Three stacked slabs (the volume) with a single block settling into the top
// one. Reads the .ea palette the EmptyState wrapper declares, so it flips with
// the theme; the falling block is the one accent.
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
export function VolumeArt({ still = false }: { still?: boolean } = {}) {
  const yc = 20;   // the block's top-face centre when it has landed on the top slab
  return h('svg', { width: 140, height: 104, viewBox: '0 -10 140 104', fill: 'none', 'aria-hidden': true },
    !still && h('style', null, ART_CSS),
    slab(64, 8, '--ea-mid', 'a'),
    slab(48, 8, '--ea-mid', 'b'),
    slab(32, 8, '--ea-top', 'c'),
    !still && h('polygon', { className: 'vol-glow', points: `70,${yc + 4} 86,${yc + 12} 70,${yc + 20} 54,${yc + 12}`, style: { fill: 'none', stroke: 'var(--ea-accent)', strokeWidth: 1 } }),
    !still && h('g', { className: 'vol-drop' },
      h('polygon', { points: `60,${yc} 70,${yc + 5} 70,${yc + 15} 60,${yc + 10}`, style: { fill: 'var(--ea-p-face)', stroke: 'var(--ea-p-line)', strokeWidth: 1 } }),
      h('polygon', { points: `80,${yc} 70,${yc + 5} 70,${yc + 15} 80,${yc + 10}`, style: { fill: 'var(--ea-accent)', stroke: 'var(--ea-accent)', strokeWidth: 1, fillOpacity: 0.55 } }),
      h('polygon', { points: `70,${yc - 5} 80,${yc} 70,${yc + 5} 60,${yc}`, style: { fill: 'var(--ea-top)', stroke: 'var(--ea-p-line)', strokeWidth: 1 } }),
    ),
  );
}

// ── small shared pieces ──────────────────────────────────────────────────────

/** The square tile a volume's drive icon sits in, in the list and the page header. */
const DriveTile = ({ size = 30 }: { size?: number }) => h('span', {
  className: 'grid place-items-center shrink-0 border border-zinc-800 bg-zinc-950 text-zinc-400', style: { width: size, height: size },
}, ic(HardDrive, size >= 40 ? 20 : 15));

/** The page's breadcrumb row: Volumes, then whatever is open. */
function Crumbs({ trail }: { trail: Array<{ label: string; onClick?: () => void }> }) {
  return h('nav', { 'aria-label': 'breadcrumb', className: 'flex items-center gap-2 text-[12px] text-zinc-500 mb-5 min-w-0' },
    ic(HardDrive, 13, 'text-zinc-600'),
    trail.map((t, i) => h(React.Fragment, { key: i },
      i > 0 && h('span', { className: 'text-zinc-700', 'aria-hidden': true }, '/'),
      t.onClick
        ? h('button', { type: 'button', onClick: t.onClick, className: 'hover:text-zinc-200 transition-colors truncate' }, t.label)
        : h('span', { className: 'text-zinc-200 truncate', 'aria-current': 'page' }, t.label))));
}

const AVATAR_TONES = ['bg-violet-300', 'bg-sky-300', 'bg-emerald-300', 'bg-amber-300', 'bg-rose-300', 'bg-teal-300'];
/** A sandbox as a small round avatar: its initials on a tone its id picks. */
const SandboxAvatar = ({ s, ring = 'ring-zinc-950' }: { s: { id: string; name?: string | null }; ring?: string }) => h('span', {
  title: s.name ? `${s.name} · ${s.id}` : s.id,
  className: `inline-grid place-items-center h-5 w-5 rounded-full ring-2 ${ring} text-[9px] font-semibold uppercase text-zinc-950 ${AVATAR_TONES[toneIndex(s.id, AVATAR_TONES.length)]}`,
}, sandboxInitials(s));

/**
 * A ⋯ button and its menu, portalled so a table's overflow cannot clip it.
 * Items: [label, icon, onSelect, {danger, disabled, title}]; null draws a rule.
 */
function ActionMenu({ items, label = 'more actions', size = 'sm' }: { items: Array<null | false | [string, any, () => void, { danger?: boolean; disabled?: boolean; title?: string }?]>; label?: string; size?: 'sm' | 'md' }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const btn = useRef<HTMLButtonElement | null>(null);
  const menu = useRef<HTMLDivElement | null>(null);
  const place = useCallback(() => {
    const b = btn.current?.getBoundingClientRect();
    if (!b) return;
    const mh = menu.current?.offsetHeight ?? 0, mw = menu.current?.offsetWidth ?? 180;
    const up = mh > 0 && b.bottom + 4 + mh > window.innerHeight && b.top - 4 - mh >= 8;
    setPos({ top: up ? b.top - 4 - mh : b.bottom + 4, left: Math.max(8, Math.min(b.right - mw, window.innerWidth - mw - 8)) });
  }, []);
  useEffect(() => {
    if (!open) { setPos(null); return; }
    place();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('scroll', place, true); window.addEventListener('resize', place); window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('scroll', place, true); window.removeEventListener('resize', place); window.removeEventListener('keydown', onKey); };
  }, [open, place]);
  return h('span', { className: 'relative inline-block align-middle', onClick: (e: any) => e.stopPropagation() },
    h('button', {
      ref: btn, type: 'button', onClick: () => setOpen((o) => !o), 'aria-label': label, 'aria-haspopup': 'menu', 'aria-expanded': open, title: 'more',
      className: size === 'md' ? 'btn-secondary !px-2 inline-flex items-center' : 'icon-btn',
    }, ic(Ellipsis, 15)),
    open && typeof document !== 'undefined' && createPortal(h(React.Fragment, null,
      h('div', { className: 'fixed inset-0 z-[65]', onClick: () => setOpen(false) }),
      h('div', {
        ref: menu, role: 'menu', className: 'fixed z-[66] min-w-[180px] bg-zinc-950 py-1 shadow-ring-md',
        style: pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: 'hidden' },
      },
        items.map((it, i) => !it
          ? (it === null ? h('div', { key: 'rule' + i, className: 'my-1 border-t border-zinc-900' }) : null)
          : h('button', {
              key: it[0], type: 'button', role: 'menuitem', disabled: it[3]?.disabled, title: it[3]?.title,
              onClick: (e: any) => { e.stopPropagation(); setOpen(false); it[2](); },
              className: 'flex w-full items-center gap-2.5 text-left px-3 py-1.5 text-[12.5px] disabled:opacity-40 disabled:cursor-not-allowed '
                + (it[3]?.danger ? 'text-red-400 hover:bg-red-950/30' : 'text-zinc-300 hover:bg-zinc-800/60'),
            }, ic(it[1], 14, it[3]?.danger ? '' : 'text-zinc-500'), it[0])))),
      document.body));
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

type Usage = { used_bytes: number | null; file_count: number | null; last_change_at: string | null; too_large?: boolean; failed?: boolean };
/** A block volume's usage is on its row; a shared volume's comes from GET /usage. */
const rowUsage = (v: any): Usage | null => isShared(v) ? null
  : { used_bytes: Number(v.logical_bytes ?? 0), file_count: Number(v.file_count ?? 0), last_change_at: v.last_commit_at ?? null };

/**
 * GET /v1/volumes/:id/usage for the shared volumes on screen, four at a time,
 * once per list load. `gen` bumps on every reload so the numbers refresh.
 */
function useSharedUsage(api: any, rows: any[], gen: number) {
  const [got, setGot] = useState<Record<string, Usage>>({});
  const asked = useRef<Set<string>>(new Set());
  useEffect(() => { asked.current = new Set(); setGot({}); }, [gen]);
  useEffect(() => {
    const need = rows.filter((v) => isShared(v) && !asked.current.has(v.id)).map((v) => v.id as string);
    if (!need.length) return;
    need.forEach((id) => asked.current.add(id));
    let next = 0;
    const run = async () => {
      while (next < need.length) {
        const id = need[next++];
        let u: Usage;
        try { u = await api.get(volPath(id, '/usage'), { quiet: true }); }
        catch { u = { used_bytes: null, file_count: null, last_change_at: null, failed: true }; }
        setGot((g) => ({ ...g, [id]: u }));
      }
    };
    for (let i = 0; i < Math.min(4, need.length); i++) run();
  }, [api, rows]);
  return got;
}

/** The Used cell: bytes, or a dash that says why it is not known. */
function usedText(u: Usage | null | undefined) {
  if (!u) return h('span', { className: 'skeleton skel-line inline-block', style: { width: 52 } });
  if (u.used_bytes == null) return h('span', { className: 'text-zinc-600', title: u.too_large ? 'Too many files to count here' : 'Size not available right now' }, '—');
  return fmtVolBytes(u.used_bytes);
}

/** The Mounts cell: up to three sandbox avatars and the count, or "none". */
function MountsCell({ v }: { v: any }) {
  const n = Number(v.live_mounts ?? 0);
  if (!n) return h('span', { className: 'text-zinc-600 font-mono text-[12px]' }, 'none');
  const who: any[] = Array.isArray(v.mounted_by) ? v.mounted_by : [];
  return h('span', { className: 'inline-flex items-center', title: `${plural(n, 'sandbox', 'sandboxes')} mounted now` },
    who.length > 0 && h('span', { className: 'inline-flex -space-x-1.5 mr-2' }, who.map((s) => h(SandboxAvatar, { key: s.id, s, ring: 'ring-zinc-950 group-hover:ring-zinc-900' }))),
    h('span', { className: 'font-mono text-[12px] text-zinc-300 tabular-nums' }, n.toLocaleString()));
}

const headIcon = (Icon: any, label: string) => h('span', { className: 'inline-flex items-center gap-1.5 whitespace-nowrap' }, ic(Icon, 13, 'text-zinc-600'), label);

type View = { kind: 'list' } | { kind: 'new' } | { kind: 'vol'; id: string };

export function VolumesTab({ api, ui }: { api: any; ui: any }) {
  const { SortTh, useSorted, usePaged, TablePager, SearchInput, SkelRows, rowMemo, remRows, EmptyState, IconBtn, confirm, toast, fmtDate } = ui;
  const [view, setView] = useState<View>({ kind: 'list' });
  const [vols, setVols] = useState<any[] | null>(null);
  const [limits, setLimits] = useState<any | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [query, setQuery] = useState('');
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
    if (serverSearch) return found?.q === q ? found.rows : [];
    const ql = q.toLowerCase();
    return (vols || []).filter(v => !ql || String(v.name).toLowerCase().includes(ql) || String(v.id).toLowerCase().startsWith(ql));
  }, [vols, q, serverSearch, found]);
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

  // Used and last change in one place for both types, so they sort together.
  const [pageRows, setPageRows] = useState<any[]>([]);
  const shared = useSharedUsage(api, pageRows, listGen);
  const rows = useMemo(() => visible.map((v) => {
    const u = rowUsage(v) ?? shared[v.id] ?? null;
    return { ...v, _u: u, _used: u?.used_bytes ?? -1, _changed: u?.last_change_at ?? '' };
  }), [visible, shared]);
  const { sorted, sort, onSort } = useSorted(rows, 'created_at', 'desc');
  const pg = usePaged(sorted, 25, `${sort.key}:${sort.dir}:${query}`);
  useEffect(() => { setPageRows(pg.slice); }, [pg.slice]);
  if (vols) remRows('vol', vols.length);

  const load = useCallback(async () => {
    setRefreshing(true);
    // Limits ride alongside the list instead of after it: a round trip saved.
    api.get('/v1/volumes/limits', { quiet: true }).then(setLimits).catch(() => {});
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
  const create = () => setView({ kind: 'new' });
  const created = (row: any) => {
    toast.success(`Created ${row.name}`);
    pickerForget('vols');
    // Open it now from the created row; the list catches up behind it.
    setVols(vs => vs && !vs.some(x => x.id === row.id) ? [row, ...vs] : vs);
    setView({ kind: 'vol', id: row.id });
    load();
  };
  const del = async (v: any): Promise<boolean> => {
    const ok = await confirm({
      title: `Delete ${v.name}?`,
      body: isShared(v)
        ? 'Every file in this volume is deleted. This cannot be undone. A mounted volume cannot be deleted: unmount it first.'
        : 'Every file and every commit in this volume is deleted. This cannot be undone. A mounted volume cannot be deleted: unmount it first.',
      confirmWord: v.name, danger: true, confirmLabel: 'Delete volume',
      action: () => api.del(volPath(v.id), { quiet: true }).catch(rethrow),
    });
    if (!ok) return false;
    toast.success(`Deleted ${v.name}`);
    pickerForget('vols');
    setVols(vs => vs && vs.filter(x => x.id !== v.id));
    load();
    return true;
  };
  const [attachFor, setAttachFor] = useState<any | null>(null);


  const empty = vols !== null && vols.length === 0 && !err;
  const cols = 5;
  return h(React.Fragment, null,
    view.kind === 'vol' && h(VolumeWorkbench, {
      key: view.id, api, ui, volume: view.id, initial: vols?.find(x => x.id === view.id) ?? null,
      onBack: () => { setView({ kind: 'list' }); load(); }, onChanged: load, onDelete: del,
      onOpen: (v: string) => { load(); setView({ kind: 'vol', id: v }); },
    }),
    view.kind === 'new' && h(CreateVolumeWizard, { api, ui, onClose: () => setView({ kind: 'list' }), onCreated: created }),
    // The top bar already names the page: no breadcrumb or heading repeating it.
    h('div', { className: 'flex flex-wrap items-center justify-end gap-3 mb-5' },
      limits?.max_volumes != null && h('span', { className: 'text-[12px] text-zinc-500 tabular-nums mr-auto', title: 'volumes this organization can keep' },
        `${limits.used_volumes ?? vols?.length ?? 0} of ${limits.max_volumes} volumes`),
      !empty && h('div', { className: 'w-full sm:w-[260px] order-last sm:order-none' },
        h(SearchInput, { value: query, onChange: setQuery, placeholder: 'Search volumes…' })),
      h(IconBtn, { icon: 'refresh', label: refreshing ? 'refreshing…' : 'refresh', onClick: load, disabled: refreshing }),
      // The empty state carries the one "New volume".
      !empty && h('button', {
        className: 'btn-primary inline-flex items-center gap-1.5', onClick: create, disabled: atCap,
        title: atCap ? `This organization has reached its ${limits.max_volumes}-volume limit` : undefined,
      }, h(AddIcon), 'New volume'),
    ),

    err && h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[13px] px-3 py-2 mb-4' }, err),

    h('div', { className: 'frame overflow-x-auto' },
      h('table', { className: 'w-full data-table table-fixed' },
        h('colgroup', null,
          h('col', null),
          h('col', { className: 'w-[96px] sm:w-[13%]' }),
          h('col', { className: 'w-[104px] sm:w-[16%]' }),
          h('col', { className: 'hidden sm:table-column sm:w-[15%]' }),
          h('col', { className: 'w-[52px]' })),
        h('thead', { className: 'bg-zinc-950 text-zinc-500' },
          h('tr', null,
            h(SortTh, { sort, onSort, k: 'name', label: headIcon(HardDrive, 'Name') }),
            h(SortTh, { sort, onSort, k: '_used', label: headIcon(Database, 'Used') }),
            h(SortTh, { sort, onSort, k: 'live_mounts', label: headIcon(Container, 'Mounts') }),
            h(SortTh, { sort, onSort, k: '_changed', label: headIcon(HistoryIcon, 'Last change'), className: 'hidden sm:table-cell' }),
            h('th', { className: 'text-right' }, h('span', { className: 'sr-only' }, 'actions')),
          ),
        ),
        h('tbody', { className: 'divide-y divide-zinc-900' },
          vols === null
            ? SkelRows([{ w: 180 }, { w: 60 }, { w: 50 }, { w: 70, cls: 'hidden sm:table-cell' }, { type: 'btns', n: 1, cls: 'text-right' }], rowMemo('vol', 3))
            : sorted.length === 0
              ? h('tr', null, h('td', { colSpan: cols, className: 'py-10 text-center' },
                  err
                    ? h('span', { className: 'text-zinc-500 text-[13px]' }, 'Volumes could not be loaded. Refresh to try again.')
                    : vols.length === 0
                    ? h(EmptyState, {
                        art: h(VolumeArt), delay: -1.1,
                        title: 'No volumes yet.',
                        hint: 'A volume is a folder every sandbox can mount at once. It grows as you write.',
                        action: h('button', { className: 'btn-primary inline-flex items-center gap-1.5', onClick: create, disabled: atCap }, h(AddIcon), 'New volume'),
                      })
                    : h('span', { className: 'text-zinc-500' }, serverSearch && found?.q !== q ? 'searching…' : 'no matches')))
              : pg.slice.map((v: any) => {
                  const mounts = Number(v.live_mounts ?? 0);
                  const open = () => setView({ kind: 'vol', id: v.id });
                  return h('tr', {
                    key: v.id, onClick: open, tabIndex: 0, onKeyDown: (e: any) => { if (e.key === 'Enter') open(); },
                    className: 'group cursor-pointer hover:bg-zinc-900/40 focus-visible:outline focus-visible:outline-1 focus-visible:outline-zinc-600',
                  },
                    h('td', { className: 'min-w-0 !py-2.5' },
                      h('div', { className: 'flex items-center gap-3 min-w-0' },
                        h(DriveTile, null),
                        h('span', { className: 'truncate text-[14px] text-zinc-100', title: `${v.name} · ${v.id}` }, v.name),
                        h(SourceChip, { source: v.source }))),
                    h('td', { className: 'whitespace-nowrap font-mono text-[13px] text-zinc-200 tabular-nums' }, usedText(v._u)),
                    h('td', { className: 'whitespace-nowrap' }, h(MountsCell, { v })),
                    h('td', { className: 'hidden sm:table-cell text-zinc-400 text-[13px] whitespace-nowrap', title: absTime(v._changed) },
                      v._u ? (v._changed ? fmtDate(v._changed) : h('span', { className: 'text-zinc-600' }, 'none')) : h('span', { className: 'skeleton skel-line inline-block', style: { width: 48 } })),
                    h('td', { className: 'text-right whitespace-nowrap' },
                      h(ActionMenu, {
                        label: `actions for ${v.name}`,
                        items: [
                          ['Open', FolderOpen, open],
                          ['Mount to sandbox', Container, () => setAttachFor(v)],
                          ['Copy id', Copy, () => copyText(v.id, toast, 'Copied the volume id')],
                          null,
                          ['Delete', Trash2, () => { del(v); }, { danger: true, disabled: mounts > 0, title: mounts > 0 ? 'Unmount it from every sandbox first' : undefined }],
                        ],
                      })),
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
    attachFor && h(AttachModal, {
      api, ui, volume: { id: attachFor.id, name: attachFor.name },
      onClose: () => setAttachFor(null), onDone: () => { setAttachFor(null); load(); },
    }),
  );
}

// ── volume workbench ─────────────────────────────────────────────────────────

function VolumeWorkbench({ api, ui, volume, initial, onBack, onChanged, onDelete, onOpen }: any) {
  const { toast, fmtDate } = ui;
  // The list row has the same shape as GET /v1/volumes/:id: the page paints
  // from it at once and the fetch below only freshens it.
  const [v, setV] = useState<any | null>(initial ?? null);
  const [err, setErr] = useState('');
  const [tab, setTab] = useState<'files' | 'versions'>('files');
  const [at, setAt] = useState<string | null>(null);     // a commit the file browser is pinned to; null = head
  const [nonce, setNonce] = useState(0);                   // bumps after every change this page makes
  const [cwd, setCwd] = useState('/');
  const [attaching, setAttaching] = useState(false);
  const [usage, setUsage] = useState<Usage | null>(initial ? rowUsage(initial) : null);
  const shared = isShared(v);

  const load = useCallback(async () => {
    try { setV(await api.get(volPath(volume), { quiet: true })); setErr(''); }
    catch (e: any) { setErr(volErrorText(e)); }
  }, [api, volume]);
  useEffect(() => { load(); }, [load, nonce]);
  // A mounted sandbox writes on its own; follow the volume while the page is
  // visible so the numbers and the files show its writes without a refresh.
  useEffect(() => {
    const t = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 5000);
    return () => clearInterval(t);
  }, [load]);
  const loadUsage = useCallback(async () => {
    try { setUsage(await api.get(volPath(volume, '/usage'), { quiet: true })); }
    catch { setUsage((u) => u ?? { used_bytes: null, file_count: null, last_change_at: null, failed: true }); }
  }, [api, volume]);
  // Block usage is on the volume itself; a shared volume's is counted, so it is
  // read on open, after this page changes something, on focus and every 15 s.
  useEffect(() => { if (v && !shared) setUsage(rowUsage(v)); }, [v, shared]);
  useEffect(() => { if (shared) loadUsage(); }, [shared, loadUsage, nonce]);
  useEffect(() => {
    if (!shared) return;
    const tick = () => { if (document.visibilityState === 'visible') loadUsage(); };
    const t = setInterval(tick, 15_000);
    window.addEventListener('focus', tick);
    return () => { clearInterval(t); window.removeEventListener('focus', tick); };
  }, [shared, loadUsage]);

  const head = v?.head_commit_id ?? null;
  const committed = useCallback(() => { setAt(null); setNonce(n => n + 1); onChanged?.(); }, [onChanged]);
  const vid = v?.id || volume;
  const name = v?.name ?? initial?.name ?? volume;
  const mounts = Number(v?.live_mounts ?? 0);
  // Versions are commits: a block volume's. A shared volume is one live file
  // system with no commit history the API can list, so it has no tab for it.
  const versions = v !== null && !shared;

  const title = h('div', { className: 'flex items-center gap-3 min-w-0' },
    h(DriveTile, { size: 36 }),
    h('div', { className: 'min-w-0' },
      h('div', { className: 'text-[17px] leading-tight font-medium text-zinc-100 truncate' }, name),
      h('button', {
        type: 'button', onClick: () => copyText(vid, toast, 'Copied the volume id'), title: 'Copy the volume id',
        className: 'mt-0.5 inline-flex items-center gap-1.5 font-mono text-[11px] text-zinc-500 hover:text-zinc-300 transition-colors',
      }, vid, ic(Copy, 11))));
  const actions = h(React.Fragment, null,
    h('button', { className: 'btn-primary inline-flex items-center gap-1.5 mr-1', onClick: () => setAttaching(true) }, ic(Container, 14), h('span', { className: 'hidden sm:inline' }, 'Mount to sandbox')),
    h(ActionMenu, {
      size: 'md', label: `actions for ${name}`,
      items: [
        ['Copy id', Copy, () => copyText(vid, toast, 'Copied the volume id')],
        ['Copy mount snippet', Code, () => copyText(mountSnippet(name), toast, 'Copied the mount snippet')],
        ['Refresh', RefreshCw, () => setNonce(n => n + 1)],
        null,
        ['Delete volume', Trash2, async () => { if (await onDelete({ id: vid, name, type: v?.type })) onBack(); },
          { danger: true, disabled: mounts > 0, title: mounts > 0 ? 'Unmount it from every sandbox first' : undefined }],
      ],
    }));

  const tabBtn = (id: 'files' | 'versions', Icon: any, label: string) => h('button', {
    type: 'button', role: 'tab', 'aria-selected': tab === id, onClick: () => setTab(id),
    className: 'relative inline-flex items-center gap-2 h-10 px-3 text-[12.5px] transition-colors '
      + (tab === id ? 'text-zinc-100' : 'text-zinc-500 hover:text-zinc-200'),
    style: tab === id ? { boxShadow: 'inset 0 -1px 0 currentColor' } : undefined,
  }, ic(Icon, 14), label);

  const rail = h('aside', { className: 'lg:w-[264px] xl:w-[288px] lg:shrink-0 border-t lg:border-t-0 lg:border-l border-zinc-900 lg:overflow-y-auto' },
    h(RailSection, { icon: Database, title: 'Used' },
      h('div', { className: 'flex items-baseline gap-1.5 font-mono text-zinc-100' },
        (() => {
          if (!usage) return h('span', { className: 'skeleton skel-line', style: { width: 90, height: 22 } });
          if (usage.used_bytes == null) return h('span', { className: 'text-[26px] text-zinc-600', title: usage.too_large ? 'Too many files to count here' : 'Size not available right now' }, '—');
          const [num, unit] = fmtVolBytes(usage.used_bytes).split(' ');
          return h(React.Fragment, null, h('span', { className: 'text-[26px] leading-none tabular-nums' }, num), h('span', { className: 'text-[13px] text-zinc-500' }, unit));
        })()),
      usage?.too_large && h('div', { className: 'text-[12px] text-zinc-500 mt-1.5' }, 'Too many files to count here.'),
      h('dl', { className: 'grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 mt-4 text-[12.5px]' },
        h('dt', { className: 'flex items-center gap-2 text-zinc-500' }, ic(Calendar, 13, 'text-zinc-600'), 'Created'),
        h('dd', { className: 'text-right text-zinc-300', title: absTime(v?.created_at) }, v?.created_at ? fmtDate(v.created_at) : '—'),
        h('dt', { className: 'flex items-center gap-2 text-zinc-500' }, ic(Clock, 13, 'text-zinc-600'), 'Last change'),
        h('dd', { className: 'text-right text-zinc-300', title: absTime(usage?.last_change_at) },
          !usage ? '—' : usage.last_change_at ? fmtDate(usage.last_change_at) : usage.used_bytes == null ? '—' : 'none'),
        usage?.file_count != null && h(React.Fragment, null,
          h('dt', { className: 'flex items-center gap-2 text-zinc-500' }, ic(FileIcon, 13, 'text-zinc-600'), 'Files'),
          h('dd', { className: 'text-right text-zinc-300 tabular-nums' }, usage.file_count.toLocaleString())),
        v?.region && h(React.Fragment, null,
          h('dt', { className: 'flex items-center gap-2 text-zinc-500' }, ic(MapPin, 13, 'text-zinc-600'), 'Region'),
          h('dd', { className: 'text-right text-zinc-300 font-mono text-[12px]' }, v.region))),
      // A shared volume is always live; sync modes are a block volume's.
      v && !shared && h(SyncModeRow, { api, ui, v, onChanged: (nv: any) => { setV(nv); onChanged?.(); } })),
    v !== null && h(SourceSection, { key: 'src-' + vid, api, ui, vol: vid, initial: v.source ?? null, onChanged: committed }),
    h(MountsSection, { api, ui, vol: vid, nonce, onChanged: committed }),
    h(RailSection, { icon: SquareTerminal, title: 'Mount in code', right: h('button', {
      type: 'button', className: 'icon-btn !w-6 !h-6', onClick: () => copyText(mountSnippet(name), toast, 'Copied the mount snippet'), 'aria-label': 'copy the mount snippet', title: 'copy',
    }, ic(Copy, 12)) },
      h('pre', { className: 'font-mono text-[11.5px] leading-[1.6] text-zinc-400 whitespace-pre-wrap break-all border-l border-zinc-700 pl-3' }, mountSnippet(name))));

  const center = tab === 'files'
    ? h('div', { className: 'flex flex-1 min-h-0 min-w-0' },
        h(FolderTree, { key: 'tree-' + vid + (at || ''), api, vol: vid, name, at, cwd, onPick: setCwd, nonce }),
        h(FileBrowser, {
          key: 'files-' + vid + (at || ''), api, ui, vol: vid, name, at, head, shared, cwd, setCwd,
          onLatest: () => setAt(null), onCommitted: committed,
        }))
    : !v
      ? null
      : v.sync_mode === 'drive'
        ? h(DriveVersions, { key: 'ver-' + vid, api, ui, vol: vid, head, nonce, onCommitted: committed,
            onBrowse: (id: string) => { setAt(id === v?.head_commit_id ? null : id); setTab('files'); } })
        : h(History, { key: 'hist-' + vid, api, ui, vol: vid, head, nonce, onCommitted: committed, onForked: onOpen,
            onBrowse: (id: string) => { setAt(id === v?.head_commit_id ? null : id); setTab('files'); } });

  return h(ui.Drawer, { title, actions, onClose: onBack, width: 'min(1240px, 96vw)', flush: true },
    h('div', { className: 'flex flex-col flex-1 min-w-0 min-h-0 overflow-y-auto lg:overflow-hidden' },
    err && h('div', { className: 'border-b border-red-900/60 bg-red-950/20 text-red-300 text-[12px] px-4 py-2' }, err),
    h('div', { className: 'flex flex-col flex-1 min-h-0' },
      h('div', { role: 'tablist', className: 'flex items-stretch gap-1 px-2 border-b border-zinc-900 shrink-0' },
        tabBtn('files', Folder, 'Files'),
        versions && tabBtn('versions', HistoryIcon, v?.sync_mode === 'drive' ? 'Versions' : 'History')),
      h('div', { className: 'flex flex-col lg:flex-row flex-1 min-h-0' },
        h('div', { className: 'flex flex-col flex-1 min-h-[420px] max-h-[70vh] lg:max-h-none lg:min-h-0 min-w-0' }, center),
        rail))),
    attaching && h(AttachModal, {
      api, ui, volume: { id: vid, name },
      onClose: () => setAttaching(false),
      onDone: () => { setAttaching(false); setNonce(n => n + 1); onChanged?.(); },
    }),
  );
}

// ── folder tree ──────────────────────────────────────────────────────────────

/**
 * The volume's folders, opened on demand. The folder in view and the ones on
 * the way to it stay open; picking one shows it in the file browser. Listings
 * are re-read when the page changes something (`nonce`).
 */
function FolderTree({ api, vol, name, at, cwd, onPick, nonce }: any) {
  const [kids, setKids] = useState<Record<string, string[] | 'loading' | 'error'>>({});
  const [open, setOpen] = useState<Set<string>>(() => new Set(['/']));
  const want = useMemo(() => { const s = new Set(open); for (const p of volAncestors(cwd)) s.add(p); return s; }, [open, cwd]);
  const fetchDir = useCallback(async (dir: string) => {
    setKids((k) => (k[dir] && k[dir] !== 'error' ? k : { ...k, [dir]: 'loading' }));
    try {
      const r = await api.get(volPath(vol, '/files') + volQuery({ path: dir, limit: 1000, at }), { quiet: true });
      const dirs = (r?.entries || []).filter((e: any) => e.type === 'dir' && !(e.path === '/lost+found'))
        .map((e: any) => e.path as string).sort((a: string, b: string) => volBase(a).localeCompare(volBase(b), undefined, { numeric: true }));
      setKids((k) => ({ ...k, [dir]: dirs }));
    } catch { setKids((k) => ({ ...k, [dir]: 'error' })); }
  }, [api, vol, at]);
  // Every open folder is listed once; a change re-lists them in place.
  useEffect(() => { for (const d of want) if (kids[d] === undefined) fetchDir(d); }, [want, kids, fetchDir]);
  const seen = useRef(nonce);
  useEffect(() => { if (seen.current === nonce) return; seen.current = nonce; for (const d of want) fetchDir(d); }, [nonce, want, fetchDir]);
  // Follow writes from sandboxes: re-list the open folders on focus and every 20 s.
  useEffect(() => {
    if (at) return;
    const tick = () => { if (document.visibilityState === 'visible') for (const d of want) fetchDir(d); };
    const t = setInterval(tick, 20_000);
    window.addEventListener('focus', tick);
    return () => { clearInterval(t); window.removeEventListener('focus', tick); };
  }, [at, want, fetchDir]);

  const toggle = (p: string) => setOpen((s) => { const n = new Set(s); if (n.has(p)) n.delete(p); else n.add(p); return n; });
  const row = (p: string, depth: number): any => {
    const isOpen = want.has(p);
    const list = kids[p];
    const sel = p === normalizeVolPath(cwd);
    const leaf = Array.isArray(list) && list.length === 0;
    return h(React.Fragment, { key: p },
      h('div', {
        className: 'flex items-center gap-1 h-7 pr-2 text-[12.5px] font-mono cursor-pointer select-none '
          + (sel ? 'bg-zinc-800/60 text-zinc-100' : 'text-zinc-400 hover:bg-zinc-900/60 hover:text-zinc-200'),
        style: { paddingLeft: 6 + depth * 14 },
        onClick: () => { onPick(p); if (!isOpen) toggle(p); },
        role: 'treeitem', 'aria-expanded': leaf ? undefined : isOpen, 'aria-selected': sel,
      },
        h('button', {
          type: 'button', tabIndex: -1, 'aria-label': isOpen ? 'collapse' : 'expand',
          className: 'grid place-items-center w-4 h-4 text-zinc-600 hover:text-zinc-300 ' + (leaf ? 'invisible' : ''),
          onClick: (e: any) => { e.stopPropagation(); toggle(p); },
        }, ic(isOpen ? ChevronDown : ChevronRight, 12)),
        ic(isOpen && !leaf ? FolderOpen : Folder, 14, sel ? 'text-zinc-300' : 'text-zinc-500'),
        h('span', { className: 'truncate' }, p === '/' ? name : volBase(p))),
      isOpen && (list === 'loading'
        ? h('div', { className: 'h-7 flex items-center', style: { paddingLeft: 26 + depth * 14 } }, h('span', { className: 'skeleton skel-line', style: { width: 70 } }))
        : Array.isArray(list)
          ? (list.length === 0 && p === '/' ? h('div', { className: 'h-7 flex items-center text-[12px] text-zinc-600 italic', style: { paddingLeft: 40 } }, 'empty') : list.map((c) => row(c, depth + 1)))
          : null));
  };
  return h('div', { role: 'tree', 'aria-label': 'folders', className: 'hidden lg:block w-[180px] xl:w-[200px] shrink-0 border-r border-zinc-900 overflow-y-auto py-2 px-1' }, row('/', 0));
}

// ── create ───────────────────────────────────────────────────────────────────

/**
 * New volume, guided: name it (and pick a region when there is a choice),
 * optionally sync a bucket, review and create. Beside the steps, a live
 * preview of the volume and the snippet that mounts it. The API picks the
 * type: shared (sharedfs) where a host serves shared volumes, block otherwise.
 */
function CreateVolumeWizard({ api, ui, onClose, onCreated }: any) {
  const { toast } = ui;
  const [step, setStep] = useState(0);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  // The regions this org may create in (GET /v1/regions, as the template
  // dialog uses). One region or none: no picker, the volume lands here.
  const [regions, setRegions] = useState<any[]>([]);
  const [region, setRegion] = useState('');
  useEffect(() => {
    let active = true;
    api.get('/v1/regions', { quiet: true }).then((rows: any) => { if (active) setRegions(Array.isArray(rows) ? rows : []); }).catch(() => {});
    return () => { active = false; };
  }, [api]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [busy, onClose]);
  const [fromBucket, setFromBucket] = useState(false);
  const [src, setSrc] = useState<SourceForm>(emptySourceForm());
  const [test, setTest] = useState<TestState>({ state: 'idle' });
  const nameErr = name.trim() ? volumeNameError(name.trim()) : 'Enter a name.';
  const srcErr = fromBucket ? sourceFormError(src) : null;
  const regionLabel = region ? (regions.find((r) => r.region === region)?.label || region) : 'Default region';
  const shownName = name.trim() || 'my-volume';

  const submit = async () => {
    if (nameErr || srcErr || busy) return;
    setBusy(true); setErr('');
    // No type: the API makes a shared volume where a host serves them and a
    // block one where none does (api/volumes.ts createFsType). Naming
    // "sharedfs" here refused every create while shared volumes are off.
    const body = { name: name.trim(), ...(region ? { region } : {}), ...(fromBucket ? { source: sourceBody(src) } : {}) };
    try { onCreated(await api.post('/v1/volumes', body, { quiet: true })); }
    catch (e: any) { setErr(volErrorText(e)); setBusy(false); }
  };
  const next = () => {
    if (step === 0 && nameErr) return;
    if (step === 1 && srcErr) return;
    setStep((s) => Math.min(2, s + 1));
  };

  // A plain function, not a component: a component made here would remount
  // (and drop the name field's focus) on every keystroke.
  const step_ = ({ i, title, optional, summary, children }: any) => {
    const done = step > i, cur = step === i;
    return h('li', { key: i, className: 'relative grid grid-cols-[32px_1fr] gap-4 pb-8 last:pb-0' },
      // the rail between nodes: lit once the step is done
      i < 2 && h('span', { className: 'absolute left-[15px] top-9 bottom-0 w-px ' + (done ? 'bg-zinc-400' : 'bg-zinc-800'), 'aria-hidden': true }),
      h('span', {
        className: 'relative z-[1] grid place-items-center h-8 w-8 rounded-full border text-[12px] font-mono '
          + (done ? 'border-zinc-300 bg-zinc-200 text-zinc-950' : cur ? 'border-zinc-300 text-zinc-100 bg-zinc-950' : 'border-zinc-700 text-zinc-500 bg-zinc-950'),
        'aria-hidden': true,
      }, done ? ic(CircleCheck, 15) : String(i + 1)),
      h('div', { className: 'min-w-0' },
        h('div', { className: 'flex flex-wrap items-center gap-x-3 gap-y-1 min-h-8' },
          h('h3', { className: 'text-[15px] font-medium ' + (cur || done ? 'text-zinc-100' : 'text-zinc-500') }, title),
          optional && h('span', { className: 'text-[11px] text-zinc-500 border border-zinc-800 px-1.5' }, 'optional'),
          done && summary && h('span', { className: 'ml-auto flex items-center gap-2 text-[12.5px] text-zinc-400 min-w-0' }, summary),
          done && h('button', { type: 'button', className: 'btn-ghost text-[12px] inline-flex items-center gap-1 ' + (summary ? '' : 'ml-auto'), onClick: () => setStep(i), disabled: busy }, ic(Pencil, 12), 'Edit')),
        cur && h('div', { className: 'mt-4' }, children)));
  };

  const nameStep = h(React.Fragment, null,
    h('label', { htmlFor: 'vol-name', className: 'sr-only' }, 'Name'),
    h('div', { className: 'flex items-center gap-3 h-14 px-4 border bg-zinc-950 ' + (name.trim() && nameErr ? 'border-amber-700/70' : 'border-zinc-700 focus-within:border-zinc-300') },
      ic(HardDrive, 20, 'text-zinc-500'),
      h('input', {
        id: 'vol-name', value: name, onChange: (e: any) => setName(e.target.value), maxLength: 63, autoFocus: true,
        onKeyDown: (e: any) => { if (e.key === 'Enter') next(); },
        placeholder: 'datasets', spellCheck: false, autoComplete: 'off',
        // The frame around it shows focus; the global input outline would draw a second box.
        style: { outline: 'none' },
        className: 'flex-1 min-w-0 bg-transparent font-mono text-[18px] text-zinc-100 placeholder:text-zinc-700',
      }),
      name.trim() && !nameErr && h('span', { className: 'flex items-center gap-1.5 text-[12px] text-emerald-300 shrink-0' }, ic(CircleCheck, 14), 'Valid')),
    name.trim() && nameErr ? h('div', { className: 'text-[12px] text-amber-400 mt-2' }, nameErr) : null,
    regions.length > 1 && h('div', { className: 'mt-5' },
      h('div', { className: 'flex items-center gap-1.5 text-[11px] uppercase tracking-wider text-zinc-500 mb-2' }, ic(Globe, 12, 'text-zinc-600'), 'Region'),
      h('div', { role: 'radiogroup', 'aria-label': 'Volume region', className: 'grid grid-cols-1 sm:grid-cols-3 gap-2' },
        [{ region: '', label: 'Default region' }, ...regions].map((r: any) => {
          const on = region === r.region;
          return h('button', {
            key: r.region || 'default', type: 'button', role: 'radio', 'aria-checked': on, onClick: () => setRegion(r.region),
            className: 'flex items-center gap-2 h-10 px-3 border text-left text-[12.5px] transition-colors '
              + (on ? 'border-zinc-300 bg-zinc-900/60 text-zinc-100' : 'border-zinc-800 text-zinc-400 hover:border-zinc-600 hover:text-zinc-200'),
          }, ic(r.region ? MapPin : Globe, 14, on ? 'text-zinc-200' : 'text-zinc-600'), h('span', { className: 'truncate' }, r.label || r.region));
        }))),
    h('div', { className: 'mt-5' }, h('button', { className: 'btn-secondary', onClick: next, disabled: !!nameErr }, 'Continue')));

  const dataCard = (on: boolean, pick: () => void, art: any, title: string, line: string) => h('button', {
    type: 'button', role: 'radio', 'aria-checked': on, onClick: pick, disabled: busy,
    className: 'relative flex flex-col items-start gap-3 p-4 border text-left transition-colors '
      + (on ? 'border-zinc-300 bg-zinc-900/60' : 'border-zinc-800 hover:border-zinc-600'),
  },
    on && h(CircleCheck, { size: 14, strokeWidth: 2, className: 'absolute top-3 right-3 text-zinc-200', 'aria-hidden': true }),
    h('span', { className: 'h-9 flex items-center gap-2 pr-6' }, art),
    h('span', { className: 'text-[13.5px] text-zinc-100' }, title),
    h('span', { className: 'text-[12px] text-zinc-500 -mt-2' }, line));
  const bucketStep = h(React.Fragment, null,
    h('div', { role: 'radiogroup', 'aria-label': 'Sync a bucket', className: 'grid grid-cols-1 sm:grid-cols-2 gap-2' },
      dataCard(!fromBucket, () => setFromBucket(false), ic(Box, 26, 'text-zinc-400'), 'Start empty', 'Write to it from any sandbox.'),
      dataCard(fromBucket, () => setFromBucket(true),
        h('span', { className: 'flex items-center gap-2' }, ...SOURCE_PROVIDERS.map((p) => h(ProviderLogo, { key: p.id, id: p.id, size: 20 }))),
        'Sync an existing bucket', 'Import its objects; export changes back.')),
    fromBucket && h('div', { className: 'mt-5' }, h(BucketFields, { api, value: src, onChange: setSrc, disabled: busy, onTest: setTest })),
    h('div', { className: 'mt-5' }, h('button', { className: 'btn-secondary', onClick: next, disabled: !!srcErr }, 'Continue')));

  const reviewRow = (Icon: any, k: string, val: any) => h('div', { key: k, className: 'flex items-center gap-3 py-2 border-b border-zinc-900 last:border-b-0 text-[12.5px]' },
    ic(Icon, 14, 'text-zinc-600'), h('span', { className: 'text-zinc-500 w-24 shrink-0' }, k), h('span', { className: 'text-zinc-200 min-w-0 flex items-center gap-2' }, val));
  const dataVal = fromBucket
    ? h(React.Fragment, null, h(ProviderLogo, { id: src.provider, size: 14 }), h('span', { className: 'font-mono truncate' }, src.bucket.trim() ? sourceLabel({ bucket: src.bucket.trim(), prefix: src.prefix.trim() }) : sourceProviderLabel(src.provider)))
    : h(React.Fragment, null, ic(Box, 13, 'text-zinc-500'), 'Empty');
  const reviewStep = h(React.Fragment, null,
    h('div', { className: 'border-y border-zinc-900' },
      reviewRow(HardDrive, 'Name', h('span', { className: 'font-mono' }, name.trim())),
      regions.length > 1 && reviewRow(Globe, 'Region', regionLabel),
      reviewRow(Database, 'Data', dataVal),
      fromBucket && reviewRow(Plug, 'Connection', test.state === 'ok' ? h('span', { className: 'text-emerald-300' }, 'Tested') : h('span', { className: 'text-zinc-400' }, 'Not tested; checked on create'))),
    h(InlineError, { msg: err, busy, className: 'text-[12px] text-red-300 mt-3' }),
    h('div', { className: 'flex items-center gap-2 mt-5' },
      h('button', { className: 'btn-primary inline-flex items-center gap-1.5', onClick: submit, disabled: busy || !!nameErr || !!srcErr },
        ic(fromBucket ? CloudDownload : Plus, 14), h(BusyLabel, { busy, idle: fromBucket ? 'Create and sync' : 'Create volume', working: 'Creating…' })),
      h('button', { className: 'btn-ghost', onClick: onClose, disabled: busy }, 'Cancel')));

  const previewRow = (Icon: any, k: string, val: any) => h('div', { key: k, className: 'flex items-center gap-2.5 px-4 py-2.5 border-b border-zinc-900 text-[12.5px]' },
    ic(Icon, 13, 'text-zinc-600'), h('span', { className: 'text-zinc-500' }, k), h('span', { className: 'ml-auto text-zinc-200 flex items-center gap-1.5 min-w-0 text-right' }, val));
  const preview = h('aside', { className: 'frame lg:sticky lg:top-6 self-start w-full' },
    h('div', { className: 'px-4 pt-4 pb-3 border-b border-zinc-900' },
      h('div', { className: 'flex items-center gap-1.5 text-[11px] uppercase tracking-wider text-zinc-500 mb-3' }, ic(Eye, 12, 'text-zinc-600'), 'Preview'),
      h('div', { className: 'flex items-center gap-3' },
        h('span', { className: 'ea shrink-0 -my-3 -ml-3 scale-[0.6] origin-left w-[84px]' }, h(VolumeArt, { still: true })),
        h('div', { className: 'min-w-0' },
          h('div', { className: 'font-mono text-[15px] truncate ' + (name.trim() ? 'text-zinc-100' : 'text-zinc-600') }, shownName),
          h('div', { className: 'font-mono text-[11px] text-zinc-600' }, 'vol_ id on create')))),
    regions.length > 1 && previewRow(Globe, 'Region', regionLabel),
    previewRow(Database, 'Data', dataVal),
    fromBucket && previewRow(Plug, 'Connection', test.state === 'ok' ? h('span', { className: 'text-emerald-300' }, 'Tested') : test.state === 'error' ? h('span', { className: 'text-red-300' }, 'Failed') : 'Not tested'),
    previewRow(Share2, 'Shared', 'Every sandbox, live'),
    previewRow(Upload, 'Size', 'Grows as it fills'),
    h('div', { className: 'px-4 py-3' },
      h('div', { className: 'flex items-center gap-1.5 text-[11px] uppercase tracking-wider text-zinc-500 mb-2' }, ic(SquareTerminal, 12, 'text-zinc-600'), 'Mount it',
        h('button', { type: 'button', className: 'icon-btn !w-6 !h-6 ml-auto', onClick: () => copyText(mountSnippet(shownName), toast, 'Copied the mount snippet'), 'aria-label': 'copy the mount snippet', title: 'copy' }, ic(Copy, 12))),
      h('pre', { className: 'font-mono text-[11.5px] leading-[1.6] text-zinc-400 whitespace-pre-wrap break-all border-l border-zinc-700 pl-3' }, mountSnippet(shownName))));

  return h('div', { className: 'fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4 sm:p-6 dlg-fade', onMouseDown: (e: any) => { if (e.target === e.currentTarget && !busy) onClose(); } },
    h('div', { role: 'dialog', 'aria-modal': true, 'aria-label': 'Create a volume', className: 'modal-shell dlg-pop !max-w-[960px] w-full !max-h-[calc(100dvh-2rem)] overflow-y-auto p-5 sm:p-7' },
    h('div', { className: 'grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_300px] gap-8 items-start' },
      h('div', { className: 'min-w-0' },
        h('div', { className: 'flex items-center gap-3 mb-7' },
          h('h2', { className: 'text-[24px] leading-tight font-medium tracking-[-0.01em] text-zinc-100' }, 'Create a volume'),
          h('button', { type: 'button', className: 'icon-btn ml-auto', onClick: onClose, disabled: busy, 'aria-label': 'close', title: 'close' }, ic(X, 16))),
        h('ol', { className: 'relative' },
          step_({ i: 0, title: 'Name it', children: nameStep, summary: h(React.Fragment, null, ic(HardDrive, 13, 'text-zinc-500'), h('span', { className: 'font-mono truncate' }, name.trim()), regions.length > 1 ? h('span', { className: 'text-zinc-500 truncate' }, '· ' + regionLabel) : null) }),
          step_({ i: 1, title: 'Sync a bucket', optional: true, summary: dataVal, children: bucketStep }),
          step_({ i: 2, title: 'Review and create', children: reviewStep }))),
      h('div', { className: 'hidden lg:block' }, preview))));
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


/** The rail's Live mounts: each sandbox with the volume mounted, with Unmount. */
function MountsSection({ api, ui, vol, nonce, onChanged }: any) {
  const [mounts, setMounts] = useState<any[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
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

  return h(RailSection, { icon: Container, title: 'Live mounts', right: mounts && mounts.length > 0 ? h('span', { className: 'tabular-nums' }, mounts.length) : null },
    mounts === null
      ? h('span', { className: 'skeleton skel-line block', style: { width: 200 } })
      : mounts.length === 0
        ? h('div', { className: 'text-[12.5px] text-zinc-500' }, 'Not mounted anywhere yet.')
        : h('ul', { className: 'divide-y divide-zinc-900 -my-2' },
            mounts.map((m: any) => h(MountRowItem, { key: m.id, m, label: m.sandbox_id, busy: busy === m.id, onUnmount: () => unmount(m) }))));
}

// ── file browser ─────────────────────────────────────────────────────────────

const EXT_ICON: Array<[RegExp, any]> = [
  [/\.(png|jpe?g|gif|webp|avif|bmp|ico|svg|heic)$/i, FileImage],
  [/\.(mp4|mov|mkv|webm|avi)$/i, FileVideo],
  [/\.(mp3|wav|flac|ogg|m4a)$/i, FileAudio],
  [/\.(zip|tar|gz|tgz|bz2|xz|zst|7z|rar)$/i, FileArchive],
  [/\.(json|jsonl|ndjson)$/i, FileJson],
  [/\.(csv|tsv|parquet|xlsx?|arrow)$/i, FileSpreadsheet],
  [/\.(js|mjs|cjs|jsx|ts|tsx|py|rb|go|rs|java|kt|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|sql|ipynb|lua|swift|scala|vue|svelte|toml|ya?ml)$/i, FileCode],
  [/\.(txt|md|markdown|log|rst|pdf|docx?)$/i, FileText],
];
const fileIcon = (e: any) => e.type === 'dir' ? Folder : e.type === 'symlink' ? LinkIcon : (EXT_ICON.find(([re]) => re.test(e.path))?.[1] ?? FileIcon);

const phaseLine = (p: UploadPhase) =>
  p.phase === 'hashing' ? `Reading ${p.done.toLocaleString()} of ${plural(p.total, 'file')}`
  : p.phase === 'planning' ? 'Checking which blocks the volume already has'
  : p.phase === 'uploading' ? (p.total === 0 ? 'Every block is already stored' : `Sending ${p.done.toLocaleString()} of ${plural(p.total, p.unit ?? 'block')} · ${fmtVolBytes(p.bytes ?? 0)}`)
  : 'Committing';

/** How often the open folder is re-read while the page is visible, to show writes from sandboxes. */
const FILES_REFRESH_MS = 10_000;

function FileBrowser({ api, ui, vol, name, at, head, shared, cwd, setCwd, onLatest, onCommitted }: any) {
  const { SkelRows, IconBtn, Ico, confirm, toast, fmtDate } = ui;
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
      // No head commit (a new or shared volume): nothing is committed, so
      // the root is empty. A pinned commit that is missing is still an error.
      if (!at && code === 'commit_not_found') { setRows([]); setCursor(null); setErr(''); return; }
      // A folder that another writer removed, or that does not exist at the
      // pinned commit: fall back to the root instead of stranding the view.
      if (cwd !== '/' && (code === 'path_not_found' || code === 'not_a_directory')) { setCwd('/'); return; }
      setErr(volErrorText(e)); setRows([]); setCursor(null);
    }
  }, [fetchPage, cwd, at, setCwd]);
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
  // A shared volume has no head to watch: a sandbox's write shows up only on a
  // re-read. Re-read in place on focus and every few seconds while visible,
  // but not over an upload, an open preview, or a second page already loaded.
  const quiet = useRef({ prog, preview, cursor });
  quiet.current = { prog, preview, cursor };
  useEffect(() => {
    if (at) return;
    const tick = () => {
      const s = quiet.current;
      if (document.visibilityState !== 'visible' || s.prog || s.preview || s.cursor) return;
      load();
    };
    const t = setInterval(tick, FILES_REFRESH_MS);
    window.addEventListener('focus', tick);
    return () => { clearInterval(t); window.removeEventListener('focus', tick); };
  }, [at, load]);
  const more = async () => {
    try { const r = await fetchPage(cwd, cursor); setRows(rs => [...(rs || []), ...(r?.entries || [])]); setCursor(r?.next_cursor || null); }
    catch (e: any) { toast.error(volErrorText(e)); }
  };

  // A block volume is an ext4 image, so its root carries lost+found. It is not
  // a user file; listing it only invites a delete the filesystem needs.
  const sorted = useMemo(() => (rows || []).filter(e => !(e.path === '/lost+found' && e.type === 'dir')).sort((a, b) =>
    (Number(b.type === 'dir') - Number(a.type === 'dir')) || volBase(a.path).localeCompare(volBase(b.path), undefined, { numeric: true })), [rows]);

  const afterCommit = (verb: string, r: any) => { toast.success(r ? commitResultLine(verb, r) : verb); load(); onCommitted?.(); };
  const keptNote = shared ? '' : '\n\nThe current versions stay in the volume history.';

  // ── upload ──
  const upload = async (list: { file: File; rel: string }[], dirs: string[] = []) => {
    if (readOnly || busy || (!list.length && !dirs.length)) return;
    if (shared) return uploadShared(list, dirs);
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
              body: paths.slice(0, 8).join('\n') + (paths.length > 8 ? `\n…and ${(paths.length - 8).toLocaleString()} more` : '') + keptNote,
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
  // A shared volume has no commits: each file is one write through the
  // shared file system (mounted sandboxes see it at once), each folder one
  // mkdir. An existing file is replaced only after one confirm for all.
  const uploadShared = async (list: { file: File; rel: string }[], dirs: string[]) => {
    const base = cwd;
    let overwrite = false, done = 0, bytes = 0;
    try {
      setProg({ phase: 'uploading', done: 0, total: list.length, bytes: 0, unit: 'file' });
      for (const d of dirs) await api.post(volPath(vol, '/files/folder'), { path: joinVolPath(base, d) }, { quiet: true });
      for (const it of list) {
        const path = joinVolPath(base, it.rel);
        for (;;) {
          try {
            await api.put(volPath(vol, '/files/content') + volQuery({ path, overwrite: overwrite ? 'true' : 'false' }), it.file,
              { quiet: true, headers: { 'content-type': 'application/octet-stream' } });
            break;
          } catch (e: any) {
            if (overwrite || e?.body?.code !== 'path_exists') throw e;
            setProg(null);
            const ok = await confirm({
              title: 'Replace existing files?', body: `${path} already exists, and other files in this upload may too.\n\nSandboxes that have the volume mounted see the new version at once.`,
              confirmLabel: 'Replace', danger: true,
            });
            if (!ok) { toast.info(done ? `Uploaded ${plural(done, 'file')}; stopped at the first existing file` : 'Upload cancelled'); load(); return; }
            overwrite = true;
            setProg({ phase: 'uploading', done, total: list.length, bytes, unit: 'file' });
          }
        }
        done++; bytes += it.file.size;
        setProg({ phase: 'uploading', done, total: list.length, bytes, unit: 'file' });
      }
      afterCommit(list.length ? `Uploaded ${plural(list.length, 'file')}` : `Created ${plural(dirs.length, 'folder')}`, null);
    } catch (e: any) {
      toast.error(volErrorText(e));
      if (done) load();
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
    const folder = await confirm({
      title: 'New folder', subtitle: cwd,
      input: { label: 'Name', placeholder: 'reports', validate: (s: string) => !s.trim() ? 'Enter a name.' : /[/\0]/.test(s) ? 'A name cannot contain /.' : s.trim() === '.' || s.trim() === '..' ? 'Pick another name.' : null },
      confirmLabel: 'Create folder',
    });
    if (folder) upload([], [folder]);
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
    if (dst && result) afterCommit(`Moved to ${normalizeVolPath(dst)}`, shared ? null : result);
  };
  const remove = async (entry: any) => {
    const dir = entry.type === 'dir';
    let result: any = null;
    const ok = await confirm({
      title: dir ? `Delete ${volBase(entry.path)} and everything in it?` : `Delete ${volBase(entry.path)}?`,
      body: entry.path + (shared
        ? '\n\nSandboxes that have the volume mounted lose it at once. This cannot be undone.'
        : '\n\nSandboxes that have the volume mounted keep their copy until they pull. The deleted version stays in the volume history.'),
      confirmLabel: 'Delete', danger: true,
      action: async () => { result = await api.del(volPath(vol, '/files') + volQuery({ path: entry.path, recursive: dir ? 'true' : undefined }), { quiet: true }).catch(rethrow); },
    });
    if (ok) afterCommit(`Deleted ${volBase(entry.path)}`, shared ? null : result);
  };

  const crumbs = volCrumbs(cwd);
  const th = (label: string, cls = '') => h('th', { className: cls }, label);
  const hidden = (ref: any, dir: boolean) => h('input', {
    type: 'file', multiple: true, ref, style: { display: 'none' },
    ...(dir ? { webkitdirectory: '', directory: '' } : {}),
    onChange: (e: any) => { fromInput(e.target.files); e.target.value = ''; },
  });
  // In the toolbar the labels show once there is room for them; the title keeps the name.
  const btn = (Icon: any, label: string, fn: () => void, cls = 'btn-ghost', compact = false) => h('button', {
    type: 'button', className: cls + ' text-[12px] inline-flex items-center gap-1.5 whitespace-nowrap', onClick: fn, disabled: busy, title: label, 'aria-label': label,
  }, ic(Icon, 13), h('span', { className: compact ? 'hidden 2xl:inline' : '' }, label));
  const pickFolder = () => dirInput.current?.click();
  const pickFiles = () => fileInput.current?.click();
  const empty = rows !== null && sorted.length === 0 && !err;

  return h('div', { className: 'relative flex flex-col flex-1 min-h-0 min-w-0', ...dragHandlers },
    hidden(fileInput, false), hidden(dirInput, true),
    // Pinned to an older commit: say so, and show the way back.
    at && h('div', { className: 'flex items-center gap-3 px-4 py-2 border-b border-zinc-900 text-[12px] bg-zinc-900/40' },
      h('span', { className: 'text-zinc-400' }, 'Viewing commit ', h('span', { className: 'font-mono text-zinc-200' }, shortCommit(at)), '. Files are read-only here.'),
      h('button', { className: 'btn-ghost text-[12px] ml-auto', onClick: onLatest }, 'Back to latest')),
    h('div', { className: 'flex flex-wrap items-center gap-2 px-4 py-2 border-b border-zinc-900 min-h-[45px]' },
      h('nav', { className: 'flex items-center gap-0.5 text-[12.5px] font-mono whitespace-nowrap overflow-x-auto min-w-[140px] flex-1', 'aria-label': 'folder path' },
        crumbs.map((c, i) => {
          const last = i === crumbs.length - 1;
          return h(React.Fragment, { key: c.path },
            i > 0 ? ic(ChevronRight, 12, 'text-zinc-700') : null,
            h('button', {
              type: 'button', onClick: () => setCwd(c.path), disabled: last, 'aria-current': last ? 'location' : undefined,
              className: 'inline-flex items-center gap-1.5 px-1 py-0.5 ' + (last ? 'text-zinc-100 cursor-default' : 'text-zinc-500 hover:text-zinc-200'),
            }, i === 0 ? ic(Folder, 13, last ? 'text-zinc-400' : 'text-zinc-600') : null, i === 0 ? name : c.label));
        })),
      h('div', { className: 'flex items-center gap-1 shrink-0 ml-auto' },
        !readOnly && h(React.Fragment, null,
          btn(FolderPlus, 'New folder', newFolder, 'btn-ghost', true),
          btn(FolderUp, 'Upload folder', pickFolder, 'btn-ghost', true),
          btn(Upload, 'Upload files', pickFiles, 'btn-secondary', true)),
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

    empty
      // The empty folder is the drop target, said once and big.
      ? h('div', { className: 'flex-1 flex flex-col items-center justify-center text-center m-4 border border-dashed border-zinc-800 px-6 py-12 min-h-[260px]' },
          ic(readOnly ? Folder : Upload, 26, 'text-zinc-500'),
          h('h3', { className: 'mt-4 text-[14px] font-medium text-zinc-200' },
            readOnly ? 'This folder was empty at that commit' : cwd === '/' ? 'This volume is empty' : 'This folder is empty'),
          !readOnly && h('p', { className: 'mt-1.5 text-[12.5px] text-zinc-500 max-w-[380px] leading-relaxed' },
            cwd === '/'
              ? h(React.Fragment, null, 'Drop files or a folder here, or write to ', h('code', { className: 'font-mono text-zinc-300' }, VOL_SUGGESTED_MOUNT), ' from any sandbox that mounts it.')
              : 'Drop files or a folder here.'),
          !readOnly && h('div', { className: 'flex flex-wrap justify-center items-center gap-2 mt-5' },
            btn(FolderUp, 'Upload folder', pickFolder, 'btn-secondary'),
            btn(Upload, 'Upload files', pickFiles, 'btn-secondary')))
      : h('div', { className: 'flex-1 min-h-0 overflow-y-auto' },
          h('table', { className: 'w-full data-table table-fixed' },
            h('thead', { className: 'bg-zinc-950 text-zinc-500 sticky top-0 z-[1]' },
              h('tr', null, th('Name'), th('Size', 'text-right w-[92px]'), th('Modified', 'hidden xl:table-cell w-[110px]'), th('', 'text-right w-[108px]'))),
            h('tbody', { className: 'divide-y divide-zinc-900' },
              rows === null
                ? SkelRows([{ w: 200 }, { w: 60, num: true }, { w: 80, cls: 'hidden xl:table-cell' }, { type: 'btns', n: 3, cls: 'text-right' }], 6)
                : sorted.map((e: any) => {
                    const base = volBase(e.path);
                    const isDir = e.type === 'dir';
                    const open = () => isDir ? setCwd(e.path) : e.type === 'file' ? setPreview(e) : null;
                    return h('tr', { key: e.path, className: 'group hover:bg-zinc-900/40' },
                      h('td', { className: 'text-[13px] min-w-0' },
                        h('button', {
                          type: 'button', onClick: open, disabled: e.type !== 'file' && !isDir,
                          className: 'flex items-center gap-2.5 min-w-0 max-w-full text-left ' + (isDir ? 'text-zinc-100 hover:text-white' : 'text-zinc-300 hover:text-zinc-100'),
                          title: e.type === 'symlink' ? `${e.path} (symlink)` : e.path,
                        },
                          ic(fileIcon(e), 15, isDir ? 'text-zinc-400' : 'text-zinc-600'),
                          h('span', { className: 'truncate' }, base))),
                      h('td', { className: 'text-right text-zinc-500 text-[12px] tabular-nums whitespace-nowrap' }, isDir ? '' : fmtVolBytes(e.size)),
                      h('td', { className: 'hidden xl:table-cell text-zinc-500 text-[12px] whitespace-nowrap', title: e.mtime ? absTime(e.mtime) : '' }, e.mtime ? fmtDate(e.mtime) : ''),
                      h('td', { className: 'text-right whitespace-nowrap' },
                        e.type === 'file'
                          ? h('a', {
                              className: 'icon-btn', href: volFileUrl(vol, e.path, at), download: base,
                              title: `download (${fmtVolBytes(e.size)})`, 'aria-label': `download ${base}`,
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
        ),

    drag && h('div', { className: 'absolute inset-2 z-10 border border-dashed border-zinc-400 bg-zinc-950/85 flex flex-col items-center justify-center gap-1 pointer-events-none' },
      ic(Upload, 22, 'text-zinc-300'),
      h('div', { className: 'text-zinc-100 text-[14px] mt-2' }, 'Drop to upload'),
      h('div', { className: 'text-zinc-500 text-[12px] font-mono' }, cwd)),

    preview && h(FilePreview, { ui, vol, at, entry: preview, onClose: () => setPreview(null) }),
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
  const [mountPath, setMountPath] = useState(() => taken.some(t => normalizeVolPath(t) === VOL_SUGGESTED_MOUNT) ? '' : VOL_SUGGESTED_MOUNT);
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
            placeholder: VOL_SUGGESTED_MOUNT, spellCheck: false, autoComplete: 'off', autoFocus: true, className: fieldCls + ' font-mono',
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
