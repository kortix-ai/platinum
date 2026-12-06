// What the CAPTCHA solver's input looks like to a page, on a real Chromium, with no Cloudflare: the
// press it sends on the widget frame's own session against one the page's session routes there,
// an X11 mouse button's pressure against the solver's, and its isolated-world watch (keys and
// presses in every same-site frame, the focus in another site's frame) in real frames.
// Needs Chromium (PT_TEST_CHROME, or playwright's in its cache); the X11 test also Xvfb and xdotool.

import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROMIUM_FLAGS, FINGERPRINT_FLAGS } from '../image';
import { fingerprintEnv, fingerprintFor } from '../fingerprint';

const { WATCH_KEYS, KEYED, UNWATCH_KEYS, FOCUS_ELSEWHERE, PRESS_FORCE } = require('./captcha-solver.cjs');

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
const x11 = !!chrome && process.platform === 'linux' && Bun.spawnSync(['sh', '-c', 'command -v Xvfb && command -v xdotool']).exitCode === 0;
const procs: { kill: (s?: number) => void }[] = [];
const dirs: string[] = [];

// What a frame's listeners record of each pointer event (all but the time).
const RECORD = `window.__e = []; for (const t of ['pointermove', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) addEventListener(t, (e) => window.__e.push({ t,
  isTrusted: e.isTrusted, clientX: e.clientX, clientY: e.clientY, screenX: e.screenX, screenY: e.screenY, movementX: e.movementX, movementY: e.movementY,
  pointerType: e.pointerType, pointerId: e.pointerId, isPrimary: e.isPrimary, pressure: e.pressure, width: e.width, height: e.height, tiltX: e.tiltX, twist: e.twist,
  tangentialPressure: e.tangentialPressure, buttons: e.buttons, button: e.button, detail: e.detail, active: navigator.userActivation.isActive }), true);`;
const html = (b: string) => new Response(b, { headers: { 'content-type': 'text/html' } });
const site = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch: (req) => {
    const u = new URL(req.url);
    // Served as http://localhost:<port>: another site than 127.0.0.1, so an out-of-process frame.
    if (u.pathname === '/inner') return html(`<body style="margin:0"><button style="width:300px;height:60px">x</button><script>${RECORD}</script></body>`);
    if (u.pathname === '/fields') return html(`<body style="margin:40px"><iframe src="http://localhost:${u.port}/inner" style="width:320px;height:80px;border:0;margin-left:13px;margin-top:7px"></iframe></body>`);
    if (u.pathname === '/same') return html('<body><input id="c"></body>');
    // A cross-site frame that calls focus() as it loads (as Turnstile's widget frame does), or does not, added 250 ms after
    // the page loads, beside a same-site frame with a field.
    if (u.pathname === '/x-focus') return html('<body><input id="x"><script>setTimeout(() => document.getElementById("x").focus(), 0)</script></body>');
    if (u.pathname === '/x-plain') return html('<body><input id="x"></body>');
    if (u.pathname === '/xfocus-host' || u.pathname === '/xplain-host') return html(`<body style="margin:20px"><iframe id="same" src="/same" style="width:300px;height:60px;border:0"></iframe><div id="w"></div>
      <script>setTimeout(() => { const x = document.createElement('iframe'); x.src = 'http://localhost:${u.port}/${u.pathname === '/xfocus-host' ? 'x-focus' : 'x-plain'}'; document.getElementById('w').append(x); }, 250);</script></body>`);
    if (u.pathname === '/other') return html('<body><input id="x" style="width:200px;height:30px"></body>');
    if (u.pathname === '/watch') return html(`<body style="margin:20px"><input id="m" style="width:200px;height:30px"><br>
      <iframe id="same" src="/same" style="width:300px;height:60px;border:0"></iframe><br>
      <iframe id="other" src="http://localhost:${u.port}/other" style="width:300px;height:60px;border:0"></iframe></body>`);
    return html('<body></body>');
  },
});
afterAll(() => { site.stop(true); for (const p of procs) p.kill(9); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

type Send = (method: string, params?: object, sessionId?: string) => Promise<any>;
async function cdp(url: string): Promise<{ send: Send; events: any[]; close: () => void }> {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
  let id = 0; const pend = new Map<number, (r: any) => void>(); const events: any[] = [];
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x.result ?? x); else events.push(x); };
  const send: Send = (method, params = {}, sessionId) => new Promise((r) => { const i = ++id; pend.set(i, r); w.send(JSON.stringify({ id: i, method, params, sessionId })); });
  return { send, events, close: () => w.close() };
}

