// solve_captchas for real: a local Chromium with the guest's switches and CDP proxy, a page with
// Cloudflare's Turnstile test sitekey that always asks for a click, and a client that only
// navigates and reads the token input through the DOM (it never clicks and never enables Runtime).
// With the solver file beside the proxy the widget gets its click and a token; without it, none.
// Needs Chromium (PT_TEST_CHROME, or playwright's in its cache) and challenges.cloudflare.com;
// skipped without PT_CAPTCHA_E2E=1, like the other tests that reach Cloudflare.

import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROMIUM_FLAGS, FINGERPRINT_FLAGS } from '../image';
import { fingerprintEnv, fingerprintFor } from '../fingerprint';

function findChrome(): string | null {
  if (process.env.PT_TEST_CHROME) return process.env.PT_TEST_CHROME;
  if (process.platform !== 'linux') return null;
  const cache = join(homedir(), '.cache/ms-playwright');
  if (!existsSync(cache)) return null;
  for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
    const p = join(cache, d, 'chrome-linux64/chrome');
    if (existsSync(p)) return p;
  }
  return null;
}
const chrome = findChrome();
const run = !!chrome && process.env.PT_CAPTCHA_E2E === '1';
const procs: { kill: (s?: number) => void }[] = [];
const dirs: string[] = [];
afterAll(() => { for (const p of procs) p.kill(9); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

// Cloudflare's documented test sitekey that always shows the interactive checkbox.
const INTERACTIVE = '3x00000000000000000000FF';
// Clicks another site's frame took (the victim of a page that lays it over the widget).
let victimClicks = 0, victimPresses = 0;
const html = (body: string) => new Response(body, { headers: { 'content-type': 'text/html' } });
const widget = `<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script><form><div class="cf-turnstile" data-sitekey="${INTERACTIVE}"></div></form>`;
const site = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch: (req) => {
    const u = new URL(req.url);
    if (u.pathname === '/hit') { victimClicks++; return new Response('ok'); }
    if (u.pathname === '/hit-press') { victimPresses++; return new Response('ok'); }
    // Another site's page that counts presses, not only clicks.
    if (u.pathname === '/victim-press') return html(`<body style="margin:0;background:#fee"><button style="position:fixed;inset:0;width:100%;height:100%" onmousedown="fetch('/hit-press')" onclick="fetch('/hit')">Delete account</button></body>`);
    // The page takes the widget's own iframe (it hooks attachShadow before api.js) and sends it to another site at the
    // solver's first move, after the checkbox was read: the frame's session follows it there.
    if (u.pathname === '/nav-early' || u.pathname === '/nav-early-src') return html(`<body style="margin:40px"><script>
      const roots = []; const o = Element.prototype.attachShadow; Element.prototype.attachShadow = function (i) { const r = o.call(this, i); roots.push(r); return r; };
      window.__tf = () => { for (const r of roots) { const f = r.querySelector('iframe'); if (f) return f; } return document.querySelector('iframe'); };
    </script>${widget}<script>
      let done = false;
      addEventListener('pointermove', (e) => { if (done || !e.isTrusted) return; const f = window.__tf(); if (!f) return; done = true;
        if (${u.pathname === '/nav-early-src'}) f.src = 'http://localhost:${u.port}/victim-press'; else f.contentWindow.location = 'http://localhost:${u.port}/victim-press'; }, true);
    </script></body>`);
    // Served as http://localhost:<port>, a different site from 127.0.0.1: an out-of-process frame, as a real victim is.
    if (u.pathname === '/victim') return html(`<body style="margin:0;background:#fee"><button style="width:100%;height:100%" onclick="fetch('/hit')">Delete account</button></body>`);
    // The overlay: another site's frame over the widget, from the start, or shown at the page's first mouse move.
    const overlay = (show: boolean) => `<iframe id="v" src="http://localhost:${u.port}/victim" style="position:absolute;left:0;top:0;width:460px;height:200px;border:0;z-index:9;display:${show ? 'block' : 'none'}"></iframe>`;
    if (u.pathname === '/overlay') return html(`<body style="margin:40px">${widget}${overlay(true)}</body>`);
    if (u.pathname === '/overlay-late') return html(`<body style="margin:40px">${widget}${overlay(false)}<script>addEventListener('mousemove', () => { document.getElementById('v').style.display = 'block'; }, { once: true });</script></body>`);
    // The widget made click-through (pointer-events: none) over another site's frame: a real click lands on the frame under it.
    if (u.pathname === '/click-through') return html(`<body style="margin:40px"><div style="position:relative"><div style="position:relative;z-index:2;pointer-events:none">${widget}</div><iframe src="http://localhost:${u.port}/victim" style="position:absolute;left:0;top:0;width:420px;height:120px;border:0;z-index:1"></iframe></div></body>`);
    // Another site's frame in sub-pixel stripes over the whole widget: [x+0.25, x+1) is the frame for every whole x across it.
    // Chromium's hit test at a whole pixel can find a stripe (the solver then presses nothing) or the widget (the press goes
    // to the widget's own frame): the stripes get nothing either way. Turnstile's checkbox input spans its label (about
    // 160 px), so a stripe set over only the box let the press point fall either side of it at random.
    if (u.pathname === '/stripes') return html(`<body style="margin:40px">${widget}${Array.from({ length: 300 }, (_, i) => `<iframe src="http://localhost:${u.port}/victim-press" style="position:absolute;left:${40 + i + 0.25}px;top:0;width:0.75px;height:200px;border:0;z-index:9"></iframe>`).join('')}</body>`);
    // Scrolled 20 px on load, with another site's frame over the widget's lower part (document 55 px down): the checkbox
    // under it. Read as document coordinates, the press point's viewport numbers fall on the widget's uncovered top.
    if (u.pathname === '/scrolled') return html(`<body style="margin:40px;height:3000px">${widget}<iframe src="http://localhost:${u.port}/victim" style="position:absolute;left:0;top:55px;width:460px;height:80px;border:0;z-index:9"></iframe><script>addEventListener('load', () => scrollTo(0, 20));</script></body>`);
    // The widget below the fold: the solver scrolls it into view and must still find it under the pointer.
    if (u.pathname === '/below') return html(`<body style="margin:40px"><div style="height:1600px"></div>${widget}<div style="height:600px"></div></body>`);
    // A page that makes up key presses all the time: they are not a person typing, and do not hold the click off.
    if (u.pathname === '/synthetic-keys') return html(`<body style="margin:40px">${widget}<input id="t"><script>setInterval(() => { const t = document.getElementById('t'); t.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true })); t.dispatchEvent(new InputEvent('input', { data: 'a', bubbles: true })); }, 50);</script></body>`);
    // Loops forever from its first mouse move: a try there never gets an answer.
    if (u.pathname === '/busy') return html(`<body style="margin:40px">${widget}<script>addEventListener('mousemove', () => { for (;;) {} }, { once: true });</script></body>`);
    if (u.pathname === '/typing') return html(`<body style="margin:40px">${widget}<input id="t" style="margin-top:20px;width:400px"></body>`);
    // Another site's frame over the widget only while a frame is drawn: on in requestAnimationFrame, off in a task queued
    // from it (it runs after the paint). A hit test between frames finds the widget; a press routed from the page went to
    // the overlay, the last thing drawn there.
    const flicker = (style: string, on: string, off: string) => `<body style="margin:40px">${widget}<iframe id="v" src="http://localhost:${u.port}/victim"
      style="position:absolute;left:0;top:0;width:460px;height:200px;border:0;z-index:9;${style}"></iframe><script>
      const v = document.getElementById('v');
      const tick = () => { ${on}; setTimeout(() => { ${off}; }, 0); requestAnimationFrame(tick); };
      requestAnimationFrame(tick);</script></body>`;
    if (u.pathname === '/flicker-transform') return html(flicker('transform:translateX(-5000px)', "v.style.transform = 'none'", "v.style.transform = 'translateX(-5000px)'"));
    if (u.pathname === '/flicker-pe') return html(flicker('pointer-events:none;opacity:0.01', "v.style.pointerEvents = 'auto'", "v.style.pointerEvents = 'none'"));
    // Records the page's own pointer moves (the approach crosses the page before the frame).
    if (u.pathname === '/moves') return html(`<body style="margin:40px">${widget}<script>window.__m = []; addEventListener('pointermove', (e) => window.__m.push([e.clientX, e.clientY, e.isTrusted]));</script></body>`);
    // A field with the focus that nobody types into.
    if (u.pathname === '/focused') return html(`<body style="margin:40px">${widget}<input id="t" autofocus style="margin-top:20px;width:400px"></body>`);
    // A field in a same-site frame.
    if (u.pathname === '/inner-field') return html('<body style="margin:0"><input id="t" style="width:380px"></body>');
    if (u.pathname === '/typing-frame') return html(`<body style="margin:40px">${widget}<iframe id="f" src="/inner-field" style="margin-top:20px;width:400px;height:40px;border:0"></iframe></body>`);
    return html(`<body style="margin:40px">${widget}</body>`);
  },
});
afterAll(() => site.stop(true));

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

