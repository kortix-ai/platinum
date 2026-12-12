// browser_captcha_detect and browser_captcha_solve against a fake browser (fakeCdp.ts): the opt-in
// solve group, the Web Bot Auth refusal, the detect result's shape, how a solve maps to { ok, kind,
// ms, clicks }, the timeout, and that neither tool ever returns the token or sends a CDP method
// outside the solver's published list (a restricted CDP connection allows exactly those).
// browsers.e2e.test.ts drives the same tools against a real Chromium and Cloudflare's test sitekeys.

import { describe, expect, it } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { CDP_METHODS } from '@platinum-dev/captcha-turnstile/cdp';
import { connectServer, callTool, routeMock } from './helpers.js';
import { ALL_PERMISSIONS, DEFAULT_PERMISSIONS, type Permission } from '../src/server.js';
import { BrowserPool } from '../src/browserPool.js';
import { startFakeCdp, CHECKBOX, IFRAME_BOX, TOKEN, type FakeMode } from './fakeCdp.js';

const row = (over: Record<string, unknown> = {}) => ({
  id: 'brw_1', name: 'b', status: 'running', sandbox_id: 'sbx_1', region: 'fr-par', idle_timeout_minutes: 15,
  last_error: null, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', headful: false, web_bot_auth: false, ...over,
});

/** What the pool sends to set a session up, before any CAPTCHA tool code runs. */
const SESSION_SETUP = ['Target.setDiscoverTargets', 'Target.getTargets', 'Target.attachToTarget', 'Page.enable', 'Page.setLifecycleEventsEnabled'];

async function setup(mode: FakeMode, opts: { wba?: boolean; permissions?: Permission[] } = {}) {
  const cdp = startFakeCdp(mode);
  const m = routeMock([
    { method: 'GET', path: '/v1/browsers/brw_1', respond: () => ({ json: row({ web_bot_auth: !!opts.wba }) }) },
    { method: 'POST', path: '/v1/browsers/brw_1/cdp-url', respond: () => ({ json: { cdp_url: `${cdp.url}?t=SECRET-cdp-token-123`, expires_at: '2099-01-01T00:00:00Z' } }) },
  ]);
  const c = await connectServer(new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: m.fetch, retries: 0 }),
    { permissions: opts.permissions ?? ALL_PERMISSIONS, browserPool: new BrowserPool({ connectTimeoutMs: 2_000 }) });
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await callTool(c.client, name, args);
    const all = JSON.stringify(r);
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain('SECRET-cdp-token');
    return r as typeof r & { structuredContent: any };
  };
  return { cdp, m, c, call, close: async () => { await c.close(); cdp.stop(); } };
}

async function toolNames(permissions: Permission[]): Promise<string[]> {
  const { c, close } = await setup('none', { permissions });
  const names = (await c.client.listTools()).tools.map((t) => t.name);
  await close();
  return names;
}