/** A headless Chromium with the browser's own switches, and a CDP connection to it. */
async function headless() {
  // Below Linux's ephemeral range (32768-60999), as the other browser tests (#3934): an outgoing connection from a
  // test running beside this one takes its local port from that range, and held a port picked there (EADDRINUSE).
  const port = 31200 + Math.floor(Math.random() * 700);
  const profile = mkdtempSync(join(tmpdir(), 'pt-solver-input-')); dirs.push(profile);
  const version = /(\d+\.\d+\.\d+\.\d+)/.exec(Bun.spawnSync([chrome!, '--version']).stdout.toString())![1];
  const env = { ...process.env, ...fingerprintEnv(fingerprintFor('solver-input-e2e', { country: 'US' }, version)) } as Record<string, string>;
  const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
  const p = Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS}`], { env, stdout: 'ignore', stderr: 'ignore' });
  procs.push(p);
  let ver: any;
  for (let i = 0; i < 100 && !ver; i++) { try { ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); } catch { await Bun.sleep(100); } }
  return { c: await cdp(ver.webSocketDebuggerUrl), stop: () => p.kill(9) };
}

/** Opens `path` in a new tab with its frames attached; the tab's session and each attached frame's session by URL path. */
async function open(c: { send: Send; events: any[] }, path: string) {
  const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId: s } = await c.send('Target.attachToTarget', { targetId, flatten: true });
  await c.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, s);
  await c.send('Page.navigate', { url: `http://127.0.0.1:${site.port}${path}` }, s);
  for (let i = 0; i < 50; i++) {
    const r = await c.send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }, s);
    if (r?.result?.value === 'complete') break;
    await Bun.sleep(100);
  }
  await Bun.sleep(500);
  // A frame attaches before its first navigation commits: its URL is read now, not from the attach.
  const frames = async (p: string) => {
    for (const e of c.events.filter((x) => x.method === 'Target.attachedToTarget' && x.sessionId === s && x.params.targetInfo.type === 'iframe').reverse()) {
      const url = (await c.send('Target.getTargetInfo', { targetId: e.params.targetInfo.targetId }))?.targetInfo?.url ?? '';
      if (url && new URL(url).pathname === p) return e.params;
    }
    return undefined;
  };
  return { targetId, s, frames };
}

