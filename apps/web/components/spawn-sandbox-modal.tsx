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
  hosts: number;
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
}

function Modal({ title, subtitle, onClose, children, footer, wide }: any) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose?.(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  return h('div', {
    className: 'fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-6',
    onClick: onClose,
  },
    h('div', {
      onClick: (e: any) => e.stopPropagation(),
      // Cap the panel to the viewport and lay it out as a column so the header
      // + footer stay pinned while a tall form scrolls inside its own body —
      // otherwise a form taller than the screen overflows past `items-center`
      // and clips both the title and the action buttons with no way to reach
      // them. 90vh leaves room for the p-6 backdrop padding on short screens.
      className: 'w-full bg-zinc-950 border border-zinc-800 flex flex-col max-h-[90vh] overflow-hidden',
      style: { maxWidth: wide ? '900px' : '640px' },
    },
      h('div', { className: 'shrink-0 flex items-center justify-between gap-3 px-4 py-3 border-b border-zinc-800' },
        h('div', null,
          h('div', { className: 'text-zinc-100 text-[15px]' }, title),
          subtitle && h('div', { className: 'text-zinc-500 text-[12px] mt-0.5' }, subtitle),
        ),
        h('button', {
          onClick: onClose,
          className: 'w-7 h-7 inline-flex items-center justify-center text-zinc-500 hover:text-zinc-100 text-[18px]',
          'aria-label': 'close',
        }, '×'),
      ),
      h('div', { className: 'p-4 flex-1 min-h-0 overflow-y-auto' }, children),
      footer && h('div', { className: 'shrink-0 px-4 py-3 border-t border-zinc-800 flex items-center justify-end gap-2' }, footer),
    ),
  );
}

const inputCls   = 'w-full bg-black border border-zinc-800 hover:border-zinc-700 focus:border-zinc-300 px-2.5 py-1.5 text-xs outline-none focus:ring-1 focus:ring-zinc-200/30';
const numericCls = inputCls + ' text-right font-mono';
const labelCls   = 'text-[11px] uppercase tracking-wider text-zinc-500';
const hintCls    = 'text-[10px] text-zinc-600 leading-snug';

