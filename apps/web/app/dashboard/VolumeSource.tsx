'use client';
// A volume's connected bucket: the provider picker and fields to connect one
// (in the create wizard and on an existing volume), the chip a list row shows,
// and the rail section of the volume page with its sync state and actions
// (sync in either direction, disconnect). Same primitives and tokens as
// VolumesTab; flat, keylines only.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { WarningCircle as CircleAlert, CheckCircle as CircleCheck, Cloud, CloudArrowDown as CloudDownload, CloudArrowUp as CloudUpload, Database, Folder, Globe, Key as KeyRound, LinkSimple as Link2, CircleNotch as LoaderCircle, Lock, Plug, Plugs as Unplug } from '@phosphor-icons/react';
import { ProviderLogo } from '@/components/provider-logos';
import { Autocomplete, AutocompleteEmpty, AutocompleteInput, AutocompleteItem, AutocompleteList, AutocompletePopup } from '@/components/base/autocomplete';
import { usePortalContainer } from '@/components/ui/portal';
import { bucketRegions } from '@/lib/bucket-regions';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/field';
import {
  SOURCE_PROVIDERS, emptySourceForm, runSummary, sourceBody, sourceFormError, sourceLabel, sourceProviderLabel, volErrorText, volPath, withProvider,
  type SourceForm, type SourceProviderId,
} from '@/lib/volumes';
const h = React.createElement as any;

const fieldCls = 'w-full';
/** A field label with a small muted leading icon. */
export const iconLabelCls = 'flex items-center gap-1.5 text-[11px] uppercase tracking-wider text-zinc-500 mb-1.5';
export const labelIcon = (Icon: any) => h(Icon, { size: 12, strokeWidth: 1.75, className: 'shrink-0 text-zinc-600', 'aria-hidden': true });

export type TestState = { state: 'idle' | 'testing' | 'ok' | 'error'; text?: string };

/** One card per provider, its logo in brand colour once picked or hovered. A radiogroup with arrow keys. */
export function ProviderPicker({ value, onPick, disabled }: { value: SourceProviderId; onPick: (id: SourceProviderId) => void; disabled?: boolean }) {
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const ids = SOURCE_PROVIDERS.map((p) => p.id);
  const onKeyDown = (e: React.KeyboardEvent) => {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = ids[(ids.indexOf(value) + step + ids.length) % ids.length];
    onPick(next);
    refs.current[next]?.focus();
  };
  return h('div', { role: 'radiogroup', 'aria-label': 'Provider', onKeyDown, className: 'grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-5 gap-2' },
    SOURCE_PROVIDERS.map((p) => {
      const on = p.id === value;
      return h('button', {
        key: p.id, type: 'button', role: 'radio', 'aria-checked': on, tabIndex: on ? 0 : -1, disabled,
        ref: (el: HTMLButtonElement | null) => { refs.current[p.id] = el; },
        onClick: () => onPick(p.id),
        className: 'group relative flex flex-col items-center justify-center gap-2.5 h-[92px] px-2 border text-center transition-colors '
          + 'disabled:opacity-50 '
          // Picked: the accent edge, a faint accent wash and an accent check, like the other choice cards.
          + (on ? 'dx-pick-on text-zinc-100' : 'border-zinc-800 text-zinc-400 hover:border-zinc-600 hover:text-zinc-200'),
      },
        on && h(CircleCheck, { size: 13, strokeWidth: 2, className: 'absolute top-2 right-2 dx-pick-check', 'aria-hidden': true }),
        h('span', { className: 'flex h-7 items-center justify-center transition-[filter,opacity] ' + (on ? '' : 'grayscale opacity-70 group-hover:grayscale-0 group-hover:opacity-100') },
          h(ProviderLogo, { id: p.id, size: 26 })),
        h('span', { className: 'text-[11.5px] leading-tight' }, p.label));
    }));
}

