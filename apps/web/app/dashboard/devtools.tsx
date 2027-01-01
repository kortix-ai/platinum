'use client';

// Dashboard dev tools: LOCAL ONLY. In `next dev` on localhost a floating button (bottom right) opens a panel that
// rewrites the dashboard's GET requests per data source, so every page can be seen in each state without touching
// the API: Live (optionally slowed), Loading (never answers), Empty (lists emptied), Error (HTTP 500) and Mock (fake
// rows in the real response's shape). Mock sandboxes can be one state or a mix. It can also fire toasts.
//
// Off everywhere else: DEVTOOLS_ON is false in a production build (NODE_ENV is inlined, so the bundler drops the
// code) and the fetch patch and the panel both check for a localhost host as well. Settings live in localStorage
// ('pt-devtools'). Every change applies at once: the panel announces it (DEVTOOLS_EVENT) and the dashboard remounts
// the open page (useDevToolsNonce in page.tsx), so it refetches through the new mode with no reload.

import { Flask as FlaskConical, X } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { toast } from '@/lib/toast';
import { MockReply, mockApps, mockAppsWrite } from './devtools-apps';
import { mockRunners } from './devtools-runners';
import { mockWorkerCell, mockWorkers } from './devtools-workers';

export const DEVTOOLS_ON = process.env.NODE_ENV === 'development';

type Mode = 'live' | 'loading' | 'empty' | 'error' | 'mock';
type SandboxStates = 'mixed' | 'running' | 'starting' | 'stopped' | 'failed';
type Config = { routes: Record<string, Mode>; latency: number; sandboxStates: SandboxStates; count: number };

const KEY = 'pt-devtools';
const DEVTOOLS_EVENT = 'pt-devtools-change';
const announce = () => { try { window.dispatchEvent(new Event(DEVTOOLS_EVENT)); } catch {} };
const DEFAULTS: Config = { routes: {}, latency: 0, sandboxStates: 'mixed', count: 8 };
const MODES: Array<[Mode, string]> = [['live', 'Live'], ['loading', 'Loading'], ['empty', 'Empty'], ['error', 'Error'], ['mock', 'Mock']];

const isLocal = () => typeof window !== 'undefined' && ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
const read = (): Config => {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { return DEFAULTS; }
};
const write = (c: Config) => { try { localStorage.setItem(KEY, JSON.stringify(c)); } catch {} };

/* ── fake data ────────────────────────────────────────────────────────────── */

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const pick = <T,>(xs: T[], i: number) => xs[i % xs.length];
const MIXED = ['running', 'starting', 'running', 'stopped', 'failed', 'provisioning', 'archived', 'running'];
const NAMES = ['agent-research', 'eval-runner', 'code-review-bot', 'data-pipeline', 'browser-scraper', 'pr-fixer', 'notebook', 'load-test'];

