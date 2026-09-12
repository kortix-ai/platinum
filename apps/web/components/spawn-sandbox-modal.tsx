'use client';

// Shared spawn-sandbox modal — used by both the user dashboard and the admin
// panel so org users and operators see the same form. 1:1 port of
// apps/web/shared/spawn-sandbox-modal.js (ESM CDN → npm).
//
// Implementation: vanilla React.createElement (no JSX) so the diff against the
// original is line-for-line readable. Convert to JSX during the redesign pass.

import { PlatinumSelect } from '@/components/platinum-select';
import React, { useState, useEffect } from 'react';
import { PaneTabs } from '@/components/pane-tabs';
import { useIsMobile } from '@/lib/use-is-mobile';
const h = React.createElement as any;

type ApiPost = (path: string, body: unknown) => Promise<any>;

interface Template {
  id: string;
  name: string;
  state: string;
  orgId?: string;
  region?: string;
  defaultCpu?: number;
  default_cpu?: number;
  defaultRamMb?: number;
  default_ram_mb?: number;
  defaultDiskGb?: number;
  default_disk_gb?: number;
}

interface Region {
  region: string;
  label?: string;
  gpuAvailable?: boolean;
}

interface Volume {
  id: string;
  name?: string;
  type?: 'local' | 'shared';
  state?: string;
  hostId?: string;
  host_id?: string;
  sizeGb?: number;
  size_gb?: number;
  mountPath?: string;
  mount_path?: string;
}

function defaultSharedMount(v: Volume): string {
  const raw = (v.name || v.id).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return '/mnt/' + (raw || v.id);
}

// One org secret, as GET /v1/secrets returns it. `allow` is the exact hostnames
// the proxy may spend it on and `headers` the header names it may be written
// into — the egress line below is computed from those, so attaching a credential
// costs no extra request to say what it implies.
interface Secret {
  id: string;
  name: string;
  allow?: string[];
  headers?: string[];
}

// One attach, as it goes on the wire: the secret's name when nothing was
// overridden, otherwise the object form carrying only what differs.
type SecretEntry = string | { secret: string; alias?: string; header?: string };

export interface RuntimeOption { key: string; label?: string; status?: string; description?: string }

export interface SpawnSandboxModalProps {
  /** GET /v1/runtimes. Optional: a caller that does not pass it gets a microVM, which is the default anyway. */
  runtimes?: RuntimeOption[];
  open: boolean;
  onClose: () => void;
  onCreated?: (sandbox: any) => void;
  apiPost: ApiPost;
  templates?: Template[];
  regions?: Region[];
  volumes?: Volume[];
  /** Shared Volume capability, supplied by /v1/auth/me. */
  sharedVolumesEnabled?: boolean;
  secrets?: Secret[];
  gpuEnabled?: boolean;
  templatesLoaded?: boolean;  // false while the caller's /v1/templates fetch is in flight
}

// Right-side drawer (standardised with the dashboard's <Drawer>) — the create
// surface across the app is a slide-in panel, not a centered modal. Uses the
// global .drawer-* classes; slides in on mount, out on close (Esc/backdrop/×).
function Modal({ title, subtitle, onClose, children, footer, wide, panel }: any) {
  // Only the EXIT is state-driven — a mounted panel is already open and animates
  // itself in (see .drawer-panel in globals.css for why that matters).
  const [closing, setClosing] = useState(false);
  const closed = React.useRef(false);
  const close = () => {
    if (closed.current) return;
    closed.current = true;
    setClosing(true);
    setTimeout(() => onClose?.(), 480);   // matches the .drawer-* transition
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.removeEventListener('keydown', onKey); document.body.style.overflow = prev; };
  }, []);
  return h(React.Fragment, null,
    h('div', { className: `drawer-backdrop ${closing ? 'drawer-out' : ''}`, onClick: close }),
    h('div', {
      className: `drawer-panel ${closing ? 'drawer-out' : ''}`,
      style: { maxWidth: panel ? 'min(1000px, 94vw)' : wide ? '560px' : '440px' },
      role: 'dialog', 'aria-modal': 'true',
    },
      h('div', { className: 'drawer-head' },
        h('div', null,
          h('div', { className: 'text-zinc-100 text-[16px] font-medium' }, title),
          subtitle && h('div', { className: 'text-zinc-500 text-[12px] mt-0.5' }, subtitle),
        ),
        h('button', { onClick: close, className: 'drawer-x', 'aria-label': 'close' }, '×'),
      ),
      // `panel` = flush two-pane body (no padding) so the config column + the
      // env/metadata pane fill the width; otherwise the normal padded body.
      h('div', { className: panel ? 'drawer-body-flush' : 'drawer-body' }, children),
      footer && h('div', { className: 'drawer-foot' }, footer),
    ),
  );
}