function BucketRegion({ value, custom, disabled, onChange }: {
  value: string; custom: boolean; disabled?: boolean; onChange: (code: string) => void;
}) {
  const container = usePortalContainer();
  const regions = custom ? [{ code: 'auto', name: 'Automatic' }, ...bucketRegions] : bucketRegions;
  // Opening an already selected code should show all the alternatives.
  const [searching, setSearching] = useState(false);
  return (
    <Autocomplete items={regions} value={value} disabled={disabled}
      onValueChange={(code, details) => { setSearching(details.reason === 'input-change'); onChange(code); }}
      onOpenChange={open => { if (!open) setSearching(false); }}
      openOnInputClick autoHighlight={searching} itemToStringValue={r => r.code}
      filter={(r, query) => !searching || (r.name + ' ' + r.code).toLowerCase().includes(query.trim().toLowerCase())}>
      <AutocompleteInput id="src-region" showTrigger spellCheck={false} autoComplete="off"
        triggerProps={{ 'aria-label': 'Show regions' }} onFocus={e => e.currentTarget.select()}
        placeholder={custom ? 'Search or enter a region code' : 'Search by name or code'} />
      <AutocompletePopup portalProps={{ container }} aria-label="Regions">
        <AutocompleteEmpty>{custom ? 'Use the entered region code' : 'No matching region'}</AutocompleteEmpty>
        <AutocompleteList>
          {region => (
            <AutocompleteItem key={region.code} value={region} className="gap-3 text-[13px]">
              <span>{region.name}</span>
              <span className="ms-auto font-mono text-xs text-muted-foreground">{region.code}</span>
            </AutocompleteItem>
          )}
        </AutocompleteList>
      </AutocompletePopup>
    </Autocomplete>
  );
}

/**
 * The provider, the bucket fields and Test connection. `value`/`onChange`
 * hold the form; `api` runs the test, whose outcome `onTest` reports.
 */
