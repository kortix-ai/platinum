// Mode "auto" in the guest, end to end: a REAL local Chromium with the guest's switches, the REAL
// agent process (captcha-agent.cjs with an auto browser's config: egress, no CAPTCHA solving), a
// local site whose answer depends on the browser's egress, and a control plane that decides with
// auto.ts's own decideEgress / nextState / cleanLoadsToReturn and "applies" the egress the site then
// sees. The client only opens pages and reads them. www.google.com resolves to the local site
// (--host-resolver-rules), so Google's own block page is Google's URL.
//
//   1. the verdict on every block page the site matrix measured, and on pages that are not blocks
//      (security review of #4119, H2: a quoted block message, shadow-root content, a 403 sign-in wall);
//   2. a page that needs nothing: zero control-plane calls (the zero-overhead claim);
//   3. blocked on the datacenter address: one report, the move, the page loads again by itself;
//   4. a block page that redirected away from the page: the page it names is loaded;
//   5. blocked on the exit (Google): the host goes direct only on the second block;
//   6. clean loads on the exit take the browser back to direct;
//   7. a restarted agent works from the egress the control plane says, not its config's;
//   8. H1: one hostile page chaining blocks across hosts makes one move, not the cap of six.
// Needs Chromium (PT_TEST_CHROME, or playwright's in its cache); skipped without one. No network.

import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CAPTCHA_AGENT_READY, CHROMIUM_FLAGS } from '../image';
import { autoStart, cleanLoadsToReturn, decideEgress, directOf, nextState, type AutoState } from '../auto';
const { VERDICT } = require('./captcha-agent.cjs') as { VERDICT: string };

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
const agentOut: string[] = [];
const dirs: string[] = [];

// ── the control plane, deciding with auto.ts; `state` is what the site sees ──
const cp = { state: autoStart('US', false) as AutoState, blocks: [] as any[], worked: [] as any[], cleans: [] as any[], other: [] as string[], changes: [] as string[] };
const reset = (s: Partial<AutoState> = {}) => Object.assign(cp, { state: { ...autoStart('US', false), ...s }, blocks: [], worked: [], cleans: [], other: [], changes: [] });
const answer = (changed: boolean, reset: boolean) => ({ action: 'reload', egress: cp.state.egress, direct: directOf(cp.state), changed, reset });
const plane = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === '/v1/browser-captcha/egress' && req.method === 'GET') return Response.json({ egress: cp.state.egress, country: 'US', direct: directOf(cp.state), changes: cp.state.changes });
    if (u.pathname === '/v1/browser-captcha/egress') {
      const b = await req.json() as any;
      cp.blocks.push(b);
      const host = new URL(b.url).hostname;
      if (cp.state.egress !== b.egress) return Response.json(answer(false, false));
      const d = decideEgress(cp.state, host, { residentialOk: true });
      if (d.action === 'none') return Response.json({ action: 'none', code: d.code, egress: cp.state.egress });
      cp.state = nextState(cp.state, d, host, b.direct_ok ?? []);
      if (d.action === 'count') return Response.json({ action: 'none', code: 'counted', egress: cp.state.egress });
      cp.changes.push(`${d.action}:${host}`);
      return Response.json(answer(true, d.action === 'residential'));
    }
    if (u.pathname === '/v1/browser-captcha/egress/clean') {
      const b = await req.json() as any;
      cp.cleans.push(b.hosts);
      if (!cleanLoadsToReturn(cp.state, b.hosts, new Set())) return Response.json({ action: 'none', code: 'stays_on_exit', egress: cp.state.egress });
      cp.state = { ...cp.state, egress: 'direct', kept: [], added: [], evidence: {}, changes: cp.state.changes + 1 };
      cp.changes.push('return');
      return Response.json(answer(true, true));
    }
    if (u.pathname === '/v1/browser-captcha/egress/worked') { cp.worked.push(await req.json()); return Response.json({ ok: true }); }
    cp.other.push(u.pathname);
    return Response.json({ ok: true });
  },
});