function sandboxes(c: Config) {
  return Array.from({ length: c.count }, (_, i) => ({
    id: `sbx_dev${String(i + 1).padStart(4, '0')}`,
    name: pick(NAMES, i) + (i >= NAMES.length ? `-${i}` : ''),
    state: c.sandboxStates === 'mixed' ? pick(MIXED, i) : c.sandboxStates,
    template: 'tpl_dev_python', templateName: pick(['python-3.12', 'node-22', 'pt-base'], i),
    region: pick(['eu-west', 'us-east'], i), runtime: 'vm', metadata: {},
    createdAt: ago(60 * (i + 2) * 7), lastActivityAt: ago(5 * (i + 1)),
  }));
}
function templates(c: Config) {
  return Array.from({ length: Math.min(c.count, 6) }, (_, i) => {
    const image = pick(['python:3.12-slim', 'node:22', 'ubuntu:24.04', 'ghcr.io/acme/agent:1.4'], i);
    return {
      id: `tpl_dev${i + 1}`, name: pick(['python-3.12', 'node-22', 'pt-base', 'agent-runtime', 'playwright', 'rust'], i),
      image, base_image: image, baseImage: image, version: i + 1,
      default_cpu: pick([1, 2, 4], i), defaultCpu: pick([1, 2, 4], i), default_ram_mb: pick([1024, 2048, 4096], i), defaultRamMb: pick([1024, 2048, 4096], i),
      state: pick(['ready', 'ready', 'building', 'failed'], i), createdAt: ago(60 * 24 * (i + 1)), created_at: ago(60 * 24 * (i + 1)),
    };
  });
}
function volumes(c: Config) {
  return Array.from({ length: Math.min(c.count, 6) }, (_, i) => ({
    id: `vol_01DEV00000000000000000000${i + 1}`, name: pick(['datasets', 'model-cache', 'workspace', 'artifacts', 'checkpoints', 'logs'], i),
    type: i % 3 === 2 ? 'block' : 'sharedfs',
    region: pick(['eu-west', 'us-east'], i), logical_bytes: (i + 1) * 734_003_200, file_count: (i + 1) * 1_284,
    created_at: ago(60 * 24 * (i + 3)), last_commit_at: ago(30 * (i + 1)), live_mounts: i % 3, mounted_by: [], sync_mode: 'async',
  }));
}
function apiKeys(c: Config) {
  return Array.from({ length: Math.min(c.count, 5) }, (_, i) => ({
    id: `key_dev${i + 1}`, name: pick(['CI', 'Local dev', 'Agent fleet', 'Staging', 'Analytics'], i),
    prefix: `pt_${pick(['a1b2', 'c3d4', 'e5f6', 'g7h8', 'j9k0'], i)}`, scopes: i === 0 ? ['*'] : ['sandboxes:write'],
    createdAt: ago(60 * 24 * (i + 4)), lastUsedAt: i === 4 ? null : ago(15 * (i + 1)), expiresAt: null, revokedAt: null,
  }));
}
function secrets(c: Config) {
  return Array.from({ length: Math.min(c.count, 5) }, (_, i) => ({
    id: `sec_dev${i + 1}`, name: pick(['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GITHUB_TOKEN', 'STRIPE_KEY', 'SLACK_WEBHOOK'], i),
    allow: [pick(['api.openai.com', 'api.anthropic.com', 'api.github.com', 'api.stripe.com', 'hooks.slack.com'], i)],
    headers: ['Authorization'], created_at: ago(60 * 24 * (i + 2)), last_used_at: i % 2 ? null : ago(40 * (i + 1)), on_echo: 'redact',
  }));
}
function webhooks(c: Config) {
  return Array.from({ length: Math.min(c.count, 3) }, (_, i) => ({
    id: `whk_dev${i + 1}`, url: pick(['https://hooks.acme.dev/platinum', 'https://example.com/webhooks/sbx', 'https://ci.acme.dev/notify'], i),
    events: ['sandbox.state_changed'], enabled: i !== 2, createdAt: ago(60 * 24 * (i + 1)), created_at: ago(60 * 24 * (i + 1)),
  }));
}
function audit(c: Config) {
  return Array.from({ length: c.count }, (_, i) => ({
    id: `aud_dev${i + 1}`, action: pick(['sandbox.created', 'sandbox.stopped', 'auth.api_key_created', 'template.built', 'sandbox.deleted', 'auth.member_invited'], i),
    resourceType: pick(['sandbox', 'sandbox', 'api_key', 'template', 'sandbox', 'org'], i), resourceId: `sbx_dev${String(i + 1).padStart(4, '0')}`,
    actorUserId: 'usr_dev', actorEmail: 'dev@example.com', actorName: pick(['Ada Lovelace', 'Grace Hopper', 'Alan Turing'], i), actorType: 'user',
    status: i % 7 === 6 ? 'error' : 'ok', source: pick(['web', 'api', 'cli'], i), apiKeyId: null, ip: '203.0.113.7', metadata: {}, createdAt: ago(9 * (i + 1)),
  }));
}
function ledger(c: Config) {
  // Newest first, counting back from the mock balance (42.50) so every row's balance adds up.
  let after = 42.5;
  return Array.from({ length: c.count }, (_, i) => {
    const amount = i % 4 === 3 ? 50 : -Math.round((3 + i * 1.7) * 100) / 100;
    const row = { id: `led_dev${i + 1}`, type: amount > 0 ? 'purchase' : 'usage', amount_usd: amount, balance_after_usd: after, created_at: ago(60 * 20 * (i + 1)) };
    after = Math.round((after - amount) * 100) / 100;
    return row;
  });
}
function invoices(c: Config) {
  return Array.from({ length: Math.min(c.count, 6) }, (_, i) => ({
    id: `inv_dev${i + 1}`, number: `PT-${String(1042 - i)}`, status: pick(['paid', 'paid', 'open', 'void'], i), type: 'one_time',
    amount_due_usd: pick([50, 100, 25, 250], i), amount_paid_usd: pick([50, 100, 0, 0], i), issued_at: ago(60 * 24 * 7 * (i + 1)),
    due_at: ago(60 * 24 * 7 * i), hosted_url: null, pdf_url: null,
  }));
}