export function SpawnSandboxModal({
  open,
  onClose,
  onCreated,
  apiPost,
  templates = [],
  regions = [],
  volumes = [],
  gpuEnabled = false,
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
  const [advancedOpen, setAdvancedOpen] = useState(false);

  // Lifecycle — three independent stages mirroring the cost tiers:
  //   running  → compute + disk        (auto_stop_minutes after idle)
  //   stopped  → disk only             (auto_archive_days after stop)
  //   archived → S3 storage bytes only (auto_delete_days after archive)
  // 0 = manual transition. Ephemeral checkbox = Daytona defaults preset.
  const [autoStopMin,    setAutoStopMin]    = useState(0);
  const [autoArchiveDay, setAutoArchiveDay] = useState(0);
  const [autoDeleteDay,  setAutoDeleteDay]  = useState(0);
  const ephemeral =
    autoStopMin === 15 && autoArchiveDay === 7 && autoDeleteDay === 30;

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

  const submit = async () => {
    setErr('');
    let env: any, metadata: any;
    try { env      = envRaw.trim()      ? JSON.parse(envRaw)      : undefined; }
    catch { setErr('env: invalid JSON (use {"KEY":"value"})'); return; }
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
        type: 'persistent',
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
    title: 'Spawn compute unit',
    subtitle: 'Cloud Hypervisor microVM · typically up in ~1 s on a warm pool',
    onClose: () => !busy && onClose?.(),
    wide: true,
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
      }, busy ? 'spawning…' : 'Spawn compute unit'),
    ),
  },
    h('div', { className: 'flex flex-col gap-4' },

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
          'Optional. If blank, the sandbox id is used. Must be unique among your active sandboxes — reusable once one is destroyed.'),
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
            ? h('option', { value: '' }, 'loading templates…')
            : ready.map(t => h('option', { key: t.id, value: t.name },
                t.name +
                (t.orgId ? ' (org)' : ' (global)') +
                (t.region ? ' · ' + t.region : ''),
              )),
        ),
      ),

      // ── 2. Lifecycle ─────────────────────────────────────────────────────
      h('div', { className: 'flex flex-col gap-1' },
        h('span', { className: labelCls }, 'Lifecycle'),
        h('div', { className: 'border border-zinc-800 px-3 py-2 flex flex-col gap-2' },
          h('label', {
            className: 'flex items-start gap-2 text-[12px] cursor-pointer -mx-2 px-2 py-1 hover:bg-zinc-950',
          },
            h('input', {
              type: 'checkbox',
              checked: ephemeral,
              onChange: (e: any) => {
                if (e.target.checked) { setAutoStopMin(15); setAutoArchiveDay(7); setAutoDeleteDay(30); }
                else                  { setAutoStopMin(0);  setAutoArchiveDay(0); setAutoDeleteDay(0); }
              },
              className: 'mt-0.5 accent-amber-500',
            }),
            h('span', { className: 'flex-1' },
              h('span', { className: 'text-zinc-200' }, 'ephemeral preset'),
              h('span', { className: 'text-zinc-500' }, ' · stop 15min · archive 7d · delete 30d'),
            ),
          ),
          h('div', { className: 'grid grid-cols-3 gap-2' },
            h('label', { className: 'flex flex-col gap-0.5' },
              h('span', { className: 'text-[10px] uppercase tracking-wider text-zinc-600' }, 'stop · idle min'),
              h('input', {
                type: 'number', min: 0, max: 43200, value: autoStopMin,
                onChange: (e: any) => setAutoStopMin(parseInt(e.target.value) || 0),
                className: numericCls,
              }),
            ),
            h('label', { className: 'flex flex-col gap-0.5' },
              h('span', { className: 'text-[10px] uppercase tracking-wider text-zinc-600' }, 'archive · stopped d'),
              h('input', {
                type: 'number', min: 0, max: 365, value: autoArchiveDay,
                onChange: (e: any) => setAutoArchiveDay(parseInt(e.target.value) || 0),
                className: numericCls,
              }),
            ),
            h('label', { className: 'flex flex-col gap-0.5' },
              h('span', { className: 'text-[10px] uppercase tracking-wider text-zinc-600' }, 'delete · archived d'),
              h('input', {
                type: 'number', min: 0, max: 365, value: autoDeleteDay,
                onChange: (e: any) => setAutoDeleteDay(parseInt(e.target.value) || 0),
                className: numericCls,
              }),
            ),
          ),
          h('div', { className: hintCls },
            'running → ', autoStopMin > 0 ? `idle ${autoStopMin}m → ` : 'manual stop → ',
            'stopped (disk only) → ',
            autoArchiveDay > 0 ? `${autoArchiveDay}d → ` : 'manual archive → ',
            'archived (S3 only) → ',
            autoDeleteDay > 0 ? `${autoDeleteDay}d → ` : 'manual delete → ',
            'deleted',
          ),
          h('div', { className: 'text-[10px] text-zinc-600 leading-snug' },
            'activity that resets auto-stop: preview HTTP/WS, exec, terminal, fs ops · not background processes',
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
          h('option', { value: '' }, 'any (scheduler picks the best fit)'),
          regions.map(r => h('option', { key: r.region, value: r.region },
            r.region + ' · ' + r.hosts + ' host' + (r.hosts === 1 ? '' : 's'),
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

      // ── 6. Advanced ──────────────────────────────────────────────────────
      h('div', { className: 'flex flex-col gap-1' },
        h('button', {
          type: 'button',
          onClick: () => setAdvancedOpen(o => !o),
          className: 'text-[11px] uppercase tracking-wider text-zinc-500 hover:text-zinc-300 self-start flex items-center gap-1',
        }, advancedOpen ? '▾' : '▸', ' Advanced (env vars · metadata)'),
        advancedOpen && h('div', { className: 'flex flex-col gap-3 mt-1' },
          h('label', { className: 'flex flex-col gap-1' },
            h('span', { className: 'text-[10px] text-zinc-500' }, 'Env vars · JSON'),
            h('textarea', {
              value: envRaw, onChange: (e: any) => setEnvRaw(e.target.value),
              placeholder: '{"OPENAI_API_KEY": "sk-…"}',
              rows: 2,
              className: inputCls + ' font-mono',
            }),
          ),
          h('label', { className: 'flex flex-col gap-1' },
            h('span', { className: 'text-[10px] text-zinc-500' }, 'Metadata · JSON, surfaced on /v1/sandboxes/:id'),
            h('textarea', {
              value: metadataRaw, onChange: (e: any) => setMetadataRaw(e.target.value),
              placeholder: '{"runId": "…"}',
              rows: 2,
              className: inputCls + ' font-mono',
            }),
          ),
        ),
      ),
    ),
  );
}
