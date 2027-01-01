// The CAPTCHA agent in auto mode, end to end, with zero client calls: a REAL local Chromium with the
// guest's switches, the REAL agent process (captcha-agent.cjs, started as the supervisor starts
// it), a fake Turnstile-shaped widget and a mock control plane that stands in for the solver. The
// "agent" (the client) only opens the page and reads what the page itself shows: it never calls a
// CAPTCHA method, never clicks, never enables Runtime on the agent's session.
// The exit rung too: a challenge page whose site rejects the clearance until the browser is on
// another exit (the mock control plane's move), and a widget that comes back on every page.
// Needs Chromium (PT_TEST_CHROME, or playwright's in its cache); skipped without one. No network.

import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROMIUM_FLAGS } from '../image';
import { devtoolsOf, ownDevtoolsPort } from './testChromium';

function findChrome(): string | null {
  if (process.env.PT_TEST_CHROME) return process.env.PT_TEST_CHROME;
  const cache = join(homedir(), '.cache/ms-playwright');
  if (process.platform !== 'linux' || !existsSync(cache)) return null;
  for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
    const p = join(cache, d, 'chrome-linux64/chrome');
    if (existsSync(p)) return p;
  }
  return null;
}
const chrome = findChrome();
const procs: { kill: (s?: number) => void }[] = [];
const dirs: string[] = [];
afterAll(() => { for (const p of procs) p.kill(9); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

// ── the site: a login form gated by a Turnstile-shaped widget ──
const widget = (sitekey: string, extra = '') => `<form id="f"><div class="cf-turnstile" data-sitekey="${sitekey}" data-callback="onTok"></div>
  <input name="user" value="demo"><button type="button" id="go" onclick="document.title = (window.__tok || document.querySelector('[name=cf-turnstile-response]')?.value) ? 'welcome' : 'blocked'">Sign in</button></form>
  <script>window.onTok = (t) => { window.__tok = t; };${extra}</script>`;
const site = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch: async (req) => {
    const u = new URL(req.url);
    const html = (b: string) => new Response(`<!doctype html><title>login</title><body>${b}</body>`, { headers: { 'content-type': 'text/html' } });
    if (u.pathname === '/self-pass') {
      // The identity alone is enough: the widget fills its own field 2 s after load, inside the
      // agent's wait (5 s here) and after its first look (~0.5 s after load: one that looked only
      // after the fill would find nothing open and report nothing, which is not what this tests).
      return html(widget('0x4AAAAAAAselfpass0000000', `setTimeout(() => { const i = document.createElement('input'); i.name = 'cf-turnstile-response'; i.value = 'SELF-PASSED-TOKEN-0123456789'; document.getElementById('f').appendChild(i); }, 2000);`));
    }
    if (u.pathname === '/none') return html('<h1>no widget here</h1>');
    // Whether the agent has asked for a solve of sitekey k: the pages below move only once one is under way.
    if (u.pathname === '/asked') return new Response(cp.solves.some((x) => x.challenge.sitekey === u.searchParams.get('k')) ? 'yes' : 'no');
    if (u.pathname === '/reloads' || u.pathname === '/reloads-slow' || u.pathname === '/to-other-host') {
      // A sign-in page that loads itself again once the agent asked for its widget's (slow) solve, as a site's own reload
      // or redirect back to its form does: the same widget on the new document. Once (a cookie says it moved).
      // /reloads-slow: the new document's response is held 2 s, so the solve (1 s) answers while the old document is
      // still shown and going away. /to-other-host: the same page and widget, from another host (localhost).
      const k = u.pathname === '/reloads' ? '0x4AAAAAAAreloadSLOW00000' : u.pathname === '/reloads-slow' ? '0x4AAAAAAAreloadFAST00000' : '0x4AAAAAAAotherHOST000000';
      const moved = /(^|;\s*)moved=1/.test(req.headers.get('cookie') ?? '');
      if (moved && u.pathname === '/reloads-slow') await Bun.sleep(2000);
      const to = u.pathname === '/to-other-host' ? `location.href = 'http://localhost:${u.port}/to-other-host'` : 'location.reload()';
      return html(widget(k, moved || u.hostname === 'localhost' ? '' : `const t = setInterval(async () => { if ((await (await fetch('/asked?k=${k}')).text()) === 'yes') { clearInterval(t); document.cookie = 'moved=1; path=/'; ${to}; } }, 50);`));
    }
    if (u.pathname === '/recaptcha/api.js') return new Response('/* the widget draws nothing: its field never comes */', { headers: { 'content-type': 'text/javascript' } });
    if (u.pathname === '/rc-a' || u.pathname === '/rc-b') {
      // Finding 1: a reCAPTCHA-shaped widget whose script is loading (no response field yet) on 127.0.0.1; 0.9 s after
      // the agent asked for its solve the tab goes to the same widget on another host (localhost), whose page has its field
      // and records every token its callback gets.
      const k = '6LcarryHOSTcarryHOSTcarryHOST00000000000';
      if (u.pathname === '/rc-b') return html(`<form><div class="g-recaptcha" data-sitekey="${k}" data-callback="onTok"></div><textarea name="g-recaptcha-response"></textarea></form>
        <script>window.onTok = (t) => { (window.__toks = window.__toks || []).push(t); };</script>`);
      return html(`<form><div class="g-recaptcha" data-sitekey="${k}" data-callback="onTok"></div></form><script src="/recaptcha/api.js"></script>
        <script>window.onTok = (t) => { window.__tokA = t; }; const t = setInterval(async () => { if ((await (await fetch('/asked?k=${k}')).text()) === 'yes') { clearInterval(t); setTimeout(() => { location.href = 'http://localhost:${u.port}/rc-b'; }, 900); } }, 50);</script>`);
    }
    if (u.pathname === '/rcframed' || u.pathname === '/rcinner') {
      // Re-review A: a reCAPTCHA-shaped widget in a same-origin child frame whose script draws its response field 3 s
      // after the frame loads; the page loads itself again once the agent asked for its solve (a new child frame, a new
      // frame id). The first solve answers while the new frame's field is not drawn yet: the carried token waits for it.
      // ?self=1: the widget passes by itself as its field is drawn, 1.5 s in, while the carried token waits for that field
      // (its own token in the field, its callback run).
      const k = '6LcarryOWNERcarryOWNERcarryOWNER00000000';
      const self = u.searchParams.has('self');
      if (u.pathname === '/rcinner') return html(`<form><div class="g-recaptcha" data-sitekey="${k}" data-callback="onTok"></div></form><script src="/recaptcha/api.js"></script>
        <script>window.onTok = (t) => { (parent.__toks = parent.__toks || []).push(t); };
        setTimeout(() => { const f = document.createElement('textarea'); f.name = 'g-recaptcha-response'; document.forms[0].appendChild(f);
          ${self ? `f.value = 'SELF-PASSED-TOKEN-0123456789-0123456789'; window.onTok(f.value);` : ''} }, ${self ? 1500 : 3000});</script>`);
      return html(`<iframe src="/rcinner${self ? '?self=1' : ''}"></iframe><script>if (!sessionStorage.r) { const t = setInterval(async () => {
        if ((await (await fetch('/asked?k=${k}')).text()) === 'yes') { clearInterval(t); sessionStorage.r = '1'; location.reload(); } }, 50); }</script>`);
    }
    if (u.pathname === '/inner') {
      // Finding 2: a Turnstile-shaped widget in a same-origin child frame; its callback records each token in the page.
      const k = u.searchParams.get('k') ?? '';
      return html(`<form><div class="cf-turnstile" data-sitekey="${k}" data-callback="onTok"></div></form>
        <script>window.onTok = (t) => { (parent.__toks = parent.__toks || []).push(t); };</script>`);
    }
    if (u.pathname === '/framed') {
      // The page draws its form again 1.2 s in (a new child frame, a new frame id; the old one removed once the new one
      // loaded), while the agent's first look still waits: the new frame gets a look of its own.
      const k = u.searchParams.get('k') ?? '';
      return html(`<iframe id="f1" src="/inner?k=${k}"></iframe><script>setTimeout(() => { const f2 = document.createElement('iframe');
        f2.src = '/inner?k=${k}&n=2'; f2.onload = () => document.getElementById('f1').remove(); document.body.appendChild(f2); }, 1200);</script>`);
    }
    if (u.pathname === '/rc-late') {
      // Google's demo page in miniature: the widget's markup is in the page from the start, its script is loading, and the
      // script draws the widget's response field 2.5 s after load, well after the solve (answered in 0.1 s, as the solver
      // answers there in under 0.9 s at times).
      return html(`<form><div class="g-recaptcha" data-sitekey="6LlateFIELDlateFIELDlateFIELD00000000000" data-callback="onTok"></div></form>
        <script src="/recaptcha/api.js"></script><script>window.onTok = (t) => { window.__tok = t; };
        setTimeout(() => { const f = document.createElement('textarea'); f.name = 'g-recaptcha-response'; f.id = 'g-recaptcha-response';
          document.querySelector('.g-recaptcha').appendChild(f); }, 2500);</script>`);
    }
    if (u.pathname === '/moves-on') {
      // A reCAPTCHA-shaped widget whose page goes elsewhere 3.5 s after load: after the agent's
      // wait (1.5 s) and while the (slow, 4 s) solve runs.
      return html(`<form><div class="g-recaptcha" data-sitekey="6LstaleSTALEstaleSTALEstale0000000000000"></div></form>
        <script>setTimeout(() => { location.href = '/none'; }, 3500);</script>`);
    }
    if (u.pathname === '/cf') {
      // A challenge page that takes the clearance only from an exit it does not reject: the mock
      // control plane's move is the browser's new exit.
      const ok = (u.searchParams.has('exit-only') || /(^|;\s*)cf_clearance=GOOD/.test(req.headers.get('cookie') ?? '')) && cp.moved;
      return ok ? html('<h1>welcome behind the challenge</h1>')
        : new Response(`<!doctype html><title>Just a moment...</title><body><form id="challenge-form"></form></body>`, { status: 403, headers: { 'content-type': 'text/html' } });
    }
    return html(widget('0x4AAAAAAAmock00000000000'));
  },
});