test.skipIf(!chrome)('a press sent on the frame\'s own session gives the frame the very fields of one the page\'s session routes there', async () => {
  const { c, stop } = await headless();
  try {
    const seen: Record<string, any[]> = {};
    for (const via of ['page', 'frame'] as const) {
      const { targetId, s, frames } = await open(c, '/fields');
      const fr = await frames('/inner');
      expect(fr).toBeTruthy();
      const owner = await c.send('DOM.getFrameOwner', { frameId: fr.targetInfo.targetId }, s);
      const { model } = await c.send('DOM.getBoxModel', { backendNodeId: owner.backendNodeId }, s);
      const fb = { x: model.content[0], y: model.content[1] };
      const at = { x: Math.round(fb.x + 100), y: Math.round(fb.y + 30) };
      // The same approach in the page, then the press: from the page at the page point, or on the frame at the point in it.
      for (let i = 0; i < 6; i++) await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x - 30 + i * 6, y: at.y, button: 'none', buttons: 0 }, s);
      const [session, p] = via === 'page' ? [s, at] : [fr.sessionId, { x: at.x - fb.x, y: at.y - fb.y }];
      await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', buttons: 1, clickCount: 1, force: PRESS_FORCE }, session);
      await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', buttons: 0, clickCount: 1 }, session);
      await Bun.sleep(300);
      const r = await c.send('Runtime.evaluate', { expression: 'JSON.stringify(window.__e)', returnByValue: true }, fr.sessionId);
      const e: any[] = JSON.parse(r.result.value);
      seen[via] = [...e.filter((x) => x.t !== 'pointermove'), e.filter((x) => x.t === 'pointermove').at(-1)];
      await c.send('Target.closeTarget', { targetId });
    }
    expect(seen.frame.map((e) => e.t)).toEqual(['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'pointermove']);
    expect(seen.frame).toEqual(seen.page);
    const down = seen.frame.find((e) => e.t === 'pointerdown');
    expect(down).toMatchObject({ isTrusted: true, pressure: PRESS_FORCE, buttons: 1, pointerType: 'mouse', active: true });
    expect(seen.frame.find((e) => e.t === 'pointerup')).toMatchObject({ isTrusted: true, pressure: 0, buttons: 0 });
  } finally { c.close(); stop(); }
}, 60_000);

test.skipIf(!chrome)('a cross-site frame calling focus() as it loads takes the focus out of a same-site frame\'s field a client is typing into (no solver, no proxy): the keys after it are lost', async () => {
  // Why a client typing into a same-site frame lost its keys while Turnstile's widget came up: the widget's frame calls
  // focus() as it loads, and Chromium moves the focus out of the same-site frame, whatever the solver does. A cross-site
  // frame that calls no focus() takes nothing.
  const TYPED = 'the quick brown fox jumps over a lazy do';
  const typeWhileFrameLoads = async (path: string) => {
    const { c, stop } = await headless();
    try {
      const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
      const { sessionId: s } = await c.send('Target.attachToTarget', { targetId, flatten: true });
      await c.send('Page.navigate', { url: `http://127.0.0.1:${site.port}${path}` }, s);
      const main = async (expression: string) => (await c.send('Runtime.evaluate', { expression, returnByValue: true }, s))?.result?.value;
      // The field is focused as soon as it exists, and typed into while the other frame comes up.
      for (let i = 0; i < 100; i++) {
        if (await main(`(() => { const d = document.getElementById('same') && document.getElementById('same').contentDocument; const t = d && d.getElementById('c'); if (!t) return false; t.focus(); return d.activeElement === t; })()`)) break;
        await Bun.sleep(20);
      }
      // About 2.4 s of keys: the other frame comes up while they go.
      for (const ch of TYPED) { await c.send('Input.insertText', { text: ch }, s); await Bun.sleep(60); }
      await Bun.sleep(200);
      return await main(`document.getElementById('same').contentDocument.getElementById('c').value`);
    } finally { c.close(); stop(); }
  };
  // Racy in Chromium itself (most runs lose keys, about one in six keeps them all): a loss within six fresh browsers.
  let lost = 0;
  for (let i = 0; i < 6 && !lost; i++) if ((await typeWhileFrameLoads('/xfocus-host')) !== TYPED) lost++;
  expect(lost).toBe(1);
  for (let i = 0; i < 3; i++) expect(await typeWhileFrameLoads('/xplain-host')).toBe(TYPED);
}, 150_000);