describe('CAPTCHA tools', () => {
  it('solve is opt-in: the default groups register detect only; the solve group alone registers solve', async () => {
    const def = await toolNames([...DEFAULT_PERMISSIONS]);
    expect(def).toContain('browser_captcha_detect');
    expect(def).not.toContain('browser_captcha_solve');
    expect(DEFAULT_PERMISSIONS).not.toContain('solve');
    expect(ALL_PERMISSIONS).toContain('solve');
    expect(await toolNames(['solve'])).toEqual(['browser_captcha_solve', 'browser_captcha_solve_billed']);
  });

  it('browser_captcha_solve refuses a browser that signs with Web Bot Auth, before connecting to it', async () => {
    const t = await setup('interactive', { wba: true });
    const r = await t.call('browser_captcha_solve', { browser_id: 'brw_1' });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/signs its requests with Web Bot Auth.*never solves a CAPTCHA.*live view/);
    expect(t.m.countPath('POST', '/cdp-url')).toBe(0);
    expect(t.cdp.st.methods).toEqual([]);
    // detect still works there, and says not to solve
    const d = await t.call('browser_captcha_detect', { browser_id: 'brw_1' });
    expect(d.isError).toBeFalsy();
    expect(d.structuredContent).toMatchObject({ web_bot_auth: true, solve_enabled: false, found: true });
    expect(d.text).toMatch(/automated agent \(web_bot_auth\), so it does not solve CAPTCHAs/);
    expect(t.cdp.st.clicks).toBe(0);
    await t.close();
  });

  it('browser_captcha_detect returns kind, state, frame and box, and clicks, scrolls and evaluates nothing', async () => {
    const t = await setup('interactive');
    const r = await t.call('browser_captcha_detect', { browser_id: 'brw_1' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toEqual({
      browser_id: 'brw_1', tab_id: 'P1', url: 'https://site.example/login', title: 'Site', found: true,
      challenges: [{ kind: 'turnstile', state: 'unsolved', frame: 'https://challenges.cloudflare.com', box: IFRAME_BOX, text: 'Verify you are human', solvable: true }],
      web_bot_auth: false, solve_enabled: true,
    });
    expect(r.text).toContain('turnstile: unsolved, frame https://challenges.cloudflare.com at (40, 100) 300x65: "Verify you are human"');
    expect(r.text).toMatch(/do not click or type on the page/);
    expect(r.text).toMatch(/browser_captcha_solve can try turnstile/);
    expect(t.cdp.st.methods).not.toContain('Input.dispatchMouseEvent');
    expect(t.cdp.st.methods).not.toContain('DOM.scrollIntoViewIfNeeded');
    expect(t.cdp.st.methods.some((m) => m.startsWith('Runtime.'))).toBe(false);
    await t.close();
  });

  it('browser_captcha_detect: no CAPTCHA, a reCAPTCHA it cannot solve, an unknown tab', async () => {
    const none = await setup('none');
    const n = await none.call('browser_captcha_detect', { browser_id: 'brw_1' });
    expect(n.structuredContent).toMatchObject({ found: false, challenges: [] });
    expect(n.text).toContain('no CAPTCHA on this tab');
    const gone = await none.call('browser_captcha_detect', { browser_id: 'brw_1', tab_id: 'NOPE' });
    expect(gone.isError).toBe(true);
    expect(gone.text).toMatch(/No open tab NOPE/);
    await none.close();

    const rc = await setup('recaptcha', { permissions: [...DEFAULT_PERMISSIONS] });
    const d = await rc.call('browser_captcha_detect', { browser_id: 'brw_1', tab_id: 'P1' });
    expect(d.structuredContent.challenges).toEqual([
      { kind: 'recaptcha_v2', state: 'unsolved', frame: 'https://www.google.com', box: IFRAME_BOX, text: null, solvable: false },
    ]);
    expect(d.structuredContent.solve_enabled).toBe(false);
    expect(d.text).toMatch(/ask a person to solve it in the live view/);
    await rc.close();
  });

  it('browser_captcha_solve passes a Turnstile widget and returns ok, kind, ms and clicks, never the token', async () => {
    const t = await setup('interactive');
    const r = await t.call('browser_captcha_solve', { browser_id: 'brw_1', timeout_s: 20 });
    expect(r.isError).toBeFalsy();
    const s = r.structuredContent;
    expect(s).toMatchObject({ browser_id: 'brw_1', tab_id: 'P1', ok: true, kind: 'turnstile', clicks: 1 });
    expect(Object.keys(s).sort()).toEqual(['browser_id', 'clicks', 'kind', 'ms', 'ok', 'tab_id', 'title', 'url', 'widget_text']);
    expect(s.ms).toBeGreaterThanOrEqual(3_000);   // waits 3 s for a pass without a click first
    expect(r.text).toMatch(/^passed turnstile in \d+ ms with 1 click\(s\)/);
    // the click landed on the checkbox, inside the widget's iframe
    const [p] = t.cdp.st.presses;
    expect(p.x).toBeGreaterThanOrEqual(IFRAME_BOX.x + CHECKBOX.x);
    expect(p.x).toBeLessThanOrEqual(IFRAME_BOX.x + CHECKBOX.x + CHECKBOX.width);
    expect(p.y).toBeGreaterThanOrEqual(IFRAME_BOX.y + CHECKBOX.y);
    expect(p.y).toBeLessThanOrEqual(IFRAME_BOX.y + CHECKBOX.y + CHECKBOX.height);
    await t.close();
  }, 30_000);

  it('browser_captcha_solve clears the Cloudflare challenge page and reports it as cloudflare_challenge', async () => {
    const t = await setup('challenge');
    const r = await t.call('browser_captcha_solve', { browser_id: 'brw_1', timeout_s: 20 });
    expect(r.structuredContent).toMatchObject({ ok: true, kind: 'cloudflare_challenge', clicks: 1, url: 'https://site.example/home', title: 'Site' });
    await t.close();
  }, 30_000);

  it('browser_captcha_solve gives up at timeout_s with ok false and the widget text', async () => {
    const t = await setup('never');
    const t0 = Date.now();
    const r = await t.call('browser_captcha_solve', { browser_id: 'brw_1', timeout_s: 5 });
    const took = Date.now() - t0;
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ ok: false, kind: 'turnstile', clicks: 1, widget_text: 'Verify you are human' });
    expect(r.structuredContent.ms).toBeGreaterThanOrEqual(5_000);
    expect(took).toBeLessThan(9_000);
    expect(r.text).toMatch(/did not pass turnstile within 5 s \(1 click\(s\)\)/);
    expect(r.text).toMatch(/live view/);
    await t.close();
  }, 30_000);

  it('browser_captcha_solve refuses a reCAPTCHA (not solved here) without clicking', async () => {
    const t = await setup('recaptcha');
    const r = await t.call('browser_captcha_solve', { browser_id: 'brw_1' });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/shows recaptcha_v2, which browser_captcha_solve does not solve/);
    expect(t.cdp.st.clicks).toBe(0);
    await t.close();
  });

  it('every CDP method the tools send is in CDP_METHODS (or the session setup), and none runs a script', async () => {
    const sent = new Set<string>();
    for (const mode of ['interactive', 'challenge'] as const) {
      const t = await setup(mode);
      await t.call('browser_captcha_detect', { browser_id: 'brw_1' });
      await t.call('browser_captcha_solve', { browser_id: 'brw_1', timeout_s: 20 });
      for (const m of t.cdp.st.methods) sent.add(m);
      await t.close();
    }
    const allowed = new Set<string>([...CDP_METHODS, ...SESSION_SETUP]);
    expect([...sent].filter((m) => !allowed.has(m))).toEqual([]);
    expect(sent.has('Input.dispatchMouseEvent')).toBe(true);
  }, 60_000);
});