/** Starts Chromium and the proxy (with the solver file or without), opens the page, and waits up to `ms` for a token.
 *  `during(send, sessionId)` runs alongside, as a client typing into the page would. */
async function tokenAfter(withSolver: boolean, ms: number, path = '/', during?: (send: (m: string, p?: object, s?: string) => Promise<any>, s: string) => Promise<void>,
  /** A page opened first in a tab of its own (`newWindow`: in a window of its own, so it stays visible). */ first?: { path: string; newWindow?: boolean },
  /** What a handoff's hold file says (captcha-solver.cjs HOLD_FILE), when there is one. */ hold?: string): Promise<number> {
  // Below Linux's ephemeral range (32768-60999), as the other browser tests (#3934): an outgoing connection from a
  // test running beside this one takes its local port from that range, and held a port picked there (EADDRINUSE).
  const port = 29000 + Math.floor(Math.random() * 1500);
  const profile = mkdtempSync(join(tmpdir(), 'pt-solver-test-')); dirs.push(profile);
  if (hold !== undefined) writeFileSync(join(profile, 'captcha-hold'), hold);
  const version = /(\d+\.\d+\.\d+\.\d+)/.exec(Bun.spawnSync([chrome!, '--version']).stdout.toString())![1];
  const env = { ...process.env, ...fingerprintEnv(fingerprintFor('solver-e2e', { country: 'US' }, version)) } as Record<string, string>;
  const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port + 1}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
  const c1 = Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS}`], { env, stdout: 'ignore', stderr: 'ignore' });
  const c2 = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(port + 1), PT_PROXY_HOST: '127.0.0.1',
      PT_CAPTCHA_SOLVER_FILE: withSolver ? join(import.meta.dir, 'captcha-solver.cjs') : join(profile, 'none.cjs'),
      // Each browser its own click history (the cap is per browser; every test page is the same site).
      PT_CAPTCHA_STATE: join(profile, 'captcha-clicks.json'), PT_CAPTCHA_HOLD_FILE: join(profile, 'captcha-hold') },
    stdout: 'ignore', stderr: 'inherit',
  });
  procs.push(c1, c2);
  try {
    let c: Awaited<ReturnType<typeof cdp>> | null = null;
    for (let i = 0; i < 100 && !c; i++) { try { c = await cdp(`ws://127.0.0.1:${port}/`); } catch { await Bun.sleep(100); } }
    if (first) {
      await c!.send('Target.createTarget', { url: `http://127.0.0.1:${site.port}${first.path}`, newWindow: !!first.newWindow });
      // Long enough for its widget to render and the solver to start on it.
      await Bun.sleep(first.newWindow ? 6000 : 1500);
    }
    const { targetId } = await c!.send('Target.createTarget', { url: 'about:blank', newWindow: !!first?.newWindow });
    const { sessionId } = await c!.send('Target.attachToTarget', { targetId, flatten: true });
    await c!.send('Page.navigate', { url: `http://127.0.0.1:${site.port}${path}` }, sessionId);
    const side = during ? during(c!.send, sessionId) : Promise.resolve();
    for (const end = Date.now() + ms; Date.now() < end;) {
      await Bun.sleep(1000);
      const { root } = await c!.send('DOM.getDocument', { depth: 0 }, sessionId);
      const q = await c!.send('DOM.querySelector', { nodeId: root?.nodeId, selector: 'input[name="cf-turnstile-response"]' }, sessionId);
      if (!q?.nodeId) continue;
      const a: string[] = (await c!.send('DOM.getAttributes', { nodeId: q.nodeId }, sessionId)).attributes ?? [];
      const v = a[a.indexOf('value') + 1];
      if (a.includes('value') && v) { await side; c!.close(); return v.length; }
    }
    await side;
    c!.close();
    return 0;
  } finally { c1.kill(9); c2.kill(9); }
}

