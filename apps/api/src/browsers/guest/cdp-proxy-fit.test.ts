// A person's window, the guest's promises that a real Chromium cannot be made to break on cue (the security
// review of #4290): the CDP proxy as the guest runs it (node, its own process) against a scripted Chromium that
// keeps a window per page and can refuse Browser.setWindowBounds; the control plane's fitWindowCmd run in sh as
// written, its guest paths pointed at a temporary directory.
//   - a restore that could not put a window back says so (exit 7), keeps it, and the proxy tries again by itself;
//   - the windows owed live in the guest's runtime directory: a proxy started again still puts them back;
//   - a handoff's end is counted from when the control plane asked (the request file's mtime), not when the proxy
//     got to it;
//   - a restore of a handoff the proxy has no record of puts page windows back to the fingerprint's window.
// The happy path, for real: cdp-proxy-fit.e2e.test.ts.

import { afterAll, afterEach, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server, ServerWebSocket } from 'bun';
import { fingerprintEnv, fingerprintFor, HEADLESS_FRAME_HEIGHT } from '../fingerprint';
import { fitWindowCmd, LAUNCH_DIR } from '../image';

type Bounds = { left: number; top: number; width: number; height: number };
const windows = new Map<string, { windowId: number; bounds: Bounds; state?: string }>();
const sessions = new Map<string, string>();   // CDP session -> target
const sized: Array<{ windowId: number; bounds: Bounds }> = [];
/** Browser.setWindowBounds calls that change only a window's state ({windowState}), by window. */
const states: Array<{ windowId: number; windowState: string }> = [];
let refuseBounds = false;
/** Windows Chromium will not size (or change the state of) at all. */
const refuseWindows = new Set<number>();
let browserWs: ServerWebSocket<undefined> | null = null;
const fake: Server<undefined> = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(req, server): Response | undefined {
    if (new URL(req.url).pathname === '/json/version') {
      return Response.json({ Browser: 'Chrome/155.0.8059.84', webSocketDebuggerUrl: `ws://127.0.0.1:${fake.port}/devtools/browser/fake-id` });
    }
    if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('', { status: 404 });
    return server.upgrade(req) ? undefined : new Response('', { status: 400 });
  },
  websocket: {
    message(ws: ServerWebSocket<undefined>, data) {
      const m = JSON.parse(String(data));
      const err = (message: string): void => { ws.send(JSON.stringify({ id: m.id, error: { code: -32000, message }, ...(m.sessionId ? { sessionId: m.sessionId } : {}) })); };
      if (m.method === 'Target.setAutoAttach' && !m.sessionId) browserWs = ws;
      let result: unknown = {};
      if (m.method === 'Browser.getVersion') result = { protocolVersion: '1.3', product: 'Chrome/155.0.8059.84' };
      if (m.method === 'Target.getTargets') result = { targetInfos: [...windows.keys()].map((targetId) => ({ targetId, type: 'page', url: 'about:blank' })) };
      if (m.method === 'Browser.getWindowForTarget') {
        const w = windows.get(m.params.targetId);
        if (!w) return err('no window');
        result = { windowId: w.windowId, bounds: { ...w.bounds, windowState: w.state ?? 'normal' } };
      }
      if (m.method === 'Browser.getWindowBounds') {
        const w = [...windows.values()].find((x) => x.windowId === m.params.windowId);
        if (!w) return err('Browser window not found');
        result = { bounds: { ...w.bounds, windowState: w.state ?? 'normal' } };
      }
      if (m.method === 'Browser.setWindowBounds') {
        // As Chromium's BrowserHandler: a state alone, or bounds of a window in its normal state.
        if (refuseBounds || refuseWindows.has(m.params.windowId)) return err('Browser window not found');
        const w = [...windows.values()].find((x) => x.windowId === m.params.windowId);
        const { windowState, ...b } = m.params.bounds;
        if (windowState && windowState !== 'normal' && Object.keys(b).length) return err('The \'minimized\', \'maximized\' and \'fullscreen\' states cannot be combined with \'left\', \'top\', \'width\' or \'height\'');
        if (windowState) { states.push({ windowId: m.params.windowId, windowState }); if (w) w.state = windowState; }
        if (Object.keys(b).length) {
          if (w && (w.state ?? 'normal') !== 'normal') return err('To resize minimized/maximized/fullscreen window, restore it to normal state first.');
          sized.push({ windowId: m.params.windowId, bounds: { ...b } as Bounds });
          if (w) w.bounds = { ...w.bounds, ...b };
        }
      }
      if (m.method === 'Emulation.getScreenInfos') result = { screenInfos: [{ id: 1, availLeft: 0, availTop: fp.workArea.top, availWidth: fp.screen.width, availHeight: fp.screen.height - fp.workArea.top - fp.workArea.bottom }] };
      if (m.method === 'Page.createIsolatedWorld') result = { executionContextId: 7 };
      if (m.method === 'Runtime.evaluate' && m.sessionId && sessions.has(m.sessionId)) {
        const w = windows.get(sessions.get(m.sessionId)!)!;
        result = { result: { type: 'object', value: [w.bounds.width, w.bounds.height - HEADLESS_FRAME_HEIGHT] } };
      }
      ws.send(JSON.stringify({ id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }));
    },
  },
});

