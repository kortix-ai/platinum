// @ts-nocheck — verbatim React.createElement port matching the dashboard's
// untyped style (see page.tsx header). Strict types come in the redesign pass.
'use client';

// ── Browsers (dashboard tab) ────────────────────────────────────────────────
// Drives /v1/browsers: one browser = one sandbox running a headless Chromium,
// reachable over a CDP WebSocket URL. Gated on me.features.browsersEnabled.
//
// ISOLATED + REMOVABLE: this file, the import + `tab === 'browsers'` branch,
// the TAB_META entry, the `globe` icon and one sidebar entry in page.tsx are
// the whole frontend footprint. Generic primitives arrive through the `ui` prop.
//
// The CDP URL is a secret (its token grants control of the browser). It is only
// fetched on click, held in component state, never written to the list, to
// storage or to the console.

import React, { useEffect, useState, useCallback } from 'react';

const h = React.createElement as any;

const TRANSITIONAL = new Set(['starting', 'pausing', 'resuming']);

// running = run style, paused = stopped style, failed = error, in flight = muted.
const badgeClass = (s) =>
  s === 'running' ? 'b-run' : s === 'paused' ? 'b-stop' : s === 'failed' ? 'b-err' : 'b-mut';

const label = (b) => b.name || b.id;

const errText = (e) => String(e?.body?.error || e?.message || e);

function fmtExpiry(iso) {
  if (!iso) return '';
  const t = new Date(iso);
  return Number.isNaN(t.getTime()) ? '' : t.toLocaleString();
}

// ── live viewer slot ────────────────────────────────────────────────────────
// Self-contained. Renders nothing unless `src` is a non-empty string. The
// orchestrator wires the final URL (derived from the CDP URL host) or removes
// this component and its single call site in BrowserDrawer.
function LiveViewer({ src }) {
  if (!src) return null;
  return h('div', { className: 'mt-6' },
    h('div', { className: 'text-[13px] text-zinc-300 mb-2' }, 'Live view'),
    h('iframe', {
      src, title: 'Live browser view', loading: 'lazy',
      className: 'frame w-full', style: { height: 360, border: 0 },
      referrerPolicy: 'no-referrer',
    }));
}

// ── connect block ───────────────────────────────────────────────────────────
function ConnectBlock({ api, ui, browser, onRotated, liveViewUrl }) {
  const { confirm, toast } = ui;
  const [cdp, setCdp] = useState(null);       // { cdp_url, expires_at } — secret, state only
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  // A different browser, or a state change that kills every socket, drops the URL.
  useEffect(() => { setCdp(null); setErr(''); }, [browser.id]);

  const fetchUrl = async (body) => {
    setBusy(true); setErr('');
    try {
      const r = await api.post(`/v1/browsers/${browser.id}/cdp-url`, body, { quiet: true });
      setCdp({ cdp_url: r.cdp_url, expires_at: r.expires_at });
      return true;
    } catch (e) { setErr(errText(e)); return false; }
    finally { setBusy(false); }
  };

  const rotate = async () => {
    if (!await confirm({
      title: 'Rotate connection URL?',
      body: 'Every existing URL for this browser stops working. Anything connected with an old URL must reconnect.',
      confirmLabel: 'Rotate', danger: true,
    })) return;
    if (await fetchUrl({ rotate: true })) { toast.success('connection URL rotated'); onRotated?.(); }
  };

  const snippet = 'const browser = await chromium.connectOverCDP(cdpUrl);';
  const viewer = cdp && liveViewUrl ? liveViewUrl(cdp.cdp_url) : null;

  return h('div', { className: 'mt-6' },
    h('div', { className: 'flex items-center gap-2 mb-2' },
      h('div', { className: 'text-[13px] text-zinc-300 flex-1' }, 'Connect'),
      browser.status === 'running' && h('button', { className: 'btn-ghost text-[11px]', disabled: busy, onClick: rotate }, 'Rotate'),
      h('button', { className: 'btn-primary', disabled: busy || browser.status === 'failed', onClick: () => fetchUrl({}) },
        busy ? 'working…' : cdp ? 'Refresh URL' : 'Get CDP URL'),
    ),
    err && h('div', { className: 'text-[12px] text-red-300 mb-2' }, err),
    cdp && h(React.Fragment, null,
      h('div', { className: 'flex items-center gap-2' },
        h('input', { readOnly: true, value: cdp.cdp_url, spellCheck: false, autoComplete: 'off',
          onFocus: (e) => e.target.select(), className: 'input font-mono flex-1', style: { minWidth: 0 } }),
        h(ui.CopyButton, { value: cdp.cdp_url }),
      ),
      cdp.expires_at && h('div', { className: 'text-[12px] text-zinc-500 mt-1.5' }, 'expires ' + fmtExpiry(cdp.expires_at)),
      h('pre', { className: 'frame text-[12px] font-mono text-zinc-300 p-3 mt-3 overflow-x-auto' }, snippet),
    ),
    // Live viewer slot: nothing renders unless liveViewUrl(cdpUrl) returns a URL.
    h(LiveViewer, { src: viewer }),
  );
}

