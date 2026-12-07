// The CAPTCHA agent's click rung on Cloudflare's challenge page, end to end in a REAL local Chromium with
// the guest's switches: a challenge page in Cloudflare's 2025 layout (no #challenge-form; its
// window._cf_chl_opt and its platform script, answered 403), whose checkbox frame (another site, so an
// out-of-process frame, inside a closed shadow root) shows "Verifying..." first and the checkbox later,
// and takes the page away on a trusted click only. The client opens the page and only reads it: it never
// clicks and never enables Runtime on the agent's session. The agent runs in this process (its Agent, as
// main() builds it), with the frame's URL as its challenge frame (Cloudflare's own in the guest).
//
//   1. detection: the page is a cloudflare_challenge in any language (a title no regex knows), and a page
//      with only Cloudflare's bot-management script is not;
//   2. with the click on: the checkbox clicked once it shows, the page passes, a free pass with clicks,
//      and the solver never asked; with it off: no click, the page stays, the solver is asked;
//   3. a page that covers the checkbox gets no press; a handoff's hold holds the click until it ends;
//   4. headful (Xvfb, xdotool): the click comes from the display's pointer, the press carries real screen
//      coordinates (the window's place on the screen added), and the page passes.
// Needs Chromium (PT_TEST_CHROME, or playwright's in its cache); (4) also Xvfb and xdotool. No network.

import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROMIUM_FLAGS } from '../image';
import { devtoolsOf, ownDevtoolsPort } from './testChromium';