const procs: { kill: (s?: number) => void; pid: number }[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const p of procs.splice(0)) p.kill(9);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  windows.clear(); sessions.clear(); sized.length = 0; states.length = 0; refuseBounds = false; refuseWindows.clear(); browserWs = null;
});
afterAll(() => { fake.stop(true); });

const fp = fingerprintFor('brw_fit_unit', { platform: 'windows' });
let nextPort = 29000 + Math.floor(Math.random() * 2000);
const ORIGINAL: Bounds = { left: 0, top: fp.workArea.top, ...fp.window };

function guestDir() {
  const root = mkdtempSync(join(tmpdir(), 'pt-fit-unit-'));
  dirs.push(root);
  const L = join(root, 'launch'), state = join(root, 'fit-state');
  mkdirSync(L); mkdirSync(state);
  writeFileSync(join(root, 'app.log'), '');
  return { root, L, state, log: join(root, 'app.log') };
}
function startProxy(g: ReturnType<typeof guestDir>, extra: Record<string, string> = {}) {
  const port = nextPort++;
  const p = Bun.spawn(['sh', '-c', `exec node ${join(import.meta.dir, 'cdp-proxy.cjs')} >>${g.log} 2>&1`], {
    env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(fake.port), PT_PROXY_HOST: '127.0.0.1', ...fingerprintEnv(fp),
      PT_BROWSER_FP_FILE: join(g.L, 'fp'), PT_CDP_FILTER_FILE: '/nonexistent', PT_FIT_STATE_DIR: g.state, ...extra },
  });
  procs.push(p);
  return p;
}
const logOf = (g: ReturnType<typeof guestDir>) => readFileSync(g.log, 'utf8');
async function until(what: () => boolean, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end;) { if (what()) return true; await Bun.sleep(20); }
  return what();
}
/** A page in a window of the fingerprint's size, prepared by the proxy's injector (its own session on it). */
async function page(g: ReturnType<typeof guestDir>, targetId: string, windowId: number) {
  windows.set(targetId, { windowId, bounds: { ...ORIGINAL } });
  const sid = `s-${targetId}`;
  sessions.set(sid, targetId);
  browserWs!.send(JSON.stringify({ method: 'Target.attachedToTarget', sessionId: undefined,
    params: { sessionId: sid, targetInfo: { targetId, type: 'page', url: 'about:blank', attached: true }, waitingForDebugger: false } }));
  await Bun.sleep(300);
}
/** fitWindowCmd as the guest runs it, its paths pointed at `g`; `age` makes the request file that much older. */
async function ask(g: ReturnType<typeof guestDir>, pid: number, request: object, nonce: string) {
  const [, , script, ...args] = fitWindowCmd(nonce, JSON.stringify(request), 3000);
  const local = script.replace(/p=\$\(pgrep [^\n]*?\| head -n 1\)/, `p=${pid}`)
    .replaceAll(LAUNCH_DIR, g.L).replaceAll('/run/pt-browser/cdp-proxy.js', join(import.meta.dir, 'cdp-proxy.cjs')).replaceAll('/var/log/pt-app.log', g.log);
  const p = Bun.spawn(['sh', '-c', local, ...args], { stdout: 'pipe', stderr: 'pipe' });
  const code = await p.exited;
  return { code, out: (await new Response(p.stdout).text()).trim() };
}
const H = { handoff: 'hnd_fit_unit', ms: 120_000, target: 'page-1', min: [800, 600], max: [1920, 1080] };

