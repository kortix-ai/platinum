'use client';

// Shared spawn-sandbox modal — used by both the user dashboard and the admin
// panel so org users and operators see the same form. 1:1 port of
// apps/web/shared/spawn-sandbox-modal.js (ESM CDN → npm).
//
// Implementation: vanilla React.createElement (no JSX) so the diff against the
// original is line-for-line readable. Convert to JSX during the redesign pass.

import { PlatinumSelect } from '@/components/platinum-select';
import { InlineError } from '@/components/inline-error';
import { BusyLabel } from '@/components/busy-label';
import { AddIcon } from '@/components/add-icon';
import { NumberField, reportInvalidFields } from '@/components/ui/number-input';
import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/field';
import { X } from '@phosphor-icons/react';
import { envPairsFrom, mergeEnvPairs, parseDotenv } from '@/lib/dotenv';
import React, { useState, useEffect } from 'react';
import { PaneTabs } from '@/components/pane-tabs';
import { useIsMobile } from '@/lib/use-is-mobile';
import { ComputeSwitch, GpuPicker, HourTotal } from '@/components/gpu-picker';
import { cudaTemplates, GPU_IMAGE_MIN, gpuOffer, gpuPicked, gpuSizeMax, gpuSizeProblem, gpuSuggestion, hourUsd, isGpuImage, type GpuCapacity, type GpuPick, type GpuQuota, type Size } from '@/lib/gpu-offer';
import { buildMountMap, suggestMountPath, VOL_MAX_MOUNTS, type MountRow } from '@/lib/volumes';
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

