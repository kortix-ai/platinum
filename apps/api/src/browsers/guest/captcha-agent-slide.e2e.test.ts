// The CAPTCHA agent's slide rung on DataDome's "slide right" CAPTCHA, end to end in a REAL local Chromium with the
// guest's switches. The site answers as DataDome answered Yelp on Dev (2026-12-07): the page 403 with DataDome's
// headers and its inline `var dd={...}` naming its CAPTCHA host, and a frame on that host (another site here, so an
// out-of-process frame) that runs the device check first (/interstitial/) and moves on to the CAPTCHA (/captcha/): a
// slider with no picture. The frame takes the page's clearance only from a trusted drag of the handle onto the target
// (pointer events with isTrusted, enough moves, a human's time); the page then takes a cookie and loads again. The
// client opens the page and only reads it: it never sends input. The agent runs in this process (its Agent, as main()
// builds it).
//
//   1. slide on: the handle dragged once, the page passes, a free datadome pass with rung slide, the solver never asked;
//   2. slide off: nothing dragged, the page stays DataDome's;
//   3. left alone: a banned visitor (t=bv), a picture puzzle, a frame on a host the page's dd does not name, a frame the
//      page covers;
//   4. with first-page block recovery: the slide comes before any exit switch; a slide DataDome rejects, then the switch.
// Needs Chromium (PT_TEST_CHROME, or playwright's in its cache). No network.

import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROMIUM_FLAGS } from '../image';
import { devtoolsOf, ownDevtoolsPort } from './testChromium';

