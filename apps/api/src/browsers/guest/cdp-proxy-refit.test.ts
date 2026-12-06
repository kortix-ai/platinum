// A warm-pool claim with a viewport (browsers/service.ts claimFromPool) on a running browser: the claim's
// guest command (image.ts claimViewportCmd) rewrites the fingerprint's window and Chromium's
// --window-size, then signals the CDP proxy (cdp-proxy.cjs REFIT_FILE), which sizes the open windows,
// sizes every later window, and logs the nonce the command waits for.
//
// The proxy runs as the guest runs it (node, its own process) against a scripted Chromium that keeps a
// window per page target. The command runs in sh as written, its guest paths (the launch directory,
// /etc/pt-env, the app log, the proxy's pgrep) pointed at a temporary directory.

import { afterAll, afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server, ServerWebSocket } from 'bun';
import { fingerprintEnv, fingerprintFor, viewportWindow } from '../fingerprint';
import { claimViewportCmd, LAUNCH_DIR, LAUNCH_FLAGS_ENV } from '../image';

type Bounds = { left: number; top: number; width: number; height: number };
/** The scripted Chromium's windows, by target, and every setWindowBounds it was sent. `browserWs`: the
 *  injector's session (the one that turns on auto-attach), where Chromium announces new targets. */
const windows = new Map<string, { windowId: number; bounds: Bounds }>();
const sized: Array<{ windowId: number; bounds: Bounds }> = [];
let browserWs: ServerWebSocket<undefined> | null = null;
/** Listeners on every method the scripted Chromium is sent. */
const windowAsks: Array<(method: string) => void> = [];
const fake: Server<undefined> = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(req, server): Response | undefined {
    const path = new URL(req.url).pathname;
    if (path === '/json/version') {
      return Response.json({ Browser: 'Chrome/155.0.8059.84', webSocketDebuggerUrl: `ws://127.0.0.1:${fake.port}/devtools/browser/fake-id` });
    }
    if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('', { status: 404 });
    return server.upgrade(req) ? undefined : new Response('', { status: 400 });
  },
  websocket: {
    message(ws: ServerWebSocket<undefined>, data) {
      const m = JSON.parse(String(data));
      for (const f of windowAsks) f(m.method);
      if (m.method === 'Target.setAutoAttach' && !m.sessionId) browserWs = ws;
      let result: unknown = {};
      if (m.method === 'Browser.getVersion') result = { protocolVersion: '1.3', product: 'Chrome/155.0.8059.84' };
      if (m.method === 'Target.getTargets') result = { targetInfos: [...windows.keys()].map((targetId) => ({ targetId, type: 'page', url: 'about:blank' })) };
      if (m.method === 'Browser.getWindowForTarget') {
        const w = windows.get(m.params.targetId);
        if (!w) { ws.send(JSON.stringify({ id: m.id, error: { code: -32000, message: 'no window' } })); return; }
        result = { windowId: w.windowId, bounds: { ...w.bounds } };
      }
      if (m.method === 'Browser.setWindowBounds') {
        sized.push({ windowId: m.params.windowId, bounds: { ...m.params.bounds } });
        for (const w of windows.values()) if (w.windowId === m.params.windowId) w.bounds = { ...w.bounds, ...m.params.bounds };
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
  windows.clear(); sized.length = 0; browserWs = null;
});
afterAll(() => { fake.stop(true); });

const fp = fingerprintFor('brw_refit_test', { platform: 'linux' });
const b64 = (x: unknown) => Buffer.from(JSON.stringify(x)).toString('base64');
let nextPort = 23000 + Math.floor(Math.random() * 6000);

/** The guest's files in a temporary directory: the launch directory, /etc/pt-env, the app log. */
function guestDir(envLines: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'pt-refit-'));
  dirs.push(root);
  const L = join(root, 'launch');
  mkdirSync(L);
  writeFileSync(join(root, 'pt-env'), envLines.join('\n') + '\n');
  writeFileSync(join(root, 'app.log'), '');
  return { root, L, env: join(root, 'pt-env'), log: join(root, 'app.log') };
}

/** The proxy as the guest starts it, its fingerprint file in the launch directory, its log the app log. */
function startProxy(g: ReturnType<typeof guestDir>) {
  const port = nextPort++;
  const p = Bun.spawn(['sh', '-c', `exec node ${join(import.meta.dir, 'cdp-proxy.cjs')} >>${g.log} 2>&1`], {
    env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(fake.port), PT_PROXY_HOST: '127.0.0.1',
      ...fingerprintEnv(fp), PT_BROWSER_FP_FILE: join(g.L, 'fp'), PT_CDP_FILTER_FILE: '/nonexistent' },
  });
  procs.push(p);
  return p;
}
const logOf = (g: ReturnType<typeof guestDir>) => readFileSync(g.log, 'utf8');
async function until(what: () => boolean, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end;) { if (what()) return true; await Bun.sleep(20); }
  return what();
}

