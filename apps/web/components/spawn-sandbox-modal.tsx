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

const inputCls   = 'w-full bg-black border border-zinc-800 hover:border-zinc-700 focus:border-zinc-300 px-2.5 py-1.5 text-xs outline-none focus:ring-1 focus:ring-zinc-200/30';
const numericCls = inputCls + ' text-right font-mono';
const labelCls   = 'text-[11px] uppercase tracking-wider text-zinc-500';
const hintCls    = 'text-[10px] text-zinc-600 leading-snug';
// Lifecycle sub-labels: terse + single-line (whitespace-nowrap) so all three
// columns keep a one-line header and their inputs share a baseline. The full
// "after N idle/stopped/archived" semantics live in the flow line below.
const subLabelCls = 'text-[10px] uppercase tracking-wider text-zinc-600 whitespace-nowrap';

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
  const [region, setRegion] = useState('');
  const [volIds, setVolIds] = useState<string[]>([]);
  const [envRaw,      setEnvRaw]      = useState('');
  const [metadataRaw, setMetadataRaw] = useState('');
  const [rightTab, setRightTab] = useState<'env' | 'metadata'>('env');   // right-pane tab
  // Env vars edit as a key/value table by default (raw JSON stays one click away
  // for paste-in). envPairs is the source of truth in table mode; envRaw in raw
  // mode. We sync one into the other only on toggle so neither view loses input.
  const [envPairs, setEnvPairs] = useState<{ key: string; value: string }[]>([{ key: '', value: '' }]);
  const [envMode,  setEnvMode]  = useState<'table' | 'raw'>('table');

  // Lifecycle — surfaced as one Persistent/Ephemeral choice; the three raw
  // thresholds live behind "Customize" so the default view is a toggle + one
  // sentence, not a wall of knobs. The stages (unchanged underneath) mirror the
  // cost tiers:
  //   running  → compute + disk        (auto_stop_minutes after idle)
  //   stopped  → disk only             (auto_archive_days after stop)
  //   archived → S3 storage bytes only (auto_delete_days after archive)
  // 0 = manual transition. Persistent = 0/7/0 (archive after 7d stopped to free
  // host disk, non-destructive/resumable; never auto-stop or auto-delete).
  // Ephemeral = 15/7/30. 30d is the platform ceiling; the API clamps higher.
  const [autoStopMin,    setAutoStopMin]    = useState(0);
  const [autoArchiveDay, setAutoArchiveDay] = useState(7);
  const [autoDeleteDay,  setAutoDeleteDay]  = useState(0);
  const [showAdvanced,   setShowAdvanced]   = useState(false);
  const ephemeral =
    autoStopMin === 15 && autoArchiveDay === 7 && autoDeleteDay === 30;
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
        ...(region.trim() ? { region: region.trim() } : {}),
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
        className: 'px-3 py-1.5 text-[12px] text-zinc-400 hover:text-zinc-200 disabled:opacity-50',
      }, 'Cancel'),
      h('button', {
        type: 'button',
        onClick: submit,
        disabled: busy || !tpl,
        className: 'px-3 py-1.5 text-[12px] bg-violet-600 text-white font-medium hover:bg-violet-500 disabled:opacity-50 disabled:cursor-not-allowed',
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
          className: inputCls,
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
          className: inputCls,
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

      // ── 2. Lifecycle — Persistent/Ephemeral toggle up front; raw thresholds
      //     behind Customize. Keeps the default view calm (toggle + 1 sentence).
      h('div', { className: 'flex flex-col gap-2' },
        h('span', { className: labelCls }, 'Lifecycle'),
        // Mode toggle — two segments sharing one hairline border.
        h('div', { className: 'flex' },
          [['persistent', 'Persistent'], ['ephemeral', 'Ephemeral']].map(([m, lbl]: any, i: number) => h('button', {
            key: m, type: 'button', onClick: () => applyMode(m),
            'aria-pressed': mode === m,
            className: 'flex-1 h-[34px] text-[11px] uppercase tracking-wider transition-colors border border-zinc-800 ' +
              (i ? 'border-l-0 ' : '') +
              (mode === m ? 'bg-zinc-100 text-zinc-950 font-medium' : 'bg-black text-zinc-500 hover:text-zinc-300'),
          }, lbl)),
        ),
        // One-sentence description of the selected mode (hidden when Customize is
        // open — the flow line below is then the source of truth).
        !showAdvanced && h('span', { className: hintCls },
          ephemeral
            ? 'Auto-stops after 15m idle, then auto-deletes 30 days later. Good for one-off and CI runs.'
            : 'Runs until you stop it. Archived after 7 days stopped — resumable, frees host disk — and never auto-deleted.'),
        h('button', {
          type: 'button', onClick: () => setShowAdvanced(v => !v),
          className: 'self-start text-[10px] uppercase tracking-wider text-zinc-600 hover:text-zinc-300',
        }, (showAdvanced ? '– ' : '+ ') + 'Customize'),
        showAdvanced && h('div', { className: 'border border-zinc-800 px-3 py-2.5 flex flex-col gap-2.5' },
          h('div', { className: 'grid grid-cols-3 gap-2' },
            h('label', { className: 'flex flex-col gap-0.5' },
              h('span', { className: subLabelCls }, 'stop · min'),
              h('input', {
                type: 'number', min: 0, max: 43200, value: autoStopMin,
                onChange: (e: any) => setAutoStopMin(parseInt(e.target.value) || 0),
                className: numericCls,
              }),
            ),
            h('label', { className: 'flex flex-col gap-0.5' },
              h('span', { className: subLabelCls }, 'archive · days'),
              h('input', {
                type: 'number', min: 0, max: 30, value: autoArchiveDay,
                onChange: (e: any) => setAutoArchiveDay(parseInt(e.target.value) || 0),
                className: numericCls,
              }),
            ),
            h('label', { className: 'flex flex-col gap-0.5' },
              h('span', { className: subLabelCls }, 'delete · days'),
              h('input', {
                type: 'number', min: 0, max: 365, value: autoDeleteDay,
                onChange: (e: any) => setAutoDeleteDay(parseInt(e.target.value) || 0),
                className: numericCls,
              }),
            ),
          ),
          h('div', { className: hintCls },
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

      // ── 4. Region ────────────────────────────────────────────────────────
      h('label', { className: 'flex flex-col gap-1' },
        h('span', { className: labelCls }, 'Region'),
        h('select', { value: region, onChange: (e: any) => setRegion(e.target.value), className: inputCls },
          h('option', { value: '' }, 'automatic'),
          regions.map(r => h('option', { key: r.region, value: r.region },
            r.label || r.region,
          )),
        ),
      ),

      // ── 5. Volumes (only when caller has any available) ─────────────────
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
                        className: inputCls + ' font-mono flex-1',
                      }),
                      h('input', {
                        value: p.value, onChange: (e: any) => updatePair(i, 'value', e.target.value),
                        placeholder: 'value', spellCheck: false, autoComplete: 'off',
                        className: inputCls + ' font-mono flex-1',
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
                    rows: 14, className: inputCls + ' font-mono',
                  }),
            )
          : h('div', { className: 'flex flex-col gap-1.5' },
              h('span', { className: labelCls }, 'Metadata · JSON'),
              h('textarea', {
                value: metadataRaw, onChange: (e: any) => setMetadataRaw(e.target.value),
                placeholder: '{"runId": "…"}',
                rows: 14, className: inputCls + ' font-mono',
              }),
              h('span', { className: hintCls }, 'Arbitrary JSON stored on the sandbox — returned by the API and shown in its detail panel.'),
            ),
      ),
    ),
  );
}