const { Agent, DETECT, VERDICT } = require('./captcha-agent.cjs');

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
const x11 = !!chrome && Bun.spawnSync(['sh', '-c', 'command -v Xvfb && command -v xdotool']).exitCode === 0;
const procs: { kill: (s?: number) => void }[] = [];
const dirs: string[] = [];
const agents: { stop: () => void }[] = [];
afterAll(() => { for (const a of agents) a.stop(); for (const p of procs) p.kill(9); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

// ── the site ──
// The checkbox's frame: "Verifying..." for 1.5 s, then the checkbox; a trusted click on it records the press
// and tells the page, which takes the clearance (a cookie) and loads again. A click the page makes up does nothing.
const FRAME = `<body style="margin:0;font:14px sans-serif"><div id="v" style="padding:20px">Verifying...</div><script>
  setTimeout(() => {
    document.body.innerHTML = '<label style="display:flex;align-items:center;gap:8px;padding:16px"><input type="checkbox" id="cb" style="width:24px;height:24px;margin:0">Verify you are human</label>';
    const cb = document.getElementById('cb');
    cb.addEventListener('pointerdown', (e) => { parent.postMessage({ down: { trusted: e.isTrusted, x: e.screenX, y: e.screenY, cx: e.clientX, cy: e.clientY, p: e.pressure } }, '*'); });
    cb.addEventListener('click', (e) => { if (e.isTrusted) parent.postMessage({ cleared: true }, '*'); });
  }, 1500);
</script></body>`;
const challenge = (port: number, title: string, opts: { cover?: boolean } = {}) => `<!doctype html><html lang="en"><head><title>${title}</title>
<style>body{margin:0;font:16px sans-serif}.main-wrapper{padding:120px 0 0 512px}</style></head><body>
<div class="main-wrapper" role="main"><div class="main-content"><h1>www.example.test</h1><p>Performing security verification</p><div id="w" style="position:relative;width:300px;height:65px"></div>
${opts.cover ? '<div style="position:absolute;left:500px;top:100px;width:400px;height:300px;background:rgba(255,255,255,0.01)"></div>' : ''}</div></div>
<script>(function(){window._cf_chl_opt={cvId: '3',cZone: "www.example.test",cType: 'interactive',cRay: 'a65d0000000000aa'};
var a=document.createElement('script');a.src='/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1?ray=a65d0000000000aa';document.head.appendChild(a);}());</script>
<script>const host = document.getElementById('w').attachShadow({ mode: 'closed' }); const f = document.createElement('iframe');
f.src = 'http://localhost:${port}/frame'; f.style = 'width:300px;height:65px;border:0'; host.appendChild(f);
window.__downs = []; addEventListener('message', (e) => { if (e.data.down) { window.__downs.push(e.data.down); sessionStorage.setItem('down', JSON.stringify(e.data.down)); } if (e.data.cleared) { document.cookie = 'clr=1; path=/'; location.reload(); } });</script></body></html>`;
const site = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch: (req: Request): Response => {
    const u = new URL(req.url);
    const html = (b: string, status = 200) => new Response(b, { status, headers: { 'content-type': 'text/html' } });
    // ?after=<ms>: the checkbox shows that long after the frame loads (1.5 s otherwise).
    if (u.pathname === '/frame' || u.pathname.startsWith('/frame/')) return html(FRAME.replace('}, 1500);', `}, ${Number(u.searchParams.get('after')) || 1500});`));
    if (u.pathname === '/explicit') {
      // turnstile.render's shape: the widget's frame (its URL names the sitekey) in a closed shadow root, the response
      // field in the page. A pass (the click) fills it and runs the callback; a token put in the field changes it.
      return html(`<!doctype html><title>Checkout</title><body><form><input name="card"><div id="w"></div><input type="hidden" name="cf-turnstile-response"></form><script>
        const root = document.getElementById('w').attachShadow({ mode: 'closed' }); const f = document.createElement('iframe');
        f.src = 'http://localhost:${site.port}/frame/turnstile/f/av0/rch/abc12/0x4AAAAAAAexplicitWidget00/auto/fbE/new/normal'; f.style = 'width:300px;height:65px;border:0'; root.appendChild(f);
        const field = document.querySelector('[name=cf-turnstile-response]'); field.addEventListener('change', () => { if (field.value.length > 20) document.title = 'explicit filled'; });
        addEventListener('message', (e) => { if (e.data.cleared) { field.value = 'EXPLICIT-CLICK-TOKEN-0123456789'; document.title = 'explicit passed'; } });</script></body>`);
    }
    if (u.pathname.startsWith('/cdn-cgi/challenge-platform/')) return new Response('', { headers: { 'content-type': 'text/javascript' } });
    if (u.pathname === '/widget') {
      // A Turnstile widget in a sign-in form: its frame (Cloudflare's, here this site's other origin) shows its checkbox.
      // A pass fills its response field; the user field has the focus, as for someone typing.
      return html(`<!doctype html><title>Sign in</title><body><form><input name="user" id="user"><div class="cf-turnstile" data-sitekey="0x4AAAAAAAwidgetwidget00"><iframe src="http://localhost:${site.port}/frame${u.searchParams.has('late') ? '?after=4000' : ''}" style="width:300px;height:65px;border:0"></iframe></div></form>
        <script>document.getElementById('user').focus(); addEventListener('message', (e) => { if (e.data.cleared) { const i = document.createElement('input'); i.type = 'hidden'; i.name = 'cf-turnstile-response'; i.value = 'WIDGET-TOKEN-0123456789abcdef'; document.querySelector('.cf-turnstile').appendChild(i); document.title = 'widget passed'; } });</script></body>`);
    }
    if (u.pathname === '/plain') {
      // A normal page of a site behind Cloudflare: its bot-management script, no challenge.
      return html('<!doctype html><title>Shop</title><body><h1>Shop</h1><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script></body>');
    }
    if (/(^|;\s*)clr=1/.test(req.headers.get('cookie') ?? '')) return html('<!doctype html><title>welcome</title><body><h1>welcome behind the challenge</h1></body>');
    const title = u.pathname === '/chl-ja' ? 'しばらくお待ちください…' : 'Just a moment...';
    return html(challenge(site.port!, title, { cover: u.pathname === '/chl-covered' }), 403);
  },
});
afterAll(() => site.stop(true));

type Send = (method: string, params?: object, sessionId?: string) => Promise<any>;
async function cdp(url: string): Promise<{ send: Send; close: () => void }> {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
  let id = 0; const pend = new Map<number, (r: any) => void>();
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x); };
  const send: Send = (method, params = {}, sessionId) => new Promise((r) => { const i = ++id; pend.set(i, (x) => r(x.result ?? x)); w.send(JSON.stringify({ id: i, method, params, sessionId })); });
  return { send, close: () => w.close() };
}