// ── the site: what a page looks like from the egress the control plane applied ──
const page = (title: string, body: string, status = 200, head = '') =>
  new Response(`<!doctype html><title>${title}</title>${head}<body>${body}</body>`, { status, headers: { 'content-type': 'text/html' } });
const onDirect = (host: string) => cp.state.egress === 'direct' || directOf(cp.state).some((d) => d === host || (d.startsWith('*.') && host.endsWith(d.slice(1))));
// Bot managers' markers in their places (scripts are type text/plain: nothing is fetched).
const sc = (src: string) => `<script type="text/plain" src="${src}"></script>`;
const FIXTURES: Record<string, () => Response> = {
  // walmart.com's (Dev, 2026-12-05): its element, its first-party script, 403 here (/blocked answers 200).
  perimeterx: () => page('Robot or human?', `<p>Activate and hold the button.</p><div id="px-captcha"></div>${sc('/px/PXu6b0qd2S/captcha/captcha.js')}`, 403),
  akamai: () => page('Access Denied', '<h1>Access Denied</h1>You don\'t have permission to access this server.<p>Reference #18.5f3e1602.1765000000.1a2b3c</p><p>https://errors.edgesuite.net/18.5f3e1602.1765000000.1a2b3c</p>', 403),
  amazon_captcha: () => page('Amazon.com', '<form action="/errors/validateCaptcha"><p>Type the characters</p><input name="field-keywords"></form>'),
  aws_waf_challenge: () => page('Booking.com: Search results', `<p>0 properties are available</p>${sc('https://d8c1.edge.sdk.awswaf.com/d8c1/a18a/challenge.js')}`, 202),
  geo_wall: () => page('Best Buy International: Select your Country - Best Buy', '<p>Choose a country.</p>'),
  cloudflare_block: () => page('Attention Required! | Cloudflare', '<div id="cf-wrapper"><div id="cf-error-details"><h1>Sorry, you have been blocked</h1></div></div>', 403),
  imperva: () => page('', `<iframe src="/_Incapsula_Resource?CWUDNSAI=9"></iframe>`),
  empty: () => page('', ''),
  // not blocks
  ok: () => page('A store', '<h1>usb c cable</h1><a href="/p/1">Anker cable $15.99</a>'),
  not_found: () => page('Not found', '<h1>404</h1><p>No such page. <a href="/">Home</a></p>', 404),
  widget_form: () => page('Sign in', '<form><input name="user"><div class="cf-turnstile" data-sitekey="0x4AAAAAAAmock00000000000"></div><button>Sign in</button></form>'),
  spa: () => page('App', '<div id="root"></div><script>setTimeout(() => { document.getElementById("root").innerHTML = "<h1>Dashboard</h1>"; }, 800);</script>'),
  cf_challenge: () => page('Just a moment...', '<form id="challenge-form"></form><p>Performing security verification</p>', 403),
  // H2: what a third party can plant
  forum_quote: () => page('Thread: my scraper keeps failing', '<h1>Thread</h1><p>user42 wrote: every time I get "Sorry, you have been blocked" here. Also "unusual traffic from your computer network", "press & hold".</p><a href="/r">reply</a>'),
  shadow_app: () => page('App', `<my-app></my-app><script>customElements.define('my-app', class extends HTMLElement { constructor(){ super(); this.attachShadow({mode:'open'}).innerHTML = '<h1>Dashboard</h1>'; } });</script>`),
  login_wall: () => page('Sign in required', '<h1>Please sign in</h1><a href="/login">Sign in</a>', 403),
  // N2: an element id alone, or a vendor's shape without its response, is never a block.
  px_anchor: () => page('Bot management: PX Captcha explained', '<h1>Docs</h1><h2 id="px-captcha">PX Captcha</h2><p>How it works.</p>'),
  px_lone_403: () => page('Forbidden', '<div id="px-captcha"></div><p>Forbidden</p>', 403),
  cf_anchor: () => page('Cloudflare error pages explained', '<h1>Docs</h1><h2 id="cf-error-details">CF Error Details</h2>'),
  generic_denied: () => page('Access Denied', '<h1>Access Denied</h1><p>You are not allowed here.</p>', 403),
  imperva_script: () => page('A store', `<h1>usb c cable</h1>${sc('/_Incapsula_Resource?SWJIYLWA=719d34d31c8e3a6e6fffd425f7e032f3')}`),
  bare_429: () => page('Too Many Requests', '<p>Slow down</p>', 429),
};
const site = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch(req) {
    const u = new URL(req.url);
    const host = u.hostname;
    if (u.pathname.startsWith('/v/')) return (FIXTURES[u.pathname.slice(3)] ?? (() => new Response('no', { status: 404 })))();
    if (u.pathname === '/plain') return page('plain', '<h1>plain page</h1>');
    // A store that blocks the datacenter address (walmart.com's PerimeterX page from Dev).
    if (u.pathname === '/shop') return cp.state.egress === 'direct' ? FIXTURES.perimeterx() : page('Shop', '<h1>shop results</h1>');
    // walmart.com sends the datacenter address to /blocked?url=<the page in base64>.
    if (u.pathname === '/px-redirect') {
      return cp.state.egress === 'direct' ? Response.redirect(`http://${u.host}/blocked?url=${Buffer.from('/px-redirect?q=1').toString('base64')}&uuid=x`, 307)
        : page('Shop', '<h1>shop results</h1>');
    }
    if (u.pathname === '/blocked') return FIXTURES.perimeterx();
    // Google search, which blocks residential exits: its own /sorry/ URL, 429.
    if (u.pathname === '/search') {
      return onDirect(host) ? page('Search', '<h1>search results</h1>')
        : Response.redirect(`http://${u.host}/sorry/index?continue=${encodeURIComponent(`http://${u.host}/search?q=x`)}`, 302);
    }
    if (u.pathname.startsWith('/sorry/')) return onDirect(host) ? page('Search', '<h1>search results</h1>') : page('https://www.google.com/search', '<p>Our systems have detected unusual traffic</p><form id="captcha-form"></form>', 429);
    // H1: every host answers a block page and sends the tab on to the next host after 3 s.
    if (u.pathname === '/chain') {
      const n = Number(u.searchParams.get('n') ?? '0');
      const next = `http://h${n + 1}.localhost:${u.port}/chain?n=${n + 1}`;
      return page('Forbidden', `<div id="px-captcha"></div>${sc('/px/PXh1/init.js')}<p>Forbidden ${n}</p>`, 403, n < 9 ? `<meta http-equiv="refresh" content="3;url=${next}">` : '');
    }
    // H5 (N3): one tab, a site per step, each host blocked twice on the exit (a self-reload), then the next site.
    if (u.pathname === '/dbl') {
      const n = Number(u.searchParams.get('n') ?? '0'), k = Number(u.searchParams.get('k') ?? '0');
      const next = k === 0 ? `http://x.s${n}.localhost:${u.port}/dbl?n=${n}&k=1` : `http://x.s${n + 1}.localhost:${u.port}/dbl?n=${n + 1}&k=0`;
      return page('Robot or human?', `<div id="px-captcha"></div>${sc('/px/PXh5/init.js')}<p>${n}.${k}</p>`, 403, n < 8 ? `<meta http-equiv="refresh" content="4;url=${next}">` : '');
    }
    // H4 (N2): a page that plants a lone marker, then pulls bytes.
    if (u.pathname === '/fat') return page('Video', '<div id="px-captcha"></div><h1>video</h1>');
    return new Response('no', { status: 404 });
  },
});
afterAll(() => { for (const p of procs) p.kill(9); for (const d of dirs) rmSync(d, { recursive: true, force: true }); site.stop(true); plane.stop(true); });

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