test('a restore Chromium refuses says so (exit 7), keeps the window, and the proxy puts it back by itself', async () => {
  const g = guestDir();
  const proxy = startProxy(g);
  expect(await until(() => /injector attached/.test(logOf(g)))).toBe(true);
  await page(g, 'page-1', 1);
  expect((await ask(g, proxy.pid, { op: 'fit', ...H, width: 1000, height: 600 }, 'b0000001')).code).toBe(0);
  expect(windows.get('page-1')!.bounds.width).toBe(1000);

  refuseBounds = true;
  const r = await ask(g, proxy.pid, { op: 'restore', handoff: H.handoff }, 'b0000002');
  expect(r.code).toBe(7);
  expect(r.out).toContain('not put back');
  expect(windows.get('page-1')!.bounds.width).toBe(1000);
  // Chromium takes bounds again: the proxy's own retry puts it back, and a restore asked then says so.
  refuseBounds = false;
  expect(await until(() => windows.get('page-1')!.bounds.width === ORIGINAL.width, 4000)).toBe(true);
  expect(windows.get('page-1')!.bounds).toEqual(ORIGINAL);
  // Logged once Chromium's answer is back, a moment after the window moved.
  expect(await until(() => logOf(g).includes('on a retry'), 3000)).toBe(true);
  const again = await ask(g, proxy.pid, { op: 'restore', handoff: H.handoff }, 'b0000003');
  expect(again.code).toBe(0);
}, 20_000);

test('a proxy started again still owes the windows it fitted: a restore after it puts them back', async () => {
  const g = guestDir();
  let proxy = startProxy(g);
  expect(await until(() => /injector attached/.test(logOf(g)))).toBe(true);
  await page(g, 'page-1', 1);
  expect((await ask(g, proxy.pid, { op: 'fit', ...H, width: 1100, height: 620 }, 'c0000001')).code).toBe(0);
  expect(existsSync(join(g.state, 'state.json'))).toBe(true);
  // The watch's restart (a stall, RESTART_CDP_PROXY_CMD): a new process, the same runtime directory and Chromium.
  proxy.kill(9); await proxy.exited;
  browserWs = null;
  proxy = startProxy(g);
  expect(await until(() => /fit: 1 handoff\(s\) read back/.test(logOf(g)) && /injector attached[\s\S]*injector attached/.test(logOf(g)))).toBe(true);
  sized.length = 0;
  const r = await ask(g, proxy.pid, { op: 'restore', handoff: H.handoff }, 'c0000002');
  expect(r.code).toBe(0);
  expect(r.out).toContain('restored 1 window');
  expect(sized).toEqual([{ windowId: 1, bounds: ORIGINAL }]);
  expect(windows.get('page-1')!.bounds).toEqual(ORIGINAL);
}, 25_000);

test('a handoff\'s end is counted from when the control plane asked (the request file\'s mtime), not when the proxy read it', async () => {
  const g = guestDir();
  const proxy = startProxy(g);
  expect(await until(() => /injector attached/.test(logOf(g)))).toBe(true);
  await page(g, 'page-1', 1);
  // Asked 2.5 s ago with 4 s left: 1.5 s left now, under the 2 s the proxy keeps before an end. Refused.
  mkdirSync(join(g.L, 'fit'), { recursive: true });
  const file = join(g.L, 'fit', 'd0000001');
  writeFileSync(file, JSON.stringify({ op: 'fit', ...H, ms: 4000, width: 1000, height: 600 }) + '\n');
  const then = (Date.now() - 2500) / 1000;
  utimesSync(file, then, then);
  process.kill(proxy.pid, 'SIGUSR2');
  expect(await until(() => /fit d0000001 refused: handoff hnd_fit_unit ends in/.test(logOf(g)))).toBe(true);
  expect(windows.get('page-1')!.bounds).toEqual(ORIGINAL);
}, 15_000);