/** claimViewportCmd as the guest runs it, its guest paths pointed at `g` and its pgrep at `pid`. */
async function runClaim(g: ReturnType<typeof guestDir>, pid: number | null, vp: { width: number; height: number }, nonce: string) {
  const [, , script] = claimViewportCmd(viewportWindow(vp), nonce, 3000);
  const local = script
    .replace(/p=\$\(pgrep [^\n]*?\| head -n 1\)/, `p=${pid ?? ''}`)
    .replaceAll(LAUNCH_DIR, g.L).replaceAll('/etc/pt-env', g.env).replaceAll('/var/log/pt-app.log', g.log);
  expect(local).not.toContain('pgrep');
  const p = Bun.spawn(['sh', '-c', local], { stdout: 'pipe', stderr: 'pipe' });
  const code = await p.exited;
  return { code, err: await new Response(p.stderr).text() };
}

test('a claim\'s viewport: the fingerprint and --window-size rewritten, the open window sized, then every new one', async () => {
  const g = guestDir([`PT_BROWSER_FP=${fingerprintEnv(fp).PT_BROWSER_FP}`, `${LAUNCH_FLAGS_ENV}=--proxy-server=http://127.0.0.1:18080 --host-resolver-rules=MAP_*_~NOTFOUND`]);
  // The start page, at the fingerprint's window (the browser as its fill left it).
  windows.set('page-1', { windowId: 1, bounds: { left: 0, top: fp.workArea.top, ...fp.window } });
  const proxy = startProxy(g);
  expect(await until(() => /injector attached/.test(logOf(g)))).toBe(true);

  const vp = { width: 1024, height: 600 };
  const want = viewportWindow(vp);
  const r = await runClaim(g, proxy.pid, vp, 'nonce-a1');
  expect([r.code, r.err]).toEqual([0, '']);
  expect(logOf(g)).toContain(`refit nonce-a1: window ${want.width}x${want.height} (1 open resized)`);
  // The open window, resized in place.
  expect(sized).toEqual([{ windowId: 1, bounds: { left: 0, top: fp.workArea.top, ...want } }]);
  // The fingerprint the proxy and any later start read: only the window changed.
  const next = JSON.parse(Buffer.from(readFileSync(join(g.L, 'fp'), 'utf8').trim(), 'base64').toString('utf8'));
  expect(next).toEqual({ ...fp, window: want });
  // Chromium's own switch for a later start, after the create's launch flags it carries on.
  expect(readFileSync(join(g.L, 'flags'), 'utf8').trim().split(/\s+/))
    .toEqual(['--proxy-server=http://127.0.0.1:18080', '--host-resolver-rules=MAP_*_~NOTFOUND', `--window-size=${want.width},${want.height}`]);

  // A new window opens at Chromium's start size (its --window-size, the fingerprint's): the claim's
  // size goes on before its page runs, as on the first.
  windows.set('page-2', { windowId: 2, bounds: { left: 0, top: fp.workArea.top, ...fp.window } });
  browserWs!.send(JSON.stringify({ method: 'Target.attachedToTarget', sessionId: 'browser-session',
    params: { sessionId: 's-2', targetInfo: { targetId: 'page-2', type: 'page', url: 'about:blank', attached: true }, waitingForDebugger: true } }));
  expect(await until(() => sized.some((x) => x.windowId === 2))).toBe(true);
  expect(sized.find((x) => x.windowId === 2)).toEqual({ windowId: 2, bounds: { left: 0, top: fp.workArea.top, ...want } });

  // A window a client sized itself is left alone.
  windows.set('page-3', { windowId: 3, bounds: { left: 10, top: 10, width: 500, height: 400 } });
  browserWs!.send(JSON.stringify({ method: 'Target.attachedToTarget', sessionId: 'browser-session',
    params: { sessionId: 's-3', targetInfo: { targetId: 'page-3', type: 'page', url: 'about:blank', attached: true }, waitingForDebugger: true } }));
  await Bun.sleep(300);
  expect(sized.some((x) => x.windowId === 3)).toBe(false);

  // A second claim's viewport (none in practice: a claimed browser is never pooled again) replaces the
  // switch rather than adding one.
  const r2 = await runClaim(g, proxy.pid, { width: 900, height: 500 }, 'nonce-a2');
  expect(r2.code).toBe(0);
  expect(readFileSync(join(g.L, 'flags'), 'utf8').match(/--window-size=/g)?.length).toBe(1);
}, 20_000);

test('a viewport the fingerprint\'s screen does not hold is refused before anything is written', async () => {
  const g = guestDir([`PT_BROWSER_FP=${fingerprintEnv(fp).PT_BROWSER_FP}`]);
  windows.set('page-1', { windowId: 1, bounds: { left: 0, top: fp.workArea.top, ...fp.window } });
  const proxy = startProxy(g);
  expect(await until(() => /injector attached/.test(logOf(g)))).toBe(true);
  const r = await runClaim(g, proxy.pid, { width: fp.screen.width + 1, height: 600 }, 'nonce-b1');
  expect(r.code).toBe(6);
  expect(existsSync(join(g.L, 'fp'))).toBe(false);
  expect(existsSync(join(g.L, 'flags'))).toBe(false);
  expect(sized).toEqual([]);
}, 15_000);

