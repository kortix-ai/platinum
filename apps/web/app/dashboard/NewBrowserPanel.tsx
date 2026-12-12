// @ts-nocheck — the dashboard's untyped React.createElement style (see page.tsx header), like BrowsersTab.tsx.
'use client';

// ── New browser ─────────────────────────────────────────────────────────────
// A launch screen in two columns. Left, what the browser is: where its traffic exits (a country on a
// globe), the profile it starts from, how long it may run, its switches, a custom proxy, and Advanced
// for the rest. Right, Connect: code for these exact settings in Python, JavaScript or cURL, with the
// client of your choice, and a prompt an AI agent can follow. The footer says what the run costs at
// most, from the API's own prices, and "Launch & open" starts it and opens it in a browser tab of its own.
//
// Every rule lives in pure, tested modules: the form → POST /v1/browsers body and the cost line in
// browser-create.ts, the code in browser-connect.ts, the globe in browser-globe.ts. This file is only
// controls. docs/browsers.md describes each option.

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ArrowSquareOut, CaretDown, Check, CopySimple, GlobeHemisphereWest, HardDrives, MagnifyingGlass, Plus, Robot, Trash,
} from '@phosphor-icons/react';
import { BusyLabel } from '@/components/busy-label';
import { InlineError } from '@/components/inline-error';
import { Button, Segmented } from '@/components/ui/button';
import { Checkbox, Switch } from '@/components/ui/choice';
import { CodeTabs } from '@/components/ui/code-tabs';
import { Alert } from '@/components/ui/feedback';
import { Field, Input, InputGroup, NativeSelect } from '@/components/ui/field';
import { API_ORIGIN, SITE_ORIGIN } from '@/lib/site';
import {
  DEFAULT_FORM, IDLE_MAX, IDLE_PRESETS, MAX_DURATION_MAX, MAX_EXTENSIONS, PASSWORD_ENV, PLATFORMS, PROXY_COUNTRIES, PROXY_STATES, TIMEOUT_PRESETS, VIEWPORT_LIMITS,
  apiHas, buildCreateBody, costLine, countriesByName, countryLabel, countryName, durationLabel, flagOf, regionChoices,
  noLocaleNote, residentialCostLine, residentialNote, startSeconds, timeoutMinutes,
} from './browser-create';
import { CLIENTS, CLIENT_LABEL, KEY_ENV, LANGS, LANG_LABEL, agentPrompt, clientIn, snippet, unavailable } from './browser-connect';
import { between, drawGlobe, easeInOut, viewFor } from './browser-globe';
import './new-browser.css';

const h = React.createElement as any;
const errText = (e) => String(e?.body?.error || e?.message || e);
const isMac = () => typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');

// ── data ────────────────────────────────────────────────────────────────────

/** One GET for the panel: [] or null while it loads or if it fails, so every control still works. */
function useGet(api, path, pick, empty) {
  const [v, setV] = useState(empty);
  useEffect(() => {
    let cancelled = false;
    api.get(path, { quiet: true }).then((r) => { if (!cancelled) setV(pick(r)); }).catch(() => {});
    return () => { cancelled = true; };
  }, [api, path]);
  return v;
}

// ── a searchable dropdown ───────────────────────────────────────────────────
// A button that opens a list with a search field (WAI-ARIA combobox inside a popup). Focus moves into
// the search field; ArrowUp/ArrowDown move, Enter picks, Escape closes and returns to the button, Tab
// closes. Options: { value, label, sub?, icon?, hint? }.

const fold = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