// ── detail drawer ───────────────────────────────────────────────────────────
function BrowserDrawer({ api, ui, id, onClose, onChanged, liveViewUrl, act, pending }) {
  const { Drawer, confirm } = ui;
  const [b, setB] = useState(null);
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    api.get(`/v1/browsers/${id}`, { quiet: true })
      .then((r) => { if (!cancelled) { setB(r); setErr(''); } })
      .catch((e) => { if (!cancelled) setErr(errText(e)); });
    return () => { cancelled = true; };
  }, [api, id, tick, pending]);

  useEffect(() => {
    if (!b || !TRANSITIONAL.has(b.status)) return;
    const t = setInterval(() => setTick((x) => x + 1), 3000);
    return () => clearInterval(t);
  }, [b]);

  const row = (k, v) => h('div', { key: k, className: 'flex items-baseline gap-3 py-1.5 text-[13px]' },
    h('div', { className: 'w-24 shrink-0 text-zinc-500' }, k),
    h('div', { className: 'min-w-0 flex-1 text-zinc-200 break-all' }, v));
  const idRow = (k, v) => v ? row(k, h('span', { className: 'inline-flex items-center gap-2' },
    h('span', { className: 'font-mono' }, v), h(ui.CopyButton, { value: v }))) : null;

  const busy = pending[id];
  return h(Drawer, { title: b ? label(b) : 'Browser', onClose },
    err && h('div', { className: 'text-[13px] text-red-300' }, err),
    !b && !err && h('div', { className: 'text-[13px] text-zinc-500' }, 'loading…'),
    b && h(React.Fragment, null,
      row('id', h('span', { className: 'inline-flex items-center gap-2' }, h('span', { className: 'font-mono' }, b.id), h(ui.CopyButton, { value: b.id }))),
      row('status', h('span', { className: 'badge ' + badgeClass(b.status) }, busy || b.status)),
      idRow('sandbox', b.sandbox_id),
      b.region && row('region', b.region),
      row('created', ui.fmtDate(b.created_at)),
      b.status === 'failed' && b.last_error && row('error', h('span', { className: 'text-red-300' }, b.last_error)),
      h('div', { className: 'flex items-center gap-2 mt-4' },
        b.status === 'running' && h('button', { className: 'btn-ghost', disabled: !!busy, onClick: () => act(b, 'pause') }, 'Pause'),
        b.status === 'paused' && h('button', { className: 'btn-ghost', disabled: !!busy, onClick: () => act(b, 'resume') }, 'Resume'),
        h('button', { className: 'btn-danger', disabled: !!busy, onClick: async () => { if (await act(b, 'delete')) onClose(); } }, 'Delete'),
      ),
      h(ConnectBlock, { api, ui, browser: b, liveViewUrl, onRotated: () => setTick((x) => x + 1) }),
    ),
  );
}

// ── new browser modal ───────────────────────────────────────────────────────
function NewBrowserModal({ api, ui, onClose, onCreated }) {
  const { Modal, Field, toast } = ui;
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const create = async () => {
    setBusy(true); setErr('');
    try {
      const body = name.trim() ? { name: name.trim() } : {};
      // Creation waits server-side (up to ~90 s) for Chromium to be reachable.
      const r = await api.post('/v1/browsers', body, { quiet: true });
      toast.success('browser ready');
      onCreated(r);
    } catch (e) { setErr(errText(e)); setBusy(false); }
  };

  return h(Modal, {
    title: 'New browser',
    onClose: busy ? () => {} : onClose,
    footer: h(React.Fragment, null,
      h('button', { className: 'btn-ghost', disabled: busy, onClick: onClose }, 'Cancel'),
      h('button', { className: 'btn-primary', disabled: busy, onClick: create }, busy ? 'Starting browser…' : 'Create'),
    ),
  },
    h(Field, { label: 'Name (optional)' },
      h('input', { className: 'input w-full', value: name, disabled: busy, maxLength: 64, autoFocus: true,
        placeholder: 'checkout-bot', onChange: (e) => setName(e.target.value),
        onKeyDown: (e) => { if (e.key === 'Enter' && !busy) create(); } })),
    busy && h('div', { className: 'text-[12px] text-zinc-500' }, 'This can take up to a minute and a half.'),
    err && h('div', { className: 'text-[12px] text-red-300 mt-2' }, err),
  );
}