export function BucketFields({ api, value, onChange, disabled, onTest }: {
  api: any; value: SourceForm; onChange: (f: SourceForm) => void; disabled?: boolean; onTest?: (t: TestState) => void;
}) {
  const [test, setTestRaw] = useState<TestState>({ state: 'idle' });
  const setTest = (t: TestState) => { setTestRaw(t); onTest?.(t); };
  const p = SOURCE_PROVIDERS.find((x) => x.id === value.provider)!;
  const set = (k: keyof SourceForm) => (e: any) => { setTest({ state: 'idle' }); onChange({ ...value, [k]: e.target.value }); };
  const formErr = sourceFormError(value);
  const run = async () => {
    if (formErr) return setTest({ state: 'error', text: formErr });
    setTest({ state: 'testing' });
    try {
      const r = await api.post('/v1/volumes/sources/test', { source: sourceBody(value) }, { quiet: true });
      setTest({ state: 'ok', text: r?.objects_found ? `Connected. ${r.objects_found}${r.more ? '+' : ''} objects found.` : 'Connected. No objects under this prefix yet.' });
    } catch (e: any) { setTest({ state: 'error', text: volErrorText(e) }); }
  };
  // Keep browsers and password managers out: Chrome filled a saved email into the access key.
  const noFill = { 'data-1p-ignore': 'true', 'data-lpignore': 'true', 'data-bwignore': 'true' };
  const input = (id: string, k: keyof SourceForm, props: any = {}) => h(Input, {
    id, value: value[k], onChange: set(k), disabled, spellCheck: false, autoComplete: 'off', className: fieldCls, ...props,
  });
  const label = (htmlFor: string, Icon: any, text: string) => h('label', { className: iconLabelCls, htmlFor }, labelIcon(Icon), text);
  const testing = test.state === 'testing';
  return h('div', { className: 'flex flex-col gap-4' },
    h('div', null,
      h('div', { className: iconLabelCls }, labelIcon(Cloud), 'Provider'),
      h(ProviderPicker, { value: value.provider, disabled, onPick: (id: SourceProviderId) => { setTest({ state: 'idle' }); onChange(withProvider(value, id)); } })),
    h('div', { className: 'grid grid-cols-1 sm:grid-cols-2 gap-3' },
      h('div', null, label('src-bucket', Database, 'Bucket'), input('src-bucket', 'bucket', { placeholder: 'my-bucket' })),
      h('div', null, label('src-prefix', Folder, 'Prefix'), input('src-prefix', 'prefix', { placeholder: 'optional, e.g. datasets/' }))),
    p.region !== null
      ? h('div', { className: p.endpoint === '' ? 'grid grid-cols-1 sm:grid-cols-2 gap-3' : '' },
          h('div', null, label('src-region', Globe, 'Region'), h(BucketRegion, {
            key: p.id, value: value.region, custom: p.id === 'custom', disabled,
            onChange: (region: string) => { setTest({ state: 'idle' }); onChange({ ...value, region }); },
          })),
          p.endpoint === '' && h('div', null, label('src-endpoint', Link2, 'Endpoint'), input('src-endpoint', 'endpoint', { placeholder: p.endpointHint })))
      : h('div', null, label('src-endpoint', Link2, 'Endpoint'),
          input('src-endpoint', 'endpoint', p.endpoint === '' ? { placeholder: p.endpointHint } : { readOnly: true, className: fieldCls })),
    h('div', { className: 'grid grid-cols-1 sm:grid-cols-2 gap-3' },
      h('div', null, label('src-key', KeyRound, 'Access key'), input('src-key', 'accessKeyId', { placeholder: 'AKIA…', ...noFill })),
      h('div', null, label('src-secret', Lock, 'Secret'), input('src-secret', 'secretAccessKey', { type: 'password', placeholder: 'Secret access key', autoComplete: 'new-password', ...noFill }))),
    h('div', { className: 'flex items-center gap-3 min-h-[32px]' },
      h(Button, { variant: 'secondary', className: 'shrink-0', onClick: run, disabled: disabled || testing },
        testing
          ? h(LoaderCircle, { size: 13, strokeWidth: 1.75, className: 'animate-spin motion-reduce:animate-none', 'aria-hidden': true })
          : h(Plug, { size: 13, strokeWidth: 1.75, 'aria-hidden': true }),
        testing ? 'Testing…' : test.state === 'ok' ? 'Test again' : 'Test connection'),
      test.text && h('span', { className: 'flex items-center gap-1.5 text-[12px] min-w-0 ' + (test.state === 'ok' ? 'text-emerald-300' : 'text-red-300'), role: 'status' },
        h(test.state === 'ok' ? CircleCheck : CircleAlert, { size: 13, strokeWidth: 1.75, className: 'shrink-0', 'aria-hidden': true }),
        h('span', { className: 'min-w-0 break-words' }, test.text))));
}

const busyState = (s: any) => s?.state === 'importing' || s?.state === 'exporting';

/** A dot for a bucket's sync state: steady when ready, pulsing while a run moves, red on error. */
function SyncDot({ s }: { s: any }) {
  const tone = s.state === 'error' ? 'bg-red-400' : busyState(s) ? 'bg-sky-300 animate-pulse motion-reduce:animate-none' : 'bg-emerald-400';
  return h('span', { className: 'inline-block h-1.5 w-1.5 rounded-full shrink-0 ' + tone, 'aria-hidden': true });
}
const stateWord = (s: any) => s.state === 'importing' ? 'Importing' : s.state === 'exporting' ? 'Exporting' : s.state === 'error' ? 'Sync error' : 'In sync';

/** A list row's bucket: the provider's logo and the bucket's name, with a dot while it syncs or when it failed. */
export function SourceChip({ source }: { source: any }) {
  if (!source) return null;
  const quiet = !busyState(source) && source.state !== 'error';
  return h('span', {
    className: 'inline-flex items-center gap-1.5 ml-2.5 shrink min-w-0 max-w-[220px] border border-zinc-800 px-1.5 h-[20px] font-mono text-[11px] text-zinc-400',
    title: `${sourceProviderLabel(source.provider)} · ${sourceLabel(source)} · ${stateWord(source).toLowerCase()}`,
  },
    h(ProviderLogo, { id: source.provider, size: 12 }),
    h('span', { className: 'truncate' }, source.bucket),
    !quiet && h(SyncDot, { s: source }));
}

