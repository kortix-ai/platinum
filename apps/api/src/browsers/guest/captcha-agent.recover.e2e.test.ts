// First-page block recovery in the guest's page agent, end to end, with zero client calls: a REAL local
// Chromium with the guest's switches, the REAL agent process (captcha-agent.cjs with recover: true), a
// local site that answers the way the walls answered on Dev (2026-12-06: eBay's Akamai edge 403,
// Yelp's DataDome 403, Reddit's 429 after a solved CAPTCHA) and a mock control plane that switches the
// "exit" (the site then answers as it would through another one). The client only opens the page and
// reads what the page shows, as Playwright does (a blank tab, then a navigation).
// Needs Chromium (PT_TEST_CHROME, or playwright's in its cache); skipped without one. No network.

import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROMIUM_FLAGS } from '../image';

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

// ── the control plane, as the agent sees it ──
const cp = { recovers: [] as any[], results: [] as any[], solves: [] as any[], switched: false, switches: 0, cutFirst: false };
const reset = () => Object.assign(cp, { recovers: [], results: [], solves: [], switched: false, switches: 0, cutFirst: false });
const plane = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === '/v1/browser-captcha/recover') {
      cp.recovers.push(await req.json());
      // As blockRecovery.ts: one switch per host; a repeat answers the switch that was made.
      if (!cp.switched) { cp.switched = true; cp.switches++; }
      // The switch's push ends the connection its answer is on (the egress proxy re-registers): cut.
      if (cp.cutFirst && cp.recovers.length === 1) {
        return new Response(new ReadableStream({ start(c) { c.error(new Error('the push ended the connection')); } }), { headers: { 'content-type': 'application/json' } });
      }
      return Response.json({ action: 'reload', route: 'residential', exit_ip: '203.0.113.9', remembered: false });
    }
    if (u.pathname === '/v1/browser-captcha/recover/result') { cp.results.push(await req.json()); return Response.json({ ok: true }); }
    if (u.pathname === '/v1/browser-captcha/solves') {
      cp.solves.push(await req.json());
      return Response.json({ id: `cap_MOCK${cp.solves.length}`, status: 'solved', type: 'recaptcha_v2', solution: { token: 'MOCK-RECAPTCHA-TOKEN-0123456789' }, price_usd: 0.0008 });
    }
    if (u.pathname === '/v1/browser-captcha/events') return Response.json({ ok: true });
    return new Response('no', { status: 404 });
  },
});

// ── the site ──
const site = { posted: false };
const html = (title: string, body: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(`<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`, { status, headers: { 'content-type': 'text/html', ...headers } });
const content = () => html('results', '<h1 id="ok">the results</h1>');
const server = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch(req) {
    const u = new URL(req.url);
    // eBay's answer through a refused exit (headers and text as recorded), the page once switched.
    if (u.pathname === '/akamai') {
      return cp.switched ? content() : html('Error Page | Site', '<p>SORRY</p><p>Something went wrong on our end</p><p>0.16132817.1796582038.76a7f4e</p>', 403, { server: 'AkamaiGHost', 'x-cdn': 'Akamai' });
    }
    // An edge that refuses every exit.
    if (u.pathname === '/stuck') return html('Error Page | Site', '<p>Something went wrong on our end</p>', 403, { server: 'AkamaiGHost' });
    // DataDome's ban (t=bv) through a refused exit.
    if (u.pathname === '/datadome') {
      return cp.switched ? content() : html('site', `<p id="cmsg">Please enable JS and disable any ad blocker</p><script>var dd={'rt':'c','cid':'AHrl','hsh':'3BD2','t':'bv','s':46977,'host':'geo.captcha-delivery.com'}</script>`,
        403, { server: 'DataDome', 'x-datadome': 'protected' });
    }
    // Reddit's shape: a CAPTCHA page whose form post answers 429 (Retry-After: 0) the first time; the
    // page loads once it was posted.
    if (u.pathname === '/prove' && req.method === 'POST') {
      const first = !site.posted;
      site.posted = true;
      return first ? html('Too Many Requests', '<h1>whoa there, pardner!</h1>', 429, { 'retry-after': '0' }) : content();
    }
    if (u.pathname === '/prove') {
      return site.posted ? content() : html('Prove your humanity', `<form method="POST" action="/prove?captcha=1"><div class="g-recaptcha" data-sitekey="6LrecoverRECOVERrecoverRECOVER000000000" data-callback="go"></div></form>
        <script>function go() { document.forms[0].submit(); }</script>`);
    }
    if (u.pathname === '/none') return content();
    return new Response('no', { status: 404 });
  },
});
afterAll(() => { server.stop(true); plane.stop(true); });

async function cdp(url: string) {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
  let id = 0; const pend = new Map<number, (r: any) => void>();
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x); };
  // Never waits forever: a call lost while a page navigates answers null after 5 s.
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => {
    const i = ++id;
    const t = setTimeout(() => { pend.delete(i); r(null); }, 5000);
    pend.set(i, (x) => { clearTimeout(t); pend.delete(i); r(x.result ?? x); });
    w.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  return { send, close: () => w.close() };
}