/* ── routes ───────────────────────────────────────────────────────────────── */

// `alone`: the mock answers without asking the API first. `write`: in Mock mode the route's writes are simulated too;
// without it they reach the real API.
type Route = {
  key: string; label: string; match: (path: string) => boolean; mock?: (live: any, c: Config, url: URL) => any;
  alone?: boolean; write?: (method: string, url: URL, body: any) => any;
};
const exact = (p: string) => (path: string) => path === p;
export const ROUTES: Route[] = [
  { key: 'sandboxes', label: 'Sandboxes', match: exact('/v1/sandboxes'),
    mock: (l, c) => { const rows = sandboxes(c); return { ...(l || {}), rows, total: rows.length, has_more: false }; } },
  { key: 'templates', label: 'Templates', match: exact('/v1/templates'),
    // The list page asks for ?paginated=true and reads { rows, total, has_more }; the pickers want the bare array.
    mock: (_l, c, url) => { const rows = templates(c); return url.searchParams.get('paginated') === 'true' ? { rows, total: rows.length, has_more: false } : rows; } },
  { key: 'volumes', label: 'Volumes', match: exact('/v1/volumes'), mock: (l, c) => ({ ...(l || {}), volumes: volumes(c), next_cursor: null }) },
  { key: 'apikeys', label: 'API keys', match: exact('/v1/auth/api-keys'), mock: (_l, c) => apiKeys(c) },
  { key: 'secrets', label: 'Secrets', match: exact('/v1/secrets'), mock: (l, c) => { const items = secrets(c); return { ...(l || {}), items, total: items.length, cursor: null }; } },
  { key: 'webhooks', label: 'Webhooks', match: exact('/v1/webhooks'), mock: (_l, c) => webhooks(c) },
  { key: 'audit', label: 'Audit log', match: exact('/v1/audit'), mock: (l, c) => ({ ...(l || {}), rows: audit(c) }) },
  { key: 'billing', label: 'Billing', match: (p) => p === '/v1/billing/account',
    mock: (l) => ({ ...(l || {}), balance_usd: 42.5, balance_micros: 42_500_000 }) },
  { key: 'ledger', label: 'Billing activity', match: exact('/v1/billing/ledger'), mock: (l, c) => ({ ...(l || {}), ledger: ledger(c), has_more: false }) },
  { key: 'invoices', label: 'Invoices', match: exact('/v1/billing/invoices'), mock: (l, c) => { const inv = invoices(c); return { ...(l || {}), invoices: inv, total: inv.length, has_more: false }; } },
  { key: 'inference', label: 'Inference', match: (p) => p.startsWith('/v1/inference/') },
  { key: 'members', label: 'Members', match: (p) => p.startsWith('/v1/auth/orgs/members') || p.startsWith('/v1/auth/orgs/invites') },
  // Whole pages with many endpoints: each module answers the paths it knows and passes the rest through (undefined).
  { key: 'runners', label: 'Runners', match: (p) => p.startsWith('/v1/runners'), mock: (l, c, url) => mockRunners(url.pathname, url, l, c.count) ?? l },
  { key: 'apps', label: 'Apps', match: (p) => p.startsWith('/v1/apps'), alone: true,
    mock: (l, c, url) => mockApps(url.pathname, url, l, c.count) ?? l, write: (method, url, body) => mockAppsWrite(method, url.pathname, body) },
  { key: 'workers', label: 'Workers', match: (p) => p.startsWith('/v1/workers') || p.startsWith('/v1/sandboxes/sbx_cell'),
    mock: (l, c, url) => mockWorkers(url.pathname, url, l, c.count) ?? mockWorkerCell(url.pathname, c.count) ?? l },
];