/** Connect a bucket to an existing volume. */
function ConnectModal({ api, ui, vol, onClose, onDone }: any) {
  const { Modal } = ui;
  const [form, setForm] = useState<SourceForm>(emptySourceForm());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const formErr = sourceFormError(form);
  const submit = async () => {
    if (formErr || busy) return;
    setBusy(true); setErr('');
    try { onDone(await api.post(volPath(vol, '/source'), sourceBody(form), { quiet: true })); }
    catch (e: any) { setErr(volErrorText(e)); setBusy(false); }
  };
  const footer = h(React.Fragment, null,
    h(Button, { variant: 'ghost', size: 'sm', onClick: onClose, disabled: busy }, 'Cancel'),
    h(Button, { variant: 'accent', onClick: submit, disabled: busy || !!formErr }, busy ? 'Connecting…' : 'Connect and import'));
  return h(Modal, { title: 'Connect a bucket', subtitle: 'Its objects are copied in as files. Changed files can be copied back.', onClose: () => { if (!busy) onClose(); }, footer, wide: true },
    h('div', { className: 'flex flex-col gap-3' },
      h(BucketFields, { api, value: form, onChange: setForm, disabled: busy }),
      err ? h('div', { className: 'text-[12px] text-red-300' }, err) : null));
}

/** A rail section: a small icon heading, an optional right-hand count or action, then the body. */
export function RailSection({ icon, title, right, children }: { icon: any; title: string; right?: any; children?: any }) {
  return h('section', { className: 'px-5 py-4 border-b border-zinc-900 last:border-b-0' },
    h('div', { className: 'flex items-center gap-2 mb-3 text-[11px] uppercase tracking-wider text-zinc-500' },
      h(icon, { size: 13, strokeWidth: 1.75, className: 'text-zinc-600 shrink-0', 'aria-hidden': true }),
      h('span', null, title),
      right != null && h('span', { className: 'ml-auto normal-case tracking-normal text-[12px] text-zinc-500 flex items-center gap-1' }, right)),
    children);
}