/** Chromium with the guest's switches and the agent with recovery, as the supervisor runs them. */
async function launch() {
  const port = 30800 + Math.floor(Math.random() * 1500);
  const profile = mkdtempSync(join(tmpdir(), 'pt-recover-test-')); dirs.push(profile);
  const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
  const browser = Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags}`], { stdout: 'ignore', stderr: 'ignore' });
  procs.push(browser);
  const cfg = join(profile, 'captcha.json');
  writeFileSync(cfg, JSON.stringify({ endpoint: `http://127.0.0.1:${plane.port}`, token: 'ptc_test', mode: 'auto', recover: true, port, wait: { recaptcha_v2: 500 } }));
  const agentProc = Bun.spawn(['node', join(import.meta.dir, 'captcha-agent.cjs'), cfg], { stdout: 'ignore', stderr: 'inherit' });
  procs.push(agentProc);
  let ws = '';
  for (let i = 0; i < 100 && !ws; i++) {
    try { ws = ((await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl; } catch { await Bun.sleep(100); }
  }
  const c = await cdp(ws);
  await Bun.sleep(1200); // the agent attaches to Chromium
  // Each test ends its own agent and Chromium: a report sent late never lands in the next test's control plane.
  return { ...c, close: () => { c.close(); agentProc.kill(9); browser.kill(9); } };
}

/** The client: a blank tab, then the page (as Playwright opens one), then reads until `expr` holds or `ms` pass. */
async function visit(c: Awaited<ReturnType<typeof launch>>, url: string, expr: string, ms: number, tab?: string): Promise<{ value: unknown; tab: string }> {
  let sessionId = tab;
  if (!sessionId) {
    const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
    sessionId = (await c.send('Target.attachToTarget', { targetId, flatten: true }))?.sessionId as string;
    await Bun.sleep(600);
  }
  await c.send('Page.navigate', { url }, sessionId);
  const t0 = Date.now();
  let value: unknown = null;
  while (Date.now() - t0 < ms) {
    const r = await c.send('Runtime.evaluate', { expression: expr, returnByValue: true }, sessionId);
    value = r?.result?.value ?? null;
    if (value) break;
    await Bun.sleep(200);
  }
  return { value, tab: sessionId! };
}
const OK = `document.getElementById('ok')?.textContent || null`;
const at = (path: string, host = '127.0.0.1') => `http://${host}:${server.port}${path}`;

const suite = chrome ? describe : describe.skip;
suite('first-page block recovery in a real Chromium, with zero client calls', () => {
  test('an Akamai edge 403 on the first page: one switch asked, the page loaded again and shown, the route reported as passing', async () => {
    reset();
    const c = await launch();
    const r = await visit(c, at('/akamai?q=switch'), OK, 20_000);
    expect(r.value).toBe('the results');
    expect(cp.recovers).toEqual([{ url: at('/akamai?q=switch'), signal: 'akamai_edge', status: 403, whole: true }]);
    await Bun.sleep(3000);
    expect(cp.results).toEqual([{ url: at('/akamai?q=switch'), ok: true }]);
    expect(cp.solves).toHaveLength(0);
    c.close();
  }, 90_000);

  test('the switch\'s answer cut by its own push: asked again once, the switch that was made is answered, the page loads', async () => {
    reset(); cp.cutFirst = true;
    const c = await launch();
    const t0 = Date.now();
    const r = await visit(c, at('/akamai?q=cut'), OK, 30_000);
    expect(r.value).toBe('the results');
    expect(cp.recovers).toHaveLength(2);
    expect(cp.switches).toBe(1);
    // Asked again only after the push could be in (RECOVER_ASK_AGAIN_MS).
    expect(Date.now() - t0).toBeGreaterThan(4000);
    c.close();
  }, 90_000);

  test('DataDome\'s ban (t=bv) is a switch too', async () => {
    reset();
    const c = await launch();
    const r = await visit(c, at('/datadome'), OK, 20_000);
    expect(r.value).toBe('the results');
    expect(cp.recovers).toEqual([{ url: at('/datadome'), signal: 'datadome_banned', status: 403, whole: true }]);
    c.close();
  }, 90_000);

  test('a site that refuses the new exit too: one switch only, reported as failing, the page left', async () => {
    reset();
    const c = await launch();
    const r = await visit(c, at('/stuck'), OK, 12_000);
    expect(r.value).toBeNull();
    expect(cp.recovers).toHaveLength(1);
    expect(cp.results).toEqual([{ url: at('/stuck'), ok: false }]);
    c.close();
  }, 90_000);

  test('a block past the browser\'s first site asks for the host alone (whole: false)', async () => {
    reset();
    const c = await launch();
    const first = await visit(c, at('/none', 'localhost'), OK, 10_000);
    expect(first.value).toBe('the results');
    await Bun.sleep(2500);
    await visit(c, at('/stuck'), OK, 8_000, first.tab);
    expect(cp.recovers).toEqual([{ url: at('/stuck'), signal: 'akamai_edge', status: 403, whole: false }]);
    c.close();
  }, 90_000);

  test('a 429 right after a solve: the page again on the same exit after the wait, with no second solve and no switch', async () => {
    reset(); site.posted = false;
    const c = await launch();
    const t0 = Date.now();
    const r = await visit(c, at('/prove'), OK, 30_000);
    expect(r.value).toBe('the results');
    // Retry-After: 0 is waited out at RETRY_MIN_MS (3 s) before the page again.
    expect(Date.now() - t0).toBeGreaterThan(3000);
    expect(cp.solves).toHaveLength(1);
    expect(cp.recovers).toHaveLength(0);
    c.close();
  }, 90_000);

  test('a page that loads costs the control plane nothing', async () => {
    reset();
    const c = await launch();
    const r = await visit(c, at('/none'), OK, 10_000);
    expect(r.value).toBe('the results');
    await Bun.sleep(3000);
    expect(cp.recovers).toHaveLength(0);
    expect(cp.results).toHaveLength(0);
    expect(cp.solves).toHaveLength(0);
    c.close();
  }, 90_000);
});