test('the launch file\'s fingerprint, when one was written (a live image\'s release, a followed exit), is the one changed', async () => {
  const followed = { ...fp, timezone: 'America/Chicago' };
  const g = guestDir([`PT_BROWSER_FP=${fingerprintEnv(fp).PT_BROWSER_FP}`]);
  writeFileSync(join(g.L, 'fp'), b64(followed) + '\n');
  writeFileSync(join(g.L, 'flags'), '--lang=en-US --window-size=1,1\n');
  windows.set('page-1', { windowId: 1, bounds: { left: 0, top: fp.workArea.top, ...fp.window } });
  const proxy = startProxy(g);
  expect(await until(() => /injector attached/.test(logOf(g)))).toBe(true);
  const want = viewportWindow({ width: 1200, height: 640 });
  expect((await runClaim(g, proxy.pid, { width: 1200, height: 640 }, 'nonce-c1')).code).toBe(0);
  expect(JSON.parse(Buffer.from(readFileSync(join(g.L, 'fp'), 'utf8').trim(), 'base64').toString('utf8'))).toEqual({ ...followed, window: want });
  expect(readFileSync(join(g.L, 'flags'), 'utf8').trim()).toBe(`--lang=en-US --window-size=${want.width},${want.height}`);
}, 15_000);

test('no CDP proxy: exit 4; a signal with no request leaves the proxy running', async () => {
  const g = guestDir([`PT_BROWSER_FP=${fingerprintEnv(fp).PT_BROWSER_FP}`]);
  expect((await runClaim(g, null, { width: 1024, height: 600 }, 'nonce-d1')).code).toBe(4);
  windows.set('page-1', { windowId: 1, bounds: { left: 0, top: fp.workArea.top, ...fp.window } });
  const proxy = startProxy(g);
  expect(await until(() => /injector attached/.test(logOf(g)))).toBe(true);
  process.kill(proxy.pid, 'SIGUSR2');
  expect(await until(() => /refit: SIGUSR2 with no request/.test(logOf(g)))).toBe(true);
  // Still there and still the browser's proxy: Node's default for SIGUSR2 would have ended it.
  await Bun.sleep(200);
  expect(() => process.kill(proxy.pid, 0)).not.toThrow();
}, 15_000);

// Review of #4213: `refitted` lived in the proxy's memory only, so a proxy started again after the claim
// (its watch, a crash) opened every new window at Chromium's start size, the pool's. The fingerprint it
// reads then (the launch file the claim rewrote) names the claim's window: that is enough to size them.
test('a proxy started again after a claim\'s viewport sizes a new window of its Chromium\'s start size', async () => {
  const want = viewportWindow({ width: 1024, height: 600 });
  const g = guestDir([`PT_BROWSER_FP=${fingerprintEnv(fp).PT_BROWSER_FP}`]);
  // What the claim left: the launch file's fingerprint with its window; Chromium still at its start size.
  writeFileSync(join(g.L, 'fp'), b64({ ...fp, window: want }) + '\n');
  windows.set('page-1', { windowId: 1, bounds: { left: 0, top: fp.workArea.top, ...want } });
  startProxy(g);
  expect(await until(() => /injector attached/.test(logOf(g)))).toBe(true);
  windows.set('page-2', { windowId: 2, bounds: { left: 0, top: fp.workArea.top, ...fp.window } });
  browserWs!.send(JSON.stringify({ method: 'Target.attachedToTarget', sessionId: 'browser-session',
    params: { sessionId: 's-2', targetInfo: { targetId: 'page-2', type: 'page', url: 'about:blank', attached: true }, waitingForDebugger: true } }));
  expect(await until(() => sized.some((x) => x.windowId === 2))).toBe(true);
  expect(sized.find((x) => x.windowId === 2)).toEqual({ windowId: 2, bounds: { left: 0, top: fp.workArea.top, ...want } });
  // The open page, already at the claim's size, is left as it is.
  expect(sized.some((x) => x.windowId === 1)).toBe(false);
}, 15_000);

test('a browser no claim sized never asks for a new window\'s bounds', async () => {
  const g = guestDir([`PT_BROWSER_FP=${fingerprintEnv(fp).PT_BROWSER_FP}`]);
  let asked = 0;
  const seen = (m: string) => { if (m === 'Browser.getWindowForTarget') asked++; };
  windowAsks.push(seen);
  try {
    startProxy(g);
    expect(await until(() => /injector attached/.test(logOf(g)))).toBe(true);
    windows.set('page-2', { windowId: 2, bounds: { left: 0, top: fp.workArea.top, ...fp.window } });
    browserWs!.send(JSON.stringify({ method: 'Target.attachedToTarget', sessionId: 'browser-session',
      params: { sessionId: 's-2', targetInfo: { targetId: 'page-2', type: 'page', url: 'about:blank', attached: true }, waitingForDebugger: true } }));
    await Bun.sleep(400);
    expect([asked, sized.length]).toEqual([0, 0]);
  } finally { windowAsks.length = 0; }
}, 15_000);
