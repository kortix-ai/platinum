// Real SDK conformance driver for the Kernel, Browser Use, Hyperbrowser and Anchor compat layers:
// the official clients (@onkernel/sdk, browser-use-sdk, @hyperbrowser/sdk, anchorbrowser), changed
// in nothing but base URL and key, with Playwright (playwright-core) connecting through the URL
// each SDK returns. Run via run.sh, or directly from a directory where the packages are installed:
//
//   PT_TOKEN=pt_live_… PT_API_URL=https://api-dev.platinum.dev PT_PROXY_COUNTRY=US node browsers_more_ts.mjs
//
// PT_PROXY_COUNTRY: sessions run on the managed residential proxy (in that country where the vendor
// names one; Kernel's stealth proxy takes no country). Prints one PASS/FAIL row per assertion,
// `CREATED <brw_id>` for each session and `PROFILE <bpf_id>` for each profile (the giga check deletes
// any the flow did not; `ANCHOR_PROFILE <name>` for one Anchor made by name), `TIME <name> <ms>`;
// exits 1 on any FAIL.

import Kernel from '@onkernel/sdk';
import { BrowserUse } from 'browser-use-sdk/v4';
import { Hyperbrowser } from '@hyperbrowser/sdk';
import { createAnchorbrowserClient, Sessions as AnchorSessions, Profiles as AnchorProfiles } from 'anchorbrowser';
import { chromium } from 'playwright-core';