/** Chromium with the guest's switches (headless), or headful on an X display; its browser WebSocket URL. */
async function launch(display?: string): Promise<string> {
  const profile = mkdtempSync(join(tmpdir(), 'pt-click-test-')); dirs.push(profile);
  // DevTools on a port Chromium picks, read from this profile (testChromium.ts): only ever this test's Chromium.
  const flags = ownDevtoolsPort(display
    ? ['--no-first-run', '--no-default-browser-check', '--no-sandbox', '--ozone-platform=x11', '--window-position=40,60', '--window-size=1280,860', `--user-data-dir=${profile}`, '--remote-debugging-port=0', 'about:blank']
    : CHROMIUM_FLAGS.map((f) => f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f));
  procs.push(Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags.map((f) => `'${f}'`).join(' ')}`], { env: { ...process.env, ...(display ? { DISPLAY: display } : {}) }, stdout: 'ignore', stderr: 'ignore' }));
  return (await devtoolsOf(profile)).ws;
}

/** The agent as main() builds it (auto, solving), with a solver that answers as for a managed exit. */
async function agentOn(ws: string, o: { click: boolean; display?: string; holdFile?: string; wait?: Record<string, number>; token?: boolean }) {
  const seen = { solves: [] as any[], events: [] as any[], log: [] as string[] };
  const a = new Agent({
    url: ws, auto: true, wait: o.wait ?? { cloudflare_challenge: 3000 },
    solve: async (ch: any) => {
      seen.solves.push({ ...ch, at: Date.now() });
      // token: a Turnstile solve answers a token, as the solver does; anything else is refused as for a managed exit.
      if (o.token && ch.type === 'turnstile') return { id: 'cap_TEST', solution: { token: 'SOLVED-TURNSTILE-TOKEN-0123456789' } };
      return { error: 'bound to the browser\'s IP', code: 'needs_own_exit' };
    },
    moveExit: async () => ({ moved: false, code: 'exit_move_off' }),
    report: (e: any) => seen.events.push({ ...e, at: Date.now() }), log: (...m: unknown[]) => seen.log.push(m.join(' ')),
    click: o.click, display: o.display ?? null, holdFile: o.holdFile ?? join(tmpdir(), `pt-no-hold-${process.pid}`),
    challengeFrame: new RegExp(`^http://localhost:${site.port}/frame`),
  });
  await a.start();
  agents.push(a);
  return { a, seen };
}

/** The agent's pass event, once it has made sure the page is gone (two reads a second apart). */
async function passEvent(seen: { events: any[] }, ms = 15_000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await Bun.sleep(100)) {
    const e = seen.events.find((x) => x.event === 'captcha.solved');
    if (e) return e;
  }
  return null;
}

/** The client: a new tab on `path`, then only reads; the title once it is `want`, or the last one after `ms`. */
async function visit(c: { send: Send }, path: string, want: string, ms: number) {
  const { targetId } = await c.send('Target.createTarget', { url: `http://127.0.0.1:${site.port}${path}` });
  const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
  const t0 = Date.now();
  let title = '';
  while (Date.now() - t0 < ms) {
    title = (await c.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, sessionId))?.result?.value ?? '';
    if (title === want) break;
    await Bun.sleep(250);
  }
  return { title, ms: Date.now() - t0, sessionId };
}

// A test's Chromium is its own: two launches that draw the same DevTools port (as two tests can by chance) must not
// reach one browser. When they did, the second test's client and agent worked the first test's tabs too: the flaky
// "checkbox comes after its wait" case saw a second solve ask and a click on another test's widget (2026-12-07).
test.skipIf(!chrome)('two launches never share a Chromium, even when they draw the same port', async () => {
  const random = Math.random;
  Math.random = () => 0.5; // every launch draws the same number
  try {
    const a = await launch();
    const b = await launch();
    expect(b).not.toBe(a);
  } finally { Math.random = random; }
}, 60_000);

