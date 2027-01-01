// First-page block recovery in the guest's page agent, end to end, with zero client calls: a REAL local
// Chromium with the guest's switches, the REAL agent process (captcha-agent.cjs with recover: true), a
// local site that answers the way the walls answered on Dev (2026-12-06: eBay's Akamai edge 403,
// Yelp's DataDome 403, Reddit's 429 after a solved CAPTCHA) and a mock control plane that switches the
// "exit" (the site then answers as it would through another one). The client only opens the page and
// reads what the page shows, as Playwright does (a blank tab, then a navigation).
// Needs Chromium (PT_TEST_CHROME, or playwright's in its cache); skipped without one. No network.

import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

// ── the control plane, as the agent sees it ──
const cp = { recovers: [] as any[], results: [] as any[], solves: [] as any[], switched: false, switches: 0, cutFirst: false, rung: 0, noExitOn: 0 };
const reset = () => Object.assign(cp, { recovers: [], results: [], solves: [], switched: false, switches: 0, cutFirst: false, rung: 0, noExitOn: 0 });
const plane = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === '/v1/browser-captcha/recover') {
      const body = await req.json() as { attempt?: number };
      cp.recovers.push(body);
      // The exit ladder (an ask that names its rung): as blockRecovery.ts, a new rung is a new switch, its repeat
      // the one that was made; `noExitOn`: that rung's race finds no exit.
      if (body.attempt) {
        if (body.attempt === cp.noExitOn) return Response.json({ action: 'none', code: 'no_matching_exit', error: 'no exit kept the identity' });
        if (body.attempt > cp.rung) { cp.rung = body.attempt; cp.switches++; cp.switched = true; }
        return Response.json({ action: 'reload', route: 'residential', exit_ip: `203.0.113.${cp.switches + 10}`, remembered: false });
      }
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
const PX_CHALLENGE = readFileSync(join(import.meta.dir, 'fixtures/px-challenge.html'), 'utf8');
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
    // eBay's edge as most IPRoyal exits met it on Dev (2026-12-07): the first two exits refused, the third served.
    if (u.pathname === '/ladder') {
      return cp.switches >= 2 ? content() : html('Error Page | Site', '<p>SORRY</p><p>Something went wrong on our end</p>', 403, { server: 'AkamaiGHost' });
    }
    // walmart.com's PerimeterX block on the first request: 307 to /blocked?url=<the path in base64>, answered 200
    // with its press-and-hold element and its own script; served once the exit switched.
    if (u.pathname === '/search') {
      return cp.switched ? content() : new Response(null, { status: 307, headers: { location: `/blocked?url=${Buffer.from(u.pathname + u.search).toString('base64')}&uuid=giga` } });
    }
    if (u.pathname === '/blocked') {
      return html('Robot or human?', `<h1>Robot or human?</h1><p>Activate and hold the button to confirm that you're human.</p><div id="px-captcha"></div>
        <script src="/px/PXlocal1234/init.js"></script>`);
    }
    if (u.pathname.startsWith('/px/')) return new Response('', { headers: { 'content-type': 'text/javascript' } });
    // PerimeterX's press-and-hold challenge served first-party in place of a site's home, as a refused exit met it (Dev,
    // 2026-12-17, recorded: fixtures/px-challenge.html, the app id and the site made up): 403 on the page's own URL, its
    // element and its page config, and the captcha script the page adds from the site's host (here an empty one, so the
    // third-party client never comes: the frame never draws, as on Prod's 120 s challenge). Served once the exit switched.
    if (u.pathname === '/pxhome') {
      return cp.switched ? content() : new Response(PX_CHALLENGE, { status: 403, headers: { 'content-type': 'text/html', server: 'CloudFront' } });
    }
    if (u.pathname.startsWith('/Ab12Cd34/')) return new Response('', { headers: { 'content-type': 'application/javascript' } });
    if (u.pathname === '/logo.svg') return new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', { headers: { 'content-type': 'image/svg+xml' } });
    // A page that loads with the same config and element in it (200): not a challenge.
    if (u.pathname === '/pxpage') return new Response(PX_CHALLENGE.replace('<title>Access to this page has been denied</title>', '<title>results</title>')
      .replace('</body>', '<h1 id="ok">the results</h1></body>'), { headers: { 'content-type': 'text/html' } });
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
    // Glassdoor's home through an exit Cloudflare's edge refuses (Dev, 2026-12-09): a bare 9-byte "Forbidden", server
    // cloudflare, no cf-mitigated. Through the switched exit: Cloudflare's challenge page (cf-mitigated: challenge, its
    // inline config and platform script), which clears by itself 2 s in to the page.
    if (u.pathname === '/cfedge') {
      if (u.searchParams.has('cleared')) return content();
      if (!cp.switched) return new Response('Forbidden', { status: 403, headers: { 'content-type': 'text/plain', server: 'cloudflare', 'cf-ray': 'a6779ae1-IAD' } });
      return html('Just a moment...', `<div id="challenge-stage">Performing security verification</div>
        <script>window._cf_chl_opt = { cType: 'managed', cRay: 'a6779ae1' }; setTimeout(() => location.replace('/cfedge?cleared=1'), 2000);</script>
        <script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1?ray=a6779ae1"></script>`, 403, { server: 'cloudflare', 'cf-mitigated': 'challenge' });
    }
    if (u.pathname.startsWith('/cdn-cgi/')) return new Response('', { headers: { 'content-type': 'text/javascript' } });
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

/** Chromium with the guest's switches and the agent with recovery, as the supervisor runs them; `extra` joins the
 *  agent's config (the exit ladder's recover_switches and recover_budget_ms, as captcha.ts writes them). */
async function launch(extra: Record<string, unknown> = {}) {
  const profile = mkdtempSync(join(tmpdir(), 'pt-recover-test-')); dirs.push(profile);
  const flags = ownDevtoolsPort(CHROMIUM_FLAGS.map((f) => f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f)).map((f) => `'${f}'`).join(' ');
  const browser = Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags}`], { stdout: 'ignore', stderr: 'ignore' });
  procs.push(browser);
  // This test's own Chromium (testChromium.ts), then its agent on that port.
  const { port, ws } = await devtoolsOf(profile);
  const cfg = join(profile, 'captcha.json');
  writeFileSync(cfg, JSON.stringify({ endpoint: `http://127.0.0.1:${plane.port}`, token: 'ptc_test', mode: 'auto', recover: true, port, wait: { recaptcha_v2: 500 }, ...extra }));
  const agentProc = Bun.spawn(['node', join(import.meta.dir, 'captcha-agent.cjs'), cfg], { stdout: 'ignore', stderr: 'inherit' });
  procs.push(agentProc);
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

  test('the exit ladder: a site that refuses two exits gets a third, each rung asked after the one before was reported refused', async () => {
    reset();
    const c = await launch({ recover_switches: 3, recover_budget_ms: 8000 });
    const r = await visit(c, at('/ladder'), OK, 40_000);
    expect(r.value).toBe('the results');
    expect(cp.switches).toBe(2);
    expect(cp.recovers.map((b) => [b.signal, b.whole, b.attempt])).toEqual([['akamai_edge', true, 1], ['akamai_edge', true, 2]]);
    // Each rung names what is left of the budget; the second less than the first.
    expect(cp.recovers[0].budget_ms).toBe(8000);
    expect(cp.recovers[1].budget_ms).toBeLessThan(8000);
    // The refusal after the first switch was reported before the second rung was asked; the pass after the second.
    await Bun.sleep(3000);
    expect(cp.results).toEqual([{ url: at('/ladder'), ok: false }, { url: at('/ladder'), ok: true }]);
    c.close();
  }, 120_000);

  test('the exit ladder: a rung whose race found no exit is followed by the next at once', async () => {
    reset(); cp.noExitOn = 1;
    const c = await launch({ recover_switches: 3, recover_budget_ms: 8000 });
    // The first ask finds no exit, the second switches (1 switch): still refused; the third switches again (2): served.
    const r = await visit(c, at('/ladder'), OK, 40_000);
    expect(r.value).toBe('the results');
    expect(cp.recovers.map((b) => b.attempt)).toEqual([1, 2, 3]);
    c.close();
  }, 120_000);

  test('the exit ladder stops at its switches: a site that refuses every exit is left after three', async () => {
    reset();
    const c = await launch({ recover_switches: 3, recover_budget_ms: 8000 });
    const r = await visit(c, at('/stuck'), OK, 30_000);
    expect(r.value).toBeNull();
    expect(cp.recovers.map((b) => b.attempt)).toEqual([1, 2, 3]);
    await Bun.sleep(2500);
    expect(cp.results.every((x) => x.ok === false)).toBe(true);
    c.close();
  }, 120_000);

  test('the exit ladder: PerimeterX\'s block on the first request (307 to /blocked) is a switch, and the page it stood in for is loaded again', async () => {
    reset();
    const c = await launch({ recover_switches: 3, recover_budget_ms: 8000 });
    const r = await visit(c, at('/search?q=instant+pot'), OK, 30_000);
    expect(r.value).toBe('the results');
    expect(cp.recovers).toHaveLength(1);
    expect(cp.recovers[0]).toMatchObject({ signal: 'perimeterx_block', status: 200, whole: true, attempt: 1 });
    c.close();
  }, 120_000);

  test('without the ladder a PerimeterX block asks nothing (one switch a site stays the rule)', async () => {
    reset();
    const c = await launch();
    await visit(c, at('/search?q=x'), OK, 8_000);
    expect(cp.recovers).toHaveLength(0);
    c.close();
  }, 90_000);

  test('Cloudflare\'s edge refusing the exit (a bare 403, no challenge) with browserBlockCloudflare: one switch, the challenge on the new exit is the ladder\'s, the route reported passing once it cleared', async () => {
    reset();
    const c = await launch({ recover_cf: true });
    const r = await visit(c, at('/cfedge'), OK, 30_000);
    expect(r.value).toBe('the results');
    expect(cp.recovers).toEqual([{ url: at('/cfedge'), signal: 'cloudflare_block', status: 403, whole: true }]);
    await Bun.sleep(3000);
    // Not "refused" for the challenge page in between: one result, the pass.
    expect(cp.results).toEqual([{ url: at('/cfedge?cleared=1'), ok: true }]);
    expect(cp.solves).toHaveLength(0);
    c.close();
  }, 90_000);

  test('without browserBlockCloudflare the bare Cloudflare 403 asks nothing and stays, as before', async () => {
    reset();
    const c = await launch();
    const r = await visit(c, at('/cfedge'), OK, 8_000);
    expect(r.value).toBeNull();
    expect(cp.recovers).toHaveLength(0);
    c.close();
  }, 90_000);

  test('PerimeterX\'s first-party challenge (403, recorded) with browserBlockPerimeterX: one switch without the ladder, the page loaded again and shown, the route reported passing', async () => {
    reset();
    const c = await launch({ recover_cf: true, recover_px: true });
    const r = await visit(c, at('/pxhome'), OK, 30_000);
    expect(r.value).toBe('the results');
    expect(cp.recovers).toEqual([{ url: at('/pxhome'), signal: 'perimeterx_block', status: 403, whole: true }]);
    await Bun.sleep(3000);
    expect(cp.results).toEqual([{ url: at('/pxhome'), ok: true }]);
    expect(cp.solves).toHaveLength(0);
    c.close();
  }, 90_000);

  test('the first-party config counts only with browserBlockPerimeterX: the ladder alone reads that page as before (its client never loaded: nothing asked), the ladder with the grant switches', async () => {
    reset();
    let c = await launch({ recover_switches: 3, recover_budget_ms: 8000 });
    expect((await visit(c, at('/pxhome'), OK, 8_000)).value).toBeNull();
    expect(cp.recovers).toHaveLength(0);
    c.close();
    reset();
    c = await launch({ recover_switches: 3, recover_budget_ms: 8000, recover_px: true });
    const r = await visit(c, at('/pxhome'), OK, 30_000);
    expect(r.value).toBe('the results');
    expect(cp.recovers).toHaveLength(1);
    expect(cp.recovers[0]).toMatchObject({ signal: 'perimeterx_block', status: 403, whole: true, attempt: 1 });
    c.close();
  }, 120_000);

  test('without browserBlockPerimeterX or the ladder (recovery and browserBlockCloudflare alone) the challenge asks nothing and stays, as before', async () => {
    reset();
    const c = await launch({ recover_cf: true });
    const r = await visit(c, at('/pxhome'), OK, 8_000);
    expect(r.value).toBeNull();
    expect(cp.recovers).toHaveLength(0);
    c.close();
  }, 90_000);

  test('a page that loads with PerimeterX\'s config and element in it (200) is no challenge: nothing asked', async () => {
    reset();
    const c = await launch({ recover_px: true });
    const r = await visit(c, at('/pxpage'), OK, 10_000);
    expect(r.value).toBe('the results');
    await Bun.sleep(3000);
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