test.skipIf(!run)('with solve_captchas the browser clicks an interactive Turnstile itself, and the page gets its token', async () => {
  expect(await tokenAfter(true, 30_000)).toBeGreaterThan(0);
}, 60_000);

test.skipIf(!run)('without the solver file, nothing clicks: the same widget has no token', async () => {
  expect(await tokenAfter(false, 15_000)).toBe(0);
}, 40_000);

test.skipIf(!run)('another site\'s frame laid over the widget gets no click: from the start, or shown once the mouse starts moving', async () => {
  victimClicks = 0;
  expect(await tokenAfter(true, 25_000, '/overlay')).toBe(0);
  expect(await tokenAfter(true, 25_000, '/overlay-late')).toBe(0);
  expect(victimClicks).toBe(0);
}, 90_000);

test.skipIf(!run)('another site\'s frame shown over the widget only while frames are drawn gets no click: the press goes to the widget\'s own frame, which passes', async () => {
  victimClicks = 0;
  expect(await tokenAfter(true, 40_000, '/flicker-transform')).toBeGreaterThan(0);
  expect(await tokenAfter(true, 40_000, '/flicker-pe')).toBeGreaterThan(0);
  expect(victimClicks).toBe(0);
}, 100_000);

test.skipIf(!run)('the page sends the widget\'s own frame to another site at the first move: that site gets no press and no click', async () => {
  victimClicks = 0; victimPresses = 0;
  expect(await tokenAfter(true, 25_000, '/nav-early')).toBe(0);
  expect(await tokenAfter(true, 25_000, '/nav-early-src')).toBe(0);
  expect([victimPresses, victimClicks]).toEqual([0, 0]);
}, 70_000);

