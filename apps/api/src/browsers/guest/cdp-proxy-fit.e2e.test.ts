// A person's window (cdp-proxy.cjs part 10, image.ts fitWindowCmd, browsers/fitWindow.ts), for real: a local
// Chromium started with the guest's own switches and a fingerprint, the CDP proxy as the guest runs it (node, its
// own process), and the control plane's command run in sh as written, its guest paths pointed at a temporary
// directory. A fit makes the page read the person's area 1:1 (a real window resize: outer and inner move together),
// clamped to the screen's work area and to an 800x600 window; screen.* never moves; a restore puts the window back
// to what it was before the handoff's first fit and closes the handoff to fits; the proxy puts it back by itself
// just before the handoff's own end. Skipped where no Chromium is found: set PT_TEST_CHROME, or have playwright's.

import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROMIUM_FLAGS, FINGERPRINT_FLAGS, fitWindowCmd, LAUNCH_DIR } from '../image';
import { fingerprintEnv, fingerprintFor } from '../fingerprint';
import { parseFitted } from '../fitWindow';
import { devtoolsOf, ownDevtoolsPort } from './testChromium';

function findChrome(): string | null {
  if (process.env.PT_TEST_CHROME) return process.env.PT_TEST_CHROME;
  if (process.platform !== 'linux') return null;
  for (const cache of [join(homedir(), '.cache/ms-playwright'), '/opt/pt/ms-playwright']) {
    if (!existsSync(cache)) continue;
    for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
      const p = join(cache, d, 'chrome-linux64/chrome');
      if (existsSync(p)) return p;
    }
  }
  return null;
}
const chrome = findChrome();
const stop: (() => void)[] = [];
const root = mkdtempSync(join(tmpdir(), 'pt-fit-test-'));
afterAll(() => { for (const s of stop.splice(0).reverse()) s(); rmSync(root, { recursive: true, force: true }); });

const fp = fingerprintFor('brw_fit_test', { platform: 'windows' });
const PROXY = join(import.meta.dir, 'cdp-proxy.cjs');
const L = join(root, 'launch'), log = join(root, 'app.log'), profile = join(root, 'profile');
const logOf = () => { try { return readFileSync(log, 'utf8'); } catch { return ''; } };
async function until(what: () => boolean | Promise<boolean>, ms = 10_000) {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await what()) return true; await Bun.sleep(25); }
  return what();
}

/** fitWindowCmd as the guest runs it, its guest paths pointed here and its pgrep at the proxy's pid. */
async function ask(pid: number, request: object, nonce: string) {
  const [, , script, ...args] = fitWindowCmd(nonce, JSON.stringify(request), 4000);
  const local = script
    .replace(/p=\$\(pgrep [^\n]*?\| head -n 1\)/, `p=${pid}`)
    .replaceAll(LAUNCH_DIR, L).replaceAll('/run/pt-browser/cdp-proxy.js', PROXY).replaceAll('/var/log/pt-app.log', log);
  expect(local).not.toContain('pgrep');
  const p = Bun.spawn(['sh', '-c', local, ...args], { stdout: 'pipe', stderr: 'pipe' });
  const code = await p.exited;
  return { code, out: (await new Response(p.stdout).text()).trim() };
}