// ── tab ─────────────────────────────────────────────────────────────────────
// `liveViewUrl` (optional): (cdpUrl) => string | null. When it returns a URL the
// detail drawer embeds it as the live view; absent => no live view.
export function BrowsersTab({ api, me, ui, liveViewUrl }) {
  const { Ico, confirm, toast, fmtDate, Field, SkelRows, EmptyState, EaArt, IconBtn } = ui;
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(0);
  const [showNew, setShowNew] = useState(false);
  const [openId, setOpenId] = useState(null);
  const [pending, setPending] = useState({});   // id -> 'pausing…' | 'resuming…' | 'deleting…'

  const reload = useCallback(() => setTick((x) => x + 1), []);

  useEffect(() => {
    let cancelled = false;
    api.get('/v1/browsers?limit=100', { quiet: true })
      .then((r) => { if (!cancelled) { setRows(r?.rows || []); setErr(''); } })
      .catch((e) => { if (!cancelled) setErr(errText(e)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [api, tick]);

  // Poll while any row is in flight.
  useEffect(() => {
    if (!rows.some((b) => TRANSITIONAL.has(b.status))) return;
    const t = setInterval(reload, 3000);
    return () => clearInterval(t);
  }, [rows, reload]);

  const setBusy = (id, v) => setPending((p) => { const n = { ...p }; if (v) n[id] = v; else delete n[id]; return n; });

  // Returns true when the action went through.
  const act = async (b, kind) => {
    if (kind === 'delete') {
      if (!await confirm({
        title: `Delete browser "${label(b)}"?`,
        body: 'The browser and its profile (cookies, logins, storage) are deleted permanently. This cannot be undone.',
        confirmLabel: 'Delete', danger: true,
      })) return false;
    }
    setBusy(b.id, kind === 'pause' ? 'pausing…' : kind === 'resume' ? 'resuming…' : 'deleting…');
    try {
      if (kind === 'delete') await api.del(`/v1/browsers/${b.id}`, { quiet: true });
      else await api.post(`/v1/browsers/${b.id}/${kind}`, {}, { quiet: true });
      return true;
    } catch (e) { toast.error(errText(e)); return false; }
    finally { setBusy(b.id, null); reload(); }
  };

  const cols = 5;
  return h(React.Fragment, null,
    h('div', { className: 'flex items-center gap-2 mb-4' },
      h('div', { className: 'flex-1' }),
      h('button', { className: 'btn-primary whitespace-nowrap', onClick: () => setShowNew(true) }, 'New browser'),
    ),
    err && h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[13px] px-3 py-2 mb-4' }, err),

    !loading && rows.length === 0 && !err
      ? h(EmptyState, {
          art: EaArt.cube(), title: 'No browsers yet',
          hint: 'A browser is a headless Chromium you drive over CDP, with a profile that persists across pauses.',
          action: h('button', { className: 'btn-primary', onClick: () => setShowNew(true) }, 'New browser'),
        })
      : h('div', { className: 'frame overflow-x-auto' },
          h('table', { className: 'w-full data-table' },
            h('thead', { className: 'bg-zinc-950 text-zinc-500' },
              h('tr', null,
                h('th', null, 'browser'), h('th', null, 'status'), h('th', null, 'region'), h('th', null, 'created'),
                h('th', { className: 'text-right' }, 'actions'))),
            h('tbody', { className: 'divide-y divide-zinc-900' },
              loading && rows.length === 0
                ? h('tr', null, h('td', { colSpan: cols, className: 'py-8 text-center text-zinc-500' }, 'loading…'))
                : rows.map((b) => {
                    const busy = pending[b.id];
                    return h('tr', { key: b.id, className: 'cursor-pointer hover:bg-zinc-950/40', onClick: () => setOpenId(b.id) },
                      h('td', { className: 'text-zinc-200 ' + (b.name ? '' : 'font-mono text-[13px]') }, label(b)),
                      h('td', null, h('span', { className: 'badge ' + badgeClass(b.status) }, busy || b.status)),
                      h('td', { className: 'text-zinc-400 text-[13px]' }, b.region || '—'),
                      h('td', { className: 'text-zinc-500 text-[13px] whitespace-nowrap' }, fmtDate(b.created_at)),
                      h('td', { className: 'text-right whitespace-nowrap', onClick: (e) => e.stopPropagation() },
                        b.status === 'running' && h(IconBtn, { icon: 'pause', label: 'pause', disabled: !!busy, onClick: () => act(b, 'pause') }),
                        b.status === 'paused' && h(IconBtn, { icon: 'resume', label: 'resume', disabled: !!busy, onClick: () => act(b, 'resume') }),
                        h(IconBtn, { icon: 'trash', label: 'delete', danger: true, disabled: busy === 'deleting…', onClick: () => act(b, 'delete') }),
                      ));
                  })))),

    showNew && h(NewBrowserModal, { api, ui, onClose: () => setShowNew(false),
      onCreated: () => { setShowNew(false); reload(); } }),
    openId && h(BrowserDrawer, { api, ui, id: openId, liveViewUrl, act, pending,
      onClose: () => setOpenId(null), onChanged: reload }),
  );
}