test.skipIf(!x11)('an X11 mouse button presses with pressure 0.5, as the solver\'s press does', async () => {
  const disp = `:${90 + Math.floor(Math.random() * 9)}`;
  const x = Bun.spawn(['Xvfb', disp, '-screen', '0', '1280x800x24', '-nolisten', 'tcp'], { stdout: 'ignore', stderr: 'ignore' }); procs.push(x);
  await Bun.sleep(800);
  const port = 32000 + Math.floor(Math.random() * 700);
  const profile = mkdtempSync(join(tmpdir(), 'pt-solver-x11-')); dirs.push(profile);
  const ch = Bun.spawn([chrome!, '--no-first-run', '--no-default-browser-check', '--no-sandbox', '--ozone-platform=x11', '--kiosk', `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`, 'about:blank'], { env: { ...process.env, DISPLAY: disp }, stdout: 'ignore', stderr: 'ignore' });
  procs.push(ch);
  try {
    let ver: any;
    for (let i = 0; i < 100 && !ver; i++) { try { ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); } catch { await Bun.sleep(100); } }
    const c = await cdp(ver.webSocketDebuggerUrl);
    const page = (await c.send('Target.getTargets')).targetInfos.find((t: any) => t.type === 'page');
    const { sessionId: s } = await c.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
    await c.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, s);
    await c.send('Page.navigate', { url: `http://127.0.0.1:${site.port}/fields` }, s);
    await Bun.sleep(2500);
    const fr = c.events.filter((e) => e.method === 'Target.attachedToTarget' && e.sessionId === s && e.params.targetInfo.type === 'iframe').pop().params;
    const owner = await c.send('DOM.getFrameOwner', { frameId: fr.targetInfo.targetId }, s);
    const { model } = await c.send('DOM.getBoxModel', { backendNodeId: owner.backendNodeId }, s);
    const fx = Math.round(model.content[0]), fy = Math.round(model.content[1]);
    const win = JSON.parse((await c.send('Runtime.evaluate', { expression: 'JSON.stringify([screenX, screenY, outerWidth - innerWidth, outerHeight - innerHeight])', returnByValue: true }, s)).result.value);
    const xdo = (...a: string[]) => Bun.spawnSync(['xdotool', ...a], { env: { ...process.env, DISPLAY: disp } });
    xdo('mousemove', String(win[0] + win[2] + fx + 100), String(win[1] + win[3] + fy + 30));
    await Bun.sleep(200);
    xdo('click', '1');
    await Bun.sleep(400);
    // The solver's press, on the frame's session, at the point in the frame.
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: fx + 110, y: fy + 30, button: 'none', buttons: 0 }, s);
    await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 110, y: 30, button: 'left', buttons: 1, clickCount: 1, force: PRESS_FORCE }, fr.sessionId);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 110, y: 30, button: 'left', buttons: 0, clickCount: 1 }, fr.sessionId);
    await Bun.sleep(300);
    const e: any[] = JSON.parse((await c.send('Runtime.evaluate', { expression: 'JSON.stringify(window.__e)', returnByValue: true }, fr.sessionId)).result.value);
    const downs = e.filter((x) => x.t === 'pointerdown'), ups = e.filter((x) => x.t === 'pointerup');
    expect(downs).toHaveLength(2);
    const [real, ours] = downs;
    expect(real.pressure).toBe(0.5);
    expect(ours.pressure).toBe(real.pressure);
    for (const k of ['isTrusted', 'pointerType', 'isPrimary', 'width', 'height', 'tiltX', 'twist', 'tangentialPressure', 'buttons', 'button', 'detail']) expect([k, ours[k]]).toEqual([k, real[k]]);
    expect(ups.map((u) => u.pressure)).toEqual([0, 0]);
    c.close();
  } finally { ch.kill(9); x.kill(9); }
}, 60_000);