// One standard control across the whole panel so every field lines up: same
// height (h-9 = 36px) and text size for name, template, resources, region,
// lifecycle and env inputs. `inputCls` is the height-less base so multi-line
// textareas can reuse it with their own rows; `fieldCls` is the single-line
// input/select; `numericCls` right-aligns numbers; `areaCls` is for textareas.
const inputCls   = 'w-full bg-black border border-zinc-800 hover:border-zinc-700 focus:border-zinc-300 px-3 text-[13px] outline-none focus:ring-1 focus:ring-zinc-200/30';
const fieldCls   = inputCls + ' h-9';
const numericCls = fieldCls + ' text-right font-mono';
const areaCls    = inputCls + ' py-2 font-mono';
const labelCls   = 'text-[11px] uppercase tracking-wider text-zinc-500';
const hintCls    = 'text-[10px] text-zinc-600 leading-snug';
// The warning tone of the same hint. A SEPARATE class rather than
// `hintCls + ' text-amber-…'`: both are `color` utilities, so which one wins is
// decided by their order in the compiled stylesheet, not in the string — and
// zinc-600 wins, which is how the amber hints here rendered as plain grey.
const hintWarnCls = 'text-[10px] text-amber-400 leading-snug';
// Lifecycle sub-labels: terse + single-line (md+ whitespace-nowrap) so all three
// columns keep a one-line header and their inputs share a baseline. The full
// "after N idle/stopped/archived" semantics live in the flow line below.
// Below md the three columns are ~110px wide and nowrap made the labels run
// into each other ("AUTO-ARCHIVE · DAYSAUTO-DELETE · DAYS") — there they wrap.
const subLabelCls = 'text-[10px] uppercase tracking-wider text-zinc-600 md:whitespace-nowrap';