const suite = chrome ? describe : describe.skip;
suite('the click rung on Cloudflare\'s challenge page, in a real Chromium, with zero client clicks', () => {
  test('detection: the 2025 layout in any language is a challenge page; Cloudflare\'s bot-management script alone is not', async () => {
    const c = await cdp(await launch());
    try {
      const read = async (path: string) => {
        const { targetId } = await c.send('Target.createTarget', { url: `http://127.0.0.1:${site.port}${path}` });
        const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
        await Bun.sleep(800);
        const ev = async (e: string) => (await c.send('Runtime.evaluate', { expression: e, returnByValue: true }, sessionId))?.result?.value;
        return { found: (await ev(DETECT)).map((x: any) => x.type), challenge: (await ev(VERDICT)).challenge };
      };
      expect(await read('/chl')).toEqual({ found: ['cloudflare_challenge'], challenge: true });
      expect(await read('/chl-ja')).toEqual({ found: ['cloudflare_challenge'], challenge: true });
      expect(await read('/plain')).toEqual({ found: [], challenge: false });
    } finally { c.close(); }
  }, 30_000);

  test('click on: the checkbox is clicked once it shows and the page passes, free; click off: nothing clicks and the solver is asked', async () => {
    const ws = await launch();
    const c = await cdp(ws);
    try {
      const { seen } = await agentOn(ws, { click: true });
      const v = await visit(c, '/chl-ja', 'welcome', 30_000);
      expect(v.title).toBe('welcome');
      expect(seen.solves).toEqual([]);
      const ok = await passEvent(seen);
      expect(ok).toMatchObject({ type: 'cloudflare_challenge', method: 'waited', outcome: 'passed', rung: 'click', clicks: 1 });
      expect(seen.log.some((l) => /clicked \(chromium input\)/.test(l))).toBe(true);
    } finally { c.close(); }

    const ws2 = await launch();
    const c2 = await cdp(ws2);
    try {
      const { seen } = await agentOn(ws2, { click: false });
      const v = await visit(c2, '/chl', 'welcome', 9000);
      expect(v.title).toBe('Just a moment...');
      expect(seen.solves.map((s) => s.type)).toEqual(['cloudflare_challenge']);
      expect(seen.events.some((e) => e.event === 'captcha.solved')).toBe(false);
      expect(seen.log.some((l) => /captcha click/.test(l))).toBe(false);
    } finally { c2.close(); }
  }, 60_000);

  test('a page that covers the checkbox gets no press; a handoff\'s hold holds the click until it ends', async () => {
    const ws = await launch();
    const c = await cdp(ws);
    try {
      const { seen } = await agentOn(ws, { click: true });
      const v = await visit(c, '/chl-covered', 'welcome', 9000);
      expect(v.title).toBe('Just a moment...');
      expect(await c.send('Runtime.evaluate', { expression: 'window.__downs.length', returnByValue: true }, v.sessionId).then((r) => r.result.value)).toBe(0);
      expect(seen.log.some((l) => /none \(covered\)/.test(l))).toBe(true);
    } finally { c.close(); }

    const hold = join(mkdtempSync(join(tmpdir(), 'pt-hold-')), 'captcha-hold');
    writeFileSync(hold, `${Date.now() + 8000} hnd_test\n`);
    const ws2 = await launch();
    const c2 = await cdp(ws2);
    try {
      const { seen } = await agentOn(ws2, { click: true, holdFile: hold });
      const t0 = Date.now();
      const v = await visit(c2, '/chl', 'welcome', 30_000);
      expect(v.title).toBe('welcome');
      // Not before the hold's end (8 s from its write), and then by a click.
      expect(Date.now() - t0).toBeGreaterThan(7000);
      expect(await passEvent(seen), JSON.stringify({ events: seen.events, log: seen.log })).toMatchObject({ rung: 'click', clicks: 1 });
    } finally { c2.close(); }
  }, 60_000);

  test('a Turnstile widget that shows its checkbox ends the wait at once: no click, the solver is asked about 2 s in, not after the 6 s wait', async () => {
    const ws = await launch();
    const c = await cdp(ws);
    try {
      const { seen } = await agentOn(ws, { click: false, wait: { turnstile: 6000 } });
      await visit(c, '/widget', 'never', 9000);
      const det = seen.events.find((e) => e.event === 'captcha.detected' && e.type === 'turnstile');
      const ask = seen.solves.find((x) => x.type === 'turnstile');
      expect(det).toBeTruthy();
      expect(ask).toBeTruthy();
      // The frame shows its checkbox 1.5 s after it loads; the wait looks every 0.5 s.
      expect(ask.at - det.at).toBeLessThan(4000);
    } finally { c.close(); }
  }, 60_000);

  test('click-first, a Turnstile widget: its checkbox, shown within the wait, is clicked and passes free in about 2 s; the field being typed into keeps the focus', async () => {
    const ws = await launch();
    const c = await cdp(ws);
    try {
      const { seen } = await agentOn(ws, { click: true, wait: { turnstile: 6000 } });
      const v = await visit(c, '/widget', 'widget passed', 15_000);
      expect(v.title, JSON.stringify(seen.log)).toBe('widget passed');
      expect(v.ms).toBeLessThan(6000);
      expect(seen.solves).toEqual([]);
      expect(await passEvent(seen)).toMatchObject({ type: 'turnstile', method: 'waited', rung: 'click', clicks: 1 });
      expect((await c.send('Runtime.evaluate', { expression: 'document.activeElement && document.activeElement.id', returnByValue: true }, v.sessionId)).result.value).toBe('user');
    } finally { c.close(); }
  }, 60_000);

  test('click-first, a Turnstile widget whose checkbox comes after its wait: no click, the solver at the wait\'s end, as before', async () => {
    const ws = await launch();
    const c = await cdp(ws);
    try {
      // The checkbox shows 4 s after the frame loads; the wait is 1 s.
      const { seen } = await agentOn(ws, { click: true, wait: { turnstile: 1000 } });
      await visit(c, '/widget?late', 'never', 6000);
      expect(seen.solves.map((x) => x.type), JSON.stringify({ log: seen.log, events: seen.events })).toEqual(['turnstile']);
      expect(seen.log.some((l) => /captcha click/.test(l))).toBe(false);
    } finally { c.close(); }
  }, 60_000);

  test('a Turnstile widget rendered into a closed shadow root (turnstile.render) is found by its frame: clicked and passed free', async () => {
    const ws = await launch();
    const c = await cdp(ws);
    try {
      const { seen } = await agentOn(ws, { click: true, wait: { turnstile: 6000 } });
      const v = await visit(c, '/explicit', 'explicit passed', 15_000);
      expect(v.title, JSON.stringify({ log: seen.log, events: seen.events })).toBe('explicit passed');
      expect(seen.events.find((e) => e.event === 'captcha.detected')).toMatchObject({ type: 'turnstile', sitekey: '0x4AAAAAAAexplicitWidget00' });
      expect(seen.solves).toEqual([]);
      expect(await passEvent(seen)).toMatchObject({ type: 'turnstile', rung: 'click', clicks: 1 });
    } finally { c.close(); }
  }, 60_000);

  test('the same widget with the click off: solved, and the token put into the page\'s response field', async () => {
    const ws = await launch();
    const c = await cdp(ws);
    try {
      const { seen } = await agentOn(ws, { click: false, token: true, wait: { turnstile: 1000 } });
      const v = await visit(c, '/explicit', 'explicit filled', 15_000);
      expect(v.title, JSON.stringify({ log: seen.log, events: seen.events })).toBe('explicit filled');
      expect(seen.solves).toMatchObject([{ type: 'turnstile', sitekey: '0x4AAAAAAAexplicitWidget00' }]);
      expect(seen.solves[0].via).toBeUndefined();
    } finally { c.close(); }
  }, 60_000);

  test.skipIf(!x11)('headful: the display\'s own pointer clicks, the press carries real screen coordinates, the page passes', async () => {
    // Xvfb picks a free display itself and says which (-displayfd): a fixed or random number can be another test's.
    const xv = Bun.spawn(['Xvfb', '-displayfd', '1', '-screen', '0', '1600x1000x24', '-nolisten', 'tcp'], { stdout: 'pipe', stderr: 'ignore' });
    procs.push(xv);
    const reader = xv.stdout.getReader();
    let got = '';
    while (!/\n/.test(got)) { const { value, done } = await reader.read(); if (done) break; got += new TextDecoder().decode(value); }
    reader.releaseLock();
    const disp = `:${got.trim()}`;
    const ws = await launch(disp);
    const c = await cdp(ws);
    try {
      const { seen } = await agentOn(ws, { click: true, display: disp });
      const v = await visit(c, '/chl', 'welcome', 30_000);
      expect(v.title).toBe('welcome');
      expect(seen.log.some((l) => /clicked \(display\)/.test(l))).toBe(true);
      expect(seen.solves).toEqual([]);
      // The press as the frame got it: trusted, a mouse button's pressure, and screen coordinates that add the
      // frame's place in the page (512 px in), the window's on the screen (40, 60) and its toolbars.
      const down = JSON.parse((await c.send('Runtime.evaluate', { expression: 'sessionStorage.getItem("down")', returnByValue: true }, v.sessionId)).result.value);
      expect(down).toMatchObject({ trusted: true, p: 0.5 });
      expect(down.x - down.cx).toBeGreaterThanOrEqual(40 + 512);
      expect(down.y - down.cy).toBeGreaterThan(60 + 120);
    } finally { c.close(); }
  }, 60_000);
});
