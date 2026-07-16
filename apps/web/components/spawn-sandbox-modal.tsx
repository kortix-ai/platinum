'use client';

// Shared spawn-sandbox modal — used by both the user dashboard and the admin
// panel so org users and operators see the same form. 1:1 port of
// apps/web/shared/spawn-sandbox-modal.js (ESM CDN → npm).
//
// Implementation: vanilla React.createElement (no JSX) so the diff against the
// original is line-for-line readable. Convert to JSX during the redesign pass.

import React, { useState, useEffect } from 'react';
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
  hostId?: string;
  sizeGb?: number;
  size_gb?: number;
  mountPath?: string;
  mount_path?: string;
}

export interface SpawnSandboxModalProps {
  open: boolean;
  onClose: () => void;
  onCreated?: (sandbox: any) => void;
  apiPost: ApiPost;
  templates?: Template[];
  regions?: Region[];
  volumes?: Volume[];
  gpuEnabled?: boolean;
  templatesLoaded?: boolean;  // false while the caller's /v1/templates fetch is in flight
}

// Right-side drawer (standardised with the dashboard's <Drawer>) — the create
// surface across the app is a slide-in panel, not a centered modal. Uses the
// global .drawer-* classes; slides in on mount, out on close (Esc/backdrop/×).
function Modal({ title, subtitle, onClose, children, footer, wide, panel }: any) {
  const [shown, setShown] = useState(false);
  const closing = React.useRef(false);
  useEffect(() => { const id = requestAnimationFrame(() => setShown(true)); return () => cancelAnimationFrame(id); }, []);
  const close = () => {
    if (closing.current) return;
    closing.current = true;
    setShown(false);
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
    h('div', { className: `drawer-backdrop ${shown ? 'drawer-in' : ''}`, onClick: close }),
    h('div', {
      className: `drawer-panel ${shown ? 'drawer-in' : ''}`,
      style: { maxWidth: panel ? 'min(1000px, 94vw)' : wide ? '560px' : '440px' },
      role: 'dialog', 'aria-modal': 'true',
    },
      h('div', { className: 'drawer-head' },
        h('div', null,
          h('div', { className: 'text-zinc-100 text-[16px] font-medium' }, title),
          subtitle && h('div', { className: 'text-zinc-500 text-[12px] mt-0.5' }, subtitle),
        ),
        h('button', { onClick: close, className: 'btn-ghost text-[18px]', 'aria-label': 'close' }, '×'),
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
// Lifecycle sub-labels: terse + single-line (whitespace-nowrap) so all three
// columns keep a one-line header and their inputs share a baseline. The full
// "after N idle/stopped/archived" semantics live in the flow line below.
const subLabelCls = 'text-[10px] uppercase tracking-wider text-zinc-600 whitespace-nowrap';

// Human duration options for the lifecycle dropdowns (value → label). The presets
// (0/7/0 persistent, 15/7/30 ephemeral) are all present; an off-list value is
// prepended at render so a customized threshold still shows.
const STOP_OPTS: [number, string][]    = [[0, 'Never'], [15, '15 min'], [30, '30 min'], [60, '1 hour'], [120, '2 hours'], [360, '6 hours']];
const ARCHIVE_OPTS: [number, string][] = [[0, 'Never'], [1, '1 day'], [3, '3 days'], [7, '7 days'], [14, '14 days'], [30, '30 days']];
const DELETE_OPTS: [number, string][]  = [[0, 'Never'], [7, '7 days'], [30, '30 days'], [90, '90 days'], [180, '180 days']];

export function SpawnSandboxModal({
  open,
  onClose,
  onCreated,
  apiPost,
  templates = [],
  regions = [],
  volumes = [],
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
  const [cpu,  setCpu]  = useState<number | string>(1);
  const [ram,  setRam]  = useState<number | string>(256);
  const [disk, setDisk] = useState<number | string>(2);
  const [gpus, setGpus] = useState<number | string>(0);
  const [volIds, setVolIds] = useState<string[]>([]);
  const [envRaw,      setEnvRaw]      = useState('');
  const [metadataRaw, setMetadataRaw] = useState('');
  const [rightTab, setRightTab] = useState<'env' | 'metadata'>('env');   // right-pane tab
  // Env vars edit as a key/value table by default (raw JSON stays one click away
  // for paste-in). envPairs is the source of truth in table mode; envRaw in raw
  // mode. We sync one into the other only on toggle so neither view loses input.
  const [envPairs, setEnvPairs] = useState<{ key: string; value: string }[]>([{ key: '', value: '' }]);
  const [envMode,  setEnvMode]  = useState<'table' | 'raw'>('table');

  // Lifecycle — a Persistent/Ephemeral toggle sitting above the three always-
  // visible thresholds. The toggle is a TWO-WAY mirror of the inputs: clicking a
  // segment applies that preset, AND editing the inputs flips the segment. The
  // defining property is auto-delete — a box that deletes itself (delete > 0) is
  // Ephemeral; otherwise Persistent. Stages mirror the cost tiers:
  //   running  → compute + disk        (auto_stop_minutes after idle)
  //   stopped  → disk only             (auto_archive_days after stop)
  //   archived → S3 storage bytes only (auto_delete_days after archive)
  // 0 = manual transition. Presets: Persistent 0/7/0, Ephemeral 15/7/30. 30d is
  // the platform ceiling; the API clamps higher.
  const [autoStopMin,    setAutoStopMin]    = useState(0);
  const [autoArchiveDay, setAutoArchiveDay] = useState(7);
  const [autoDeleteDay,  setAutoDeleteDay]  = useState(0);
  const [showAdvanced,   setShowAdvanced]   = useState(false);
  const ephemeral = autoDeleteDay > 0;
  const mode = ephemeral ? 'ephemeral' : 'persistent';
  const applyMode = (m: string) => {
    if (m === 'ephemeral') { setAutoStopMin(15); setAutoArchiveDay(7); setAutoDeleteDay(30); }
    else                   { setAutoStopMin(0);  setAutoArchiveDay(7); setAutoDeleteDay(0);  }
  };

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
  // stay '' forever — the <select value=""> shows the first option (looks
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
  useEffect(() => { if (!open) { setErr(''); setName(''); } }, [open]);

  if (!open) return null;

  const pinnedVolHost = volIds.length === 0
    ? null
    : (volumes.find(v => v.id === volIds[0])?.hostId ?? null);
  const toggleVol = (id: string) =>
    setVolIds(curr => curr.includes(id) ? curr.filter(x => x !== id) : [...curr, id]);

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
        // Optional display name — omit when blank so the API leaves it unset
        // (the id is shown instead). Trimmed; the API re-validates + dedupes.
        ...(name.trim() ? { name: name.trim() } : {}),
        cpu:    Number(cpu),
        ram_mb: Number(ram),
        disk_gb: Number(disk),
        // Badge reflects intent: the ephemeral preset makes an ephemeral box.
        // (Behaviour is driven entirely by the auto_* fields below, not by type.)
        type: ephemeral ? 'ephemeral' : 'persistent',
        auto_stop_minutes: Number(autoStopMin)    || 0,
        auto_archive_days: Number(autoArchiveDay) || 0,
        auto_delete_days:  Number(autoDeleteDay)  || 0,
        ...(volIds.length ? { volume_ids: volIds }    : {}),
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

  // One labelled duration dropdown (label left, human <select> right). An
  // off-list current value is prepended so a customized threshold still shows.
  const durationRow = (label: string, value: number, setValue: (n: number) => void, opts: [number, string][], unit: string) => {
    const list = opts.some(([v]) => v === value) ? opts : [[value, `${value} ${unit}`] as [number, string], ...opts];
    return h('label', { className: 'flex items-center justify-between gap-3' },
      h('span', { className: 'text-[12px] text-zinc-400' }, label),
      h('select', {
        value: String(value),
        onChange: (e: any) => setValue(parseInt(e.target.value) || 0),
        className: fieldCls + ' w-36',
      }, list.map(([v, l]) => h('option', { key: v, value: v }, l))),
    );
  };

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
        disabled: busy || !tpl,
        className: 'h-9 px-4 text-[12px] bg-zinc-100 text-zinc-950 font-medium hover:bg-white disabled:opacity-50 disabled:cursor-not-allowed',
      }, busy ? 'creating…' : 'Create sandbox'),
    ),
  },
    // LEFT pane — the core config (Name · Template · Lifecycle · Resources ·
    // Region · Volumes). Scrolls independently; on mobile it's the whole panel.
    h('div', { className: 'w-full md:w-[400px] md:shrink-0 md:border-r border-zinc-900 overflow-y-auto p-5 flex flex-col gap-4' },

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
        h('select', {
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
        (templatesLoaded && ready.length === 0) && h('span', { className: hintCls + ' text-amber-500/80' },
          'None available here — build one in the Templates tab, or switch organization.'),
      ),

      // ── 2. Lifecycle — preset-first. A Persistent/Ephemeral choice with a
      //     plain-English summary is the whole default view; exact timing (human
      //     duration dropdowns, not raw minutes/days) lives behind "Customize".
      h('div', { className: 'flex flex-col gap-2' },
        h('span', { className: labelCls }, 'Lifecycle'),
        // Mode toggle — reflects the live values (ephemeral === auto-deletes), so
        // it never lies about state; clicking a segment applies its preset.
        h('div', { className: 'flex' },
          [['persistent', 'Persistent'], ['ephemeral', 'Ephemeral']].map(([m, lbl]: any, i: number) => h('button', {
            key: m, type: 'button', onClick: () => applyMode(m),
            'aria-pressed': mode === m,
            className: 'flex-1 h-9 text-[11px] uppercase tracking-wider transition-colors border border-zinc-800 ' +
              (i ? 'border-l-0 ' : '') +
              (mode === m ? 'bg-zinc-100 text-zinc-950 font-medium' : 'bg-black text-zinc-500 hover:text-zinc-300'),
          }, lbl)),
        ),
        // Plain-English summary derived from the live values (always accurate,
        // even after Customize). Hidden while Customize is open — the flow line
        // there is then the source of truth.
        !showAdvanced && h('span', { className: hintCls },
          ephemeral
            ? (autoStopMin > 0 ? `Auto-stops after ${autoStopMin}m idle, then ` : 'Runs until stopped, then ')
              + `auto-deletes ${autoDeleteDay}d after archiving. Best for one-off tasks and CI.`
            : 'Runs until you stop it.'
              + (autoArchiveDay > 0 ? ` Archives ${autoArchiveDay}d after stopping — resumable, frees disk.` : '')
              + ' Never auto-deleted.'),
        h('button', {
          type: 'button', onClick: () => setShowAdvanced(v => !v),
          className: 'self-start text-[10px] uppercase tracking-wider text-zinc-600 hover:text-zinc-300',
        }, (showAdvanced ? '– ' : '+ ') + 'Customize timing'),
        showAdvanced && h('div', { className: 'flex flex-col gap-2.5 border border-zinc-800 px-3 py-3' },
          durationRow('Auto-stop',    autoStopMin,    setAutoStopMin,    STOP_OPTS,    'min'),
          durationRow('Auto-archive', autoArchiveDay, setAutoArchiveDay, ARCHIVE_OPTS, 'days'),
          durationRow('Auto-delete',  autoDeleteDay,  setAutoDeleteDay,  DELETE_OPTS,  'days'),
          h('div', { className: hintCls + ' pt-2.5 border-t border-zinc-900' },
            'running → ', autoStopMin > 0 ? `idle ${autoStopMin}m → ` : 'manual stop → ',
            'stopped → ',
            autoArchiveDay > 0 ? `${autoArchiveDay}d → ` : 'manual archive → ',
            'archived → ',
            autoDeleteDay > 0 ? `${autoDeleteDay}d → ` : 'manual delete → ',
            'deleted',
          ),
        ),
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

      // Region is intentionally omitted — the template is already bound to a
      // region, and the scheduler places the sandbox there; a second picker just
      // duplicated it. (Volume host-pinning still constrains placement below.)

      // ── 4. Volumes (only when caller has any available) ─────────────────
      volumes.length > 0 && h('div', { className: 'flex flex-col gap-1' },
        h('div', { className: 'flex items-center justify-between' },
          h('span', { className: labelCls },
            `Volumes (${volIds.length} of ${volumes.length} selected)`),
          pinnedVolHost && h('span', { className: 'text-[10px] text-amber-400' },
            `host pinned: ${pinnedVolHost.slice(0, 22)}`),
        ),
        h('div', { className: 'border border-zinc-800 max-h-40 overflow-auto divide-y divide-zinc-900' },
          volumes.map(v => {
            const disabled = pinnedVolHost && v.hostId !== pinnedVolHost;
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
              h('span', { className: 'font-mono text-zinc-200 flex-1 truncate' }, v.id),
              h('span', { className: 'text-zinc-500' }, `${v.sizeGb ?? v.size_gb} GiB`),
              h('span', { className: 'text-zinc-600' }, v.mountPath ?? v.mount_path ?? '/mnt/data'),
            );
          }),
        ),
      ),

    ),

    // RIGHT pane — Env variables / Metadata as tabs (desktop). The core config
    // on the left is enough on mobile, so this pane is hidden below md.
    h('div', { className: 'hidden md:flex flex-1 min-w-0 flex-col' },
      h('div', { className: 'h-9 flex items-stretch border-b border-zinc-900 shrink-0 px-1' },
        [['env', 'Env variables'], ['metadata', 'Metadata']].map(([id, label]: any) => h('button', {
          key: id, type: 'button', onClick: () => setRightTab(id),
          className: 'px-3 flex items-center text-[10.5px] uppercase tracking-[0.16em] transition-colors ' +
            (rightTab === id ? 'text-zinc-100' : 'text-zinc-500 hover:text-zinc-300'),
          style: rightTab === id ? { boxShadow: 'inset 0 -1px 0 currentColor' } : undefined,
        }, label)),
      ),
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