export function SpawnSandboxModal({
  runtimes = [],
  open,
  onClose,
  onCreated,
  apiPost,
  templates = [],
  regions = [],
  volumes = [],
  sharedVolumesEnabled = false,
  secrets = [],
  gpuEnabled = false,
  templatesLoaded = true,
}: SpawnSandboxModalProps) {
  const ready = (templates || []).filter(t => t.state === 'ready');
  const initialTpl = (
    ready.find(t => t.name === 'kortix-computer') ??
    ready.find(t => t.name === 'pt-base') ??
    ready[0]
  )?.name ?? '';

  const [name, setName] = useState('');
  const [tpl,  setTpl]  = useState<string>(initialTpl);
  const [runtime, setRuntime] = useState<string>('microvm');
  // A cell's Worker: its folder under the org prefix (workers/<name>). Only meaningful for runtime 'cell'.
  const [worker, setWorker] = useState<string>('');
  const [cpu,  setCpu]  = useState<number | string>(1);
  const [ram,  setRam]  = useState<number | string>(256);
  const [disk, setDisk] = useState<number | string>(2);
  const [gpus, setGpus] = useState<number | string>(0);
  // Local volumes retain the legacy `volume_ids` shorthand. Shared volumes
  // carry an explicit attachment, because their mount path, subpath and mode
  // belong to the attachment rather than to the volume.
  const [volIds, setVolIds] = useState<string[]>([]);
  const [sharedAttachments, setSharedAttachments] = useState<{
    volumeId: string; mountPath: string; subpath: string; mode: 'rw' | 'ro';
  }[]>([]);
  // Attached org secrets. Both overrides start empty and stay empty for the
  // common attach — the placeholder shows the default instead of pre-filling it,
  // so an untouched row is provably untouched and never lands on the wire.
  const [secretSel, setSecretSel] = useState<{ id: string; alias: string; header: string }[]>([]);
  // Network reachability and credential routing are independent choices. Full
  // internet access is the ordinary sandbox default; selecting a secret never
  // changes it behind the user's back. Restricted mode is an explicit hardening
  // choice and the secret destinations become its managed exceptions.
  const [openEgress, setOpenEgress] = useState(true);
  const [envRaw,      setEnvRaw]      = useState('');
  const [metadataRaw, setMetadataRaw] = useState('');
  const [rightTab, setRightTab] = useState<'env' | 'metadata'>('env');   // right-pane tab
  // Below md the two panes become one tabbed column, so the right pane's
  // contents (env vars, metadata) stay reachable instead of vanishing.
  const mobile = useIsMobile();
  const [mtab, setMtab] = useState<'config' | 'env' | 'metadata'>('config');
  // Env vars edit as a key/value table by default (raw JSON stays one click away
  // for paste-in). envPairs is the source of truth in table mode; envRaw in raw
  // mode. We sync one into the other only on toggle so neither view loses input.
  const [envPairs, setEnvPairs] = useState<{ key: string; value: string }[]>([{ key: '', value: '' }]);
  const [envMode,  setEnvMode]  = useState<'table' | 'raw'>('table');

  // Lifecycle — three independent thresholds that fully describe how the box
  // moves through its stages (no separate "type" axis; that was just a preset).
  // 0 = never make that transition (stays until you act). Stages + billing tiers:
  //   running  → compute + disk        (auto_stop_minutes after idle)
  //   stopped  → disk only             (auto_archive_days after stop)
  //   archived → S3 storage bytes only (auto_delete_days after archive)
  // Bounds match what the server enforces: auto-stop ≤ 43200 min, auto-archive is
  // hard-capped at the 30d platform ceiling, auto-delete ≤ 365 d.
  const [autoStopMin,    setAutoStopMin]    = useState(0);
  const [autoArchiveDay, setAutoArchiveDay] = useState(7);
  const [autoDeleteDay,  setAutoDeleteDay]  = useState(0);

  const [busy, setBusy] = useState(false);
  const [err,  setErr]  = useState('');

  // Snap CPU/RAM/disk to chosen template defaults whenever it changes.
  useEffect(() => {
    const t = ready.find(x => x.name === tpl);
    if (!t) return;
    setCpu (t.defaultCpu     ?? t.default_cpu      ?? 1);
    setRam (t.defaultRamMb   ?? t.default_ram_mb   ?? 256);
    setDisk(t.defaultDiskGb  ?? t.default_disk_gb  ?? 2);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tpl, ready.length]);

  // This modal stays mounted while the caller's `templates` fetch is still in
  // flight, so `tpl` can initialize to '' (no ready templates yet) and then
  // stay '' forever — the original native select showed the first option (looked
  // picked) while state is empty, which keeps the submit button disabled
  // (disabled: busy || !tpl) so the click silently no-ops. Re-sync to a valid
  // default once templates load, without clobbering an explicit user pick.
  useEffect(() => {
    if (ready.length && !ready.some(t => t.name === tpl)) setTpl(initialTpl);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready.length]);

  // Reset transient state on CLOSE, not open. Clearing on open runs after the
  // first paint, so a stale err (from a prior failed spawn) would flash for one
  // frame when reopening. Clearing on close means the next open paints clean.
  // Secrets reset with it: a credential left checked from a previous open would
  // be attached to the next sandbox without anyone asking for it.
  useEffect(() => {
    if (!open) {
      setErr(''); setName(''); setSecretSel([]); setOpenEgress(true);
      setVolIds([]); setSharedAttachments([]);
    }
  }, [open]);

  if (!open) return null;

  const localVolumes = volumes.filter(v => (v.type ?? 'local') === 'local');
  const sharedVolumes = sharedVolumesEnabled
    ? volumes.filter(v => v.type === 'shared')
    : [];
  const pinnedVolHost = volIds.length === 0
    ? null
    : (localVolumes.find(v => v.id === volIds[0])?.hostId ?? localVolumes.find(v => v.id === volIds[0])?.host_id ?? null);
  const toggleVol = (id: string) =>
    setVolIds(curr => curr.includes(id) ? curr.filter(x => x !== id) : [...curr, id]);
  const toggleSharedVolume = (v: Volume) => setSharedAttachments(curr => {
    const existing = curr.find(a => a.volumeId === v.id);
    return existing
      ? curr.filter(a => a.volumeId !== v.id)
      : [...curr, { volumeId: v.id, mountPath: defaultSharedMount(v), subpath: '', mode: 'rw' }];
  });
  const updateSharedAttachment = (volumeId: string, patch: Partial<{ mountPath: string; subpath: string; mode: 'rw' | 'ro' }>) =>
    setSharedAttachments(curr => curr.map(a => a.volumeId === volumeId ? { ...a, ...patch } : a));
  const allMountPaths = [
    ...volIds.map(id => localVolumes.find(v => v.id === id)?.mountPath ?? localVolumes.find(v => v.id === id)?.mount_path ?? '/mnt/data'),
    ...sharedAttachments.map(a => a.mountPath.trim()),
  ];
  const duplicateMountPath = allMountPaths.some((path, i) => !!path && allMountPaths.indexOf(path) !== i);

  // ── Secrets ────────────────────────────────────────────────────────────
  // The API caps one sandbox at 16 bindings and refuses the 17th outright, so
  // the checkbox stops rather than the create.
  const MAX_SECRETS = 16;
  const secretById = (id: string) => secrets.find(s => s.id === id);
  const toggleSecret = (id: string) =>
    setSecretSel(curr => curr.some(x => x.id === id)
      ? curr.filter(x => x.id !== id)
      : curr.length >= MAX_SECRETS ? curr : [...curr, { id, alias: '', header: '' }]);
  const updateSecret = (id: string, field: 'alias' | 'header', val: string) =>
    setSecretSel(curr => curr.map(x => x.id === id ? { ...x, [field]: val } : x));

  // The hosts the attached credentials imply. Derived from rows the client
  // already holds, so the egress line below costs no request.
  const secretHosts = [...new Set(
    secretSel.flatMap(sel => (secretById(sel.id)?.allow ?? []).map(hst => hst.toLowerCase())),
  )];

  // One attach on the wire. The default alias is the secret's own name and the
  // default header is the first one it names, so a row that overrode neither is
  // just the secret: the common request stays {"secrets":["search-api"]} rather
  // than an object restating what the server already knows.
  const toEntry = (sel: { id: string; alias: string; header: string }): SecretEntry => {
    const s = secretById(sel.id);
    const name = s?.name ?? sel.id;
    const alias = sel.alias.trim();
    const header = sel.header.trim();
    const over: { alias?: string; header?: string } = {};
    if (alias && alias !== name) over.alias = alias;
    if (header && header !== (s?.headers?.[0] ?? '')) over.header = header;
    return Object.keys(over).length ? { secret: name, ...over } : name;
  };

  // Env-var table helpers. pairsToObj drops rows with a blank key (empty rows are
  // for typing, not payload); later keys win on collision.
  const addPair    = () => setEnvPairs(ps => [...ps, { key: '', value: '' }]);
  const removePair = (i: number) => setEnvPairs(ps => ps.length > 1 ? ps.filter((_, idx) => idx !== i) : [{ key: '', value: '' }]);
  const updatePair = (i: number, field: 'key' | 'value', val: string) =>
    setEnvPairs(ps => ps.map((p, idx) => idx === i ? { ...p, [field]: val } : p));
  const pairsToObj = (ps: { key: string; value: string }[]) =>
    Object.fromEntries(ps.filter(p => p.key.trim()).map(p => [p.key.trim(), p.value]));
  const switchEnvMode = () => {
    if (envMode === 'table') {
      const obj = pairsToObj(envPairs);
      setEnvRaw(Object.keys(obj).length ? JSON.stringify(obj, null, 2) : '');
      setEnvMode('raw');
    } else {
      try {
        const obj = envRaw.trim() ? JSON.parse(envRaw) : {};
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          const pairs = Object.entries(obj).map(([k, v]) => ({ key: k, value: typeof v === 'string' ? v : JSON.stringify(v) }));
          setEnvPairs(pairs.length ? pairs : [{ key: '', value: '' }]);
        }
      } catch { /* raw was invalid JSON — keep the table rows we had */ }
      setEnvMode('table');
    }
  };

  const submit = async () => {
    setErr('');
    let env: any, metadata: any;
    if (envMode === 'table') {
      const obj = pairsToObj(envPairs);
      env = Object.keys(obj).length ? obj : undefined;
    } else {
      try { env = envRaw.trim() ? JSON.parse(envRaw) : undefined; }
      catch { setErr('env: invalid JSON (use {"KEY":"value"})'); return; }
    }
    try { metadata = metadataRaw.trim() ? JSON.parse(metadataRaw) : undefined; }
    catch { setErr('metadata: invalid JSON'); return; }

    setBusy(true);
    try {
      const body = {
        template: tpl,
        // Omitted for the default so a request from this modal is byte-identical
        // to one from before runtimes existed; the API defaults to microvm.
        ...(runtime && runtime !== 'microvm' ? { runtime } : {}),
        ...(runtime === 'cell' && worker.trim() ? { worker: worker.trim() } : {}),
        // Optional display name — omit when blank so the API leaves it unset
        // (the id is shown instead). Trimmed; the API re-validates + dedupes.
        ...(name.trim() ? { name: name.trim() } : {}),
        cpu:    Number(cpu),
        ram_mb: Number(ram),
        disk_gb: Number(disk),
        auto_stop_minutes: Number(autoStopMin)    || 0,
        auto_archive_days: Number(autoArchiveDay) || 0,
        auto_delete_days:  Number(autoDeleteDay)  || 0,
        ...(volIds.length ? { volume_ids: volIds }    : {}),
        ...(sharedAttachments.length ? {
          volumes: sharedAttachments.map(a => ({
            volume_id: a.volumeId,
            mount_path: a.mountPath.trim(),
            subpath: a.subpath.trim(),
            mode: a.mode,
          })),
        } : {}),
        ...(secretSel.length ? { secrets: secretSel.map(toEntry) } : {}),
        // A secret must never choose the sandbox's network posture implicitly.
        // With no secrets, omit the ordinary open default unless the user chose
        // Restricted. With secrets, send the explicit choice so the request is
        // unambiguous and the server can compose the credential routes onto it.
        ...((secretSel.length || !openEgress) ? { allow_internet_access: openEgress } : {}),
        ...(gpuEnabled && Number(gpus) > 0 ? { gpus: Number(gpus) } : {}),
        ...(env      ? { env } : {}),
        ...(metadata ? { metadata } : {}),
      };
      const r = await apiPost('/v1/sandboxes', body);
      onCreated?.(r);
      onClose?.();
    } catch (e: any) {
      setErr(e?.message ? String(e.message) : String(e));
    } finally {
      setBusy(false);
    }
  };

  // One labelled numeric lifecycle field (label above, number input below) — same
  // shape as the CPU/RAM/Disk controls. `unit` is shown in the sub-label; `max`
  // is the server-enforced ceiling.
  const lifeField = (label: string, value: number, setValue: (n: number) => void, max: number) =>
    // justify-end bottom-aligns the input inside its equal-height grid row, so a
    // label that wraps to two lines (phone widths) can't shove its input down
    // out of line with its neighbours.
    h('label', { className: 'flex flex-col gap-1 justify-end' },
      h('span', { className: subLabelCls }, label),
      h('input', {
        type: 'number', min: 0, max, value,
        onChange: (e: any) => setValue(Math.max(0, Math.min(max, parseInt(e.target.value) || 0))),
        className: numericCls,
      }),
    );

  return h(Modal, {
    title: 'New sandbox',
    subtitle: 'Typically ready in about a second.',
    onClose: () => !busy && onClose?.(),
    panel: true,
    footer: h(React.Fragment, null,
      h('button', {
        type: 'button',
        onClick: onClose,
        disabled: busy,
        className: 'h-9 px-3 text-[12px] text-zinc-400 hover:text-zinc-200 disabled:opacity-50',
      }, 'Cancel'),
      // Primary = white-on-dark (the house primary), not purple. Purple stays a
      // rare accent, never the main action.
      h('button', {
        type: 'button',
        onClick: submit,
        disabled: busy || !tpl || duplicateMountPath,
        className: 'h-9 px-4 text-[12px] bg-zinc-100 text-zinc-950 font-medium hover:bg-white disabled:opacity-50 disabled:cursor-not-allowed',
      }, busy ? 'creating…' : 'Create sandbox'),
    ),
  },
    // Mobile: one strip over one column — Configure · Env variables · Metadata.
    mobile && h(PaneTabs, {
      tabs: [{ id: 'config', label: 'Configure' }, { id: 'env', label: 'Env variables' }, { id: 'metadata', label: 'Metadata' }],
      active: mtab,
      onSelect: (id: any) => { setMtab(id); if (id !== 'config') setRightTab(id); },
    }),

    // LEFT pane — the core config (Name · Template · Lifecycle · Resources ·
    // Region · Volumes). Scrolls independently; on mobile it's the Configure tab.
    (!mobile || mtab === 'config') && h('div', { className: (mobile ? 'flex-1 min-h-0' : 'w-full md:w-[400px] md:shrink-0 md:border-r border-zinc-900') + ' overflow-y-auto p-5 flex flex-col gap-4' },

      // Error banner — pinned at the top so a spawn failure (e.g. the usage-limit
      // 402) is visible immediately, not hidden below the fold past the form.
      err && h('div', {
        className: 'border border-red-900/60 bg-red-950/20 text-red-300 text-[11px] px-3 py-2',
      }, err),

      // ── 0. Name (optional) ───────────────────────────────────────────────
      h('label', { className: 'flex flex-col gap-1' },
        h('span', { className: labelCls }, 'Name'),
        h('input', {
          type: 'text',
          value: name,
          onChange: (e: any) => setName(e.target.value),
          placeholder: 'my-sandbox',
          maxLength: 63,
          autoComplete: 'off', spellCheck: false,
          className: fieldCls,
          onKeyDown: (e: any) => { if (e.key === 'Enter' && tpl && !busy) submit(); },
        }),
        h('span', { className: hintCls },
          'Optional — must be unique among your active sandboxes.'),
      ),

      // ── 1. Template ──────────────────────────────────────────────────────
      h('label', { className: 'flex flex-col gap-1' },
        h('span', { className: labelCls }, 'Template'),
        h(PlatinumSelect, {
          value: tpl,
          onChange: (e: any) => setTpl(e.target.value),
          disabled: ready.length === 0,
          className: fieldCls,
        },
          ready.length === 0
            ? h('option', { value: '' }, templatesLoaded ? 'no templates in this organization' : 'loading templates…')
            // Name only — the region lives in its own field below, so repeating
            // it here just pushed these long ppwarm-<uuid> names past the edge.
            : ready.map(t => h('option', { key: t.id, value: t.name }, t.name)),
        ),
        (templatesLoaded && ready.length === 0) && h('span', { className: hintWarnCls },
          'None available here — build one in the Templates tab, or switch organization.'),
      ),

      // ── 1b. Runtime — only when there is a choice to make ─────────────────
      // Every runtime the registry lists is offered, including ones marked
      // planned: the API answers 501 with the reason, and that answer is more
      // useful than a picker that hides what exists. The description rides in
      // the title so the reason is one hover away.
      (runtimes && runtimes.length > 1) ? h('label', { className: 'flex flex-col gap-1' },
        h('span', { className: labelCls }, 'Runtime'),
        h(PlatinumSelect, {
          value: runtime,
          onChange: (e: any) => setRuntime(e.target.value),
          className: fieldCls,
          title: runtimes.find(r => r.key === runtime)?.description ?? '',
        },
          runtimes.map(r => h('option', { key: r.key, value: r.key, title: r.description || '' },
            (r.label || r.key) + (r.status && r.status !== 'available' ? ` (${r.status})` : ''))),
        ),
      ) : null,
      // ── 1c. Worker — only for a cell: the folder it boots from ───────────
      runtime === 'cell' ? h('label', { className: 'flex flex-col gap-1' },
        h('span', { className: labelCls }, 'Worker'),
        h('input', {
          value: worker, onChange: (e: any) => setWorker(e.target.value),
          placeholder: 'pi-agent — one plain segment, [a-z0-9-]', spellCheck: false,
          className: fieldCls,
          title: 'The Worker this cell serves: its own deploy/, cells/ and fleet/ under workers/<name>. Empty = the org root (one Worker per org).',
        }),
      ) : null,

      // ── 2. Lifecycle — three numeric thresholds (minutes / days / days), same
      //     control shape as Resources. 0 = never.
      h('div', { className: 'flex flex-col gap-2' },
        h('span', { className: labelCls }, 'Lifecycle'),
        h('div', { className: 'grid grid-cols-3 gap-2' },
          lifeField('Auto-stop · min',    autoStopMin,    setAutoStopMin,    43200),
          lifeField('Auto-archive · days', autoArchiveDay, setAutoArchiveDay, 30),
          lifeField('Auto-delete · days',  autoDeleteDay,  setAutoDeleteDay,  365),
        ),
        h('span', { className: hintCls }, '0 = never'),
      ),

      // ── 3. Resources ─────────────────────────────────────────────────────
      h('div', { className: 'grid gap-2 grid-cols-' + (gpuEnabled ? '4' : '3') },
        h('label', { className: 'flex flex-col gap-1' },
          h('span', { className: labelCls }, 'CPU · cores'),
          h('input', {
            type: 'number', min: 1, max: 64, value: cpu,
            onChange: (e: any) => setCpu(e.target.value),
            className: numericCls,
          }),
        ),
        h('label', { className: 'flex flex-col gap-1' },
          h('span', { className: labelCls }, 'RAM · MiB'),
          h('input', {
            type: 'number', min: 64, max: 32768, step: 256, value: ram,
            onChange: (e: any) => setRam(e.target.value),
            className: numericCls,
          }),
        ),
        h('label', { className: 'flex flex-col gap-1' },
          h('span', { className: labelCls }, 'Disk · GiB'),
          h('input', {
            type: 'number', min: 1, max: 100, value: disk,
            onChange: (e: any) => setDisk(e.target.value),
            className: numericCls,
          }),
        ),
        gpuEnabled && h('label', { className: 'flex flex-col gap-1' },
          h('span', { className: labelCls }, 'GPUs'),
          h('input', {
            type: 'number', min: 0, max: 8, value: gpus,
            onChange: (e: any) => setGpus(e.target.value),
            className: numericCls,
          }),
        ),
      ),

      // ── 4. Network access ──────────────────────────────────────────────
      // This is deliberately separate from Secrets below. A credential route
      // controls where Platinum may authenticate; this control decides where
      // the sandbox may connect at all.
      h('div', { className: 'flex flex-col gap-1.5' },
        h('span', { className: labelCls }, 'Network access'),
        h('div', {
          role: 'group',
          'aria-label': 'Outbound network access',
          className: 'grid grid-cols-2 border border-zinc-800 p-1 gap-1 bg-black/20',
        },
          h('button', {
            type: 'button',
            'aria-pressed': openEgress,
            onClick: () => setOpenEgress(true),
            className: 'h-9 px-3 text-left text-[12px] border transition-colors ' +
              (openEgress
                ? 'border-zinc-600 bg-zinc-900 text-zinc-100'
                : 'border-transparent text-zinc-500 hover:text-zinc-300'),
          }, 'Full internet'),
          h('button', {
            type: 'button',
            'aria-pressed': !openEgress,
            onClick: () => setOpenEgress(false),
            className: 'h-9 px-3 text-left text-[12px] border transition-colors ' +
              (!openEgress
                ? 'border-amber-900/70 bg-amber-950/20 text-amber-200'
                : 'border-transparent text-zinc-500 hover:text-zinc-300'),
          }, 'Restricted'),
        ),
        h('span', { className: openEgress ? hintCls : hintWarnCls },
          openEgress
            ? 'Open outbound access.'
            : secretSel.length
              ? 'Only attached-secret destinations are reachable. Add other routes later from Network.'
              : 'No outbound traffic until you add a route from Network.'),
        // The one thing the modes differ on for a credential, in the neutral
        // hint style the other options use. Short on purpose: this sits under a
        // control the user is mid-decision on, and the line it replaced spent
        // two sentences restating "exact routes" from the line above it before
        // warning that untrusted code can forward what it reads — an accusation
        // about the user's own code, attached to no action they can take.
        openEgress && secretSel.length > 0 && h('span', { className: hintCls },
          'Credentials stay on their routes. Their data doesn’t.'),
      ),

      // Region is intentionally omitted — the template is already bound to a
      // region, and the scheduler places the sandbox there; a second picker just
      // duplicated it. (Volume host-pinning still constrains placement below.)

      // ── 5. Local Volumes ─────────────────────────────────────────────────
      localVolumes.length > 0 && h('div', { className: 'flex flex-col gap-1' },
        h('div', { className: 'flex items-center justify-between' },
          h('span', { className: labelCls },
            `Local Volumes (${volIds.length} of ${localVolumes.length} selected)`),
          pinnedVolHost && h('span', { className: 'text-[10px] text-amber-400' },
            `host pinned: ${pinnedVolHost.slice(0, 22)}`),
        ),
        h('div', { className: 'border border-zinc-800 max-h-40 overflow-auto divide-y divide-zinc-900' },
          localVolumes.map(v => {
            const hostId = v.hostId ?? v.host_id;
            const disabled = pinnedVolHost && hostId !== pinnedVolHost;
            const checked  = volIds.includes(v.id);
            return h('label', {
              key: v.id,
              className: 'flex items-center gap-2 px-3 py-1.5 text-[12px] ' +
                (disabled ? 'opacity-40 cursor-not-allowed' : 'cursor-pointer hover:bg-zinc-900/40'),
              title: disabled ? 'volume on a different host than your other selection' : '',
            },
              h('input', {
                type: 'checkbox', checked, disabled,
                onChange: () => !disabled && toggleVol(v.id),
                className: 'accent-zinc-300',
              }),
              h('span', { className: 'text-zinc-200 flex-1 truncate' }, v.name || v.id),
              h('span', { className: 'text-zinc-500' }, `${v.sizeGb ?? v.size_gb} GiB`),
              h('span', { className: 'text-zinc-600' }, v.mountPath ?? v.mount_path ?? '/mnt/data'),
            );
          }),
        ),
      ),

      // Shared volumes are absent until the server-side gates grant access.
      // They are portable and multi-attachable, so do not apply the legacy
      // local-host pinning rule here.
      sharedVolumes.length > 0 && h('div', { className: 'flex flex-col gap-1.5' },
        h('span', { className: labelCls }, `Shared Volumes (${sharedAttachments.length} selected)`),
        h('div', { className: 'border border-sky-900/60 bg-sky-950/15 px-3 py-2 text-[10px] text-sky-200 leading-snug' },
          'Portable, multi-sandbox storage. Concurrent writes to the same path are last-writer-wins. Not for databases.'),
        h('div', { className: 'border border-zinc-800 max-h-64 overflow-auto divide-y divide-zinc-900' },
          sharedVolumes.map(v => {
            const attachment = sharedAttachments.find(a => a.volumeId === v.id);
            return h('div', { key: v.id },
              h('label', { className: 'flex items-center gap-2 px-3 py-1.5 text-[12px] cursor-pointer hover:bg-zinc-900/40' },
                h('input', { type: 'checkbox', checked: !!attachment, onChange: () => toggleSharedVolume(v), className: 'accent-zinc-300' }),
                h('span', { className: 'text-zinc-200 flex-1 truncate' }, v.name || v.id),
                h('span', { className: 'text-zinc-500' }, `${v.sizeGb ?? v.size_gb} GiB`),
                h('span', { className: 'badge border-sky-800 text-sky-300' }, 'shared'),
              ),
              attachment && h('div', { className: 'grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_72px] gap-1.5 px-3 pb-3 pt-1' },
                h('input', { value: attachment.mountPath, onChange: (e: any) => updateSharedAttachment(v.id, { mountPath: e.target.value }), placeholder: '/mnt/project', className: fieldCls + ' font-mono', 'aria-label': `mount path for ${v.name || v.id}` }),
                h('input', { value: attachment.subpath, onChange: (e: any) => updateSharedAttachment(v.id, { subpath: e.target.value }), placeholder: 'subpath (optional)', className: fieldCls + ' font-mono', 'aria-label': `subpath for ${v.name || v.id}` }),
                h(PlatinumSelect, { value: attachment.mode, onChange: (e: any) => updateSharedAttachment(v.id, { mode: e.target.value as 'rw' | 'ro' }), className: fieldCls, 'aria-label': `mode for ${v.name || v.id}` },
                  h('option', { value: 'rw' }, 'Read/write'), h('option', { value: 'ro' }, 'Read-only')),
              ),
            );
          }),
        ),
      ),
      duplicateMountPath && h('div', { className: 'border border-red-900/60 bg-red-950/20 px-3 py-2 text-[11px] text-red-300' },
        'Each mounted volume needs a distinct mount path.'),

      // ── 6. Secrets (only when the org has any) ──────────────────────────
      // An org credential the sandbox SPENDS but never HOLDS: the host's egress
      // proxy writes it into the request header on the way out. Nothing about it
      // reaches the guest, which is why a row offers a header and not a value.
      secrets.length > 0 && h('div', { className: 'flex flex-col gap-1' },
        h('span', { className: labelCls },
          `Secrets (${secretSel.length} of ${secrets.length} selected)`),
        h('div', { className: 'border border-zinc-800 max-h-52 overflow-auto divide-y divide-zinc-900' },
          secrets.map(s => {
            const sel = secretSel.find(x => x.id === s.id);
            const hdrs = s.headers ?? [];
            const capped = !sel && secretSel.length >= MAX_SECRETS;
            return h('div', { key: s.id },
              h('label', {
                className: 'flex items-center gap-2 px-3 py-1.5 text-[12px] ' +
                  (capped ? 'opacity-40 cursor-not-allowed' : 'cursor-pointer hover:bg-zinc-900/40'),
                title: capped ? `${MAX_SECRETS} is the per-sandbox maximum` : '',
              },
                h('input', {
                  type: 'checkbox', checked: !!sel, disabled: capped,
                  onChange: () => !capped && toggleSecret(s.id),
                  className: 'accent-zinc-300',
                }),
                h('span', { className: 'font-mono text-zinc-200 flex-1 truncate' }, s.name),
                h('span', {
                  className: 'text-zinc-500 font-mono truncate max-w-[46%]',
                  title: (s.allow ?? []).join(', '),
                }, (s.allow ?? []).join(', ')),
              ),
              // Both overrides are optional. The alias placeholder IS the
              // default, so the common case needs no typing and still shows what
              // it will be called. The header select appears only when the secret
              // names more than one — with a single name there is no choice to
              // make and the control would be noise.
              sel && h('div', { className: 'px-3 pb-2 pt-0.5 flex items-center gap-2' },
                h('input', {
                  value: sel.alias,
                  onChange: (e: any) => updateSecret(s.id, 'alias', e.target.value),
                  placeholder: s.name, spellCheck: false, autoComplete: 'off',
                  'aria-label': `alias for ${s.name}`,
                  className: fieldCls + ' font-mono flex-1 h-8',
                }),
                hdrs.length > 1 && h(PlatinumSelect, {
                  value: sel.header || hdrs[0],
                  onChange: (e: any) => updateSecret(s.id, 'header', e.target.value),
                  'aria-label': `header for ${s.name}`,
                  className: fieldCls + ' font-mono flex-1 h-8',
                }, hdrs.map(hn => h('option', { key: hn, value: hn }, hn))),
              ),
            );
          }),
        ),

        // Credential routes are system-managed and intentionally shown apart
        // from network reachability. The exact hosts are the security boundary;
        // no credential is placed on ordinary traffic to any other destination.
        secretSel.length > 0 && h('div', {
          className: 'border border-zinc-800 bg-black/20 px-3 py-2.5 mt-1',
        },
          h('div', { className: 'text-[10px] uppercase tracking-wider text-zinc-500 mb-1.5' },
            'Managed credential routes'),
          h('div', { className: 'flex flex-wrap gap-1.5' },
            secretHosts.map(host => h('span', {
              key: host,
              className: 'border border-zinc-800 bg-zinc-950 px-2 py-0.5 text-[11px] font-mono text-zinc-300',
            }, host)),
          ),
          h('div', { className: 'text-[10px] text-zinc-600 mt-2 leading-relaxed' },
            openEgress
              ? 'Only these HTTPS requests receive a credential. Other destinations remain reachable without one.'
              : 'Only these destinations are reachable, and only their HTTPS requests receive a credential.'),
        ),
      ),

    ),

    // RIGHT pane — Env variables / Metadata as tabs. Below md it isn't a column:
    // it's the non-Configure tabs of the strip above (it used to be dropped
    // entirely, so a phone could never set an env var on a new sandbox).
    (!mobile || mtab !== 'config') && h('div', { className: (mobile ? 'flex ' : 'hidden md:flex ') + 'flex-1 min-w-0 min-h-0 flex-col' },
      !mobile && h(PaneTabs, {
        tabs: [{ id: 'env', label: 'Env variables' }, { id: 'metadata', label: 'Metadata' }],
        active: rightTab, onSelect: setRightTab,
      }),
      h('div', { className: 'flex-1 overflow-y-auto p-5' },
        rightTab === 'env'
          ? h('div', { className: 'flex flex-col gap-2' },
              h('div', { className: 'flex items-center justify-between' },
                h('span', { className: labelCls }, 'Env variables'),
                h('button', {
                  type: 'button', onClick: switchEnvMode,
                  className: 'text-[10px] text-zinc-600 hover:text-zinc-300',
                }, envMode === 'table' ? 'edit as JSON' : 'edit as table'),
              ),
              envMode === 'table'
                ? h('div', { className: 'flex flex-col gap-1.5' },
                    envPairs.map((p, i) => h('div', { key: i, className: 'flex items-center gap-1.5' },
                      h('input', {
                        value: p.key, onChange: (e: any) => updatePair(i, 'key', e.target.value),
                        placeholder: 'KEY', spellCheck: false, autoComplete: 'off', autoCapitalize: 'off',
                        className: fieldCls + ' font-mono flex-1',
                      }),
                      h('input', {
                        value: p.value, onChange: (e: any) => updatePair(i, 'value', e.target.value),
                        placeholder: 'value', spellCheck: false, autoComplete: 'off',
                        className: fieldCls + ' font-mono flex-1',
                      }),
                      h('button', {
                        type: 'button', onClick: () => removePair(i),
                        className: 'btn-ghost text-zinc-600 hover:text-zinc-300 px-1.5 text-[15px] leading-none shrink-0',
                        'aria-label': 'remove variable', title: 'remove',
                      }, '×'),
                    )),
                    h('button', {
                      type: 'button', onClick: addPair,
                      className: 'text-[11px] text-zinc-500 hover:text-zinc-300 self-start',
                    }, '+ add variable'),
                    h('span', { className: hintCls }, 'Injected into the sandbox environment at boot.'),
                  )
                : h('textarea', {
                    value: envRaw, onChange: (e: any) => setEnvRaw(e.target.value),
                    placeholder: '{"OPENAI_API_KEY": "sk-…"}',
                    rows: 14, className: areaCls,
                  }),
            )
          : h('div', { className: 'flex flex-col gap-1.5' },
              h('span', { className: labelCls }, 'Metadata · JSON'),
              h('textarea', {
                value: metadataRaw, onChange: (e: any) => setMetadataRaw(e.target.value),
                placeholder: '{"runId": "…"}',
                rows: 14, className: areaCls,
              }),
              h('span', { className: hintCls }, 'Arbitrary JSON stored on the sandbox — returned by the API and shown in its detail panel.'),
            ),
      ),
    ),
  );
}