test('a restore of a handoff the proxy has no record of, with FIT_STATE intact, touches no window (popups, agent-sized ones)', async () => {
  const g = guestDir();
  const proxy = startProxy(g);
  expect(await until(() => /injector attached/.test(logOf(g)))).toBe(true);
  await page(g, 'page-1', 1);
  // The handoff was marked fitted but its fit was refused before any window moved; this window is the agent's own.
  windows.get('page-1')!.bounds = { left: 0, top: fp.workArea.top, width: 1000, height: 687 };
  const r = await ask(g, proxy.pid, { op: 'restore', handoff: 'hnd_never' }, 'e0000001');
  expect(r.code).toBe(0);
  expect(r.out).toContain('restored 0 window');
  expect(sized).toEqual([]);
  expect(windows.get('page-1')!.bounds.width).toBe(1000);
}, 15_000);

test('only a FIT_STATE that was lost (there but not a state) makes a restore with no record put page windows back to the fingerprint\'s window', async () => {
  const g = guestDir();
  writeFileSync(join(g.state, 'state.json'), '{"hnd_cut": {"closed": false, "windows": [[1, {"left"');
  const proxy = startProxy(g);
  expect(await until(() => /injector attached/.test(logOf(g)))).toBe(true);
  expect(logOf(g)).toContain('could not be read');
  await page(g, 'page-1', 1);
  windows.get('page-1')!.bounds = { left: 0, top: fp.workArea.top, width: 1000, height: 687 };
  const r = await ask(g, proxy.pid, { op: 'restore', handoff: 'hnd_lost' }, 'e0000002');
  expect(r.code).toBe(0);
  expect(r.out).toContain('restored 1 window');
  expect(windows.get('page-1')!.bounds).toEqual(ORIGINAL);
}, 15_000);

test('a fallback restore that fails is never counted done later: it exits 7, the proxy tries again by itself, and a restore asked again does the fallback', async () => {
  const g = guestDir();
  writeFileSync(join(g.state, 'state.json'), 'not json');
  const proxy = startProxy(g);
  expect(await until(() => /injector attached/.test(logOf(g)))).toBe(true);
  await page(g, 'page-1', 1);
  windows.get('page-1')!.bounds = { left: 0, top: fp.workArea.top, width: 1000, height: 687 };
  refuseBounds = true;
  const r = await ask(g, proxy.pid, { op: 'restore', handoff: 'hnd_lost' }, 'f0000001');
  expect(r.code).toBe(7);
  // The control plane's retry while Chromium still refuses: still not done (on the reviewed head: exit 0, nothing put back).
  const again = await ask(g, proxy.pid, { op: 'restore', handoff: 'hnd_lost' }, 'f0000002');
  expect(again.code).toBe(7);
  expect(windows.get('page-1')!.bounds.width).toBe(1000);
  // A fit of the ended handoff is refused meanwhile.
  expect((await ask(g, proxy.pid, { op: 'fit', ...H, handoff: 'hnd_lost', width: 900, height: 600 }, 'f0000003')).out).toContain('has ended');
  refuseBounds = false;
  expect(await until(() => windows.get('page-1')!.bounds.width === ORIGINAL.width, 4000)).toBe(true);
  expect(windows.get('page-1')!.bounds).toEqual(ORIGINAL);
  const done = await ask(g, proxy.pid, { op: 'restore', handoff: 'hnd_lost' }, 'f0000004');
  expect(done.code).toBe(0);
}, 25_000);