/** Empty: the live body with every list emptied and every count zeroed, so it keeps the shape the page expects. */
function emptied(v: any): any {
  if (Array.isArray(v)) return [];
  if (v && typeof v === 'object') {
    const out: any = {};
    for (const [k, x] of Object.entries(v)) out[k] = /^(total|count|has_more)$/.test(k) ? (k === 'has_more' ? false : 0) : emptied(x);
    return out;
  }
  return v;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'x-pt-devtools': '1' } });

/** A mock's answer: its own status when it names one (a refusal, a 202), else 200. */
const reply = (body: any) => body instanceof MockReply ? json(body.body, body.status) : json(body ?? { error: 'not found', code: 'not_found' }, body == null ? 404 : 200);

/* ── fetch patch ──────────────────────────────────────────────────────────── */

let installed = false;
export function installDevFetch() {
  if (!DEVTOOLS_ON || installed || !isLocal()) return;
  installed = true;
  const real = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, window.location.origin);
    if (url.origin !== window.location.origin) return real(input, init);
    const c = read();
    const route = ROUTES.find(r => r.match(url.pathname));
    const mode: Mode = (route && c.routes[route.key]) || 'live';
    if (method !== 'GET') {
      if (mode !== 'mock' || !route?.write) return real(input, init);
      if (c.latency > 0) await new Promise(r => setTimeout(r, c.latency));
      let body: any = null;
      try { body = JSON.parse(String(init?.body ?? 'null')); } catch { /* no body */ }
      return reply(route.write(method, url, body));
    }
    if (c.latency > 0 && route) await new Promise(r => setTimeout(r, c.latency));
    if (!route || mode === 'live') return real(input, init);
    if (mode === 'loading') return new Promise<Response>(() => {});   // never answers: the view stays in its loading state
    if (mode === 'error') return json({ error: `Simulated failure (dev tools: ${route.label})`, code: 'dev_tools' }, 500);
    // An upstream error passes through as is: dressing `{ error }` up as a 200 would hand a list view an object.
    // Mock mode is the exception when the route can build the body on its own: a page whose API is switched off
    // locally (or not migrated) still shows its sample data.
    if (mode === 'mock' && route.alone && route.mock) return reply(route.mock(null, c, url));
    const res = await real(input, init).catch(() => null);
    if (res && !res.ok) {
      const own = mode === 'mock' && route.mock ? route.mock(null, c, url) : undefined;
      return own != null ? json(own) : res;
    }
    const live = res ? await res.json().catch(() => null) : null;
    if (mode === 'empty') return json(emptied(live));
    return json(route.mock ? route.mock(live, c, url) : live);
  };
}
if (typeof window !== 'undefined') installDevFetch();

/** A number that changes every time the dev-tools settings change: key the page on it to refetch in place.
 *  Always 0 outside `next dev` on localhost. */
export function useDevToolsNonce() {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!DEVTOOLS_ON || !isLocal()) return;
    const bump = () => setN(v => v + 1);
    window.addEventListener(DEVTOOLS_EVENT, bump);
    return () => window.removeEventListener(DEVTOOLS_EVENT, bump);
  }, []);
  return n;
}

/* ── panel ────────────────────────────────────────────────────────────────── */