/** Chromium with the guest's switches and, given an egress, the agent with an auto browser's config. */
async function launch(egress: 'direct' | 'residential' | null) {
  const port = 30800 + Math.floor(Math.random() * 1500);
  const profile = mkdtempSync(join(tmpdir(), 'pt-auto-test-')); dirs.push(profile);
  const flags = [...CHROMIUM_FLAGS, `--host-resolver-rules=MAP www.google.com 127.0.0.1, MAP www.amazon.test 127.0.0.1`].map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
  procs.push(Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags}`], { stdout: 'ignore', stderr: 'ignore' }));
  if (egress) {
    // As installCaptchaAgent writes it, less reset_sockets: that ends every web connection of the
    // machine it runs on, which is the guest's own and never a test runner's.
    const cfg = join(profile, 'captcha.json');
    writeFileSync(cfg, JSON.stringify({ endpoint: `http://127.0.0.1:${plane.port}`, token: 'ptc_test', mode: 'off', port, egress }));
    const agent = Bun.spawn(['node', join(import.meta.dir, 'captcha-agent.cjs'), cfg], { stdout: 'pipe', stderr: 'inherit' });
    procs.push(agent);
    // What the agent logs: its start line is what the create waits for (image.ts CAPTCHA_AGENT_READY).
    (async () => { for await (const chunk of agent.stdout) agentOut.push(...new TextDecoder().decode(chunk).split('\n').filter(Boolean)); })().catch(() => {});
  }
  let ws = '';
  for (let i = 0; i < 100 && !ws; i++) {
    try { ws = ((await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl; } catch { await Bun.sleep(100); }
  }
  const c = await cdp(ws);
  await Bun.sleep(1200); // the agent attaches to Chromium
  // Each test ends its own Chromium and agent, so none reports into the next test's control plane.
  return { ...c, close: () => { c.close(); for (const p of procs.splice(0)) p.kill(9); } };
}

/** The client: opens `url` in a new tab and reads `expr` until it holds or `ms` pass. */
async function visit(c: Awaited<ReturnType<typeof cdp>>, url: string, expr: string, ms: number) {
  const { targetId } = await c.send('Target.createTarget', { url });
  const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
  const t0 = Date.now();
  let value: unknown = null;
  while (Date.now() - t0 < ms) {
    value = (await c.send('Runtime.evaluate', { expression: expr, returnByValue: true }, sessionId))?.result?.value ?? null;
    if (value) break;
    await Bun.sleep(150);
  }
  return { value, ms: Date.now() - t0, sessionId, targetId };
}
const h1 = `document.querySelector('h1')?.textContent || null`;
const settledPage = `document.readyState === 'complete' || null`;

const suite = chrome ? describe : describe.skip;
suite('mode auto in a real Chromium: the verdict, and the egress moving by itself', () => {
  test('the verdict names each block page by its markers in their places, and nothing a third party can write (H2)', async () => {
    reset();
    const c = await launch(null);
    const want: Record<string, string | null> = {
      perimeterx: 'perimeterx', akamai: 'akamai', aws_waf_challenge: 'aws_waf_challenge', geo_wall: 'geo_wall',
      cloudflare_block: 'cloudflare_block', imperva: 'imperva', empty: 'empty',
      ok: null, not_found: null, widget_form: null, spa: null, cf_challenge: null, forum_quote: null, shadow_app: null, login_wall: null, bare_429: null,
      // N2: no lone element, no vendor shape without its response; Amazon's form only on Amazon.
      px_anchor: null, px_lone_403: null, cf_anchor: null, generic_denied: null, imperva_script: null, amazon_captcha: null,
    };
    const got: Record<string, string | null> = {};
    for (const name of Object.keys(want)) {
      const v = await visit(c, `http://127.0.0.1:${site.port}/v/${name}`, settledPage, 5000);
      await Bun.sleep(name === 'spa' || name === 'shadow_app' ? 1200 : 100);
      got[name] = (await c.send('Runtime.evaluate', { expression: VERDICT, returnByValue: true }, v.sessionId)).result.value.signal;
    }
    expect(got).toEqual(want);
    const g = await visit(c, `http://www.google.com:${site.port}/sorry/index?continue=x`, settledPage, 5000);
    expect((await c.send('Runtime.evaluate', { expression: VERDICT, returnByValue: true }, g.sessionId)).result.value.signal).toBe('google_sorry');
    const a = await visit(c, `http://www.amazon.test:${site.port}/v/amazon_captcha`, settledPage, 5000);
    expect((await c.send('Runtime.evaluate', { expression: VERDICT, returnByValue: true }, a.sessionId)).result.value.signal).toBe('amazon_captcha');
    const cf = await visit(c, `http://127.0.0.1:${site.port}/v/cf_challenge`, settledPage, 5000);
    expect((await c.send('Runtime.evaluate', { expression: VERDICT, returnByValue: true }, cf.sessionId)).result.value.challenge).toBe(true);
    c.close();
  }, 120_000);

  test('an auto browser\'s agent logs the start line the create waits for (Dev 2026-12-06: every auto create failed waiting for it)', async () => {
    reset();
    agentOut.length = 0;
    const c = await launch('direct');
    for (let i = 0; i < 100 && !agentOut.some((l) => CAPTCHA_AGENT_READY.test(l)); i++) await Bun.sleep(100);
    expect(agentOut.find((l) => /^\[pt-captcha\] watching/.test(l))).toBe('[pt-captcha] watching pages (egress direct)');
    expect(agentOut.some((l) => CAPTCHA_AGENT_READY.test(l))).toBe(true);
    c.close();
  }, 30_000);

  test('a page that needs nothing: the agent reads it once and calls the control plane only to learn its egress at start', async () => {
    reset();
    const c = await launch('direct');
    const r = await visit(c, `http://localhost:${site.port}/plain`, h1, 10_000);
    expect(r.value).toBe('plain page');
    await Bun.sleep(5000);
    expect([cp.blocks.length, cp.worked.length, cp.cleans.length, cp.other.length]).toEqual([0, 0, 0, 0]);
    c.close();
  }, 60_000);

  test('blocked on the datacenter address: reported once, the browser moves, the page loads again and is reported as worked', async () => {
    reset();
    const c = await launch('direct');
    expect((await visit(c, `http://localhost:${site.port}/plain`, h1, 10_000)).value).toBe('plain page');
    await Bun.sleep(2000); // judged: localhost loaded directly
    const r = await visit(c, `http://127.0.0.1:${site.port}/shop`, `document.querySelector('h1')?.textContent === 'shop results' || null`, 20_000);
    expect(r.value).toBe(true);
    expect(cp.blocks).toHaveLength(1);
    expect(cp.blocks[0]).toMatchObject({ signal: 'perimeterx', url: `http://127.0.0.1:${site.port}/shop`, egress: 'direct', direct_ok: ['localhost'] });
    expect(cp.state.kept).toEqual(['google.com', '*.google.com', 'localhost']);
    for (let i = 0; i < 40 && !cp.worked.length; i++) await Bun.sleep(100);
    expect(cp.worked).toEqual([{ url: `http://127.0.0.1:${site.port}/shop`, signal: 'perimeterx' }]);
    c.close();
  }, 60_000);

  test('a block page that redirected away from the page: the page it names is loaded from the new egress', async () => {
    reset();
    const c = await launch('direct');
    const r = await visit(c, `http://127.0.0.1:${site.port}/px-redirect?q=1`, `document.querySelector('h1')?.textContent === 'shop results' || null`, 20_000);
    expect(r.value).toBe(true);
    expect(cp.blocks.map((b) => [b.signal, b.egress, new URL(b.url).pathname])).toEqual([['perimeterx', 'direct', '/blocked']]);
    c.close();
  }, 60_000);

  test('blocked on the exit (Google\'s /sorry/): the host goes direct only on its second block, then the page loads', async () => {
    reset({ egress: 'residential', exit: ['www.walmart.com'], changes: 1 });
    const c = await launch('residential');
    const ok = `document.querySelector('h1')?.textContent === 'search results' || null`;
    const first = await visit(c, `http://www.google.com:${site.port}/search?q=x`, settledPage, 8000);
    await Bun.sleep(3000);
    expect(cp.blocks.map((b) => [b.signal, b.egress])).toEqual([['google_sorry', 'residential']]);
    expect(cp.state.added).toEqual([]);
    await c.send('Page.navigate', { url: `http://www.google.com:${site.port}/search?q=x` }, first.sessionId);
    let v: unknown = null;
    for (const t0 = Date.now(); !v && Date.now() - t0 < 15_000; await Bun.sleep(150)) v = (await c.send('Runtime.evaluate', { expression: ok, returnByValue: true }, first.sessionId))?.result?.value ?? null;
    expect(v).toBe(true);
    expect(cp.changes).toEqual(['direct:www.google.com']);
    c.close();
  }, 60_000);

  test('clean loads on the exit of hosts that never needed it take the browser back to the datacenter address', async () => {
    reset({ egress: 'residential', kept: ['google.com', '*.google.com'], exit: ['www.walmart.com'], changes: 1 });
    const c = await launch('residential');
    for (const h of ['a', 'b', 'c', 'd', 'e']) {
      expect((await visit(c, `http://${h}.localhost:${site.port}/plain`, h1, 10_000)).value).toBe('plain page');
      await Bun.sleep(1900);
    }
    for (let i = 0; i < 40 && cp.state.egress !== 'direct'; i++) await Bun.sleep(100);
    expect(cp.cleans).toEqual([['a.localhost', 'b.localhost', 'c.localhost', 'd.localhost', 'e.localhost']]);
    expect([cp.state.egress, cp.changes]).toEqual(['direct', ['return']]);
    c.close();
  }, 90_000);

  test('a restarted agent works from the egress the control plane says, not the one in its config', async () => {
    reset({ egress: 'residential', kept: ['google.com', '*.google.com'], exit: ['127.0.0.1'], changes: 1 });
    const c = await launch('direct'); // the config still says direct, as written at create
    await visit(c, `http://other.localhost:${site.port}/v/akamai`, settledPage, 8000);
    await Bun.sleep(3000);
    expect(cp.blocks.map((b) => b.egress)).toEqual(['residential']);
    c.close();
  }, 60_000);

  test('H1: one hostile page chaining block pages across ten hosts makes one move, not the cap of six', async () => {
    reset();
    const c = await launch('direct');
    await c.send('Target.createTarget', { url: `http://h0.localhost:${site.port}/chain?n=0` });
    await Bun.sleep(36_000);
    expect(cp.changes).toEqual(['residential:h0.localhost']);
    expect(cp.state.added).toEqual([]);
    expect(cp.state.changes).toBe(1);
    c.close();
  }, 90_000);

  test('H5 (N3): one tab, a site per step, each host blocked twice on the exit, makes at most two changes, never the cap', async () => {
    reset();
    const c = await launch('direct');
    await c.send('Target.createTarget', { url: `http://x.s0.localhost:${site.port}/dbl?n=0&k=0` });
    await Bun.sleep(40_000);
    // Before: 6 changes in 71.7 s (1 move, then 5 of its own hosts direct) and the browser's auto spent.
    expect(cp.state.changes).toBeLessThanOrEqual(2);
    expect(cp.changes[0]).toBe('residential:x.s0.localhost');
    c.close();
  }, 90_000);

  test('H4 (N2): a page that plants a lone marker does not move the browser', async () => {
    reset();
    const c = await launch('direct');
    const v = await visit(c, `http://fat.localhost:${site.port}/fat`, h1, 10_000);
    expect(v.value).toBe('video');
    await Bun.sleep(4000);
    // Before: 1 move, and the page then pulled 60 MiB through the exit ($0.47 against $0.002 direct).
    expect(cp.blocks).toEqual([]);
    expect(cp.state.egress).toBe('direct');
    c.close();
  }, 60_000);
});