test.skipIf(!chrome)('a person\'s window: the page reads their area 1:1, clamped, the screen never moves, and it all goes back', async () => {
  mkdirSync(L, { recursive: true }); mkdirSync(join(root, 'fit-state'), { recursive: true }); writeFileSync(log, '');
  const env = { ...process.env, ...fingerprintEnv(fp) } as Record<string, string>;
  const flags = ownDevtoolsPort(CHROMIUM_FLAGS).map((f) => (f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f)).map((f) => `'${f}'`).join(' ');
  const c = Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS}`], { env, stdout: 'ignore', stderr: 'ignore' });
  stop.push(() => c.kill(9));
  const dev = await devtoolsOf(profile);
  const port = 26000 + Math.floor(Math.random() * 2000);
  const proxy = Bun.spawn(['sh', '-c', `exec node '${PROXY}' >>'${log}' 2>&1`], {
    env: { ...env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(dev.port), PT_PROXY_HOST: '127.0.0.1', PT_BROWSER_FP_FILE: join(L, 'fp'), PT_CDP_FILTER_FILE: '/nonexistent', PT_FIT_STATE_DIR: join(root, 'fit-state') },
  });
  stop.push(() => proxy.kill(9));
  expect(await until(() => /injector attached/.test(logOf()), 20_000)).toBe(true);
  const site = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('<!doctype html><p>a sign-in page</p>', { headers: { 'content-type': 'text/html' } }) });
  stop.push(() => site.stop(true));

  // An agent's own connection (straight to Chromium: the proxy's injector prepares every page whoever opens it): a
  // tab, and what its page reads.
  const w = new WebSocket(dev.ws);
  await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
  stop.push(() => w.close());
  let id = 0; const pend = new Map<number, (r: any) => void>();
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x.result ?? x); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => { const i = ++id; pend.set(i, r); w.send(JSON.stringify({ id: i, method, params, sessionId })); });
  const { targetId } = await send('Target.createTarget', { url: `http://127.0.0.1:${site.port}/` });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const reads = async () => (await send('Runtime.evaluate', { expression: '[innerWidth, innerHeight, outerWidth, outerHeight, screen.width, screen.height, screen.availWidth, screen.availHeight]', returnByValue: true }, sessionId)).result.value as number[];
  await until(async () => (await reads())[0] > 0);
  const before = await reads();
  const screen = before.slice(4);
  // The fingerprint's screen and window, as the guest starts them.
  expect(screen.slice(0, 2)).toEqual([fp.screen.width, fp.screen.height]);
  expect(before.slice(2, 4)).toEqual([fp.window.width, fp.window.height]);
  const frameH = before[3]! - before[1]!;

  const H = { handoff: 'hnd_fit_e2e', ms: 120_000, target: targetId, min: [800, 600], max: [1920, 1080] };
  // 1. The person's area: the page reads it exactly; outer and inner moved together; the screen did not.
  let r = await ask(proxy.pid, { op: 'fit', ...H, width: 1180, height: 690 }, 'aa00aa01');
  expect(r.code).toBe(0);
  expect(parseFitted(r.out)).toEqual({ viewport: { width: 1180, height: 690 }, window: { width: 1180, height: 690 + frameH } });
  let now = await reads();
  expect(now.slice(0, 4)).toEqual([1180, 690, 1180, 690 + frameH]);
  expect(now.slice(4)).toEqual(screen);

  // 2. Larger than the screen's work area: the largest of the area's shape that fits (scaled to fit on the page).
  r = await ask(proxy.pid, { op: 'fit', ...H, width: 4000, height: 2000 }, 'aa00aa02');
  expect(r.code).toBe(0);
  now = await reads();
  expect(now[2]).toBeLessThanOrEqual(screen[2]!);
  expect(now[3]).toBeLessThanOrEqual(screen[3]!);
  expect(Math.abs(now[0]! / now[1]! - 2)).toBeLessThan(0.01);
  expect(now.slice(4)).toEqual(screen);

  // 3. A narrow panel (420 px): never a window under 800x600; the page is scaled to fit there.
  r = await ask(proxy.pid, { op: 'fit', ...H, width: 420, height: 690 }, 'aa00aa03');
  expect(r.code).toBe(0);
  now = await reads();
  expect(now[2]).toBeGreaterThanOrEqual(800);
  expect(now[3]).toBeGreaterThanOrEqual(600);
  expect(now.slice(4)).toEqual(screen);

  // 4. The end: the window it had before the first fit, the screen as it was; no fit after it in this handoff.
  r = await ask(proxy.pid, { op: 'restore', handoff: H.handoff }, 'aa00aa04');
  expect([r.code, /restored 1 window/.test(r.out)]).toEqual([0, true]);
  expect(await reads()).toEqual(before);
  r = await ask(proxy.pid, { op: 'fit', ...H, width: 1000, height: 700 }, 'aa00aa05');
  expect(r.code).toBe(7);
  expect(r.out).toContain('has ended');
  expect(await reads()).toEqual(before);

  // 5. A handoff that times out: the proxy puts the window back by itself before its end (FIT_EARLY_MS, 2 s).
  r = await ask(proxy.pid, { op: 'fit', ...H, handoff: 'hnd_fit_timeout', ms: 3500, width: 1000, height: 700 }, 'aa00aa06');
  expect(r.code).toBe(0);
  expect((await reads()).slice(0, 2)).toEqual([1000, 700]);
  expect(await until(async () => JSON.stringify(await reads()) === JSON.stringify(before), 4000)).toBe(true);
  // The page can see the window back before the proxy has read the bounds back and logged it (local, 2026-12-07:
  // 2 of 8 runs read the log a moment early): wait for the line, then require it.
  await until(() => logOf().includes('restored 1 window(s) of hnd_fit_timeout before its end'), 3000);
  expect(logOf()).toContain('restored 1 window(s) of hnd_fit_timeout before its end');
  // A handoff already near its end is not fitted at all.
  r = await ask(proxy.pid, { op: 'fit', ...H, handoff: 'hnd_fit_late', ms: 1000, width: 1000, height: 700 }, 'aa00aa07');
  expect(r.code).toBe(7);
  expect(await reads()).toEqual(before);

  // 6. The page went fullscreen after the fit (its video, requestFullscreen). This Chromium takes bounds for a
  // fullscreen window and answers {} but only leaves fullscreen, back to the size it had before (the fitted one):
  // a restore that sent the bounds alone read as done with the window still fitted. It goes to its normal state
  // first, then to its bounds, and the proxy reads the window back before it calls it done.
  r = await ask(proxy.pid, { op: 'fit', ...H, handoff: 'hnd_fit_full', width: 1000, height: 700 }, 'aa00aa08');
  expect(r.code).toBe(0);
  const { windowId } = await send('Browser.getWindowForTarget', { targetId });
  await send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'fullscreen' } });
  expect(await until(async () => (await send('Browser.getWindowBounds', { windowId })).bounds?.windowState === 'fullscreen', 3000)).toBe(true);
  r = await ask(proxy.pid, { op: 'restore', handoff: 'hnd_fit_full' }, 'aa00aa09');
  expect([r.code, /restored 1 window/.test(r.out)]).toEqual([0, true]);
  expect((await send('Browser.getWindowBounds', { windowId })).bounds.windowState).toBe('normal');
  // The proxy reads the window's bounds back before it says done; the page sees the restored window a frame or
  // two later after a fullscreen exit (CI, 2026-12-07: inner/outer sizes 1-2 px off at once, right after). Wait
  // for the page, still requiring exactly the window it had before; one that never settles shows its values.
  const settled = await until(async () => JSON.stringify(await reads()) === JSON.stringify(before), 3000);
  expect(settled ? before : await reads()).toEqual(before);
}, 60_000);
