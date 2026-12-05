// browser_captcha_detect and browser_captcha_solve end to end: a REAL headless Chromium behind the
// fake preview proxy (chromium.ts), a fake /v1/browsers API, and a local page that renders Cloudflare's
// real Turnstile widget with one of Cloudflare's published test sitekeys (they work on any hostname
// and never judge the visitor: pass, block, or force a click). The widget loads from
// challenges.cloudflare.com, so this needs the network: opt in with PT_CAPTCHA_E2E=1.
//   PT_CAPTCHA_E2E=1 bun test test/captcha.e2e.test.ts

import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, callTool, routeMock, type Connected } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';
import { BrowserPool } from '../src/browserPool.js';
import { findChromium, launchChromium, startProxy, type Chromium } from './chromium.js';

setDefaultTimeout(90_000);

/** Cloudflare's test sitekeys (developers.cloudflare.com/turnstile/troubleshooting/testing). */
const SITEKEYS = { pass: '1x00000000000000000000AA', block: '2x00000000000000000000AB', interactive: '3x00000000000000000000FF' };
/** The token every test sitekey returns. The tools must never show it. */
const DUMMY_TOKEN = 'XXXX.DUMMY.TOKEN.XXXX';

const on = process.env.PT_CAPTCHA_E2E === '1';
const bin = on ? findChromium() : null;
let chrome: Chromium | null = null;
let skipWhy = !on ? 'set PT_CAPTCHA_E2E=1 (needs challenges.cloudflare.com)' : bin ? '' : 'no Chromium/Chrome binary found (set CHROME_PATH)';
if (on && bin) {
  try { chrome = await launchChromium(bin); } catch (e) { skipWhy = (e as Error).message; }
}
if (skipWhy) console.warn(`[captcha.e2e] SKIPPED: ${skipWhy}`);
const suite = chrome ? describe : describe.skip;

suite('CAPTCHA tools against Cloudflare Turnstile test sitekeys (real Chromium)', () => {
  let proxy: ReturnType<typeof startProxy>;
  let site: ReturnType<typeof Bun.serve>;
  let c: Connected;
  let origin = '';
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await callTool(c.client, name, args);
    expect(JSON.stringify(r)).not.toContain(DUMMY_TOKEN);
    return r as typeof r & { structuredContent: any };
  };
  /** Navigate, then wait for the widget to render (it loads from Cloudflare). */
  const open = async (key: keyof typeof SITEKEYS) => {
    const nav = await call('browser_navigate', { browser_id: 'brw_e2e', url: `${origin}/?k=${key}` });
    expect(nav.isError).toBeFalsy();
    for (let i = 0; i < 40; i++) {
      const d = await call('browser_captcha_detect', { browser_id: 'brw_e2e' });
      if (d.structuredContent?.challenges?.some((x: any) => x.kind === 'turnstile')) return d;
      await Bun.sleep(500);
    }
    throw new Error('the Turnstile widget did not render within 20 s');
  };

  beforeAll(async () => {
    proxy = startProxy(chrome!.wsUrl);
    site = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch(req) {
        const key = SITEKEYS[(new URL(req.url).searchParams.get('k') ?? 'interactive') as keyof typeof SITEKEYS] ?? SITEKEYS.interactive;
        return new Response(`<!doctype html><html><head><title>turnstile test</title>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script></head>
<body style="margin:0;padding:40px;font-family:sans-serif"><h1>Turnstile test</h1>
<form><div class="cf-turnstile" data-sitekey="${key}"></div></form></body></html>`, { headers: { 'content-type': 'text/html' } });
      },
    });
    // localhost, not 127.0.0.1: the widget is then cross-site, an out-of-process frame as on a real site
    origin = `http://localhost:${site.port}`;
    const m = routeMock([
      { method: 'GET', path: '/v1/browsers/brw_e2e', respond: () => ({ json: {
        id: 'brw_e2e', name: null, status: 'running', sandbox_id: 'sbx_e2e', region: 'local', idle_timeout_minutes: 0, last_error: null,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(), headful: false, web_bot_auth: false,
      } }) },
      { method: 'POST', path: '/v1/browsers/brw_e2e/cdp-url', respond: () => { const u = proxy.mint(); return { json: { cdp_url: u.url, expires_at: u.expires_at } }; } },
    ]);
    c = await connectServer(new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: m.fetch, retries: 0 }),
      { permissions: ALL_PERMISSIONS, browserPool: new BrowserPool() });
  });

  afterAll(async () => {
    await c?.close();
    proxy?.stop();
    site?.stop(true);
    await chrome?.stop();
  });

  it('interactive sitekey: detect sees an unsolved widget, solve passes it with one click, detect then sees it solved', async () => {
    const d = await open('interactive');
    const w = d.structuredContent.challenges.find((x: any) => x.kind === 'turnstile');
    expect(w).toMatchObject({ state: 'unsolved', frame: 'https://challenges.cloudflare.com', solvable: true });
    expect(w.box.width).toBeGreaterThan(100);
    const r = await call('browser_captcha_solve', { browser_id: 'brw_e2e', timeout_s: 45 });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ ok: true, kind: 'turnstile', clicks: 1 });
    const after = await call('browser_captcha_detect', { browser_id: 'brw_e2e' });
    expect(after.structuredContent.challenges.find((x: any) => x.kind === 'turnstile')?.state).toBe('solved');
  });

  it('pass sitekey: solve returns ok with no click', async () => {
    await open('pass');
    const r = await call('browser_captcha_solve', { browser_id: 'brw_e2e', timeout_s: 45 });
    expect(r.structuredContent).toMatchObject({ ok: true, kind: 'turnstile', clicks: 0 });
  });

  it('block sitekey: solve gives up at timeout_s with ok false', async () => {
    await open('block');
    const r = await call('browser_captcha_solve', { browser_id: 'brw_e2e', timeout_s: 10 });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ ok: false, kind: 'turnstile' });
    expect(r.structuredContent.ms).toBeGreaterThanOrEqual(10_000);
  });
});