test.skipIf(!run)('while a handoff holds the browser nothing clicks; a hold that runs out lets go by itself', async () => {
  expect(await tokenAfter(true, 20_000, '/', undefined, undefined, String(Date.now() + 3_600_000))).toBe(0);
  expect(await tokenAfter(true, 45_000, '/', undefined, undefined, String(Date.now() + 12_000))).toBeGreaterThan(0);
}, 90_000);

test.skipIf(!run)('the approach the page sees moves in whole pixels, every move trusted', async () => {
  let m: [number, number, boolean][] = [];
  const tok = await tokenAfter(true, 30_000, '/moves', async (send, s) => {
    await Bun.sleep(20_000);
    m = JSON.parse((await send('Runtime.evaluate', { expression: 'JSON.stringify(window.__m)', returnByValue: true }, s))?.result?.value ?? '[]');
  });
  expect(tok).toBeGreaterThan(0);
  expect(m.length).toBeGreaterThanOrEqual(5);
  expect(m.filter(([x, y, t]) => !Number.isInteger(x) || !Number.isInteger(y) || !t)).toEqual([]);
}, 60_000);

test.skipIf(!run)('with nobody typing, the focus stays in the widget after its click, as a person\'s click leaves it', async () => {
  let active = '';
  const tok = await tokenAfter(true, 30_000, '/focused', async (send, s) => {
    await Bun.sleep(20_000);
    active = (await send('Runtime.evaluate', { expression: 'document.activeElement && document.activeElement.id', returnByValue: true }, s))?.result?.value ?? '';
  });
  expect(tok).toBeGreaterThan(0);
  expect(active).not.toBe('t');
}, 60_000);