// One volume, as GET /v1/volumes lists it. Mount path, read-only and subdir
// belong to the mount, not to the volume, so they live on the form row.
interface VolumeOption {
  id: string;
  name: string;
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

// One runtime, as GET /v1/runtimes lists it. `stage` labels an available one
// ('beta'); `capabilities` decide which fields this form offers for it.
export interface RuntimeOption {
  key: string;
  label?: string;
  status?: string;
  stage?: string;
  description?: string;
  capabilities?: { volumes?: boolean; gpu?: boolean; snapshot?: boolean };
}

export interface SpawnSandboxModalProps {
  /** GET /v1/runtimes. Optional: a caller that does not pass it gets a microVM, which is the default anyway. */
  runtimes?: RuntimeOption[];
  open: boolean;
  onClose: () => void;
  onCreated?: (sandbox: any) => void;
  apiPost: ApiPost;
  templates?: Template[];
  secrets?: Secret[];
  gpuEnabled?: boolean;
  /** GET /v1/gpu/capacity: undefined while it loads, null when it could not be read. */
  gpuCapacity?: GpuCapacity | null;
  /** The org's GPU limit and its per-sandbox caps (GET /v1/auth/orgs/quota): undefined while it loads, null when unknown. */
  gpuQuota?: GpuQuota | null;
  /** The deployment offers network.residential_proxy (GET /v1/auth/me features). */
  residentialProxyEnabled?: boolean;
  templatesLoaded?: boolean;  // false while the caller's /v1/templates fetch is in flight
  /** GET /v1/volumes. The Volumes block renders only when volumesEnabled (me.features.volumes). */
  volumes?: VolumeOption[];
  volumesEnabled?: boolean;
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

// "No template": the API boots its default image (defaultTemplate.ts), which
// every org can use. Always offered, and chosen when the org has no template.
const DEFAULT_TPL = '__platinum_default__';
const DEFAULT_SPEC = { cpu: 1, ramMb: 512, diskGb: 2 };   // defaultImageSpec() in apps/api
const CELL_RUNNER = /(^|__)pt-celld$/;

// Text fields and textareas are the components/ui Input/Textarea (36px). `fieldCls` is the matching look for the
// PlatinumSelect triggers, which take a className instead.
const inputCls   = 'w-full bg-black border border-zinc-800 hover:border-zinc-700 focus:border-zinc-300 px-3 text-[13px] outline-none focus:ring-1 focus:ring-zinc-200/30';
const fieldCls   = inputCls + ' h-9';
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
  secrets = [],
  gpuEnabled = false,
  gpuCapacity,
  gpuQuota,
  residentialProxyEnabled = false,
  templatesLoaded = true,
  volumes = [],
  volumesEnabled = false,
}: SpawnSandboxModalProps) {
  // The microVM template list. A cell's runner template (pt-celld; an org's
  // inline build is <org>__pt-celld) only runs cells, and on prod it was the
  // ONE shared template a new org saw — so it was preselected for every first
  // microVM. It never belongs here: a cell picks its runner by itself.
  const ready = (templates || []).filter(t => t.state === 'ready' && !CELL_RUNNER.test(t.name));
  // Nor is a GPU image preselected for a CPU sandbox: it is big, and holds nothing that one uses.
  const initialTpl = (
    ready.find(t => t.name === 'kortix-computer') ??
    ready.find(t => t.name === 'pt-base') ??
    ready.find(t => !isGpuImage(t.name))
  )?.name ?? DEFAULT_TPL;

  const [name, setName] = useState('');
  const [tpl,  setTpl]  = useState<string>(initialTpl);
  const [runtime, setRuntime] = useState<string>('microvm');
  // A cell's Worker: its folder under the org prefix (workers/<name>). Only meaningful for runtime 'cell'.
  const [worker, setWorker] = useState<string>('');
  const [cpu,  setCpu]  = useState<number | string>(1);
  const [ram,  setRam]  = useState<number | string>(256);
  const [disk, setDisk] = useState<number | string>(2);
  // GPU mode has a form of its own, so the CPU one above is as it was left: which model and how many were asked for
  // (gpuPicked says what of it can be had), the image, and the size that was chosen, field by field.
  const [gpuMode, setGpuMode] = useState(false);
  const [gpuPick, setGpuPick] = useState<GpuPick>({ type: null, count: 1 });
  const [gpuTpl,  setGpuTpl]  = useState<string>(DEFAULT_TPL);
  const [gpuEdit, setGpuEdit] = useState<Partial<Record<keyof Size, number | string>>>({});
  // Attached org secrets. Both overrides start empty and stay empty for the
  // common attach — the placeholder shows the default instead of pre-filling it,
  // so an untouched row is provably untouched and never lands on the wire.
  const [secretSel, setSecretSel] = useState<{ id: string; alias: string; header: string }[]>([]);
  // Network reachability and credential routing are independent choices. Full
  // internet access is the ordinary sandbox default; selecting a secret never
  // changes it behind the user's back. Restricted mode is an explicit hardening
  // choice and the secret destinations become its managed exceptions.
  const [openEgress, setOpenEgress] = useState(true);
  // Residential exit: web traffic (:80/:443) leaves through a residential IP.
  // `resiCountry` is an ISO alpha-2 code, '' = any country.
  const [residential, setResidential] = useState(false);
  const [resiCountry, setResiCountry] = useState('');
  // Volume mounts: one row per mount. The same volume may be mounted twice
  // (say a read-only root and a read/write subdir), so rows are keyed by index.
  const [mounts, setMounts] = useState<MountRow[]>([]);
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
  // What the last .env paste did ("2 added"), shown beside Add variable.
  const [envNote,  setEnvNote]  = useState('');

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
  // The create was refused for credit (402 insufficient_credits): the way on is
  // Billing, where credit is added and a pending signup trial is offered.
  const [noCredit, setNoCredit] = useState(false);

  // Only runtimes a sandbox can be created with. A planned one has no backend
  // yet (create answers 501), so offering it offers an error.
  const runtimeOptions = runtimes.filter(r => r.status !== 'planned');
  const rt = runtimeOptions.find(r => r.key === runtime);
  // A cell's runner is managed: the API picks its template and sizes it from
  // that template, so the form asks for neither.
  const managed = runtime === 'cell';
  // Fields follow the runtime's capabilities. An API that predates them keeps every field.
  const canVolumes = rt?.capabilities?.volumes  !== false;
  const canGpu     = rt?.capabilities?.gpu      !== false;
  const canArchive = rt?.capabilities?.snapshot !== false;   // archiving stores a snapshot
  const canPickGpu = gpuEnabled && canGpu && !managed;
  const onGpu      = canPickGpu && gpuMode;
  const gpuChoices = gpuOffer(gpuCapacity, gpuQuota);
  const gpu        = onGpu ? gpuPicked(gpuChoices, gpuPick) : null;
  const gpus       = gpu?.count ?? 0;
  const cuda       = cudaTemplates(ready);
  const bootTpl    = onGpu ? (cuda.some(t => t.name === gpuTpl) ? gpuTpl : DEFAULT_TPL) : tpl;
  const tplRegion  = ready.find(t => t.name === bootTpl)?.region;
  const specOf = (t: Template): Size => ({
    cpu:    t.defaultCpu    ?? t.default_cpu     ?? 1,
    ramMb:  t.defaultRamMb  ?? t.default_ram_mb  ?? 256,
    diskGb: t.defaultDiskGb ?? t.default_disk_gb ?? 2,
  });
  // GPU mode names no image unless one was picked: the API boots the one its release is pinned to, which only it knows.
  // Nor does it send a size nobody chose: the sandbox gets the image's own, so that is the one on screen.
  const gpuImage = onGpu ? cuda.find(t => t.name === bootTpl) : undefined;
  const gpuMin = gpuImage ? specOf(gpuImage) : GPU_IMAGE_MIN;
  const gpuMax = gpuSizeMax(gpuQuota?.perSandbox);
  const size: Record<keyof Size, number | string> = gpu ? { ...gpuMin, ...gpuEdit } : { cpu, ramMb: ram, diskGb: disk };
  const spec: Size = { cpu: Number(size.cpu), ramMb: Number(size.ramMb), diskGb: Number(size.diskGb) };
  const setSize = (key: keyof Size, v: number | string) =>
    onGpu ? setGpuEdit(e => ({ ...e, [key]: v })) : ({ cpu: setCpu, ramMb: setRam, diskGb: setDisk })[key](v);
  const sizeProblem = gpu ? gpuSizeProblem(spec, gpuMin, gpuMax) : '';
  const suggested = gpuSuggestion(gpus, gpuMin, gpuMax);
  const suggestion = gpu && !sizeProblem && (Object.keys(suggested) as (keyof Size)[]).some(k => spec[k] < suggested[k]) ? suggested : null;
  const sizeText = (s: Record<keyof Size, number | string>) => `${s.cpu} vCPU · ${+(Number(s.ramMb) / 1024).toFixed(1)} GiB RAM · ${s.diskGb} GiB disk`;
  // A size chosen for two GPUs says nothing about four.
  const pickGpu = (pick: GpuPick) => { if (pick.count !== gpus) setGpuEdit({}); setGpuPick(pick); };

  // Snap CPU/RAM/disk to chosen template defaults whenever it changes.
  useEffect(() => {
    const t = ready.find(x => x.name === tpl);
    if (!t && tpl !== DEFAULT_TPL) return;
    const own = t ? specOf(t) : DEFAULT_SPEC;
    setCpu(own.cpu); setRam(own.ramMb); setDisk(own.diskGb);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tpl, ready.length]);

  // This modal stays mounted while the caller's `templates` fetch is still in
  // flight, so `tpl` can initialize to '' (no ready templates yet) and then
  // stay '' forever — the original native select showed the first option (looked
  // picked) while state is empty, which keeps the submit button disabled
  // (disabled: busy || !tpl) so the click silently no-ops. Re-sync to a valid
  // default once templates load, without clobbering an explicit user pick.
  useEffect(() => {
    if (tpl !== DEFAULT_TPL && !ready.some(t => t.name === tpl)) setTpl(initialTpl);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready.length]);

  // Reset transient state on CLOSE, not open. Clearing on open runs after the
  // first paint, so a stale err (from a prior failed spawn) would flash for one
  // frame when reopening. Clearing on close means the next open paints clean.
  // Secrets reset with it: a credential left checked from a previous open would
  // be attached to the next sandbox without anyone asking for it. So does GPU
  // mode: the next sandbox never gets a GPU nobody asked for.
  useEffect(() => {
    if (!open) {
      setGpuMode(false); setGpuPick({ type: null, count: 1 }); setGpuTpl(DEFAULT_TPL); setGpuEdit({});
      setErr(''); setName(''); setSecretSel([]); setOpenEgress(true); setMounts([]);
    }
  }, [open]);

  if (!open) return null;

  // ── Volumes ────────────────────────────────────────────────────────────
  const mountPlan = buildMountMap(mounts);
  const addMount = () => setMounts(curr => {
    const taken = curr.map(m => m.mountPath);
    const used = new Set(curr.map(m => m.volume));
    const pick = volumes.find(v => !used.has(v.id)) ?? volumes[0];
    return pick ? [...curr, { volume: pick.id, mountPath: suggestMountPath(pick.name, taken), readOnly: false, subdir: '' }] : curr;
  });
  const updateMount = (i: number, patch: Partial<MountRow>) => setMounts(curr => curr.map((m, j) => j === i ? { ...m, ...patch } : m));
  // Picking another volume moves the mount path with it, unless the user typed
  // their own path (anything other than the suggestion for the old volume).
  const pickVolume = (i: number, id: string) => setMounts(curr => curr.map((m, j) => {
    if (j !== i) return m;
    const taken = curr.filter((_, k) => k !== i).map(x => x.mountPath);
    const name = (vid: string) => volumes.find(v => v.id === vid)?.name ?? '';
    const auto = m.mountPath === suggestMountPath(name(m.volume), taken);
    return { ...m, volume: id, ...(auto ? { mountPath: suggestMountPath(name(id), taken) } : {}) };
  }));
  const removeMount = (i: number) => setMounts(curr => curr.filter((_, j) => j !== i));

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
  // Pasting a .env block (KEY=value lines) into any row fills the table instead of one field (lib/dotenv.ts).
  // Into a key field, any KEY=value text is read; into a value field only a multi-line paste, so pasting a single
  // value that happens to contain "=" (a URL, a base64 token) still pastes as typed.
  // `clear`: the row typed as KEY=value becomes the pairs, so it is emptied first and the first pair takes its place.
  const spreadEnv = (i: number, pasted: { key: string; value: string }[], clear = false) => {
    const base = clear ? envPairs.map((p, j) => (j === i ? { ...p, key: '', value: '' } : p)) : envPairs;
    const { rows, added, updated } = mergeEnvPairs(base, i, pasted);
    setEnvPairs(rows);
    setEnvNote([added && `${added} added`, updated && `${updated} updated`].filter(Boolean).join(', '));
  };
  const pasteEnv =(i: number, field: 'key' | 'value') => (e: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = envPairsFrom(e.clipboardData.getData('text'), field);
    if (!pasted) return;
    e.preventDefault();
    spreadEnv(i, pasted);
  };
  // A key typed as KEY=value (or A=1 B=2) spreads the same way once Enter is pressed or the field is left.
  const settleEnvKey = (i: number) => { const pasted = envPairsFrom(envPairs[i]?.key || '', 'key'); if (pasted) spreadEnv(i, pasted, true); };
  const dupKeys = (() => {
    const seen = new Set<string>(), dup = new Set<string>();
    for (const p of envPairs) { const k = p.key.trim(); if (!k) continue; if (seen.has(k)) dup.add(k); seen.add(k); }
    return dup;
  })();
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
      } catch {
        // Not JSON: a pasted .env block is read as one; anything else keeps the table rows we had.
        const pairs = parseDotenv(envRaw);
        if (pairs) setEnvPairs([...pairs, { key: '', value: '' }]);
      }
      setEnvMode('table');
    }
  };

  const submit = async () => {
    if (onGpu && (!gpu || sizeProblem)) return;   // Enter in the name field comes here past the disabled button
    // Create is a button, not a form submit: refuse a field the browser would (a RAM value off its step, a CPU over
    // the max) the way a form would, instead of sending it.
    if (reportInvalidFields(document.querySelector('[role="dialog"]'))) return;
    setErr('');
    setNoCredit(false);
    let env: any, metadata: any;
    if (envMode === 'table') {
      const obj = pairsToObj(envPairs);
      env = Object.keys(obj).length ? obj : undefined;
    } else {
      try { env = envRaw.trim() ? JSON.parse(envRaw) : undefined; }
      catch {
        // A .env block is accepted here too.
        const pairs = parseDotenv(envRaw);
        if (!pairs) { setErr('Env: use JSON ({"KEY": "value"}) or KEY=value lines'); return; }
        env = Object.fromEntries(pairs.map(p => [p.key, p.value]));
      }
    }
    try { metadata = metadataRaw.trim() ? JSON.parse(metadataRaw) : undefined; }
    catch { setErr('metadata: invalid JSON'); return; }

    if (canVolumes && mountPlan.error) { setErr(mountPlan.error); return; }

    setBusy(true);
    try {
      const body = {
        // A sandbox runs where its template is: there is no region to send.
        ...(managed || bootTpl === DEFAULT_TPL ? {} : { template: bootTpl }),
        // Omitted for the default so a request from this modal is byte-identical
        // to one from before runtimes existed; the API defaults to microvm.
        ...(runtime && runtime !== 'microvm' ? { runtime } : {}),
        ...(runtime === 'cell' && worker.trim() ? { worker: worker.trim() } : {}),
        // Optional display name — omit when blank so the API leaves it unset
        // (the id is shown instead). Trimmed; the API re-validates + dedupes.
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(managed ? {} : onGpu ? {
          ...(gpuEdit.cpu    != null ? { cpu: spec.cpu }         : {}),
          ...(gpuEdit.ramMb  != null ? { ram_mb: spec.ramMb }    : {}),
          ...(gpuEdit.diskGb != null ? { disk_gb: spec.diskGb }  : {}),
        } : { cpu: spec.cpu, ram_mb: spec.ramMb, disk_gb: spec.diskGb }),
        auto_stop_minutes: Number(autoStopMin)    || 0,
        auto_archive_days: canArchive ? Number(autoArchiveDay) || 0 : 0,
        auto_delete_days:  Number(autoDeleteDay)  || 0,
        ...(secretSel.length ? { secrets: secretSel.map(toEntry) } : {}),
        // Map shape: { "/data": { volume, read_only, subdir } }.
        ...(canVolumes && mountPlan.map ? { volumes: mountPlan.map } : {}),
        // A secret must never choose the sandbox's network posture implicitly.
        // With no secrets, omit the ordinary open default unless the user chose
        // Restricted. With secrets, send the explicit choice so the request is
        // unambiguous and the server can compose the credential routes onto it.
        ...((secretSel.length || !openEgress) ? { allow_internet_access: openEgress } : {}),
        ...(!managed && residential ? { network: { residential_proxy: resiCountry.trim() ? { country: resiCountry.trim().toLowerCase() } : true } } : {}),
        ...(gpu ? { gpus, ...(gpu.line.type ? { gpu_type: gpu.line.type } : {}) } : {}),
        ...(env      ? { env } : {}),
        ...(metadata ? { metadata } : {}),
      };
      const r = await apiPost('/v1/sandboxes', body);
      onCreated?.(r);
      onClose?.();
    } catch (e: any) {
      setErr(e?.message ? String(e.message) : String(e));
      setNoCredit(e?.body?.code === 'insufficient_credits');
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
      h(NumberField, {
        min: 0, max, value,
        onChange: (e: any) => setValue(Math.max(0, Math.min(max, parseInt(e.target.value) || 0))),
      }),
    );

  const sizeFields = !managed && h('div', { className: canPickGpu ? 'gpu-sizes' : 'grid gap-2 grid-cols-3' },
    h('label', { className: 'flex flex-col gap-1' },
      h('span', { className: labelCls }, 'CPU · cores'),
      h(NumberField, {
        min: gpu ? gpuMin.cpu : 1, max: gpu ? gpuMax.cpu : 16, value: size.cpu,
        onChange: (e: any) => setSize('cpu', e.target.value),
      }),
    ),
    h('label', { className: 'flex flex-col gap-1' },
      h('span', { className: labelCls }, 'RAM · MiB'),
      h(NumberField, {
        min: gpu ? gpuMin.ramMb : 64, max: gpu ? gpuMax.ramMb : 32768, step: 256, value: size.ramMb,
        onChange: (e: any) => setSize('ramMb', e.target.value),
      }),
    ),
    h('label', { className: 'flex flex-col gap-1' },
      h('span', { className: labelCls }, 'Disk · GiB'),
      h(NumberField, {
        min: gpu ? gpuMin.diskGb : 1, max: gpu ? gpuMax.diskGb : 100, value: size.diskGb,
        onChange: (e: any) => setSize('diskGb', e.target.value),
      }),
    ),
  );

  return h(Modal, {
    title: 'New sandbox',
    subtitle: 'Typically ready in about a second.',
    onClose: () => !busy && onClose?.(),
    panel: true,
    footer: h(React.Fragment, null,
      canPickGpu && (!onGpu || gpu) && h(HourTotal, {
        base: hourUsd(spec), gpu: gpu ? gpu.line.usdHour : { min: 0, max: 0 }, gpus,
      }),
      h(Button, {
        variant: 'secondary',
        onClick: onClose,
        disabled: busy,
      }, 'Cancel'),
      // A dialog's main action is the accent button, the same in every dialog.
      h(Button, {
        variant: 'accent',
        onClick: submit,
        disabled: busy || (onGpu && (!gpu || !!sizeProblem)) || (!managed && !tpl) || (canVolumes && !!mountPlan.error),
      }, h(BusyLabel, { busy, idle: 'Create sandbox', working: 'creating…' })),
    ),
  },
    // Mobile: one strip over one column — Configure · Env variables · Metadata.
    mobile && h(PaneTabs, {
      tabs: [{ id: 'config', label: 'Configure' }, { id: 'env', label: 'Env variables' }, { id: 'metadata', label: 'Metadata' }],
      active: mtab,
      onSelect: (id: any) => { setMtab(id); if (id !== 'config') setRightTab(id); },
    }),

    // LEFT pane — the core config (Name · Runtime · Template or Worker ·
    // Lifecycle · Resources · Network). Scrolls independently; on mobile it's the Configure tab.
    (!mobile || mtab === 'config') && h('div', { className: (mobile ? 'flex-1 min-h-0' : 'w-full md:w-[400px] md:shrink-0 md:border-r border-zinc-900') + ' overflow-y-auto p-5 flex flex-col gap-4' },

      // Error banner — pinned at the top so a spawn failure (e.g. the usage-limit
      // 402) is visible immediately, not hidden below the fold past the form.
      h(InlineError, {
        msg: err, busy, alert: true, className: '',
      },
        noCredit && h('a', {
          href: '#billing', onClick: () => onClose?.(),
          className: 'ml-2 underline underline-offset-2 whitespace-nowrap',
        }, 'Open Billing'),
      ),

      // ── 0. Name (optional) ───────────────────────────────────────────────
      h('label', { className: 'flex flex-col gap-1' },
        h('span', { className: labelCls }, 'Name'),
        h(Input, {
          type: 'text',
          value: name,
          onChange: (e: any) => setName(e.target.value),
          placeholder: 'my-sandbox',
          maxLength: 63,
          autoComplete: 'off', spellCheck: false,
          className: 'w-full',
          onKeyDown: (e: any) => { if (e.key === 'Enter' && (managed || tpl) && !busy) submit(); },
        }),
        h('span', { className: hintCls },
          'Optional — must be unique among your active sandboxes.'),
      ),

      // ── 1. Runtime — only when there is a choice to make ─────────────────
      // Planned runtimes are left out (see runtimeOptions). The description
      // rides in the title, so it is one hover away.
      (runtimeOptions.length > 1) ? h('label', { className: 'flex flex-col gap-1' },
        h('span', { className: labelCls }, 'Runtime'),
        h(PlatinumSelect, {
          value: runtime,
          onChange: (e: any) => setRuntime(e.target.value),
          className: fieldCls,
          title: rt?.description ?? '',
        },
          runtimeOptions.map(r => h('option', { key: r.key, value: r.key, title: r.description || '' },
            (r.label || r.key) + (r.stage ? ` (${r.stage})` : r.status && r.status !== 'available' ? ` (${r.status})` : ''))),
        ),
        managed && h('span', { className: hintCls }, 'Platinum runs and sizes the cell’s runner.'),
      ) : null,

      // CPU or GPU, for an org with GPU access: what follows is the form for that choice.
      canPickGpu && h(ComputeSwitch, { gpu: gpuMode, onChange: setGpuMode }),

      // ── 2. Template — what a microVM boots, and where it runs ────────────
      !managed && h('label', { className: 'flex flex-col gap-1' },
        h('span', { className: labelCls }, 'Template'),
        h(PlatinumSelect, {
          value: bootTpl,
          onChange: (e: any) => { if (onGpu) { setGpuTpl(e.target.value); setGpuEdit({}); } else setTpl(e.target.value); },
          className: fieldCls,
        },
          h('option', { key: DEFAULT_TPL, value: DEFAULT_TPL }, onGpu ? 'Platinum GPU image' : 'Platinum default image'),
          // Name only: long ppwarm-<uuid> names already reach the edge. The
          // region shows under the field instead.
          ...(onGpu ? cuda : ready).map(t => h('option', { key: t.id, value: t.name }, t.name)),
        ),
        bootTpl === DEFAULT_TPL
          ? h('span', { className: hintCls }, onGpu
              ? 'PyTorch with the NVIDIA driver, ready to use.'
              : 'A general-purpose Linux image. Build your own in Templates.')
          : tplRegion && h('span', { className: hintCls }, `Runs in ${tplRegion}, the template’s region.`),
      ),

      // ── 2. Worker — a cell's folder: workers/<name> ─────────────────────
      managed && h('label', { className: 'flex flex-col gap-1' },
        h('span', { className: labelCls }, 'Worker'),
        h(Input, {
          value: worker, onChange: (e: any) => setWorker(e.target.value),
          placeholder: 'pi-agent — one plain segment, [a-z0-9-]', spellCheck: false,
          className: 'w-full',
          title: 'The Worker this cell serves: its own deploy/, cells/ and fleet/ under workers/<name>. Empty = the org root (one Worker per org).',
        }),
      ),

      // ── 3. Lifecycle — numeric thresholds (minutes / days / days), same
      //     control shape as Resources. 0 = never. Archiving stores a snapshot,
      //     so a runtime without snapshots (a cell) has no archive step.
      h('div', { className: 'flex flex-col gap-2' },
        h('span', { className: labelCls }, 'Lifecycle'),
        h('div', { className: 'grid gap-2 ' + (canArchive ? 'grid-cols-3' : 'grid-cols-2') },
          lifeField('Auto-stop · min',    autoStopMin,    setAutoStopMin,    43200),
          canArchive && lifeField('Auto-archive · days', autoArchiveDay, setAutoArchiveDay, 30),
          lifeField('Auto-delete · days',  autoDeleteDay,  setAutoDeleteDay,  365),
        ),
        h('span', { className: hintCls }, '0 = never'),
      ),

      // ── 4. Resources — a microVM's size (a cell's runner is sized for it) ──
      onGpu ? h(GpuPicker, {
        offer: gpuChoices, picked: gpu, onPick: pickGpu, problem: sizeProblem,
        size: sizeText(size),
        suggestion: suggestion && { size: sizeText(suggestion), use: () => setGpuEdit({ ...suggestion }) },
      }, sizeFields) : sizeFields,

      // ── 5. Network access ──────────────────────────────────────────────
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

      !managed && residentialProxyEnabled && h('div', { className: 'flex flex-col gap-1.5' },
        h('span', { className: labelCls }, 'Exit IP'),
        h('div', {
          role: 'group',
          'aria-label': 'Exit IP address',
          className: 'grid grid-cols-2 border border-zinc-800 p-1 gap-1 bg-black/20',
        },
          h('button', {
            type: 'button',
            'aria-pressed': !residential,
            onClick: () => setResidential(false),
            className: 'h-9 px-3 text-left text-[12px] border transition-colors ' +
              (!residential
                ? 'border-zinc-600 bg-zinc-900 text-zinc-100'
                : 'border-transparent text-zinc-500 hover:text-zinc-300'),
          }, 'Datacenter'),
          h('button', {
            type: 'button',
            'aria-pressed': residential,
            onClick: () => setResidential(true),
            className: 'h-9 px-3 text-left text-[12px] border transition-colors ' +
              (residential
                ? 'border-zinc-600 bg-zinc-900 text-zinc-100'
                : 'border-transparent text-zinc-500 hover:text-zinc-300'),
          }, 'Residential'),
        ),
        residential && h('label', { className: 'flex items-center gap-2' },
          h('span', { className: subLabelCls }, 'Country'),
          h(Input, {
            value: resiCountry, placeholder: 'any', maxLength: 2, spellCheck: false,
            'aria-label': 'Exit country (ISO code)',
            onChange: (e: { target: { value: string } }) => setResiCountry(e.target.value.replace(/[^a-zA-Z]/g, '').toLowerCase()),
            className: 'w-16 text-center',
          }),
          h('span', { className: hintCls }, 'ISO code such as us or de'),
        ),
        h('span', { className: hintCls },
          residential
            ? 'Web traffic leaves through a residential IP, one per sandbox. UDP other than DNS is blocked. Billed per GiB.'
            : 'Traffic leaves from the host’s datacenter address.'),
      ),

      // ── 6. Volumes (the feature, at least one volume, and a runtime that mounts) ──
      canVolumes && volumesEnabled && volumes.length > 0 && h('div', { className: 'flex flex-col gap-1.5' },
        h('div', { className: 'flex items-center justify-between' },
          h('span', { className: labelCls }, mounts.length ? `Volumes (${mounts.length} of ${VOL_MAX_MOUNTS})` : 'Volumes'),
          mounts.length < VOL_MAX_MOUNTS && h('button', {
            type: 'button', onClick: addMount,
            className: 'text-[11px] text-zinc-400 hover:text-zinc-100',
          }, mounts.length ? 'Add another' : 'Mount a volume'),
        ),
        mounts.length > 0 && h('div', { className: 'border border-zinc-800 divide-y divide-zinc-900' },
          mounts.map((m, i) => h('div', { key: i, className: 'p-2.5 flex flex-col gap-1.5' },
            h('div', { className: 'flex items-center gap-1.5' },
              h('div', { className: 'flex-1 min-w-0' },
                h(PlatinumSelect, {
                  value: m.volume, onChange: (e: any) => pickVolume(i, e.target.value),
                  className: fieldCls, 'aria-label': `volume for mount ${i + 1}`,
                }, volumes.map(v => h('option', { key: v.id, value: v.id }, v.name)))),
              h('button', {
                type: 'button', 'aria-pressed': m.readOnly, onClick: () => updateMount(i, { readOnly: !m.readOnly }),
                title: m.readOnly ? 'Read-only: the sandbox cannot write here' : 'Read/write: the sandbox commits its writes back',
                className: 'h-9 w-12 shrink-0 text-[11px] font-mono border transition-colors ' +
                  (m.readOnly ? 'border-sky-900/70 bg-sky-950/20 text-sky-200' : 'border-zinc-800 text-zinc-400 hover:text-zinc-200'),
              }, m.readOnly ? 'RO' : 'RW'),
              h(Button, {
                variant: 'ghost', size: 'sm', icon: true, onClick: () => removeMount(i), 'aria-label': `remove mount ${i + 1}`,
                className: 'shrink-0',
              }, '×'),
            ),
            h('div', { className: 'grid grid-cols-2 gap-1.5' },
              h(Input, {
                value: m.mountPath, onChange: (e: any) => updateMount(i, { mountPath: e.target.value }),
                placeholder: '/data', spellCheck: false, autoComplete: 'off',
                className: 'w-full', 'aria-label': `mount path for mount ${i + 1}`,
              }),
              h(Input, {
                value: m.subdir, onChange: (e: any) => updateMount(i, { subdir: e.target.value }),
                placeholder: 'subdir (optional)', title: 'A folder inside the volume to mount instead of all of it', spellCheck: false, autoComplete: 'off',
                className: 'w-full', 'aria-label': `subdir for mount ${i + 1}`,
              }),
            ),
          )),
        ),
        mountPlan.error
          ? h('span', { className: hintWarnCls }, mountPlan.error)
          : mounts.length > 0 && h('span', { className: hintCls },
              mounts.every(m => m.readOnly)
                ? 'A read-only mount shows the volume as it was when mounted. Run pt vol pull inside the sandbox for newer commits. A missing subdir is created.'
                : 'Writes reach the volume when the sandbox commits: every few seconds, on sync, and on stop. A missing subdir is created.'),
      ),

      // ── 7. Secrets (only when the org has any) ──────────────────────────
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
                h(Input, {
                  value: sel.alias,
                  onChange: (e: any) => updateSecret(s.id, 'alias', e.target.value),
                  placeholder: s.name, spellCheck: false, autoComplete: 'off',
                  'aria-label': `alias for ${s.name}`,
                  className: 'w-full flex-1',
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
          ? h('div', { className: 'flex flex-col gap-3' },
              // One line of guidance and the mode switch. The tab above already names the section.
              h('div', { className: 'flex items-center justify-between gap-3' },
                h('span', { className: 'text-[12px] text-zinc-500' },
                  envMode === 'table' ? 'Set at boot. Paste a .env block into any field to add them all.' : 'JSON object or KEY=value lines.'),
                h(Button, {
                  variant: 'ghost', size: 'sm', onClick: switchEnvMode,
                  className: 'shrink-0',
                }, envMode === 'table' ? 'Edit as text' : 'Edit as table'),
              ),
              envMode === 'table'
                ? h('div', { className: 'flex flex-col gap-2' },
                    envPairs.map((p, i) => {
                      const dup = !!p.key.trim() && dupKeys.has(p.key.trim());
                      return h('div', { key: i, className: 'flex items-center gap-2' },
                        h(Input, {
                          value: p.key, onChange: (e: any) => updatePair(i, 'key', e.target.value),
                          onPaste: pasteEnv(i, 'key'), onBlur: () => settleEnvKey(i),
                          onKeyDown: (e: any) => { if (e.key === 'Enter') { e.preventDefault(); settleEnvKey(i); } },
                          placeholder: 'KEY', spellCheck: false, autoComplete: 'off', autoCapitalize: 'off',
                          'aria-label': `Variable ${i + 1} name`, 'aria-invalid': dup || undefined,
                          title: dup ? 'Repeated key: the last one wins' : undefined,
                          className: 'w-full flex-1 min-w-0',
                        }),
                        h(Input, {
                          value: p.value, onChange: (e: any) => updatePair(i, 'value', e.target.value),
                          onPaste: pasteEnv(i, 'value'),
                          placeholder: 'value', spellCheck: false, autoComplete: 'off',
                          'aria-label': `Variable ${i + 1} value`,
                          className: 'w-full flex-[1.4] min-w-0',
                        }),
                        h(Button, {
                          variant: 'ghost', size: 'sm', icon: true, onClick: () => removePair(i),
                          className: 'shrink-0',
                          'aria-label': `Remove variable ${i + 1}`, title: 'Remove',
                        }, h(X, { size: 14, 'aria-hidden': true })),
                      );
                    }),
                    h('div', { className: 'flex items-center gap-3 pt-1' },
                      h(Button, { variant: 'secondary', onClick: addPair }, h(AddIcon), 'Add variable'),
                      // Says what a paste did, politely, so the rows appearing is not a surprise.
                      h('span', { className: 'text-[12px] text-zinc-500', role: 'status' }, envNote),
                    ),
                    dupKeys.size > 0 && h('span', { className: 'text-[12px] text-amber-400' },
                      'Repeated keys are highlighted. The last one wins.'),
                  )
                : h(Textarea, {
                    value: envRaw, onChange: (e: any) => setEnvRaw(e.target.value),
                    placeholder: 'OPENAI_API_KEY=sk-…\nDEBUG=1',
                    rows: 14, spellCheck: false, className: 'w-full',
                  }),
            )
          : h('div', { className: 'flex flex-col gap-1.5' },
              h('span', { className: labelCls }, 'Metadata · JSON'),
              h(Textarea, {
                value: metadataRaw, onChange: (e: any) => setMetadataRaw(e.target.value),
                placeholder: '{"runId": "…"}',
                rows: 14, className: 'w-full',
              }),
              h('span', { className: hintCls }, 'Arbitrary JSON stored on the sandbox — returned by the API and shown in its detail panel.'),
            ),
      ),
    ),
  );
}