// ── the control plane, as the agent sees it ──
const cp = { solves: [] as any[], events: [] as any[], exits: [] as any[], moved: false, auth: new Set<string>(), mode: 'ok' as 'ok' | 'down' | 'no-exit' | 'move-off' };
const plane = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  async fetch(req) {
    const u = new URL(req.url);
    cp.auth.add(req.headers.get('authorization') ?? '');
    if (u.pathname === '/v1/browser-captcha/solves' && req.method === 'POST') {
      const body = await req.json() as any;
      cp.solves.push({ ...body, at: Date.now() });
      if (cp.mode === 'down') return Response.json({ id: null, status: 'failed', type: 'turnstile', code: 'solver_unavailable', error: 'the solver is unavailable' });
      if (body.challenge.sitekey === '6LcarryOWNERcarryOWNERcarryOWNER00000000') {
        await Bun.sleep(1000);
        return Response.json({ id: `cap_OWN${cp.solves.length}`, status: 'solved', type: 'recaptcha_v2', solution: { token: `OWN-TOKEN-${cp.solves.length}-0123456789` }, price_usd: 0.0008 });
      }
      if (body.challenge.sitekey === '6LcarryHOSTcarryHOSTcarryHOST00000000000') {
        await Bun.sleep(300);
        return Response.json({ id: `cap_RC${cp.solves.length}`, status: 'solved', type: 'recaptcha_v2', solution: { token: `RC-TOKEN-${cp.solves.length}-0123456789` }, price_usd: 0.0008 });
      }
      const slow = ({ '0x4AAAAAAAreloadSLOW00000': 3000, '0x4AAAAAAAreloadFAST00000': 1000, '0x4AAAAAAAotherHOST000000': 1500,
        '0x4AAAAAAAownerDEFER00000': 2500, '0x4AAAAAAAownerFIRST00000': 200 } as Record<string, number>)[body.challenge.sitekey];
      if (slow) {
        await Bun.sleep(slow);
        return Response.json({ id: `cap_SLOWTS${cp.solves.length}`, status: 'solved', type: 'turnstile', solution: { token: `SLOW-TS-TOKEN-${cp.solves.length}-0123456789` }, price_usd: 0.0012 });
      }
      if (body.challenge.sitekey === '6LlateFIELDlateFIELDlateFIELD00000000000') {
        await Bun.sleep(100);
        return Response.json({ id: `cap_LATE${cp.solves.length}`, status: 'solved', type: 'recaptcha_v2', solution: { token: 'RC-LATE-TOKEN-0123456789' }, price_usd: 0.0008 });
      }
      if (body.challenge.sitekey === '6LstaleSTALEstaleSTALEstale0000000000000') {
        await Bun.sleep(4000);
        return Response.json({ id: 'cap_SLOW', status: 'solved', type: 'recaptcha_v2', solution: { token: 'SLOW-TOKEN-0123456789' }, price_usd: 0.0008 });
      }
      if (body.challenge.type === 'cloudflare_challenge' && cp.mode === 'no-exit') {
        // A managed browser: its exit is never given to the solver, so this type is refused.
        return Response.json({ id: null, status: 'failed', type: 'cloudflare_challenge', code: 'needs_own_exit', error: 'bound to the browser\'s IP' });
      }
      if (body.challenge.type === 'cloudflare_challenge') {
        return Response.json({ id: `cap_MOCK${cp.solves.length}`, status: 'solved', type: 'cloudflare_challenge', solution: { cookies: [{ name: 'cf_clearance', value: 'GOOD' }] }, price_usd: 0.0012 });
      }
      return Response.json({ id: `cap_MOCK${cp.solves.length}`, status: 'solved', type: 'turnstile', solution: { token: 'MOCK-SOLVED-TOKEN-0123456789' }, price_usd: 0.0012 });
    }
    if (u.pathname === '/v1/browser-captcha/exit') {
      cp.exits.push(await req.json());
      // The control plane's default: automatic exit moves are off.
      if (cp.mode === 'move-off') return Response.json({ moved: false, code: 'exit_move_off', error: 'automatic exit moves are off', tries: 0, ms: 1 });
      cp.moved = true;
      return Response.json({ moved: true, exit_ip: '203.0.113.4', tries: 1, ms: 900 });
    }
    if (u.pathname === '/v1/browser-captcha/events') { cp.events.push(await req.json()); return Response.json({ ok: true }); }
    return new Response('no', { status: 404 });
  },
});
afterAll(() => { site.stop(true); plane.stop(true); });

