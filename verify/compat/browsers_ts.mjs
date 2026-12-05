// Real SDK conformance driver for the cloud-browser compat layers: the official Browserbase
// (@browserbasehq/sdk) and Steel (steel-sdk) clients, changed in nothing but baseURL and the key,
// with Playwright (playwright-core) connecting through the URL each SDK returns. Run via run.sh,
// or directly from a directory where the three packages are installed:
//
//   PT_TOKEN=pt_live_… PT_API_URL=https://api-dev.platinum.dev PT_PROXY_COUNTRY=US node browsers_ts.mjs
//
// PT_PROXY_COUNTRY: every session runs on the managed residential proxy in that country (how every
// browser number is measured). Prints one PASS/FAIL row per assertion, `CREATED <id>` for each
// session (the giga check deletes any the flow did not), `TIME <name> <ms>`; exits 1 on any FAIL.

import Browserbase from '@browserbasehq/sdk';
import Steel from 'steel-sdk';
import { chromium } from 'playwright-core';

const TOKEN = process.env.PT_TOKEN;
const API = (process.env.PT_API_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
const COUNTRY = process.env.PT_PROXY_COUNTRY;
const SITE = process.env.PT_SITE ?? 'https://example.com/';
if (!TOKEN) { console.error('set PT_TOKEN'); process.exit(2); }

let failed = 0;
const row = (op, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${op}${detail ? '  — ' + detail : ''}`); };
const ms = (t0) => `${Date.now() - t0} ms`;
const made = (s) => { console.log(`CREATED ${s.id}`); return s; };
const time = (name, t0) => console.log(`TIME ${name} ${Date.now() - t0}`);

async function drive(label, cdpUrl) {
  const t0 = Date.now();
  const browser = await chromium.connectOverCDP(cdpUrl, { timeout: 60_000 });
  time(`${label.replace(/\W+/g, '_')}_connect_ms`, t0);
  try {
    const ctx = browser.contexts()[0];
    const page = ctx.pages()[0] ?? await ctx.newPage();
    const res = await page.goto(SITE, { timeout: 60_000 });
    row(`${label}: Playwright connects and navigates`, !!res && res.status() < 400, `${res?.status()} "${await page.title()}" in ${ms(t0)}`);
    return page;
  } finally {
    await browser.close().catch(() => {});
  }
}

const bb = new Browserbase({ apiKey: TOKEN, baseURL: `${API}/compat/browserbase`, maxRetries: 0 });
const steel = new Steel({ steelAPIKey: TOKEN, baseURL: `${API}/compat/steel`, maxRetries: 0 });

// ── Browserbase ──────────────────────────────────────────────────────────────
try {
  let t0 = Date.now();
  const s = made(await bb.sessions.create({
    keepAlive: true, api_timeout: 600, userMetadata: { suite: 'compat-e2e' },
    ...(COUNTRY ? { proxies: [{ type: 'browserbase', geolocation: { country: COUNTRY } }] } : {}),
  }));
  time('bb_create_ms', t0);
  row('bb.sessions.create', s.status === 'RUNNING' && s.id.startsWith('brw_'), `${s.id} in ${ms(t0)}`);
  await drive('bb connectUrl', s.connectUrl);
  const live = await bb.sessions.debug(s.id);
  row('bb.sessions.debug: live view + pages', !!live.debuggerFullscreenUrl && live.pages.length >= 1, `${live.pages.length} page(s): ${live.pages.map((p) => p.url).join(', ')}`);
  const again = await bb.sessions.retrieve(s.id);
  row('bb.sessions.retrieve: a fresh connectUrl (keepAlive reconnect)', !!again.connectUrl);
  await drive('bb reconnect via retrieve().connectUrl', again.connectUrl);
  const ctx = await bb.contexts.create({ name: `compat-e2e-${Date.now()}` });
  console.log(`PROFILE ${ctx.id}`);
  row('bb.contexts.create', ctx.id.startsWith('bpf_'), ctx.id);
  const withCtx = made(await bb.sessions.create({ keepAlive: true, browserSettings: { context: { id: ctx.id, persist: true } } }));
  const b = await chromium.connectOverCDP(withCtx.connectUrl);
  await b.contexts()[0].addCookies([{ name: 'compat_e2e', value: 'kept', domain: new URL(SITE).hostname, path: '/' }]);
  await b.close().catch(() => {});
  t0 = Date.now();
  await bb.sessions.update(withCtx.id, { status: 'REQUEST_RELEASE' });
  row('bb release with context persist', true, ms(t0));
  const next = made(await bb.sessions.create({ browserSettings: { context: { id: ctx.id } } }));
  const b2 = await chromium.connectOverCDP(next.connectUrl);
  const cookies = await b2.contexts()[0].cookies();
  await b2.close().catch(() => {});
  row('bb context carried the cookie into the next session', cookies.some((c) => c.name === 'compat_e2e' && c.value === 'kept'));
  for (const id of [s.id, next.id]) await bb.sessions.update(id, { status: 'REQUEST_RELEASE' });
  row('bb.sessions.update(REQUEST_RELEASE)', (await bb.sessions.retrieve(s.id)).status === 'COMPLETED');
  await bb.contexts.delete(ctx.id);
  const unsupported = await bb.sessions.create({ browserSettings: { blockAds: true } }).catch((e) => e);
  row('bb unsupported field → 400 naming it', unsupported?.status === 400 && /blockAds/.test(unsupported.message), unsupported?.message);
} catch (e) {
  row('browserbase suite', false, `${e?.status ?? ''} ${e?.message ?? e}`);
}

// ── Steel ────────────────────────────────────────────────────────────────────
try {
  const t0 = Date.now();
  const s = made(await steel.sessions.create({ timeout: 600_000, metadata: { suite: 'compat-e2e' }, ...(COUNTRY ? { useProxy: { geolocation: { country: COUNTRY } } } : {}) }));
  time('steel_create_ms', t0);
  row('steel.sessions.create', s.status === 'live', `${s.id} in ${ms(t0)}`);
  row('steel: debugUrl and sessionViewerUrl', !!s.debugUrl && !!s.sessionViewerUrl);
  await drive('steel websocketUrl', s.websocketUrl);
  const page = await steel.sessions.list({ metadata: { suite: 'compat-e2e' } });
  row('steel.sessions.list(metadata)', page.sessions.some((x) => x.id === s.id));
  const r = await steel.sessions.release(s.id);
  row('steel.sessions.release', r.success && (await steel.sessions.retrieve(s.id)).status === 'released');
  const unsupported = await steel.sessions.create({ userAgent: 'x' }).catch((e) => e);
  row('steel unsupported field → 400 naming it', unsupported?.status === 400 && unsupported?.error?.param === 'userAgent', unsupported?.message);
} catch (e) {
  row('steel suite', false, `${e?.status ?? ''} ${e?.message ?? e}`);
}

console.log(`done: ${failed} failed`);
process.exit(failed ? 1 : 0);