const TOKEN = process.env.PT_TOKEN;
const API = (process.env.PT_API_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
const COUNTRY = process.env.PT_PROXY_COUNTRY;
const SITE = process.env.PT_SITE ?? 'https://example.com/';
const RUN = `e2e${Date.now() % 1_000_000}`;
if (!TOKEN) { console.error('set PT_TOKEN'); process.exit(2); }

let failed = 0;
const row = (op, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${op}${detail ? '  — ' + detail : ''}`); };
const ms = (t0) => `${Date.now() - t0} ms`;
const time = (name, t0) => console.log(`TIME ${name} ${Date.now() - t0}`);
const made = (id) => { console.log(`CREATED ${id}`); return id; };
const profileMade = (id) => { console.log(`PROFILE ${id}`); return id; };

// Browser Use shows Platinum ids as UUIDs (the browser's ULID written as one): back to brw_/bpf_.
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const platinumId = (prefix, u) => {
  let n = BigInt(`0x${u.replace(/-/g, '')}`);
  let out = '';
  for (let i = 0; i < 26; i++) { out = CROCKFORD[Number(n & 31n)] + out; n >>= 5n; }
  return `${prefix}_${out}`;
};

async function drive(label, cdpUrl, fn) {
  const t0 = Date.now();
  const browser = await chromium.connectOverCDP(cdpUrl, { timeout: 60_000 });
  time(`${label.replace(/\W+/g, '_')}_connect_ms`, t0);
  try {
    const ctx = browser.contexts()[0];
    const page = ctx.pages()[0] ?? await ctx.newPage();
    const res = await page.goto(SITE, { timeout: 60_000 });
    row(`${label}: Playwright connects and navigates`, !!res && res.status() < 400, `${res?.status()} "${await page.title()}" in ${ms(t0)}`);
    if (fn) await fn(ctx);
  } finally {
    await browser.close().catch(() => {});
  }
}

const cookieKept = async (cdpUrl) => {
  const b = await chromium.connectOverCDP(cdpUrl, { timeout: 60_000 });
  try { return (await b.contexts()[0].cookies()).some((c) => c.name === 'compat_more' && c.value === RUN); }
  finally { await b.close().catch(() => {}); }
};
const setCookie = (ctx) => ctx.addCookies([{ name: 'compat_more', value: RUN, domain: new URL(SITE).hostname, path: '/' }]);

// ── Kernel ───────────────────────────────────────────────────────────────────
try {
  const kernel = new Kernel({ apiKey: TOKEN, baseURL: `${API}/compat/kernel`, maxRetries: 0 });
  let t0 = Date.now();
  const b = await kernel.browsers.create({ tags: { suite: RUN }, timeout_seconds: 600, ...(COUNTRY ? { stealth: true } : {}) });
  made(b.session_id);
  time('kernel_create_ms', t0);
  row('kernel.browsers.create', b.session_id.startsWith('brw_') && !!b.cdp_ws_url, `${b.session_id} in ${ms(t0)}`);
  await drive('kernel cdp_ws_url', b.cdp_ws_url);
  const again = await kernel.browsers.retrieve(b.session_id);
  row('kernel.browsers.retrieve: a fresh cdp_ws_url and live view', !!again.cdp_ws_url && !!again.browser_live_view_url);
  const view = await kernel.browsers.liveView.create(b.session_id, { scope: 'read' });
  row('kernel live view (read)', view.scope === 'read' && !!view.url);
  const p = await kernel.profiles.create({ name: `kernel-${RUN}` });
  profileMade(p.id);
  const withProfile = await kernel.browsers.create({ profile: { name: `kernel-${RUN}`, save_changes: true } });
  made(withProfile.session_id);
  await drive('kernel profile session', withProfile.cdp_ws_url, setCookie);
  t0 = Date.now();
  await kernel.browsers.deleteByID(withProfile.session_id);
  row('kernel delete saves the profile', true, ms(t0));
  const next = await kernel.browsers.create({ profile: { id: p.id } });
  made(next.session_id);
  row('kernel profile carried the cookie into the next browser', await cookieKept(next.cdp_ws_url));
  for (const id of [b.session_id, next.session_id]) await kernel.browsers.deleteByID(id);
  await kernel.profiles.delete(p.id);
  const refused = await kernel.browsers.create({ gpu: true }).catch((e) => e);
  row('kernel unsupported field → 400 naming it', refused?.status === 400 && refused?.error?.unsupported_fields?.[0] === 'gpu', refused?.message);
} catch (e) {
  row('kernel suite', false, `${e?.status ?? ''} ${e?.message ?? e}`);
}

// ── Browser Use ──────────────────────────────────────────────────────────────
try {
  const bu = new BrowserUse({ apiKey: TOKEN, baseUrl: `${API}/compat/browser-use/api/v4`, maxRetries: 0 });
  const t0 = Date.now();
  const s = await bu.browsers.create({ metadata: { suite: RUN }, timeout: 10, proxyCountryCode: COUNTRY ? COUNTRY.toLowerCase() : null });
  made(platinumId('brw', s.id));
  time('browser_use_create_ms', t0);
  row('browser_use.browsers.create', s.status === 'active' && !!s.cdpUrl && !!s.liveUrl, `${s.id} in ${ms(t0)}`);
  await drive('browser_use cdpUrl', s.cdpUrl);
  const page = await bu.browsers.list({ metadata: [`suite=${RUN}`] });
  row('browser_use.browsers.list(metadata)', page.items.some((x) => x.id === s.id));
  const stopped = await bu.browsers.stop(s.id);
  row('browser_use.browsers.stop', stopped.status === 'stopped');
  const refused = await bu.browsers.create({ proxyCountryCode: null, allowResizing: true }).catch((e) => e);
  row('browser_use unsupported field → 422 naming it', refused?.statusCode === 422 && /allowResizing/.test(refused?.message), refused?.message);
} catch (e) {
  row('browser_use suite', false, `${e?.statusCode ?? ''} ${e?.message ?? e}`);
}

// ── Hyperbrowser ─────────────────────────────────────────────────────────────
try {
  const hb = new Hyperbrowser({ apiKey: TOKEN, baseUrl: `${API}/compat/hyperbrowser` });
  const t0 = Date.now();
  const s = await hb.sessions.create({ timeoutMinutes: 10, ...(COUNTRY ? { useProxy: true, proxyCountry: COUNTRY.toUpperCase() } : {}) });
  made(s.id);
  time('hyperbrowser_create_ms', t0);
  row('hyperbrowser.sessions.create', s.status === 'active' && !!s.wsEndpoint && !!s.liveUrl, `${s.id} in ${ms(t0)}`);
  await drive('hyperbrowser wsEndpoint', s.wsEndpoint);
  const got = await hb.sessions.get(s.id);
  row('hyperbrowser.sessions.get: a fresh wsEndpoint', !!got.wsEndpoint);
  row('hyperbrowser.sessions.stop', (await hb.sessions.stop(s.id)).success === true && (await hb.sessions.get(s.id)).status === 'closed');
  const refused = await hb.sessions.create({ adblock: true }).catch((e) => e);
  row('hyperbrowser unsupported field → 400 naming it', refused?.statusCode === 400 && refused?.details?.param === 'adblock', refused?.message);
} catch (e) {
  row('hyperbrowser suite', false, `${e?.statusCode ?? ''} ${e?.message ?? e}`);
}

// ── Anchor ───────────────────────────────────────────────────────────────────
try {
  const client = createAnchorbrowserClient({ baseUrl: `${API}/compat/anchor`, auth: () => TOKEN });
  let t0 = Date.now();
  const { data: s } = await AnchorSessions.createSession({
    client,
    body: {
      session: { tags: [RUN], timeout: { max_duration: 10 }, recording: { active: false },
        ...(COUNTRY ? { proxy: { active: true, type: 'anchor_proxy', country_code: COUNTRY.toLowerCase() } } : {}) },
      browser: { profile: { name: `anchor-${RUN}`, persist: true } },
    },
  });
  made(s.id);
  console.log(`ANCHOR_PROFILE anchor-${RUN}`);
  time('anchor_create_ms', t0);
  row('anchor.sessions.createSession', s.id.startsWith('brw_') && !!s.cdp_url && !!s.live_view_url, `${s.id} in ${ms(t0)}`);
  await drive('anchor cdp_url', s.cdp_url, setCookie);
  const got = await AnchorSessions.getSession({ client, path: { session_id: s.id } });
  row('anchor.sessions.getSession', got.data.status === 'running' && !!got.data.cdp_url);
  const pages = await AnchorSessions.getSessionPages({ client, path: { session_id: s.id } });
  row('anchor.sessions.getSessionPages', pages.data.count >= 1, pages.data.items.map((p) => p.url).join(', '));
  t0 = Date.now();
  await AnchorSessions.deleteSession({ client, path: { session_id: s.id } });
  row('anchor deleteSession saves the profile', true, ms(t0));
  const prof = await AnchorProfiles.getProfile({ client, path: { name: `anchor-${RUN}` } });
  row('anchor profile made by persist', prof.data.name === `anchor-${RUN}`);
  const { data: next } = await AnchorSessions.createSession({ client, body: { session: { recording: { active: false } }, browser: { profile: { name: `anchor-${RUN}` } } } });
  made(next.id);
  row('anchor profile carried the cookie into the next session', await cookieKept(next.cdp_url));
  await AnchorSessions.deleteSession({ client, path: { session_id: next.id } });
  await AnchorProfiles.deleteProfile({ client, path: { name: `anchor-${RUN}` } });
  const refused = await AnchorSessions.createSession({ client, body: { browser: { adblock: { active: true } } } }).catch((e) => e);
  row('anchor unsupported field → 400 naming it', refused?.status === 400 && refused?.error?.error?.param === 'browser.adblock.active', refused?.message);
} catch (e) {
  row('anchor suite', false, `${e?.status ?? ''} ${e?.message ?? e}`);
}

console.log(`done: ${failed} failed`);
process.exit(failed ? 1 : 0);