async function cdp(url: string) {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
  let id = 0; const pend = new Map<number, (r: any) => void>();
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => {
    const i = ++id; pend.set(i, (x) => r(x.result ?? x)); w.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  return { send, close: () => w.close() };
}

/** Chromium with the guest's switches and the agent, as the supervisor runs them; the client's CDP connection. */
async function launch(agentMode: 'auto' | 'off', wait: Record<string, number> = { turnstile: 5000, cloudflare_challenge: 500 }, extra: Record<string, unknown> = {}) {
  const profile = mkdtempSync(join(tmpdir(), 'pt-agent-test-')); dirs.push(profile);
  const flags = ownDevtoolsPort(CHROMIUM_FLAGS.map((f) => f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f)).map((f) => `'${f}'`).join(' ');
  procs.push(Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags}`], { stdout: 'ignore', stderr: 'ignore' }));
  // This test's own Chromium (testChromium.ts), then its agent on that port.
  const { port, ws } = await devtoolsOf(profile);
  if (agentMode === 'auto') {
    const cfg = join(profile, 'captcha.json');
    // wait: the pass the identity may earn by itself, shortened for the test (or the agent's own defaults).
    // extra: the rungs the control plane turns on per org (`carry`).
    writeFileSync(cfg, JSON.stringify({ endpoint: `http://127.0.0.1:${plane.port}`, token: 'ptc_test', mode: 'auto', port, wait, ...extra }));
    procs.push(Bun.spawn(['node', join(import.meta.dir, 'captcha-agent.cjs'), cfg], { stdout: 'ignore', stderr: 'inherit' }));
  }
  const c = await cdp(ws);
  await Bun.sleep(1200); // the agent attaches to Chromium
  return c;
}