test('saved bounds read back are checked: a window whose bounds are not bounds is never sent to Chromium', async () => {
  const g = guestDir();
  const good = { left: 0, top: fp.workArea.top, width: 1300, height: 700 };
  writeFileSync(join(g.state, 'state.json'), JSON.stringify({ hnd_bad: { closed: false, deadline: Date.now() + 120_000,
    windows: [[1, { left: 0, top: 0, width: -5, height: 'x' }], [2, good], ['3', good], [4, { left: 0, top: 0, width: 1e9, height: 600 }]] } }));
  const proxy = startProxy(g);
  expect(await until(() => /injector attached/.test(logOf(g)))).toBe(true);
  await page(g, 'page-1', 1);
  await page(g, 'page-2', 2);
  sized.length = 0;
  const r = await ask(g, proxy.pid, { op: 'restore', handoff: 'hnd_bad' }, 'a0000001');
  expect(r.code).toBe(0);
  expect(sized).toEqual([{ windowId: 2, bounds: good }]);
}, 15_000);

test('a window the page made fullscreen after the fit goes back: its normal state first, then its bounds', async () => {
  const g = guestDir();
  const proxy = startProxy(g);
  expect(await until(() => /injector attached/.test(logOf(g)))).toBe(true);
  await page(g, 'page-1', 1);
  expect((await ask(g, proxy.pid, { op: 'fit', ...H, width: 1000, height: 600 }, 'f5000001')).code).toBe(0);
  // The page's video went fullscreen during the handoff: the window fills the screen, and Chromium sizes no
  // fullscreen window.
  const w = windows.get('page-1')!;
  w.state = 'fullscreen'; w.bounds = { left: 0, top: 0, ...fp.screen };
  const r = await ask(g, proxy.pid, { op: 'restore', handoff: H.handoff }, 'f5000002');
  expect(r.code).toBe(0);
  expect(r.out).toContain('restored 1 window');
  expect(w.state).toBe('normal');
  expect(w.bounds).toEqual(ORIGINAL);
  expect(states.at(-1)).toEqual({ windowId: 1, windowState: 'normal' });
}, 15_000);

test('a window Chromium never sizes is let go FIT_GIVE_UP_MS after its handoff ended: logged, never snapped back later, and the next handoff fits', async () => {
  const g = guestDir();
  const proxy = startProxy(g, { PT_FIT_GIVE_UP_MS: '1500' });
  expect(await until(() => /injector attached/.test(logOf(g)))).toBe(true);
  await page(g, 'page-1', 1);
  await page(g, 'page-2', 2);
  const OLD = { ...H, handoff: 'hnd_old' }, NEW = { ...H, handoff: 'hnd_new', target: 'page-2' };
  expect((await ask(g, proxy.pid, { op: 'fit', ...OLD, width: 1000, height: 600 }, 'c5000001')).code).toBe(0);
  const fitted = { ...windows.get('page-1')!.bounds };
  refuseWindows.add(1);
  expect((await ask(g, proxy.pid, { op: 'restore', handoff: 'hnd_old' }, 'c5000002')).code).toBe(7);
  // Within the cap the old handoff's window is still owed: the next handoff's fit waits on it (refused).
  expect((await ask(g, proxy.pid, { op: 'fit', ...NEW, width: 900, height: 600 }, 'c5000003')).code).toBe(7);
  // Past it: let go, with a log line.
  expect(await until(() => /fit: gave up putting back 1 window\(s\) of hnd_old/.test(logOf(g)), 5000)).toBe(true);
  const next = await ask(g, proxy.pid, { op: 'fit', ...NEW, width: 900, height: 600 }, 'c5000004');
  expect(next.code).toBe(0);
  expect(windows.get('page-2')!.bounds.width).toBe(900);
  // Chromium would size it now: nothing tries any more, so it never moves under the agent.
  refuseWindows.delete(1);
  await Bun.sleep(2500);
  expect(windows.get('page-1')!.bounds).toEqual(fitted);
  expect(JSON.parse(readFileSync(join(g.state, 'state.json'), 'utf8')).hnd_old.windows).toEqual([]);
}, 25_000);