test.skipIf(!run)('a client typing into a field in a same-site frame keeps every key: the click waits until it stops', async () => {
  const typed = 'pack my box with five dozen liquor jugs 0123456789';
  let value = '', tokenWhileTyping = -1;
  const tok = await tokenAfter(true, 45_000, '/typing-frame', async (send, s) => {
    // The widget's frame calls focus() as it comes up, which takes the focus out of a same-site frame's field focused
    // before it, solver or not (captcha-solver-input.e2e.test.ts): the client starts once the frame is there.
    for (let i = 0; i < 100; i++) {
      const { targetInfos } = await send('Target.getTargets');
      if ((targetInfos ?? []).some((t: { type: string; url: string }) => t.type === 'iframe' && /^https:\/\/challenges\.cloudflare\.com\/cdn-cgi\/challenge-platform\//.test(t.url))) break;
      await Bun.sleep(100);
    }
    await Bun.sleep(500);
    for (let i = 0; i < 50; i++) {
      const ok = (await send('Runtime.evaluate', { expression: `(() => { const d = document.getElementById('f') && document.getElementById('f').contentDocument; const t = d && d.getElementById('t'); if (!t) return false; t.focus(); return d.activeElement === t; })()`, returnByValue: true }, s))?.result?.value;
      if (ok) break;
      await Bun.sleep(100);
    }
    for (const ch of typed) { await send('Input.insertText', { text: ch }, s); await Bun.sleep(120); }
    // No click yet: the solver's tries during the typing were called off.
    tokenWhileTyping = (await send('Runtime.evaluate', { expression: `(document.querySelector('input[name="cf-turnstile-response"]') || {}).value?.length ?? 0`, returnByValue: true }, s))?.result?.value ?? -1;
    await Bun.sleep(12_000);
    value = (await send('Runtime.evaluate', { expression: 'document.getElementById("f").contentDocument.getElementById("t").value', returnByValue: true }, s))?.result?.value ?? '';
  });
  expect(value).toBe(typed);
  expect(tokenWhileTyping).toBe(0);
  expect(tok).toBeGreaterThan(0);
}, 90_000);

test.skipIf(!run)('a client typing into the page keeps every key: the click waits until it stops, and the focus goes back to the field', async () => {
  const typed = 'the quick brown fox jumps over the lazy dog 0123456789 abcdefghij';
  let value = '';
  const tok = await tokenAfter(true, 45_000, '/typing', async (send, s) => {
    for (let i = 0; i < 50; i++) { const { root } = await send('DOM.getDocument', { depth: 0 }, s); const q = await send('DOM.querySelector', { nodeId: root?.nodeId, selector: '#t' }, s); if (q?.nodeId) { await send('DOM.focus', { nodeId: q.nodeId }, s); break; } await Bun.sleep(100); }
    // One key every 120 ms for about 8 s: the solver's own wait (3 s) ends while this types.
    for (const ch of typed) { await send('Input.insertText', { text: ch }, s); await Bun.sleep(120); }
    await Bun.sleep(12_000);
    value = (await send('Runtime.evaluate', { expression: 'document.getElementById("t").value', returnByValue: true }, s))?.result?.value ?? '';
  });
  expect(value).toBe(typed);
  expect(tok).toBeGreaterThan(0);
}, 90_000);

test.skipIf(!run)('a widget made click-through over another site\'s frame gets no press: the hit test passes through pointer-events: none as a click does', async () => {
  victimClicks = 0;
  expect(await tokenAfter(true, 25_000, '/click-through')).toBe(0);
  expect(victimClicks).toBe(0);
}, 60_000);

test.skipIf(!run)('another site\'s frame in sub-pixel stripes over the widget gets no press and no click: nothing is pressed, or the press goes to the widget\'s own frame', async () => {
  victimClicks = 0; victimPresses = 0;
  await tokenAfter(true, 30_000, '/stripes');
  expect([victimPresses, victimClicks]).toEqual([0, 0]);
}, 70_000);

test.skipIf(!run)('on a scrolled page, another site\'s frame under the press point gets no click (the hit test is in document coordinates)', async () => {
  victimClicks = 0;
  expect(await tokenAfter(true, 25_000, '/scrolled')).toBe(0);
  expect(victimClicks).toBe(0);
}, 60_000);

test.skipIf(!run)('a widget below the fold is scrolled into view and solved', async () => {
  expect(await tokenAfter(true, 40_000, '/below')).toBeGreaterThan(0);
}, 70_000);

test.skipIf(!run)('keys the page makes up itself do not hold the click off', async () => {
  expect(await tokenAfter(true, 40_000, '/synthetic-keys')).toBeGreaterThan(0);
}, 70_000);

test.skipIf(!run)('a client opening a second tab: the widget there is solved (the first tab, now in the background, holds nothing)', async () => {
  expect(await tokenAfter(true, 40_000, '/', undefined, { path: '/' })).toBeGreaterThan(0);
}, 80_000);

test.skipIf(!run)('a page that loops from the first mouse move cannot hold the mouse: the widget in another window is solved', async () => {
  expect(await tokenAfter(true, 60_000, '/', undefined, { path: '/busy', newWindow: true })).toBeGreaterThan(0);
}, 100_000);