/** The client: opens the page, presses nothing, and reads page state until `until` holds or `ms` pass. */
async function visit(c: Awaited<ReturnType<typeof cdp>>, path: string, expr: string, ms: number): Promise<{ value: unknown; ms: number }> {
  const { targetId } = await c.send('Target.createTarget', { url: `http://127.0.0.1:${site.port}${path}` });
  const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
  const t0 = Date.now();
  let value: unknown = null;
  while (Date.now() - t0 < ms) {
    const r = await c.send('Runtime.evaluate', { expression: expr, returnByValue: true }, sessionId);
    value = r?.result?.value ?? null;
    if (value) break;
    await Bun.sleep(150);
  }
  return { value, ms: Date.now() - t0 };
}

const run = !!chrome;
const suite = run ? describe : describe.skip;
suite('captcha auto mode in a real Chromium, with zero client calls', () => {
  test('a widget that needs a solve: detected, solved by the control plane, the token in the page and the site\'s callback run', async () => {
    Object.assign(cp, { solves: [], events: [], exits: [], moved: false, mode: 'ok' });
    const c = await launch('auto');
    const tok = await visit(c, '/', 'window.__tok || null', 25_000);
    expect(tok.value).toBe('MOCK-SOLVED-TOKEN-0123456789');
    // The field the widget's form posts holds it too, and the form's own check passes.
    const { sessionId } = await c.send('Target.attachToTarget', { targetId: (await c.send('Target.getTargets')).targetInfos.find((t: any) => t.url.startsWith(`http://127.0.0.1:${site.port}`)).targetId, flatten: true });
    const field = await c.send('Runtime.evaluate', { expression: `document.querySelector('[name=cf-turnstile-response]').value`, returnByValue: true }, sessionId);
    expect(field.result.value).toBe('MOCK-SOLVED-TOKEN-0123456789');
    await c.send('Runtime.evaluate', { expression: `document.getElementById('go').click(), document.title`, returnByValue: true }, sessionId);
    expect((await c.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, sessionId)).result.value).toBe('welcome');
    // The control plane saw the agent: one detection, one solve ask, its own token, the challenge as the page showed it.
    expect(cp.solves).toHaveLength(1);
    expect(cp.solves[0].challenge).toMatchObject({ type: 'turnstile', sitekey: '0x4AAAAAAAmock00000000000' });
    expect(cp.solves[0].challenge.url).toStartWith(`http://127.0.0.1:${site.port}/`);
    expect(cp.auth.has('Bearer ptc_test')).toBe(true);
    expect(cp.events.filter((e) => e.event === 'captcha.detected')).toHaveLength(1);
    c.close();
  }, 60_000);

  test('the agent\'s own waits: a Turnstile widget is solved from its detection, not after a wait (no pass comes sooner)', async () => {
    Object.assign(cp, { solves: [], events: [], exits: [], moved: false, mode: 'ok' });
    const c = await launch('auto', {});
    const t0 = Date.now();
    const tok = await visit(c, '/', 'window.__tok || null', 15_000);
    expect(tok.value).toBe('MOCK-SOLVED-TOKEN-0123456789');
    expect(cp.solves).toHaveLength(1);
    // The widget is in the page's first look (~0.3 s after it commits): the solve is asked then. Main's agent waited
    // 6 s for a pass first, and its token came after it.
    expect(cp.solves[0].at - t0).toBeLessThan(2500);
    expect(tok.ms).toBeLessThan(3500);
    c.close();
  }, 60_000);

  test('a widget that passes by itself during the wait: no solve is asked (free), one "waited" event', async () => {
    Object.assign(cp, { solves: [], events: [], exits: [], moved: false, mode: 'ok' });
    const c = await launch('auto');
    const r = await visit(c, '/self-pass', `document.querySelector('[name=cf-turnstile-response]')?.value || null`, 15_000);
    expect(r.value).toBe('SELF-PASSED-TOKEN-0123456789');
    await Bun.sleep(3000);
    expect(cp.solves).toHaveLength(0);
    expect(cp.events.some((e) => e.event === 'captcha.solved' && e.method === 'waited')).toBe(true);
    c.close();
  }, 60_000);

  test('the solver is down: the page is left exactly as it was and the failure is not thrown at the client', async () => {
    Object.assign(cp, { solves: [], events: [], exits: [], moved: false, mode: 'down' });
    const c = await launch('auto');
    const r = await visit(c, '/', 'window.__tok || null', 9_000);
    expect(r.value).toBeNull();
    expect(cp.solves.length).toBeGreaterThanOrEqual(1);
    c.close();
  }, 60_000);

  test('a page with no widget costs the control plane nothing: no calls at all', async () => {
    Object.assign(cp, { solves: [], events: [], exits: [], moved: false, mode: 'ok' });
    const c = await launch('auto');
    const r = await visit(c, '/none', `document.querySelector('h1')?.textContent || null`, 10_000);
    expect(r.value).toBe('no widget here');
    await Bun.sleep(4000);
    expect(cp.solves).toHaveLength(0);
    expect(cp.events).toHaveLength(0);
    c.close();
  }, 60_000);

  test('a site that rejects the clearance: the exit moves once, the page loads again from it and passes; still zero client calls', async () => {
    Object.assign(cp, { solves: [], events: [], exits: [], moved: false, mode: 'ok' });
    const c = await launch('auto');
    const r = await visit(c, '/cf', `document.querySelector('h1')?.textContent || null`, 40_000);
    expect(r.value).toBe('welcome behind the challenge');
    // One solve, its clearance rejected from the first exit, one move, then the clearance held.
    expect(cp.solves.map((x) => x.challenge.type)).toEqual(['cloudflare_challenge']);
    expect(cp.exits).toEqual([{ type: 'cloudflare_challenge', url: `http://127.0.0.1:${site.port}/cf` }]);
    expect(cp.events.some((e) => e.event === 'captcha.failed' && e.code === 'clearance_rejected')).toBe(true);
    c.close();
  }, 60_000);

  test('a challenge page no solve can be asked for (a managed exit is never given to the solver): the exit moves and the page passes from it', async () => {
    Object.assign(cp, { solves: [], events: [], exits: [], moved: false, mode: 'no-exit' });
    const c = await launch('auto');
    const r = await visit(c, '/cf?exit-only', `document.querySelector('h1')?.textContent || null`, 30_000);
    expect(r.value).toBe('welcome behind the challenge');
    expect(cp.solves.map((x) => x.challenge.type)).toEqual(['cloudflare_challenge']);
    expect(cp.exits).toHaveLength(1);
    c.close();
  }, 60_000);

  test('a solve that ends after the page moved on: the token is dropped, not put into the new document, and the failure is reported', async () => {
    Object.assign(cp, { solves: [], events: [], exits: [], moved: false, mode: 'ok' });
    const c = await launch('auto');
    const r = await visit(c, '/moves-on', `location.pathname === '/none' ? document.querySelector('h1')?.textContent : null`, 15_000);
    expect(r.value).toBe('no widget here');
    for (const t0 = Date.now(); !cp.events.some((e) => e.code === 'page_navigated') && Date.now() - t0 < 10_000;) await Bun.sleep(200);
    expect(cp.solves.map((x) => x.challenge.type)).toEqual(['recaptcha_v2']);
    expect(cp.events.find((e) => e.event === 'captcha.failed' && e.code === 'page_navigated')).toMatchObject({ type: 'recaptcha_v2', solve_id: 'cap_SLOW' });
    const { sessionId } = await c.send('Target.attachToTarget', { targetId: (await c.send('Target.getTargets')).targetInfos.find((t: any) => t.url.includes('/none')).targetId, flatten: true });
    const leaked = await c.send('Runtime.evaluate', { expression: `document.documentElement.outerHTML.includes('SLOW-TOKEN')`, returnByValue: true }, sessionId);
    expect(leaked.result.value).toBe(false);
    c.close();
  }, 60_000);

  test('the carry off (the default): a reCAPTCHA v2 solve that answers before its widget drew its field goes into that field once it is drawn', async () => {
    Object.assign(cp, { solves: [], events: [], exits: [], moved: false, mode: 'ok' });
    const c = await launch('auto', {});
    const field = `(document.querySelector('textarea[name="g-recaptcha-response"]') || {}).value || null`;
    const r = await visit(c, '/rc-late', field, 15_000);
    expect(r.value).toBe('RC-LATE-TOKEN-0123456789');
    // The field is drawn 2.5 s after load: the token went in once it was there (the solve answered 0.1 s after the ask).
    expect(r.ms).toBeGreaterThan(2000);
    expect(cp.solves.filter((x) => x.challenge.sitekey === '6LlateFIELDlateFIELDlateFIELD00000000000')).toHaveLength(1);
    expect(cp.events.some((e) => e.code === 'page_navigated')).toBe(false);
    c.close();
  }, 60_000);

  // With the carry on (the org's captchaCarry, off by default): a page of the site's own, loaded again (a reload, a
  // redirect back to the same form) while its widget is solved. The token is bound to the widget's sitekey and host, not
  // to the document, so the solve goes into the same widget on the new document. Off, it is dropped (page_navigated)
  // and a second solve is paid for the same widget, as before.
  const newDoc = `performance.getEntriesByType('navigation')[0]?.type === 'reload' ? (window.__tok || null) : null`;
  const CARRY = { carry: true };
  test('the carry off (the default): the page that loads itself again mid-solve gets a second solve, and the first is dropped', async () => {
    Object.assign(cp, { solves: [], events: [], exits: [], moved: false, mode: 'ok' });
    const c = await launch('auto', {});
    const r = await visit(c, '/reloads', newDoc, 25_000);
    expect(r.value).toBe('SLOW-TS-TOKEN-2-0123456789');
    expect(cp.solves.filter((x) => x.challenge.sitekey === '0x4AAAAAAAreloadSLOW00000')).toHaveLength(2);
    expect(cp.events.find((e) => e.code === 'page_navigated')).toMatchObject({ solve_id: 'cap_SLOWTS1' });
    c.close();
  }, 60_000);

  test('the page loads itself again while its widget is solved: the one solve goes into the same widget on the new document; nothing dropped, no second solve', async () => {
    Object.assign(cp, { solves: [], events: [], exits: [], moved: false, mode: 'ok' });
    const c = await launch('auto', {}, CARRY);
    const r = await visit(c, '/reloads', newDoc, 25_000);
    expect(r.value).toBe('SLOW-TS-TOKEN-1-0123456789');
    await Bun.sleep(2000);
    expect(cp.solves.filter((x) => x.challenge.sitekey === '0x4AAAAAAAreloadSLOW00000')).toHaveLength(1);
    expect(cp.events.some((e) => e.code === 'page_navigated')).toBe(false);
    c.close();
  }, 60_000);

  test('the solve answers while the page is going away (its reload started, not committed): kept, and put into the same widget once the new document shows it', async () => {
    Object.assign(cp, { solves: [], events: [], exits: [], moved: false, mode: 'ok' });
    const c = await launch('auto', {}, CARRY);
    const r = await visit(c, '/reloads-slow', newDoc, 25_000);
    expect(r.value).toBe('SLOW-TS-TOKEN-1-0123456789');
    await Bun.sleep(2000);
    expect(cp.solves.filter((x) => x.challenge.sitekey === '0x4AAAAAAAreloadFAST00000')).toHaveLength(1);
    expect(cp.events.some((e) => e.code === 'page_navigated')).toBe(false);
    c.close();
  }, 60_000);

  test('the same widget on another host is not given the solve (a token is bound to its host): dropped at once, and that host\'s widget solved', async () => {
    Object.assign(cp, { solves: [], events: [], exits: [], moved: false, mode: 'ok' });
    const c = await launch('auto', {}, CARRY);
    const r = await visit(c, '/to-other-host', `location.hostname === 'localhost' ? (window.__tok || null) : null`, 25_000);
    expect(r.value).toBe('SLOW-TS-TOKEN-2-0123456789');
    expect(cp.solves.map((x) => new URL(x.challenge.url).hostname)).toEqual(['127.0.0.1', 'localhost']);
    expect(cp.events.find((e) => e.code === 'page_navigated')).toMatchObject({ type: 'turnstile', solve_id: 'cap_SLOWTS1' });
    c.close();
  }, 60_000);

  test('a kept token waiting for its widget\'s field never goes into another host\'s page: the tab moves to the same widget on another host meanwhile, which gets only its own solve', async () => {
    Object.assign(cp, { solves: [], events: [], exits: [], moved: false, mode: 'ok' });
    const c = await launch('auto', {}, CARRY);
    const r = await visit(c, '/rc-a', `location.hostname === 'localhost' && (window.__toks || []).length ? window.__toks.join(',') : null`, 25_000);
    // The page on localhost got the token solved for it, and never the one solved for 127.0.0.1.
    expect(r.value).toBe('RC-TOKEN-2-0123456789');
    await Bun.sleep(1500);
    expect(await readOn(c, '/rc-b', `(window.__toks || []).join(',')`)).toBe('RC-TOKEN-2-0123456789');
    expect(cp.solves.map((x) => new URL(x.challenge.url).hostname)).toEqual(['127.0.0.1', 'localhost']);
    expect(cp.events.find((e) => e.code === 'page_navigated')).toMatchObject({ type: 'recaptcha_v2', solve_id: 'cap_RC1' });
    c.close();
  }, 60_000);

  // One owner per widget: the page draws its widget again in a new frame while the first look still waits (2.5 s), so the
  // new frame gets a look of its own. Exactly one solve is paid, and the widget's callback runs once.
  const toks = `(window.__toks || []).length ? window.__toks.join(',') : null`;
  /** An expression's value on the open tab whose URL has `part`. */
  const readOn = async (c: Awaited<ReturnType<typeof cdp>>, part: string, expr: string) => {
    const { sessionId } = await c.send('Target.attachToTarget', { targetId: (await c.send('Target.getTargets')).targetInfos.find((t: any) => t.url.includes(part)).targetId, flatten: true });
    return (await c.send('Runtime.evaluate', { expression: expr, returnByValue: true }, sessionId))?.result?.value ?? null;
  };
  test('the first look\'s solve answers after the new frame\'s look reached the solver: that look asks nothing, and the first solve goes in once', async () => {
    Object.assign(cp, { solves: [], events: [], exits: [], moved: false, mode: 'ok' });
    const c = await launch('auto', { turnstile: 2500 }, CARRY);
    const r = await visit(c, '/framed?k=0x4AAAAAAAownerDEFER00000', toks, 25_000);
    expect(r.value).toBe('SLOW-TS-TOKEN-1-0123456789');
    await Bun.sleep(3500);
    expect(cp.solves).toHaveLength(1);
    // The callback ran once: no second token after the first.
    expect(await readOn(c, '/framed', toks)).toBe('SLOW-TS-TOKEN-1-0123456789');
    c.close();
  }, 60_000);

  test('a carried token waiting for a new frame\'s field holds that widget: no look started meanwhile asks a second solve; the one token goes in once the field is drawn', async () => {
    Object.assign(cp, { solves: [], events: [], exits: [], moved: false, mode: 'ok' });
    const c = await launch('auto', {}, CARRY);
    const r = await visit(c, '/rcframed', toks, 25_000);
    expect(r.value).toBe('OWN-TOKEN-1-0123456789');
    await Bun.sleep(3000);
    expect(cp.solves).toHaveLength(1);
    expect(await readOn(c, '/rcframed', toks)).toBe('OWN-TOKEN-1-0123456789');
    c.close();
  }, 60_000);

  test('a carried token waiting for a new frame\'s field is not written over a token the widget got by itself meanwhile, nor its callback run again', async () => {
    Object.assign(cp, { solves: [], events: [], exits: [], moved: false, mode: 'ok' });
    const c = await launch('auto', {}, CARRY);
    const r = await visit(c, '/rcframed?self=1', toks, 25_000);
    expect(r.value).toBe('SELF-PASSED-TOKEN-0123456789-0123456789');
    await Bun.sleep(3000);
    expect(cp.solves).toHaveLength(1);
    expect(await readOn(c, '/rcframed', `(${toks}) + '|' + document.querySelector('iframe').contentDocument.querySelector('textarea').value`))
      .toBe('SELF-PASSED-TOKEN-0123456789-0123456789|SELF-PASSED-TOKEN-0123456789-0123456789');
    c.close();
  }, 60_000);

  test('the first look\'s solve answers while the new frame\'s look still waits: the token goes in ahead of it, that look ends without a solve, and no free pass is claimed', async () => {
    Object.assign(cp, { solves: [], events: [], exits: [], moved: false, mode: 'ok' });
    const c = await launch('auto', { turnstile: 2500 }, CARRY);
    const r = await visit(c, '/framed?k=0x4AAAAAAAownerFIRST00000', toks, 25_000);
    expect(r.value).toBe('SLOW-TS-TOKEN-1-0123456789');
    await Bun.sleep(3500);
    expect(cp.solves).toHaveLength(1);
    expect(await readOn(c, '/framed', toks)).toBe('SLOW-TS-TOKEN-1-0123456789');
    expect(cp.events.some((e) => e.event === 'captcha.solved' && e.method === 'waited')).toBe(false);
    c.close();
  }, 60_000);

  test('exit moves off (the default): the site that rejects the clearance is left alone and the client is told to start a new browser; nothing switches', async () => {
    Object.assign(cp, { solves: [], events: [], exits: [], moved: false, mode: 'move-off' });
    const c = await launch('auto');
    await visit(c, '/cf', `document.querySelector('h1')?.textContent || null`, 3_000);
    for (const t0 = Date.now(); !cp.events.some((e) => e.code === 'captcha_repeats') && Date.now() - t0 < 30_000;) await Bun.sleep(250);
    expect(cp.exits).toHaveLength(1);
    expect(cp.moved).toBe(false);
    expect(cp.events.find((e) => e.event === 'captcha.failed' && e.code === 'captcha_repeats')?.reason).toContain('start a new browser');
    // Held: no more solves asked for that site.
    const solves = cp.solves.length;
    await Bun.sleep(3000);
    expect(cp.solves.length).toBe(solves);
    c.close();
  }, 60_000);

  test('a widget on every page of one site: solved each time, the exit moved once at the third hard one, and no more', async () => {
    Object.assign(cp, { solves: [], events: [], exits: [], moved: false, mode: 'ok' });
    const c = await launch('auto');
    const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
    // The client only navigates, four times, in one tab, and reads the page.
    for (let i = 1; i <= 4; i++) {
      await c.send('Page.navigate', { url: `http://127.0.0.1:${site.port}/?page=${i}` }, sessionId);
      let tok = null;
      for (const t0 = Date.now(); !tok && Date.now() - t0 < 20_000; await Bun.sleep(150)) {
        tok = (await c.send('Runtime.evaluate', { expression: 'window.__tok || null', returnByValue: true }, sessionId))?.result?.value ?? null;
      }
      expect(tok).toBe('MOCK-SOLVED-TOKEN-0123456789');
      expect(cp.solves).toHaveLength(i);
      expect(cp.exits).toHaveLength(i >= 3 ? 1 : 0);
    }
    c.close();
  }, 120_000);
});