const { Agent } = require('./captcha-agent.cjs');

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
const agents: { stop: () => void }[] = [];
afterAll(() => { for (const a of agents) a.stop(); for (const p of procs) p.kill(9); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

// ── the site ──
// DataDome's CAPTCHA frame, the "slide right" kind: the handle at the track's left, the target at 222 px. A drag of the
// handle onto the target by trusted pointer events, with at least 10 moves and 300 ms, tells the page it passed; any
// other drag tells it it failed. `reject`: every drag fails, as DataDome does on an exit it will not clear.
const CAPTCHA = (o: { puzzle?: boolean; reject?: boolean }) => `<!doctype html><html><head><title>DataDome CAPTCHA</title><style>
body{margin:0;font:14px sans-serif}.captcha__puzzle{position:relative;width:280px;height:${o.puzzle ? 155 : 0}px;margin:40px auto 0}
.sliderContainer{position:relative;width:280px;height:40px;margin:40px auto}.sliderbg{position:absolute;inset:0;border:1px solid #ddd;border-radius:10px}
.slider{position:absolute;top:0;left:0;width:63px;height:40px;background:#f7f7f7;border:1.5px solid #45494c;border-radius:10px;box-sizing:border-box;cursor:grab;touch-action:none}
.sliderTarget{position:absolute;top:0;left:222px;width:63px;height:40px;border:1.5px solid #888;border-radius:10px;box-sizing:border-box}
canvas{position:absolute;left:0;top:0}</style></head><body>
<div class="captcha__puzzle"><canvas width="280" height="${o.puzzle ? 155 : 0}"></canvas><canvas class="block" width="280" height="${o.puzzle ? 155 : 0}"></canvas></div>
<div class="sliderContainer"><div class="sliderbg"></div><div class="sliderTarget"></div><div class="slider"><span class="sliderIcon">&rarr;</span></div>
<div class="sliderText" style="padding-top:44px;text-align:center">Slide right to secure your access</div></div>
<script>
  const h = document.querySelector('.slider'); let down = null, moves = 0, untrusted = 0;
  h.addEventListener('pointerdown', (e) => { if (!e.isTrusted) { untrusted++; return; } down = { x: e.clientX, t: performance.now() }; moves = 0; h.setPointerCapture(e.pointerId); });
  h.addEventListener('pointermove', (e) => { if (!down) return; if (!e.isTrusted) untrusted++; if (e.buttons === 1) moves++; h.style.left = Math.max(0, Math.min(222, e.clientX - down.x)) + 'px'; });
  h.addEventListener('pointerup', (e) => {
    if (!down) return;
    const dx = e.clientX - down.x, ms = performance.now() - down.t;
    const ok = ${o.reject ? 'false' : 'true'} && e.isTrusted && !untrusted && Math.abs(dx - 222) <= 12 && moves >= 10 && ms >= 300;
    parent.postMessage({ dd: { dx, ms: Math.round(ms), moves, untrusted, ok } }, '*'); down = null;
  });
</script></body></html>`;
// DataDome's banned visitor: the frame says so, with no slider.
const BANNED = '<!doctype html><title>blocked</title><body><h1>You have been blocked.</h1><p>You\'ve been blocked by network security.</p></body>';
// The device check first, then the CAPTCHA on the same frame (DataDome's frame URL moves from /interstitial/ to /captcha/).
const INTERSTITIAL = (q: string, ms: number) => `<!doctype html><title>check</title><body><p>Verifying the device...</p><script>setTimeout(() => location.replace('/captcha/?${q}'), ${ms});</script></body>`;
const page = (port: number, q: URLSearchParams) => {
  const t = q.get('t') ?? 'fe';
  const ddHost = q.get('host') ?? `localhost:${port}`;
  const frameQ = `initialCid=AHrl&cid=k0yQ&t=${t}&referer=x&s=46977&e=e1${q.has('puzzle') ? '&puzzle=1' : ''}${q.has('reject') ? '&reject=1' : ''}${q.has('check') ? `&check=${q.get('check')}` : ''}`;
  return `<!doctype html><html lang="en"><head><title>example.test</title><style>body{margin:0}</style></head><body>
<p id="cmsg">Please enable JS and disable any ad blocker</p>
<script>var dd={'rt':'c','cid':'AHrl','hsh':'3BD2F1B4','t':'${t}','s':46977,'e':'e1','host':'${ddHost}','cookie':'k0yQ'}</script>
${q.has('noframe') ? '' : `<iframe src="http://localhost:${port}/${t === 'bv' ? 'captcha' : 'interstitial'}/?${frameQ}" style="width:100%;height:480px;border:0" title="DataDome CAPTCHA"></iframe>`}
${q.has('cover') ? '<div style="position:absolute;left:0;top:0;width:100%;height:600px;background:rgba(255,255,255,0.01)"></div>' : ''}
<script>window.__dd = []; addEventListener('message', (e) => { if (e.data && e.data.dd) { window.__dd.push(e.data.dd);
  sessionStorage.setItem('dd', JSON.stringify(window.__dd)); if (e.data.dd.ok) { document.cookie = 'ddok=1; path=/'; location.reload(); } } });</script></body></html>`;
};
const site = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch: (req: Request): Response => {
    const u = new URL(req.url);
    const html = (b: string, status = 200, headers: Record<string, string> = {}) => new Response(b, { status, headers: { 'content-type': 'text/html', ...headers } });
    if (u.pathname === '/interstitial/') return html(INTERSTITIAL(u.searchParams.toString(), Number(u.searchParams.get('check')) || 1500));
    if (u.pathname === '/captcha/') return u.searchParams.get('t') === 'bv' ? html(BANNED, 403) : html(CAPTCHA({ puzzle: u.searchParams.has('puzzle'), reject: u.searchParams.has('reject') }));
    if (/(^|;\s*)ddok=1/.test(req.headers.get('cookie') ?? '')) return html('<!doctype html><title>welcome</title><body><h1>the results</h1></body>');
    return html(page(site.port!, u.searchParams), 403, { server: 'DataDome', 'x-datadome': 'protected', 'x-dd-b': '1' });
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

/** Chromium with the guest's switches (headless); its browser WebSocket URL. */
async function launch(): Promise<string> {
  const profile = mkdtempSync(join(tmpdir(), 'pt-slide-test-')); dirs.push(profile);
  const flags = ownDevtoolsPort(CHROMIUM_FLAGS.map((f) => f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f));
  procs.push(Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags.map((f) => `'${f}'`).join(' ')}`], { stdout: 'ignore', stderr: 'ignore' }));
  return (await devtoolsOf(profile)).ws;
}

/** The agent as main() builds it (auto, solving): the slide as asked, first-page recovery when asked, a solver that is
 *  never expected to be asked. */
async function agentOn(ws: string, o: { slide: boolean; recover?: boolean; holdFile?: string }) {
  const seen = { solves: [] as any[], events: [] as any[], log: [] as string[], recovers: [] as any[], results: [] as any[] };
  const a = new Agent({
    url: ws, auto: true,
    solve: async (ch: any) => { seen.solves.push(ch); return { error: 'not here', code: 'captcha_unsupported' }; },
    moveExit: async () => ({ moved: false, code: 'exit_move_off' }),
    report: (e: any) => seen.events.push({ ...e, at: Date.now() }), log: (...m: unknown[]) => seen.log.push(m.join(' ')),
    slide: o.slide, holdFile: o.holdFile ?? join(tmpdir(), `pt-no-hold-${process.pid}`),
    recover: !!o.recover,
    reportRecover: async (b: any) => { seen.recovers.push({ ...b, at: Date.now() }); return { action: 'none', code: 'recover_off' }; },
    reportRecoverResult: async (b: any) => { seen.results.push(b); },
  });
  await a.start();
  agents.push(a);
  return { a, seen };
}

/** A client's tab on `path`: it navigates and reads (title, the frame's verdicts), never sends input. */
async function open(ws: string, path: string) {
  const c = await cdp(ws);
  const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
  await c.send('Page.navigate', { url: `http://127.0.0.1:${site.port}${path}` }, sessionId);
  const read = async () => {
    const r = await c.send('Runtime.evaluate', { expression: `JSON.stringify({ title: document.title, dd: JSON.parse(sessionStorage.getItem('dd') || '[]') })`, returnByValue: true }, sessionId);
    try { return JSON.parse(r.result.value); } catch { return { title: '', dd: [] }; }
  };
  const until = async (ok: (s: any) => boolean, ms: number) => {
    const end = Date.now() + ms; let s = await read();
    while (!ok(s) && Date.now() < end) { await Bun.sleep(300); s = await read(); }
    return s;
  };
  return { read, until, close: async () => { await c.send('Target.closeTarget', { targetId }); c.close(); } };
}

describe.skipIf(!chrome)('slide rung: DataDome\'s "slide right" CAPTCHA, dragged in the browser', () => {
  test('slide on: the handle is dragged once onto the target by trusted input, the page passes, a free datadome pass', async () => {
    const ws = await launch();
    const { seen } = await agentOn(ws, { slide: true });
    const tab = await open(ws, '/');
    const s = await tab.until((x) => x.title === 'welcome', 30_000);
    expect(s.title).toBe('welcome');
    // The frame's verdict on the one drag: trusted, onto the target, a person's moves and time.
    const st = await tab.read();
    expect(st.dd).toHaveLength(1);
    expect(st.dd[0]).toMatchObject({ ok: true, untrusted: 0 });
    expect(Math.abs(st.dd[0].dx - 222)).toBeLessThanOrEqual(12);
    expect(st.dd[0].moves).toBeGreaterThanOrEqual(10);
    expect(st.dd[0].ms).toBeGreaterThanOrEqual(300);
    // Reported as a free pass of the slide rung once the page that loaded again is read; the solver was never asked.
    const end = Date.now() + 15_000;
    while (!seen.events.some((e) => e.event === 'captcha.solved') && Date.now() < end) await Bun.sleep(200);
    const solved = seen.events.filter((e) => e.event === 'captcha.solved');
    expect(solved.map((e) => [e.type, e.method, e.rung])).toEqual([['datadome', 'waited', 'slide']]);
    expect(seen.events.some((e) => e.event === 'captcha.detected' && e.type === 'datadome')).toBe(true);
    expect(seen.solves).toEqual([]);
    await tab.close();
  }, 60_000);

  test('slide off: nothing is dragged and the page stays DataDome\'s', async () => {
    const ws = await launch();
    const { seen } = await agentOn(ws, { slide: false });
    const tab = await open(ws, '/');
    await Bun.sleep(9000);
    const s = await tab.read();
    expect(s.title).toBe('example.test');
    expect(s.dd).toEqual([]);
    expect(seen.events.filter((e) => e.type === 'datadome')).toEqual([]);
    await tab.close();
  }, 30_000);

  for (const [name, q, why] of [
    ['a banned visitor (t=bv): no slider', '?t=bv', /banned/],
    ['a picture puzzle', '?puzzle=1', /picture puzzle/],
    ['a frame on a host the page\'s dd does not name', '?host=captcha.other.test', /no CAPTCHA frame on DataDome/],
    ['a frame the page covers', '?cover=1', /covered/],
  ] as [string, string, RegExp][]) {
    test(`left alone: ${name}`, async () => {
      const ws = await launch();
      const { seen } = await agentOn(ws, { slide: true });
      const tab = await open(ws, `/${q}`);
      await Bun.sleep(9000);
      const s = await tab.read();
      expect(s.title).toBe('example.test');
      expect(s.dd).toEqual([]);
      expect(seen.events.filter((e) => e.event === 'captcha.solved')).toEqual([]);
      expect(seen.log.some((l) => why.test(l))).toBe(true);
      await tab.close();
    }, 30_000);
  }

  test('with first-page recovery: the slide comes before any exit switch, through a long device check, and a pass asks for none', async () => {
    const ws = await launch();
    const { seen } = await agentOn(ws, { slide: true, recover: true });
    // The page names t=fe from the start; DataDome's frame stays on its device check for 6 s (Yelp's took 6-7 s).
    const tab = await open(ws, '/?check=6000');
    const s = await tab.until((x) => x.title === 'welcome', 30_000);
    expect(s.title).toBe('welcome');
    await Bun.sleep(2000);
    expect(seen.recovers).toEqual([]);
    await tab.close();
  }, 60_000);

  test('with first-page recovery: a DataDome CAPTCHA with no frame to slide (a first-party, in-process one) is switched at once', async () => {
    const ws = await launch();
    const { seen } = await agentOn(ws, { slide: true, recover: true });
    const t0 = Date.now();
    const tab = await open(ws, '/?noframe=1');
    const end = Date.now() + 15_000;
    while (!seen.recovers.length && Date.now() < end) await Bun.sleep(200);
    expect(seen.recovers.map((b) => b.signal)).toEqual(['datadome_challenge']);
    // No wait on a slide that cannot come (the slide rung's SLIDE_SHOW_MS is 20 s).
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(seen.events.filter((e) => e.type === 'datadome')).toEqual([]);
    await tab.close();
  }, 30_000);

  test('with first-page recovery: a slide DataDome rejects is reported, then the exit switch is asked for', async () => {
    const ws = await launch();
    const { seen } = await agentOn(ws, { slide: true, recover: true });
    const tab = await open(ws, '/?reject=1');
    const end = Date.now() + 40_000;
    while (!seen.recovers.length && Date.now() < end) await Bun.sleep(300);
    const s = await tab.read();
    expect(s.dd.map((x: any) => x.ok)).toEqual([false]);
    expect(seen.events.filter((e) => e.event === 'captcha.failed').map((e) => [e.type, e.code])).toEqual([['datadome', 'slide_rejected']]);
    expect(seen.recovers.map((b) => b.signal)).toEqual(['datadome_challenge']);
    // The drag came first: the rejection was reported before the switch was asked for.
    const failedAt = seen.events.find((e) => e.code === 'slide_rejected')!.at;
    expect(failedAt).toBeLessThanOrEqual(seen.recovers[0].at);
    await tab.close();
  }, 60_000);
});