function SearchSelect({ id, labelId, value, options, onChange, placeholder = 'Search', footer, big, invalid, describedBy, renderValue, emptyText = 'No match.' }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const wrap = useRef(null), input = useRef(null), list = useRef(null), button = useRef(null);
  const listId = `${id}-list`;
  const shown = useMemo(() => {
    const f = fold(q.trim());
    return f ? options.filter((o) => fold(o.label).includes(f) || (o.hint && fold(o.hint) === f) || fold(o.value) === f) : options;
  }, [q, options]);
  const current = options.find((o) => o.value === value);
  const icons = options.some((o) => o.icon != null);

  const close = useCallback((focusButton) => { setOpen(false); setQ(''); if (focusButton) button.current?.focus(); }, []);
  useEffect(() => {
    if (!open) return undefined;
    setActive(Math.max(0, shown.findIndex((o) => o.value === value)));
    requestAnimationFrame(() => input.current?.focus());
    const away = (e) => { if (!wrap.current?.contains(e.target)) close(false); };
    document.addEventListener('pointerdown', away, true);
    return () => document.removeEventListener('pointerdown', away, true);
  }, [open]);
  useEffect(() => { if (open) setActive(q ? 0 : Math.max(0, shown.findIndex((o) => o.value === value))); }, [q]);
  useEffect(() => {
    if (open) list.current?.querySelector(`[data-i="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active, open]);

  const pick = (o) => { onChange(o.value); close(true); };
  const onKey = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(shown.length - 1, a + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(0, a - 1)); }
    else if (e.key === 'PageDown') { e.preventDefault(); setActive((a) => Math.min(shown.length - 1, a + 8)); }
    else if (e.key === 'PageUp') { e.preventDefault(); setActive((a) => Math.max(0, a - 8)); }
    else if (e.key === 'Enter') { e.preventDefault(); if (shown[active]) pick(shown[active]); }
    // React's root is the document here (App Router), the same node the drawer listens on for Escape: only
    // stopping the native event's other listeners keeps the drawer open while the list closes.
    else if (e.key === 'Escape') { e.preventDefault(); e.nativeEvent.stopImmediatePropagation(); close(true); }
    else if (e.key === 'Tab') close(false);
  };

  return h('div', { ref: wrap, className: 'nb-select' + (big ? ' big' : '') },
    h('button', {
      ref: button, id, type: 'button', className: 'nb-trigger ui-focus', 'aria-haspopup': 'listbox', 'aria-expanded': open,
      'aria-controls': open ? listId : undefined, 'aria-labelledby': labelId ? `${labelId} ${id}` : undefined,
      'data-invalid': invalid ? '' : undefined, 'aria-describedby': describedBy,
      onClick: () => (open ? close(false) : setOpen(true)),
      onKeyDown: (e) => { if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); setOpen(true); } },
    },
      current?.icon != null && h('span', { className: 'nb-ico', 'aria-hidden': true }, current.icon),
      h('span', { className: 'nb-trigger-text' }, renderValue ? renderValue(current) : current?.label ?? ''),
      h(CaretDown, { size: big ? 18 : 15, className: 'nb-caret', 'aria-hidden': true })),
    open && h('div', { className: 'nb-pop' },
      h('div', { className: 'nb-search' },
        h(MagnifyingGlass, { size: 15, 'aria-hidden': true }),
        h('input', {
          ref: input, value: q, onChange: (e) => setQ(e.target.value), onKeyDown: onKey, placeholder, spellCheck: false, autoComplete: 'off',
          role: 'combobox', 'aria-expanded': true, 'aria-controls': listId, 'aria-autocomplete': 'list',
          'aria-activedescendant': shown[active] ? `${id}-o${active}` : undefined, 'aria-label': placeholder,
        })),
      h('ul', { ref: list, id: listId, role: 'listbox', className: 'nb-list', 'aria-labelledby': labelId },
        shown.length === 0 && h('li', { className: 'nb-empty', role: 'presentation' }, emptyText),
        shown.map((o, i) => h('li', {
          key: o.value || '∅', id: `${id}-o${i}`, 'data-i': i, role: 'option', 'aria-selected': o.value === value,
          className: 'nb-opt' + (i === active ? ' on' : ''),
          onMouseMove: () => setActive(i), onMouseDown: (e) => e.preventDefault(), onClick: () => pick(o),
        },
          icons && h('span', { className: 'nb-ico', 'aria-hidden': true }, o.icon ?? ''),
          h('span', { className: 'nb-opt-text' }, h('span', null, o.label), o.sub && h('span', { className: 'nb-opt-sub' }, o.sub)),
          o.hint && h('span', { className: 'nb-opt-hint' }, o.hint),
          o.value === value && h(Check, { size: 14, className: 'nb-opt-check', 'aria-hidden': true })))),
      footer && h('div', { className: 'nb-pop-foot' }, footer)));
}

// ── the globe ───────────────────────────────────────────────────────────────
// Decorative (the text beside it names the place): aria-hidden. It turns to the country in under a
// second, or jumps with reduced motion, and redraws when the dashboard's theme flips.

const HOME = { lat: 24, lon: 8 };

function Globe({ code, dim, size }) {
  const ref = useRef(null);
  const view = useRef(viewFor(code) ?? HOME);
  const [theme, setTheme] = useState(0);
  useEffect(() => {
    const app = ref.current?.closest('.dx-app') || document.documentElement;
    const mo = new MutationObserver(() => setTheme((t) => t + 1));
    mo.observe(app, { attributes: true, attributeFilter: ['class'] });
    if (app !== document.documentElement) mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => mo.disconnect();
  }, []);
  useEffect(() => {
    const cv = ref.current;
    const ctx = cv?.getContext('2d');
    if (!ctx) return undefined;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (cv.width !== size * dpr) { cv.width = size * dpr; cv.height = size * dpr; }
    const cs = getComputedStyle(cv);
    const colors = { sea: cs.getPropertyValue('--nb-sea').trim(), land: cs.getPropertyValue('--nb-land').trim(), accent: cs.getPropertyValue('--nb-lit').trim() };
    const from = view.current, to = viewFor(code) ?? from;
    const draw = (v) => drawGlobe(ctx, size, dpr, v, code || null, colors, dim);
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches || (from.lat === to.lat && from.lon === to.lon);
    if (still) { view.current = to; draw(to); return undefined; }
    let raf = 0;
    const t0 = performance.now();
    const step = (now) => {
      const t = Math.min(1, (now - t0) / 850);
      view.current = between(from, to, easeInOut(t));
      draw(view.current);
      if (t < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [code, dim, size, theme]);
  return h('canvas', { ref, className: 'nb-globe', 'aria-hidden': true });
}

// ── small pieces ────────────────────────────────────────────────────────────

const Section = ({ title, id, aside, children }) => h('section', { className: 'nb-sec', 'aria-labelledby': id },
  h('div', { className: 'nb-sec-head' }, h('h3', { id, className: 'ui-label' }, title), aside),
  children);

const FieldError = ({ id, msg }) => msg ? h('p', { id, className: 'ui-error-text nb-err' }, h('span', { className: 'ui-square', 'aria-hidden': true }), msg) : null;

/** Copies `text()` and says "Copied" for a moment. `bare` is the code block's own quiet Copy (CodeTabs). */
function CopyAction({ text, label, icon, variant = 'secondary', className, bare, name }) {
  const [done, setDone] = useState(false);
  const t = useRef(undefined);
  useEffect(() => () => clearTimeout(t.current), []);
  const onClick = async () => {
    try { await navigator.clipboard.writeText(text()); } catch { return; }
    setDone(true); clearTimeout(t.current); t.current = setTimeout(() => setDone(false), 1600);
  };
  const live = h('span', { className: 'ui-sr', 'aria-live': 'polite' }, done ? 'Copied to clipboard' : '');
  if (bare) {
    return h('button', { type: 'button', className: 'ui-codetabs-copy ui-focus', onClick, 'data-copied': done || undefined, 'aria-label': done ? 'Copied' : name },
      h(done ? Check : icon, { size: 14, 'aria-hidden': true }), h('span', { 'aria-hidden': true }, done ? 'Copied' : label), live);
  }
  return h(Button, { variant, size: 'sm', className, onClick },
    h(done ? Check : icon, { size: 14, 'aria-hidden': true }), done ? 'Copied' : label, live);
}

const PLATFORM_LABEL = { linux: 'Linux (the browser’s real OS)', windows: 'Windows', mac: 'macOS' };
const TIMEOUT_LABEL = { 5: '5m', 15: '15m', 30: '30m', 60: '1h' };
/** Form fields that live under Advanced: a refusal about one opens it. */
const ADVANCED = new Set(['name', 'startUrl', 'idle', 'idleCustom', 'onExpire', 'identity', 'fpCountry', 'fpTimezone', 'fpLocale', 'fpPlatform', 'viewportWidth',
  'viewportHeight', 'metadata']);
/** API refusals that belong to a control, by code. The rest show above the footer. */
const API_FIELD = {
  residential_proxy_requires_payment: 'location', residential_proxy_unavailable: 'location', residential_proxy_budget_exhausted: 'location',
  proxy_exit_unreachable: 'location', proxy_auth_failed: 'proxyUsername', proxy_unreachable: 'proxyServer', proxy_invalid: 'proxyServer',
  residential_targeting_unsupported: 'location', proxy_exit_asn_mismatch: 'location', proxy_exit_outside_target: 'location',
  browser_profile_load_failed: 'profileId', profile_in_use: 'persist', persist_profile_mismatch: 'persist', web_bot_auth_unavailable: 'webBotAuth',
  start_url_failed: 'startUrl',
  captcha_solving_not_enabled: 'captchaAuto', captcha_solving_unavailable: 'captchaAuto',
  browser_recording_failed: 'record', browser_recording_unavailable: 'record',
  extension_not_allowed: 'extensions', extension_not_found: 'extensions', browser_extension_load_failed: 'extensions',
  credential_not_found: 'credentials', credentials_need_restricted_cdp: 'credentials', credentials_not_on_headful: 'credentials',
  credentials_need_managed_proxy: 'credentials', credentials_not_with_recording: 'credentials',
};
const PAYMENT = 'residential_proxy_requires_payment';
/** The fields that show their own refusal next to them. Any other refusal shows above the footer, so none is lost;
 *  the exit countries belong to Location. */
const INLINE = new Set(['location', 'name', 'startUrl', 'profileId', 'persist', 'timeoutCustom', 'idleCustom', 'proxyServer', 'proxyUsername', 'proxyPassword',
  'managedState', 'managedCity', 'managedAsn', 'managedNetwork', 'managedStrict',
  'fpCountry', 'fpPlatform', 'fpTimezone', 'fpLocale', 'viewportWidth', 'viewportHeight', 'metadata', 'cdpRestricted', 'consoleEvents', 'webBotAuth',
  'solveCaptchas', 'captchaAuto', 'record', 'extensions', 'credentials']);
const shownAt = (field) => (field === 'managedCountry' || field === 'proxyCountry' ? 'location' : field);

// ── the panel ───────────────────────────────────────────────────────────────

export function NewBrowserPanel({ api, ui, me, onClose, onCreated, onLaunch }) {
  const { Drawer, toast } = ui;
  const uid = 'nb' + useId().replace(/[^A-Za-z0-9_-]/g, '');
  const profiles = useGet(api, '/v1/browsers/profiles?limit=200', (r) => r?.rows || [], []);
  const storeExtensions = useGet(api, '/v1/browsers/extensions?limit=200', (r) => r?.rows || [], []);
  const regions = useGet(api, '/v1/regions', (r) => (Array.isArray(r) ? r : []), []);
  const prices = useGet(api, '/v1/browsers/limits', (r) => r?.prices ?? null, null);
  const residential = me?.features?.residentialProxyEnabled !== false;
  // me.features.residentialTargetingEnabled: the state, city, ASN, pool and strict controls show only then, so the
  // panel never offers what the create refuses (and buildCreateBody sends none of them otherwise).
  const targeting = !!me?.features?.residentialTargetingEnabled;

  const [form, setForm] = useState(() => ({ ...DEFAULT_FORM, metadata: [] }));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');          // the refusal's sentence
  const [bad, setBad] = useState('');          // the form field (or 'location') it is about
  const [badRow, setBadRow] = useState(-1);    // the metadata row, for a metadata refusal
  const [code, setCode] = useState('');        // the API's error code, for a refusal the API made
  const [needsCredits, setNeedsCredits] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [lang, setLang] = useState('python');
  const [client, setClient] = useState('playwright');
  // Where the location went back to when the custom proxy is turned off.
  const lastNetwork = useRef('direct');
  // The live count on the button: the honest number, not the API's worst case.
  const [startedAt, setStartedAt] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!busy || !startedAt) return undefined;
    const t = setInterval(() => setElapsed(Date.now() - startedAt), 100);
    return () => clearInterval(t);
  }, [busy, startedAt]);
  // Closing the panel does not stop a create: once it answers, the list reloads.
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const clearErr = () => { setErr(''); setBad(''); setBadRow(-1); setCode(''); };
  // A state belongs to one country: another exit country clears it.
  const set = (patch) => {
    setForm((f) => ({ ...f, ...patch, ...('managedCountry' in patch && patch.managedCountry !== f.managedCountry ? { managedState: '' } : {}) }));
    if (err && !busy) clearErr();
  };
  const fieldErr = (key) => (bad === key ? err : undefined);

  const built = buildCreateBody(form, { targeting });
  const lastGood = useRef(built.body ?? {});
  if (built.body) lastGood.current = built.body;
  const minutes = timeoutMinutes(form);

  const refuse = (out) => {
    setErr(out.error); setBad(shownAt(out.field)); setBadRow(out.row ?? -1); setCode('');
    if (ADVANCED.has(out.field)) setAdvanced(true);
    setTimeout(() => {
      const el = document.getElementById(out.field === 'metadata' && out.row >= 0 ? `nb-${uid}-meta-${out.row}` : `nb-${uid}-${shownAt(out.field)}`);
      el?.focus(); el?.scrollIntoView?.({ block: 'nearest' });
    }, 0);
  };

  // `next`: a form to launch instead of the one on screen (the credits callout's "Launch with no proxy").
  const launch = async (next) => {
    if (busy) return;
    const f = next && typeof next === 'object' && 'network' in next ? next : form;
    if (f !== form) setForm(f);
    const out = buildCreateBody(f, { targeting });
    if (out.error) return refuse(out);
    const t0 = Date.now();
    setStartedAt(t0); setElapsed(0); setBusy(true); clearErr();
    // The tab "& open" opens, inside this click: one opened after the create's await is a blocked popup.
    const tab = onLaunch?.() ?? null;
    try {
      // The API answers once the browser takes CDP connections.
      const r = await api.post('/v1/browsers', out.body, { quiet: true });
      toast.success(`Browser ready in ${startSeconds(Date.now() - t0)}`);
      onCreated(r, alive.current, tab);
    } catch (e) {
      try { tab?.close(); } catch { /* already closed */ }
      if (!alive.current) { toast.error(errText(e)); return; }
      const c = e?.body?.code || '';
      if (c === PAYMENT) setNeedsCredits(true);
      setBusy(false); setErr(errText(e)); setCode(c); setBad(API_FIELD[c] || (e?.status === 404 && /profile/i.test(errText(e)) ? 'profileId' : ''));
    }
  };

  // ⌘↵ / Ctrl+↵ launches from anywhere in the panel.
  const launchRef = useRef(launch);
  launchRef.current = launch;
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); launchRef.current(); } };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const fid = (key) => `nb-${uid}-${key}`;
  const text = (key, props = {}) => h(Input, {
    id: fid(key), value: form[key], autoComplete: 'off', spellCheck: false, className: 'w-full',
    onChange: (e) => set({ [key]: e.target.value }), ...props,
  });
  const field = (key, label, control, help, extra = {}) => h(Field, { id: fid(key), label, help, error: fieldErr(key), ...extra }, control);

  // ── location ──
  const custom = form.network === 'custom';
  const locValue = custom ? (form.proxyCountry || 'detect') : form.network === 'managed' ? (form.managedCountry || 'any') : 'direct';
  const lit = custom ? form.proxyCountry : form.network === 'managed' ? form.managedCountry : '';
  const countryOptions = useMemo(() => countriesByName(PROXY_COUNTRIES).map((c) => ({ value: c, label: countryName(c), icon: flagOf(c), hint: c })), []);
  const credits = needsCredits ? 'Needs credits' : undefined;
  const locOptions = custom
    ? [{ value: 'detect', label: 'Detect from the exit IP', sub: 'Timezone and languages follow where your proxy exits', icon: h(GlobeHemisphereWest, { size: 18 }) }, ...countryOptions]
    : [
        { value: 'direct', label: 'No proxy', sub: 'The data center’s IP', icon: h(HardDrives, { size: 18 }) },
        ...(residential ? [
          { value: 'any', label: 'Any country', sub: 'Residential IP the provider picks', icon: h(GlobeHemisphereWest, { size: 18 }), hint: credits },
          ...countryOptions.map((o) => (credits ? { ...o, sub: credits } : o)),
        ] : []),
      ];
  const pickLocation = (v) => {
    if (custom) return set({ proxyCountry: v === 'detect' ? '' : v });
    if (v === 'direct') return set({ network: 'direct' });
    set({ network: 'managed', managedCountry: v === 'any' ? '' : v });
  };
  // Location is one choice on screen: turning the custom proxy on keeps the country picked for the managed
  // proxy as the proxy's own country (its timezone and languages), until another is picked.
  const setCustom = (on) => {
    if (on) {
      lastNetwork.current = form.network;
      set({ network: 'custom', ...(form.network === 'managed' && form.managedCountry && !form.proxyCountry ? { proxyCountry: form.managedCountry } : {}) });
    }
    else set({ network: lastNetwork.current === 'custom' ? 'direct' : lastNetwork.current });
  };
  const regionList = regionChoices(regions);
  const regionLabel = (regionList.find(([r]) => r === form.region) || regionList[0] || [])[1];
  const locLine = custom
    ? (form.proxyCountry
      ? `Your proxy picks the exit. The browser’s timezone and languages are set for ${countryName(form.proxyCountry)}.`
      : 'Your proxy picks the exit. The timezone and languages follow the country a lookup through the proxy finds.')
    : form.network === 'managed'
      ? residentialNote(prices)
      : `The browser uses its data center’s IP${regionLabel ? ` in ${regionLabel}` : ''}. Pick a country for a residential IP there.`;
  // The fingerprint has a locale table for SUPPORTED_COUNTRIES; elsewhere it presents the identity's own country, else US.
  const noTable = noLocaleNote(form);
  const locErr = bad === 'location' && code !== PAYMENT ? err : '';

  // A managed exit narrowed beyond its country (residentialTargeting.ts): a state of the country, a city, an ASN, the
  // mobile pool, and whether an exit a lookup places outside the state or city fails the create.
  const states = PROXY_STATES[form.managedCountry];
  const target = h('div', { className: 'nb-sub nb-grid' },
    states && field('managedState', 'State', h(NativeSelect, { id: fid('managedState'), className: 'w-full', value: form.managedState, onChange: (e) => set({ managedState: e.target.value }) },
      [['', 'Any state'], ...states.map(([c, n]) => [c, `${n} (${c})`])].map(([v, l]) => h('option', { key: v, value: v }, l))),
    'With a city too, the timezone follows the exit; a state alone sets its own.', { optional: true }),
    field('managedCity', 'City', text('managedCity', { maxLength: 64, placeholder: form.managedCountry ? 'New York' : 'Pick a country first', disabled: !form.managedCountry }), undefined, { optional: true }),
    field('managedAsn', 'ASN', text('managedAsn', { maxLength: 12, placeholder: 'AS7922' }), 'The exit network. Checked at start: an exit in another one fails the create.', { optional: true }),
    h('div', { className: 'nb-field nb-span' },
      h('div', { className: 'ui-label' }, 'Exit pool'),
      h(Segmented, {
        name: fid('managedNetwork'), label: 'Exit pool', value: form.managedNetwork, onChange: (v) => set({ managedNetwork: v }), className: 'nb-seg',
        options: [{ value: 'residential', label: 'Residential' }, { value: 'mobile', label: 'Mobile' }],
      }),
      h(FieldError, { msg: fieldErr('managedNetwork') })),
    (form.managedState || form.managedCity) && h('div', { className: 'nb-switch nb-span' },
      h(Switch, {
        id: fid('managedStrict'), label: 'Refuse an exit outside the state or city', checked: form.managedStrict,
        onChange: (e) => set({ managedStrict: !!e.target.checked }),
        help: 'The exit is looked up at start. Off, a city or state it misses is reported; on, the create fails instead.',
      }),
      h(FieldError, { msg: fieldErr('managedStrict') })),
    h('p', { className: 'ui-help nb-help nb-span' }, 'A combination the deployment’s providers do not serve is refused when you launch. '
      + 'The country and the ASN are checked at start; a city or state is reported, best effort.'));

  const location = h('section', { className: 'nb-loc', 'aria-labelledby': `${uid}-loc` },
    h('div', { className: 'nb-loc-main' },
      h('h3', { id: `${uid}-loc`, className: 'ui-label' }, custom ? 'Location · your proxy' : 'Location'),
      h(SearchSelect, {
        id: fid('location'), labelId: `${uid}-loc`, big: true, value: locValue, options: locOptions, onChange: pickLocation,
        placeholder: 'Search countries', describedBy: `${uid}-locline`, invalid: !!locErr,
      }),
      h('p', { id: `${uid}-locline`, className: 'nb-loc-line' }, locLine, noTable && h('span', { className: 'nb-loc-warn' }, ' ', noTable)),
      !residential && !custom && h('p', { className: 'nb-loc-line' }, 'The residential proxy is not available on this deployment. Turn on a custom proxy to exit from a country.'),
      locErr && h(FieldError, { msg: locErr }),
      targeting && form.network === 'managed' && target),
    h('div', { className: 'nb-loc-globe' }, h(Globe, { code: lit, dim: form.network === 'direct', size: 148 })),
    // A 402 from the create: the rest of the form stays as it was, and either fix is one click.
    code === PAYMENT && h(Alert, { variant: 'warning', className: 'nb-credits', title: 'Residential IPs need credits' },
      h('span', null, 'Platinum’s residential proxy is for organizations that have bought credits. ',
        h('a', { href: '/dashboard#billing', className: 'nb-link' }, 'Buy credits'),
        ', or launch without it. A custom proxy works on every plan.'),
      h('span', { className: 'nb-credits-act' },
        h(Button, { variant: 'secondary', size: 'sm', onClick: () => launch({ ...form, network: 'direct' }) }, 'Launch with no proxy'),
        h(Button, { variant: 'secondary', size: 'sm', onClick: () => setCustom(true) }, 'Use my own proxy'))));

  // ── profile ──
  const profileOptions = [
    { value: '', label: 'No profile', sub: 'Starts with no cookies or storage' },
    ...profiles.map((p) => ({
      value: p.id, label: p.name,
      sub: [p.cookie_count > 0 && `${p.cookie_count} cookie${p.cookie_count === 1 ? '' : 's'}`,
        Array.isArray(p.origins) && p.origins.length > 0 && `${p.origins.length} site${p.origins.length === 1 ? '' : 's'}`].filter(Boolean).join(' · ') || 'Empty',
    })),
  ];
  const profile = h(Section, { title: 'Profile', id: `${uid}-prof` },
    h(SearchSelect, {
      id: fid('profileId'), labelId: `${uid}-prof`, value: form.profileId, options: profileOptions,
      onChange: (v) => set({ profileId: v, ...(v ? {} : { persist: false }) }), placeholder: 'Search profiles', invalid: bad === 'profileId',
      emptyText: 'No profile by that name.',
      footer: h('a', { href: '/docs/browsers-profiles', target: '_blank', rel: 'noreferrer', className: 'nb-link nb-manage' },
        profiles.length ? 'Manage profiles' : 'How to save a profile', h(ArrowSquareOut, { size: 13, 'aria-hidden': true })),
    }),
    h(FieldError, { msg: fieldErr('profileId') }),
    h('p', { className: 'ui-help nb-help' }, profiles.length
      ? 'Starts signed in: the profile’s cookies and localStorage load before the browser is handed over.'
      : 'No saved profiles yet. Save one from a running browser’s panel to start signed in.'),
    // persist (#3994) exists only once the API takes it: until then the switch is not offered at all.
    apiHas('persist') && form.profileId && h('div', { className: 'nb-sub' },
      h(Switch, {
        id: fid('persist'), label: 'Save changes back to this profile', checked: form.persist,
        onChange: (e) => set({ persist: !!e.target.checked }),
        help: 'Every pause or delete saves the browser into the profile first, so the next browser starts where this one stopped.',
      }),
      h(FieldError, { msg: fieldErr('persist') })));

  // ── timeout ──
  const timeout = h(Section, { title: 'Timeout', id: `${uid}-to` },
    h(Segmented, {
      name: fid('timeout'), label: 'Timeout', value: form.timeout, onChange: (v) => set({ timeout: v }), className: 'nb-seg',
      options: [...TIMEOUT_PRESETS.map((m) => ({ value: m, label: TIMEOUT_LABEL[m] })), { value: 'custom', label: 'Custom' }],
    }),
    form.timeout === 'custom' && h('div', { className: 'nb-sub nb-narrow' },
      field('timeoutCustom', 'Minutes', h(InputGroup, {
        id: fid('timeoutCustom'), value: form.timeoutCustom, inputMode: 'numeric', placeholder: '90', suffix: 'min', autoComplete: 'off',
        onChange: (e) => set({ timeoutCustom: e.target.value.replace(/[^\d]/g, '') }), invalid: bad === 'timeoutCustom',
      }), `1 to ${MAX_DURATION_MAX} (seven days).`)),
    h('p', { className: 'ui-help nb-help' }, form.onExpire === 'delete'
      ? `Deleted after ${minutes ? durationLabel(minutes) : 'the timeout'} of running, with its tabs and cookies.`
      : `Paused after ${minutes ? durationLabel(minutes) : 'the timeout'} of running. A paused browser keeps its tabs and cookies, bills only its disk, and wakes when you connect.`));

  // ── switches ──
  const sw = (key, label, help, props = {}) => h('div', { className: 'nb-switch' },
    h(Switch, { id: fid(key), label, help, checked: !!form[key], onChange: (e) => set({ [key]: !!e.target.checked }), ...props }),
    h(FieldError, { msg: fieldErr(key) }));
  const switches = h(Section, { title: 'Options', id: `${uid}-opt` },
    h('div', { className: 'nb-switches' },
      h('div', { className: 'nb-switch' },
        h(Switch, {
          id: fid('display'), label: 'Headful', checked: form.display === 'headful', onChange: (e) => set({ display: e.target.checked ? 'headful' : 'headless' }),
          help: 'A real Chromium window on a 1920×1080 display, with desktop fonts and WebGL. Same size and price.',
        })),
      // Shown while the API's CreateBody has solve_captchas (API_CREATE_FIELDS).
      apiHas('solve_captchas') && sw('solveCaptchas', 'Solve CAPTCHAs', 'Clicks Cloudflare Turnstile checkboxes by itself. Not with Web Bot Auth. Some sites’ terms forbid automated solving.'),
      apiHas('captcha') && sw('captchaAuto', 'Solve CAPTCHAs automatically', 'The browser gets past the CAPTCHAs it meets and your code makes no CAPTCHA call. Each solve that works is billed; a failed one is free. Needs a grant for your organization. Not with Web Bot Auth.'),
      sw('cdpRestricted', 'Restricted CDP', 'Clients drive pages but cannot read cookies or stored data. Turn it on before you hand the CDP URL to an AI agent.'),
      sw('webBotAuth', 'Web Bot Auth', 'Signs every request with Platinum’s key (RFC 9421), so sites that verify agents recognise this one.'),
      sw('consoleEvents', 'Console events', 'CDP clients get the page’s console calls and uncaught errors. Off by default: with it on, a page can tell that a client is attached.'),
      sw('record', 'Record session', 'Records the tab the agent is on as an MP4 while the browser runs, from outside every page, so no page can tell. Each recording is kept 7 days.')),
    // credentials exists only once the API takes it.
    apiHas('credentials') && h('div', { className: 'nb-sub' },
      field('credentials', 'Saved logins', h(InputGroup, {
        id: fid('credentials'), value: form.credentials, placeholder: 'shop, mail', autoComplete: 'off',
        onChange: (e) => set({ credentials: e.target.value }), invalid: bad === 'credentials',
      }), 'Names of saved logins the browser may sign itself in with. Its CDP becomes restricted; not headful, not behind your own proxy.')));

  // ── custom proxy ──
  const proxy = h(Section, { title: 'Proxy', id: `${uid}-px` },
    h('div', { className: 'nb-switch' },
      h(Switch, {
        id: fid('custom'), label: 'Custom proxy', checked: custom, onChange: (e) => setCustom(!!e.target.checked),
        help: 'Your own HTTP, HTTPS or SOCKS5 proxy, on every plan. Location then sets the timezone and languages.',
      })),
    custom && h('div', { className: 'nb-sub nb-grid' },
      field('proxyServer', 'Server', text('proxyServer', { placeholder: 'socks5://proxy.example.com:1080', autoFocus: true }), 'scheme://host:port, with http, https or socks5.', { className: 'nb-span' }),
      field('proxyUsername', 'Username', text('proxyUsername', { maxLength: 255 }), undefined, { optional: true }),
      field('proxyPassword', 'Password', text('proxyPassword', { type: 'password', autoComplete: 'new-password', maxLength: 255 }),
        `Stored encrypted and never shown again. Code reads it from $${PASSWORD_ENV}.`, { optional: true })));

  // ── extensions: the organization's store, at most MAX_EXTENSIONS, loaded before the browser is handed over ──
  const extensionsSec = h(Section, { title: 'Extensions', id: `${uid}-ext` },
    storeExtensions.length > 0 && h('div', { id: fid('extensions'), tabIndex: -1, className: 'nb-switches', 'aria-labelledby': `${uid}-ext` },
      storeExtensions.map((e) => {
        const on = form.extensions.includes(e.id);
        return h(Checkbox, {
          key: e.id, label: `${e.name} ${e.version}`, checked: on, disabled: busy || (!on && form.extensions.length >= MAX_EXTENSIONS),
          onChange: (ev) => set({ extensions: ev.target.checked ? [...form.extensions, e.id] : form.extensions.filter((x) => x !== e.id) }),
          help: e.restricted_blockers?.length ? 'Not for a browser with restricted CDP or a sealed profile.' : undefined,
        });
      })),
    h(FieldError, { msg: fieldErr('extensions') }),
    h('p', { className: 'ui-help nb-help' }, storeExtensions.length
      ? `Loaded before the browser is handed over. At most ${MAX_EXTENSIONS}. `
      : 'No extensions yet. Upload a CRX or zip to your organization’s store to start browsers with one. ',
    h('a', { href: '/docs/browsers-extensions', target: '_blank', rel: 'noreferrer', className: 'nb-link' }, 'Extensions')));

  // ── region (#3952): only the organization's own regions, only when it has more than one ──
  const region = regionList.length > 1 && h(Section, { title: 'Region', id: `${uid}-reg` },
    h(NativeSelect, { id: fid('region'), 'aria-labelledby': `${uid}-reg`, className: 'w-full', value: form.region, onChange: (e) => set({ region: e.target.value }) },
      [['', 'Default region'], ...regionList].map(([v, l]) => h('option', { key: v, value: v }, l))),
    h('p', { className: 'ui-help nb-help' }, 'Where the browser runs. Its exit country is Location.'));

  // ── advanced ──
  const meta = form.metadata;
  const setMeta = (rows) => set({ metadata: rows });
  const headless = form.display !== 'headful';
  const advancedCount = [form.name.trim(), form.startUrl.trim(), form.idle !== 'never', form.onExpire !== 'pause', form.identity !== 'auto',
    headless && (form.viewportWidth.trim() || form.viewportHeight.trim()), meta.some((r) => r.key.trim() || r.value.trim())].filter(Boolean).length;
  const advancedBody = h('div', { id: `${uid}-adv`, className: 'nb-adv-body' },
    field('name', 'Name', text('name', { maxLength: 64, placeholder: 'checkout-bot' }), 'Shown in the list instead of the id.', { optional: true }),
    // POST /v1/browsers start_url: the first tab holds this page when the browser is handed out.
    field('startUrl', 'Start page', text('startUrl', { type: 'url', inputMode: 'url', placeholder: 'https://example.com/login' }),
      'The first tab opens it before the browser is ready. With Restricted CDP, only the public web.', { optional: true }),
    h('div', { className: 'nb-field' },
      h('div', { className: 'ui-label', id: `${uid}-idle` }, 'Pause when idle'),
      h(Segmented, {
        name: fid('idle'), label: 'Pause when idle', value: form.idle, onChange: (v) => set({ idle: v }), className: 'nb-seg',
        options: [{ value: 'never', label: 'Never' }, ...IDLE_PRESETS.map((m) => ({ value: m, label: `${m}m` })), { value: 'custom', label: 'Custom' }],
      }),
      form.idle === 'custom' && h('div', { className: 'nb-narrow' }, field('idleCustom', 'Minutes', h(InputGroup, {
        id: fid('idleCustom'), value: form.idleCustom, inputMode: 'numeric', placeholder: '30', suffix: 'min', autoComplete: 'off',
        onChange: (e) => set({ idleCustom: e.target.value.replace(/[^\d]/g, '') }), invalid: bad === 'idleCustom',
      }), `0 (never) to ${IDLE_MAX}.`)),
      h('p', { className: 'ui-help' }, 'Pauses after this long with no requests. Open CDP traffic is not counted.')),
    h('div', { className: 'nb-field' },
      h('div', { className: 'ui-label' }, 'When the timeout ends'),
      h(Segmented, {
        name: fid('onExpire'), label: 'When the timeout ends', value: form.onExpire, onChange: (v) => set({ onExpire: v }), className: 'nb-seg',
        options: [{ value: 'pause', label: 'Pause' }, { value: 'delete', label: 'Delete' }],
      })),
    h('div', { className: 'nb-field' },
      h('div', { className: 'ui-label' }, 'Fingerprint'),
      h(Segmented, {
        name: fid('identity'), label: 'Fingerprint', value: form.identity, onChange: (v) => set({ identity: v }), className: 'nb-seg',
        options: [{ value: 'auto', label: 'Automatic' }, { value: 'custom', label: 'Custom' }, { value: 'off', label: 'Off' }],
      }),
      h('p', { className: 'ui-help' }, form.identity === 'off'
        ? 'Plain Chromium, for a client that applies a fingerprint of its own.'
        : 'One consistent desktop Chrome, the same machine for every browser from one profile. Its country follows Location and its timezone the exit’s; with no proxy, US English in the timezone of where the browser runs.'),
      form.identity === 'custom' && h('div', { className: 'nb-grid nb-sub' },
        field('fpCountry', 'Country', h(NativeSelect, { id: fid('fpCountry'), className: 'w-full', value: form.fpCountry, onChange: (e) => set({ fpCountry: e.target.value }) },
          [['', 'Follow Location'], ...countriesByName().map((c) => [c, countryLabel(c)])].map(([v, l]) => h('option', { key: v, value: v }, l)))),
        field('fpPlatform', 'Platform', h(NativeSelect, { id: fid('fpPlatform'), className: 'w-full', value: form.fpPlatform, onChange: (e) => set({ fpPlatform: e.target.value }) },
          PLATFORMS.map((p) => h('option', { key: p, value: p }, PLATFORM_LABEL[p] || p)))),
        field('fpTimezone', 'Timezone', text('fpTimezone', { placeholder: 'Europe/Berlin' }), undefined, { optional: true }),
        field('fpLocale', 'Locale', text('fpLocale', { placeholder: 'de-DE' }), undefined, { optional: true }))),
    // A headless browser's page viewport (POST /v1/browsers viewport); a headful window fills its display.
    h('div', { className: 'nb-field' },
      h('div', { className: 'ui-label' }, 'Viewport'),
      headless
        ? h('div', { className: 'nb-grid' },
          field('viewportWidth', 'Width', h(InputGroup, {
            id: fid('viewportWidth'), value: form.viewportWidth, inputMode: 'numeric', placeholder: '1280', suffix: 'px', autoComplete: 'off',
            onChange: (e) => set({ viewportWidth: e.target.value.replace(/[^\d]/g, '') }), invalid: bad === 'viewportWidth',
          }), `${VIEWPORT_LIMITS.minWidth} to ${VIEWPORT_LIMITS.maxWidth}.`, { optional: true }),
          field('viewportHeight', 'Height', h(InputGroup, {
            id: fid('viewportHeight'), value: form.viewportHeight, inputMode: 'numeric', placeholder: '720', suffix: 'px', autoComplete: 'off',
            onChange: (e) => set({ viewportHeight: e.target.value.replace(/[^\d]/g, '') }), invalid: bad === 'viewportHeight',
          }), `${VIEWPORT_LIMITS.minHeight} to ${VIEWPORT_LIMITS.maxHeight}.`, { optional: true }))
        : null,
      h('p', { className: 'ui-help' }, headless
        ? 'The size pages read as their viewport. The window is sized around it and nothing is emulated, so every tab opens at it. Empty: the fingerprint’s.'
        : 'A headful browser’s window fills its 1920×1080 display.')),
    h('div', { className: 'nb-field' },
      h('div', { className: 'ui-label', id: `${uid}-meta` }, 'Metadata'),
      meta.length > 0 && h('div', { className: 'nb-meta', role: 'group', 'aria-labelledby': `${uid}-meta` },
        meta.map((row, i) => h('div', { key: i, className: 'nb-meta-row' },
          h(Input, {
            id: `nb-${uid}-meta-${i}`, value: row.key, placeholder: 'key', 'aria-label': `Metadata key ${i + 1}`, autoComplete: 'off', spellCheck: false,
            'aria-invalid': bad === 'metadata' && badRow === i ? true : undefined,
            onChange: (e) => setMeta(meta.map((r, j) => (j === i ? { ...r, key: e.target.value } : r))),
          }),
          h(Input, {
            value: row.value, placeholder: 'value', 'aria-label': `Metadata value ${i + 1}`, autoComplete: 'off', spellCheck: false,
            onChange: (e) => setMeta(meta.map((r, j) => (j === i ? { ...r, value: e.target.value } : r))),
          }),
          h(Button, { variant: 'ghost', size: 'sm', icon: true, 'aria-label': `Remove metadata ${i + 1}`, onClick: () => setMeta(meta.filter((_, j) => j !== i)) },
            h(Trash, { size: 15, 'aria-hidden': true }))))),
      h(FieldError, { msg: bad === 'metadata' ? err : '' }),
      h('div', null, h(Button, { variant: 'ghost', size: 'sm', onClick: () => setMeta([...meta, { key: '', value: '' }]) },
        h(Plus, { size: 14, 'aria-hidden': true }), 'Add a tag')),
      h('p', { className: 'ui-help' }, 'String tags reads return, such as your own user’s id. GET /v1/browsers?metadata[key]=value finds them.')));
  const advancedSec = h('section', { className: 'nb-sec nb-adv' },
    h('button', { type: 'button', className: 'nb-adv-toggle ui-focus', 'aria-expanded': advanced, 'aria-controls': `${uid}-adv`, onClick: () => setAdvanced(!advanced) },
      h('span', { className: 'ui-label' }, 'Advanced'),
      advancedCount > 0 && h('span', { className: 'nb-adv-count' }, `${advancedCount} set`),
      h('span', { className: 'nb-adv-what' }, 'Name, start page, idle timeout, fingerprint, viewport, metadata'),
      h(CaretDown, { size: 15, className: 'nb-caret', 'aria-hidden': true })),
    advanced && advancedBody);

  // ── connect ──
  const shownClient = clientIn(lang, client);
  const snip = snippet({ lang, client: shownClient, body: lastGood.current, apiUrl: API_ORIGIN });
  const prompt = () => agentPrompt({
    snippet: snip, minutes: lastGood.current.max_duration_minutes ?? 15, onExpire: lastGood.current.on_expire ?? 'pause',
    restricted: lastGood.current.cdp_access === 'restricted', docsUrl: `${SITE_ORIGIN}/docs/browsers`, mcpUrl: `${API_ORIGIN.replace(/\/+$/, '')}/mcp`,
  });
  const tabKeys = (list, current, setter, prefix) => (e) => {
    const i = list.indexOf(current);
    const next = e.key === 'ArrowRight' ? list[(i + 1) % list.length] : e.key === 'ArrowLeft' ? list[(i - 1 + list.length) % list.length]
      : e.key === 'Home' ? list[0] : e.key === 'End' ? list[list.length - 1] : null;
    if (!next) return;
    e.preventDefault(); setter(next);
    document.getElementById(`${prefix}-${next}`)?.focus();
  };
  const usable = CLIENTS.filter((c) => !unavailable(lang, c));
  const connect = h('div', { className: 'nb-connect' },
    h('div', { className: 'nb-connect-head' },
      h('h3', { className: 'nb-connect-title' }, 'Connect'),
      h('p', { className: 'ui-help' }, 'Code for these settings. It follows every change on the left.')),
    h('div', { role: 'tablist', 'aria-label': 'Language', className: 'nb-tabs' },
      LANGS.map((l) => h('button', {
        key: l, id: `${uid}-lang-${l}`, type: 'button', role: 'tab', 'aria-selected': l === lang, tabIndex: l === lang ? 0 : -1,
        className: 'nb-tab ui-focus', onClick: () => setLang(l), onKeyDown: tabKeys(LANGS, lang, setLang, `${uid}-lang`),
      }, LANG_LABEL[l]))),
    lang !== 'curl' && h('div', { role: 'radiogroup', 'aria-label': 'Client', className: 'nb-chips' },
      CLIENTS.map((c) => {
        const why = unavailable(lang, c);
        const on = c === shownClient;
        return h('button', {
          key: c, id: `${uid}-cl-${c}`, type: 'button', role: 'radio', 'aria-checked': on, tabIndex: on ? 0 : -1, disabled: !!why,
          title: why || undefined, className: 'nb-chip ui-focus', onClick: () => setClient(c), onKeyDown: tabKeys(usable, shownClient, setClient, `${uid}-cl`),
        }, CLIENT_LABEL[c]);
      })),
    lang === 'curl' && h('p', { className: 'ui-help nb-curl-note' }, 'cURL prints the browser’s id and a live view URL, and keeps the CDP URL in $cdp_url for any client: Playwright, Puppeteer, browser-use or raw CDP.'),
    h('div', { className: 'nb-install' },
      h('code', null, h('span', { className: 'nb-prompt', 'aria-hidden': true }, '$ '), snip.install),
      h(CopyAction, { text: () => snip.install.replace(/\s+#.*$/, ''), label: 'Copy', icon: CopySimple, bare: true, name: 'Copy the install command' })),
    h('div', { className: 'nb-env' },
      h('span', null, 'Set ', h('code', null, KEY_ENV), ' to an API key. ',
        snip.env.includes(PASSWORD_ENV) && h(React.Fragment, null, 'Put the proxy password in ', h('code', null, PASSWORD_ENV), '. '),
        snip.env.includes('ANTHROPIC_API_KEY') && h(React.Fragment, null, 'browser-use needs ', h('code', null, 'ANTHROPIC_API_KEY'), '. ')),
      h('a', { href: '/dashboard#apikeys', target: '_blank', rel: 'noreferrer', className: 'nb-link' }, 'Create a key', h(ArrowSquareOut, { size: 13, 'aria-hidden': true }))),
    built.error && h('p', { className: 'nb-stale', role: 'status' }, 'The code keeps the last valid settings until the form is fixed.'),
    h(CodeTabs, { label: `${LANG_LABEL[lang]} code`, tabs: [{ id: snip.file, label: snip.file, lang: snip.grammar, code: snip.code }], className: 'nb-code' }),
    h('div', { className: 'nb-connect-foot' },
      h(CopyAction, { text: prompt, label: 'Copy for agents', icon: Robot }),
      h('span', { className: 'ui-help' }, 'A short brief plus this code, for an AI agent.')));

  // ── footer ──
  const managed = form.network === 'managed';
  const footer = h('div', { className: 'nb-foot' },
    h('div', { className: 'nb-cost', 'aria-live': 'polite' },
      h('span', { className: 'nb-cost-main' }, costLine(prices, minutes)),
      managed && h('span', { className: 'nb-cost-sub' }, residentialCostLine(prices))),
    h(InlineError, { msg: INLINE.has(bad) ? '' : err, busy, className: 'nb-foot-err' }),
    h('div', { className: 'nb-foot-act' },
      h(Button, { variant: 'secondary', onClick: onClose, disabled: busy, className: 'nb-cancel' }, 'Cancel'),
      h(Button, { variant: 'accent', onClick: () => launch(), disabled: busy, 'aria-keyshortcuts': isMac() ? 'Meta+Enter' : 'Control+Enter' },
        h(BusyLabel, { busy, idle: 'Launch & open', working: `Launching… ${startSeconds(elapsed)}` }),
        !busy && h('kbd', { className: 'nb-kbd', 'aria-hidden': true }, isMac() ? '⌘↵' : 'Ctrl ↵'))));

  return h(Drawer, { title: 'New browser', onClose, width: 'min(1180px, 100vw)', flush: true, footer },
    h('div', { className: 'nb' },
      h('fieldset', { disabled: busy, className: 'nb-config', 'aria-label': 'Browser settings' },
        location, region, profile, timeout, switches, proxy, extensionsSec, advancedSec),
      connect));
}