export function DevTools() {
  const [open, setOpen] = useState(false);
  const [cfg, setCfg] = useState<Config>(DEFAULTS);
  const [local, setLocal] = useState(false);
  useEffect(() => { setLocal(isLocal()); setCfg(read()); }, []);
  if (!DEVTOOLS_ON || !local) return null;

  const active = Object.values(cfg.routes).filter(m => m && m !== 'live').length + (cfg.latency ? 1 : 0);
  const set = (next: Config) => { setCfg(next); write(next); announce(); };
  const setRoute = (key: string, m: Mode) => set({ ...cfg, routes: { ...cfg.routes, [key]: m } });
  const setAll = (m: Mode) => set({ ...cfg, routes: Object.fromEntries(ROUTES.map(r => [r.key, m === 'mock' && !r.mock ? 'live' : m])) });
  const reset = () => set(DEFAULTS);

  return (
    <div className="dx-dev">
      {open && (
        <div className="dx-dev-panel" role="dialog" aria-label="Dev tools">
          <div className="dx-dev-head">
            <span>Dev tools</span>
            <span className="dx-dev-tag">localhost only</span>
            <button type="button" className="dx-dev-x" aria-label="Close dev tools" onClick={() => setOpen(false)}><X size={14} /></button>
          </div>

          <div className="dx-dev-sec">
            <label className="dx-dev-row">
              <span>All sources</span>
              <select defaultValue="" onChange={(e) => { if (e.target.value) setAll(e.target.value as Mode); e.target.value = ''; }}>
                <option value="" disabled>Set all…</option>
                {MODES.map(([m, l]) => <option key={m} value={m}>{l}</option>)}
              </select>
            </label>
            <label className="dx-dev-row">
              <span>Latency</span>
              <select value={cfg.latency} onChange={(e) => set({ ...cfg, latency: Number(e.target.value) })}>
                {[0, 300, 1000, 3000].map(ms => <option key={ms} value={ms}>{ms ? `${ms} ms` : 'None'}</option>)}
              </select>
            </label>
          </div>

          <div className="dx-dev-sec dx-dev-list">
            {ROUTES.map(r => (
              <label key={r.key} className="dx-dev-row">
                <span>{r.label}</span>
                <select value={cfg.routes[r.key] || 'live'} onChange={(e) => setRoute(r.key, e.target.value as Mode)}
                  data-on={(cfg.routes[r.key] || 'live') !== 'live' ? '' : undefined}>
                  {MODES.filter(([m]) => m !== 'mock' || r.mock).map(([m, l]) => <option key={m} value={m}>{l}</option>)}
                </select>
              </label>
            ))}
          </div>

          <div className="dx-dev-sec">
            <label className="dx-dev-row">
              <span>Mock sandbox state</span>
              <select value={cfg.sandboxStates} onChange={(e) => set({ ...cfg, sandboxStates: e.target.value as SandboxStates })}>
                <option value="mixed">Mixed</option>
                <option value="running">All running</option>
                <option value="starting">All pending</option>
                <option value="stopped">All stopped</option>
                <option value="failed">All failed</option>
              </select>
            </label>
            <label className="dx-dev-row">
              <span>Mock rows</span>
              <select value={cfg.count} onChange={(e) => set({ ...cfg, count: Number(e.target.value) })}>
                {[3, 8, 25, 60].map(n => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
            <div className="dx-dev-row">
              <span>Toast</span>
              <span className="dx-dev-btns">
                <button type="button" onClick={() => toast.success('Sandbox created')}>Success</button>
                <button type="button" onClick={() => toast.error('Could not reach the control plane')}>Error</button>
              </span>
            </div>
          </div>

          <div className="dx-dev-foot">
            <span className="dx-dev-note">Mock rows are for display; actions on them reach the real API. Apps are fully simulated.</span>
            <span className="dx-dev-btns">
              <button type="button" onClick={reset} disabled={active === 0}>Reset all</button>
            </span>
          </div>
        </div>
      )}
      <button type="button" className="dx-dev-fab" aria-label={`Dev tools${active ? `, ${active} override${active === 1 ? '' : 's'} on` : ''}`}
        aria-expanded={open} onClick={() => setOpen(o => !o)}>
        <FlaskConical size={16} strokeWidth={1.75} />
        {active > 0 && <span className="dx-dev-badge">{active}</span>}
      </button>
    </div>
  );
}