test.skipIf(!chrome)('the solver\'s watch, in a real page: trusted keys in a same-site frame and trusted presses count, made-up ones do not, the page never sees it, and the focus in another site\'s frame is told apart', async () => {
  const { c, stop } = await headless();
  try {
    const { s, frames } = await open(c, '/watch');
    const tree = await c.send('Page.getFrameTree', {}, s);
    const world = (await c.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'pt-captcha' }, s)).executionContextId;
    const iso = async (expression: string) => (await c.send('Runtime.evaluate', { expression, contextId: world, returnByValue: true }, s))?.result?.value;
    const main = async (expression: string) => (await c.send('Runtime.evaluate', { expression, returnByValue: true }, s))?.result?.value;
    const box = async (sel: string) => JSON.parse(await main(`JSON.stringify((() => { const r = document.querySelector('${sel}').getBoundingClientRect(); return [r.x + 10, r.y + 10]; })())`));
    const click = async ([x, y]: number[]) => {
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 }, s);
    };

    // A key typed into the same-site frame's field.
    await main(`document.getElementById('same').contentDocument.getElementById('c').focus()`);
    await iso(WATCH_KEYS);
    expect(await iso(KEYED)).toBe(false);
    await c.send('Input.insertText', { text: 'a' }, s);
    await Bun.sleep(100);
    expect(await iso(KEYED)).toBe(true);
    expect(await main(`document.getElementById('same').contentDocument.getElementById('c').value`)).toBe('a');
    // The page's own world sees none of it.
    expect(await main('typeof window.__ptOn + typeof window.__ptKey')).toBe('undefinedundefined');
    await iso(UNWATCH_KEYS);
    expect(await iso('typeof window.__ptOn')).toBe('undefined');

    // Keys and presses the page makes up itself, in both frames: nothing.
    await iso(WATCH_KEYS);
    await main(`for (const d of [document, document.getElementById('same').contentDocument]) for (const t of ['keydown', 'input', 'pointerdown', 'mousedown'])
      d.body.dispatchEvent(new (t === 'keydown' ? KeyboardEvent : t === 'input' ? InputEvent : t === 'pointerdown' ? PointerEvent : MouseEvent)(t, { bubbles: true }))`);
    expect(await iso(KEYED)).toBe(false);
    // A trusted press in the page: someone else's hand.
    await click(await box('#m'));
    await Bun.sleep(100);
    expect(await iso(KEYED)).toBe(true);
    await iso(UNWATCH_KEYS);
    // Unwatched: a key reaches no listener.
    await c.send('Input.insertText', { text: 'b' }, s);
    expect(await iso('typeof window.__ptKey')).toBe('undefined');

    // The focus in a same-site frame that loaded again during the watch, or in a new one: keys there could not be seen,
    // so it reads as keys and the try is called off; a fresh watch covers it. A new frame without the focus does not.
    await iso(WATCH_KEYS);
    await main(`(() => { const f = document.createElement('iframe'); f.id = 'late'; f.src = '/same'; document.body.append(f); })()`);
    for (let i = 0; i < 50 && !(await main(`!!(document.getElementById('late').contentDocument && document.getElementById('late').contentDocument.getElementById('c'))`)); i++) await Bun.sleep(50);
    expect(await iso(KEYED)).toBe(false);
    await main(`document.getElementById('late').contentDocument.getElementById('c').focus()`);
    expect(await iso(KEYED)).toBe(true);
    await iso(UNWATCH_KEYS);
    await iso(WATCH_KEYS);
    expect(await iso(KEYED)).toBe(false);
    await main(`document.getElementById('same').src = '/same?again'`);
    for (let i = 0; i < 50 && (await main(`String(document.getElementById('same').contentDocument.location.search)`)) !== '?again'; i++) await Bun.sleep(50);
    await main(`document.getElementById('same').contentDocument.getElementById('c').focus()`);
    expect(await iso(KEYED)).toBe(true);
    await iso(UNWATCH_KEYS);

    // The focus: in the page's field, in the same-site frame, then in another site's frame.
    expect(await iso(FOCUS_ELSEWHERE)).toBe(false);
    await main(`document.getElementById('same').contentDocument.getElementById('c').focus()`);
    expect(await iso(FOCUS_ELSEWHERE)).toBe(false);
    expect(await frames('/other')).toBeTruthy();
    await click(await box('#other'));
    await Bun.sleep(200);
    expect(await main(`document.activeElement.id`)).toBe('other');
    expect(await iso(FOCUS_ELSEWHERE)).toBe(true);
    await click(await box('#m'));
    await Bun.sleep(100);
    expect(await iso(FOCUS_ELSEWHERE)).toBe(false);
  } finally { c.close(); stop(); }
}, 60_000);
