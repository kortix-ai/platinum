// A create's viewport (fingerprint.ts withViewport) run for real: a local Chromium with the guest's
// switches and the env a create passes. The page reads exactly the viewport asked for, from every
// API a page has (innerWidth/innerHeight, the layout viewport, a media query), in the first tab, a
// new tab and a new browser context (Playwright's newContext), on a screen that holds the window.
// Nothing is emulated: the window is sized, so no CDP override is left for a page to find.
//
// The window is the viewport plus what the build draws around the page (HEADLESS_FRAME_HEIGHT, the
// pinned build's: 143, the same in the first tab, a new tab and a new context, measured on Dev). A
// local Chromium of another build may draw another frame, so the test measures it first and passes
// it in (Chromium 159 draws 143 around new tabs and contexts but 200 around its first window: there
// the first tab is checked against its own frame); giga browsers.recording_viewport checks the
// pinned value on a guest.
// Skipped where no Chromium is found: set PT_TEST_CHROME, or have playwright's in its cache.

import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROMIUM_FLAGS, FINGERPRINT_FLAGS } from '../image';
import { CHROME_FULL_VERSION, HEADLESS_FRAME_HEIGHT, fingerprintEnv, fingerprintFor, viewportEnv, withViewport, type Viewport } from '../fingerprint';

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
const root = mkdtempSync(join(tmpdir(), 'pt-vp-e2e-'));
const kills: (() => void)[] = [];
afterAll(() => { for (const k of kills) { try { k(); } catch { /* gone */ } } rmSync(root, { recursive: true, force: true }); });
const version = chrome ? /(\d+\.\d+\.\d+\.\d+)/.exec(Bun.spawnSync([chrome, '--version']).stdout.toString())?.[1] ?? '' : '';

/** A port below Linux's ephemeral range (32768-60999) that nothing listens on now: an outgoing
 *  connection of a test running beside this one takes its local port from that range (#3934). */
function freePort(): number {
  for (let i = 0; i < 50; i++) {
    const p = 30000 + Math.floor(Math.random() * 2000);
    try { const l = Bun.listen({ hostname: '127.0.0.1', port: p, socket: { data() {} } }); l.stop(true); return p; } catch { /* taken */ }
  }
  throw new Error('no free port below the ephemeral range');
}

type Seen = { inner: number[]; outer: number[]; screen: number[]; layout: number[]; media: boolean };
const SIZE = (vp: Viewport | null) => `JSON.stringify({ inner: [innerWidth, innerHeight], outer: [outerWidth, outerHeight],
  screen: [screen.width, screen.height, screen.availWidth, screen.availHeight], layout: [document.documentElement.clientWidth, document.documentElement.clientHeight],
  media: ${vp ? `matchMedia('(width: ${vp.width}px) and (height: ${vp.height}px)').matches` : 'false'} })`;

/** Chromium started as the guest starts it with `env`; what a page reads of its size in the first
 *  tab, a new tab and a new browser context. */
async function sizes(env: Record<string, string>, vp: Viewport | null): Promise<Seen[]> {
  const port = freePort();
  const profile = join(root, `p-${port}`);
  const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
  const proc = Bun.spawn(['sh', '-c', `TZ=UTC exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS}`], { env: { ...process.env, ...env }, stdout: 'ignore', stderr: 'ignore' });
  kills.push(() => proc.kill(9));
  let v: any = null;
  for (let i = 0; i < 150 && !v; i++) { await Bun.sleep(100); v = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json()).catch(() => null); }
  const w = new WebSocket(v.webSocketDebuggerUrl);
  await new Promise((r) => { w.onopen = r; });
  let id = 0; const pend = new Map<number, (x: any) => void>();
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x.result ?? x); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => { const i = ++id; pend.set(i, r); w.send(JSON.stringify({ id: i, method, params, sessionId })); });
  const read = async (targetId: string): Promise<Seen> => {
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Page.navigate', { url: 'data:text/html,<p>size' }, sessionId);
    await Bun.sleep(400);
    return JSON.parse((await send('Runtime.evaluate', { expression: SIZE(vp), returnByValue: true }, sessionId)).result.value);
  };
  const first = (await send('Target.getTargets')).targetInfos.find((t: any) => t.type === 'page').targetId;
  const out = [await read(first)];
  out.push(await read((await send('Target.createTarget', { url: 'about:blank' })).targetId));
  const { browserContextId } = await send('Target.createBrowserContext');
  out.push(await read((await send('Target.createTarget', { url: 'about:blank', browserContextId })).targetId));
  w.close();
  proc.kill(9);
  await proc.exited;
  return out;
}

test.skipIf(!chrome)('a page reads exactly the viewport the create asked for, in every tab and context, on a screen that holds its window', async () => {
  // The frame this build draws: the pinned one's when it is the pinned build, else measured (a new
  // tab's, and the first window's, which Chromium 159 draws taller).
  const pinned = version.split('.')[0] === CHROME_FULL_VERSION.split('.')[0];
  const probe = pinned ? null : await sizes(fingerprintEnv(fingerprintFor('vp-e2e-0', { country: 'US' }, version)), null);
  const frame = probe ? probe[1]!.outer[1]! - probe[1]!.inner[1]! : HEADLESS_FRAME_HEIGHT;
  const firstFrame = probe ? probe[0]!.outer[1]! - probe[0]!.inner[1]! : HEADLESS_FRAME_HEIGHT;
  console.log(`[viewport e2e] Chromium ${version}: the window is ${frame} px taller than the page (first window ${firstFrame}; pinned build: ${HEADLESS_FRAME_HEIGHT})`);
  const cases: [string, Viewport][] = [['linux', { width: 1280, height: 720 }], ['windows', { width: 1366, height: 768 }], ['mac', { width: 1920, height: 1080 }], ['linux', { width: 500, height: 300 }]];
  for (const [platform, vp] of cases) {
    const fp = withViewport(fingerprintFor(`vp-e2e-${platform}-${vp.width}`, { country: 'US', platform: platform as 'linux' }, version), vp, frame);
    const seen = await sizes(fingerprintEnv(fp), vp);
    console.log(`[viewport e2e] ${platform} ${vp.width}x${vp.height}: screen ${fp.screen.width}x${fp.screen.height}, window ${fp.window.width}x${fp.window.height}; pages read ${JSON.stringify(seen.map((s) => s.inner))}`);
    for (const [i, s] of seen.entries()) {
      const h = vp.height - (i === 0 ? firstFrame - frame : 0);
      expect(s.inner).toEqual([vp.width, h]);
      expect(s.layout).toEqual([vp.width, h]);
      if (h === vp.height) expect(s.media).toBe(true);
      expect(s.outer).toEqual([fp.window.width, fp.window.height]);
      expect(s.screen).toEqual([fp.screen.width, fp.screen.height, fp.screen.width, fp.screen.height - fp.workArea.top - fp.workArea.bottom]);
    }
  }
  // fingerprint: false: the window and a screen of its own size, no OS bars.
  const bare = await sizes(viewportEnv({ width: 1024, height: 640 }, frame), { width: 1024, height: 640 });
  for (const [i, s] of bare.entries()) {
    expect(s.inner).toEqual([1024, 640 - (i === 0 ? firstFrame - frame : 0)]);
    expect(s.screen).toEqual([1024, 640 + frame, 1024, 640 + frame]);
  }
}, 120_000);