/** The rail's Bucket section: the connected bucket, its sync state and actions, or a way to connect one. */
export function SourceSection({ api, ui, vol, initial, onChanged }: any) {
  const { confirm, toast, fmtDate } = ui;
  const [s, setS] = useState<any | null | undefined>(initial === undefined ? undefined : initial);
  const [connecting, setConnecting] = useState(false);
  const [busy, setBusy] = useState('');
  const load = useCallback(async () => {
    try { setS(await api.get(volPath(vol, '/source'), { quiet: true })); }
    catch (e: any) { if (e?.status === 404 || e?.body?.code === 'source_not_found') setS(null); }
  }, [api, vol]);
  useEffect(() => { load(); }, [load]);
  // A run moves on its own; follow it while one is going.
  useEffect(() => {
    if (!busyState(s)) return;
    const t = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 2000);
    return () => clearInterval(t);
  }, [s, load]);
  const prevState = useRef<string | null>(null);
  useEffect(() => {
    if (prevState.current && (prevState.current === 'importing' || prevState.current === 'exporting') && s && s.state !== prevState.current) onChanged?.();
    prevState.current = s?.state ?? null;
  }, [s, onChanged]);

  const sync = async (direction: 'import' | 'export') => {
    setBusy(direction);
    try { await api.post(volPath(vol, '/source/sync'), { direction }, { quiet: true }); await load(); }
    catch (e: any) { toast.error(volErrorText(e)); }
    finally { setBusy(''); }
  };
  const disconnect = async () => {
    const ok = await confirm({
      title: `Disconnect ${s.bucket}?`,
      body: 'Syncing stops and the keys are forgotten. The files stay in the volume and the objects stay in the bucket.',
      confirmLabel: 'Disconnect', danger: true,
      action: () => api.del(volPath(vol, '/source'), { quiet: true }).catch((e: any) => { throw new Error(volErrorText(e)); }),
    });
    if (!ok) return;
    toast.success('Disconnected');
    setS(null);
  };

  if (s === undefined) return h(RailSection, { icon: Cloud, title: 'Bucket' }, h('span', { className: 'skeleton skel-line block', style: { width: 180 } }));
  if (s === null) {
    return h(RailSection, { icon: Cloud, title: 'Bucket' },
      h('p', { className: 'text-[12.5px] text-zinc-500 leading-relaxed' }, 'Keep this volume in sync with a bucket you already have.'),
      h('div', { className: 'flex items-center gap-3 mt-3', 'aria-hidden': true },
        ...SOURCE_PROVIDERS.map((p) => h(ProviderLogo, { key: p.id, id: p.id, size: 16 }))),
      h(Button, { variant: 'secondary', className: 'mt-3', onClick: () => setConnecting(true) },
        h(Plug, { size: 13, strokeWidth: 1.75, 'aria-hidden': true }), 'Connect'),
      connecting && h(ConnectModal, { api, ui, vol, onClose: () => setConnecting(false), onDone: (v: any) => { setConnecting(false); setS(v); toast.success('Connected; importing'); } }));
  }
  const running = busyState(s);
  const last = s.last_run;
  const lastAt = [s.last_import_at, s.last_export_at].filter(Boolean).sort().pop();
  const act = (Icon: any, label: string, fn: () => void, off: boolean, danger = false, cls = '') => h(Button, {
    variant: danger ? 'danger' : 'ghost', size: 'sm', className: cls || undefined, onClick: fn, disabled: off,
  }, h(Icon, { size: 13, strokeWidth: 1.75, 'aria-hidden': true }), label);
  return h(RailSection, { icon: Cloud, title: 'Bucket' },
    h('div', { className: 'flex items-center gap-3 min-w-0' },
      h(ProviderLogo, { id: s.provider, size: 22 }),
      h('div', { className: 'min-w-0' },
        h('div', { className: 'text-[13px] text-zinc-100 truncate' }, sourceProviderLabel(s.provider)),
        h('div', { className: 'font-mono text-[11.5px] text-zinc-500 truncate', title: `${sourceLabel(s)} · ${s.endpoint ?? ''}` }, sourceLabel(s)))),
    h('div', { className: 'flex items-center gap-2 mt-3 text-[12px] text-zinc-400', title: s.error?.message },
      h(SyncDot, { s }), stateWord(s),
      h('span', { className: 'ml-auto text-zinc-500 whitespace-nowrap' }, lastAt ? `last sync ${fmtDate(lastAt)}` : 'never synced')),
    last && h('div', { className: 'mt-1.5 text-[12px] text-zinc-500 tabular-nums break-words' }, `${last.direction === 'export' ? 'Export' : 'Import'}: ${runSummary(last)}`),
    s.error?.message && h('div', { className: 'text-[12px] text-red-300 mt-1.5 break-words' }, s.error.message),
    last?.conflicts > 0 && h('ul', { className: 'mt-1.5 max-h-32 overflow-y-auto' },
      (last.problems || []).filter((p: any) => /both/.test(p.reason)).slice(0, 20).map((p: any) =>
        h('li', { key: p.path, className: 'font-mono text-[11.5px] text-amber-300/90 truncate', title: p.reason }, p.path))),
    h('div', { className: 'flex flex-wrap items-center gap-1 mt-2 -ml-2' },
      act(CloudDownload, busy === 'import' ? 'Starting…' : 'Import', () => sync('import'), running || !!busy),
      act(CloudUpload, busy === 'export' ? 'Starting…' : 'Export', () => sync('export'), running || !!busy),
      act(Unplug, 'Disconnect', disconnect, running, true, 'ml-auto')));
}
