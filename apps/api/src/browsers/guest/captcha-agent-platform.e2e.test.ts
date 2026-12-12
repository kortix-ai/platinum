// The CAPTCHA agent's platform rung end to end in a REAL local Chromium with the guest's switches, the agent in this
// process (its Agent, as main() builds it), and a local site that refuses a platform the two ways Dev measured
// (2026-12-07):
//   /dd      DataDome's shape: a 403 with its `dd` and its frame on the host the dd names; the device check bans a
//            Windows user agent (t=bv) and gives anyone else its CAPTCHA (t=fe, not slid here);
//   /realty  that Cloudflare rule: a Linux desktop's user agent gets 403 "Page blocked ... looks like an automated
//            program", any other the page.
// The switch itself is the CDP proxy's (cdp-proxy-persona.e2e.test.ts); here applyPlatform puts the identity on as the
// proxy does (each session's user-agent override), so the agent's own part is what is tested: what it reads, when it
// switches, the page again, what it reports, and what it leaves alone. The client only opens the page and reads it.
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

const WIN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36';
const LIN_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36';
const ID = {
  windows: { platform: 'windows', userAgent: WIN_UA, navigatorPlatform: 'Win32', uaMetadata: { brands: [{ brand: 'Chromium', version: '155' }], fullVersionList: [], fullVersion: '155.0.0.0', platform: 'Windows', platformVersion: '19.0.0', architecture: 'x86', model: '', mobile: false, bitness: '64', wow64: false } },
  linux: { platform: 'linux', userAgent: LIN_UA, navigatorPlatform: 'Linux x86_64', uaMetadata: { brands: [{ brand: 'Chromium', version: '155' }], fullVersionList: [], fullVersion: '155.0.0.0', platform: 'Linux', platformVersion: '', architecture: 'x86', model: '', mobile: false, bitness: '64', wow64: false } },
} as const;

// ── the site ──
const site = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch: (req: Request): Response => {
    const u = new URL(req.url), ua = req.headers.get('user-agent') || '';
    const html = (b: string, status = 200, headers: Record<string, string> = {}) => new Response(b, { status, headers: { 'content-type': 'text/html', ...headers } });
    if (u.pathname === '/interstitial/') {
      // The device check: what the page's user agent says (the page hands it over, as DataDome's script reads it there).
      return html(`<!doctype html><title>check</title><script>setTimeout(() => location.replace('/captcha/?t=' + (new URLSearchParams(location.search).get('w') === '1' ? 'bv' : 'fe') + '&cid=x'), 800);</script>`);
    }
    if (u.pathname === '/captcha/') return u.searchParams.get('t') === 'bv' ? html('<title>blocked</title><h1>You have been blocked.</h1>', 403) : html('<title>captcha</title><div class="slider"></div>');
    if (u.pathname === '/dd') {
      return html(`<!doctype html><title>example.test</title><body><script>var dd={'rt':'i','cid':'AHrl','hsh':'3BD2','t':'fe','s':1,'e':'e','host':'localhost:${site.port}'}</script>
        <iframe id="f" style="width:600px;height:300px;border:0"></iframe>
        <script>document.getElementById('f').src = 'http://localhost:${site.port}/interstitial/?initialCid=a&cid=b&w=' + (/Windows/.test(navigator.userAgent) ? 1 : 0);</script></body>`, 403, { server: 'DataDome', 'x-datadome': 'protected' });
    }
    if (u.pathname === '/realty') {
      if (/X11; Linux/.test(ua)) return html('<!doctype html><title>Page blocked</title><body><h1>This page was blocked</h1><p>Our security system blocked this request because your browser looks like an automated program.</p></body>', 403, { server: 'cloudflare' });
      return html('<!doctype html><title>Homes</title><body><h1>Homes for sale</h1></body>');
    }
    return html('<title>none</title>', 404);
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

/** Chromium with the guest's switches, presenting `platform` (its --user-agent, as the fingerprint's flag does). */
async function launch(platform: 'windows' | 'linux'): Promise<string> {
  const profile = mkdtempSync(join(tmpdir(), 'pt-platform-test-')); dirs.push(profile);
  const flags = ownDevtoolsPort([...CHROMIUM_FLAGS.map((f) => f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f), `--user-agent=${ID[platform].userAgent}`]);
  procs.push(Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags.map((f) => `'${f}'`).join(' ')}`], { stdout: 'ignore', stderr: 'ignore' }));
  return (await devtoolsOf(profile)).ws;
}

/** The agent as main() builds it, with the rung's config; applyPlatform puts the identity on every page and frame
 *  session the agent has, as the CDP proxy does on its own. */
async function agentOn(ws: string, o: { platform: 'windows' | 'linux'; hosts?: Record<string, string>; recover?: boolean; on?: boolean }) {
  const seen = { applied: [] as any[], reports: [] as any[], recovers: [] as any[], log: [] as string[] };
  const fp = { v: 1, ...ID[o.platform], languages: ['en-US', 'en'], timezone: 'UTC' };
  let a: any;
  a = new Agent({
    url: ws, auto: true, solving: true,
    solve: async () => ({ error: 'not here', code: 'captcha_unsupported' }),
    report: () => {}, log: (...m: unknown[]) => seen.log.push(m.join(' ')),
    holdFile: join(tmpdir(), `pt-no-hold-${process.pid}`),
    recover: !!o.recover,
    reportRecover: async (b: any) => { seen.recovers.push(b); return { action: 'none', code: 'recover_off' }; },
    reportRecoverResult: async () => {},
    ...(o.on === false ? {} : {
      platformAuto: { platform: o.platform, alt: { [o.platform === 'windows' ? 'linux' : 'windows']: ID[o.platform === 'windows' ? 'linux' : 'windows'] }, hosts: o.hosts || {} },
      readFp: () => ({ ...fp }),
      applyPlatform: async (next: any) => {
        seen.applied.push({ platform: next.platform, ua: next.userAgent });
        for (const [sid, t] of a.targets) if (t.type === 'page' || t.type === 'iframe') {
          await a.c.send('Emulation.setUserAgentOverride', { userAgent: next.userAgent, platform: next.navigatorPlatform, userAgentMetadata: next.uaMetadata }, sid);
        }
        return true;
      },
      reportPlatform: async (b: any) => { seen.reports.push(b); },
    }),
  });
  await a.start();
  agents.push(a);
  return { a, seen };
}

async function open(ws: string, path: string) {
  const c = await cdp(ws);
  const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
  await c.send('Page.navigate', { url: `http://127.0.0.1:${site.port}${path}` }, sessionId);
  const frames = async () => ((await c.send('Target.getTargets')).targetInfos || []).filter((t: any) => t.type === 'iframe').map((t: any) => t.url);
  const title = async () => (await c.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, sessionId)).result?.value;
  return { frames, title, close: async () => { await c.send('Target.closeTarget', { targetId }); c.close(); } };
}
const until = async (f: () => Promise<boolean>, ms: number) => { for (const end = Date.now() + ms; !(await f()) && Date.now() < end;) await Bun.sleep(300); return f(); };

describe.skipIf(!chrome)('platform rung: a site that refuses the browser\'s platform', () => {
  test('DataDome bans Windows after its device check: switched to Linux once, the page again, its CAPTCHA (t=fe) not a ban; reported passed', async () => {
    const ws = await launch('windows');
    const { seen } = await agentOn(ws, { platform: 'windows' });
    const tab = await open(ws, '/dd');
    expect(await until(async () => seen.reports.length > 0, 30_000)).toBe(true);
    expect(seen.applied).toEqual([{ platform: 'linux', ua: LIN_UA }]);
    expect(seen.reports.map((r) => [r.platform, r.ok, r.signal])).toEqual([['linux', true, 'datadome_device_ban']]);
    expect((await tab.frames()).some((u: string) => u.includes('/captcha/?t=fe'))).toBe(true);
    await tab.close();
  }, 60_000);

  test('the Cloudflare rule refuses Linux: switched to Windows once, the page again is served; reported passed', async () => {
    const ws = await launch('linux');
    const { seen } = await agentOn(ws, { platform: 'linux' });
    const tab = await open(ws, '/realty');
    expect(await until(async () => (await tab.title()) === 'Homes', 30_000)).toBe(true);
    expect(seen.applied).toEqual([{ platform: 'windows', ua: WIN_UA }]);
    expect(await until(async () => seen.reports.length > 0, 15_000)).toBe(true);
    expect(seen.reports.map((r) => [r.platform, r.ok, r.signal])).toEqual([['windows', true, 'cloudflare_ua_block']]);
    await tab.close();
  }, 60_000);

  test('a host the org passed on Windows: a Linux browser takes Windows at its first page of it, before any refusal is read', async () => {
    const ws = await launch('linux');
    const { seen } = await agentOn(ws, { platform: 'linux', hosts: { '127.0.0.1': 'windows' } });
    const tab = await open(ws, '/realty');
    expect(await until(async () => (await tab.title()) === 'Homes', 30_000)).toBe(true);
    expect(await until(async () => seen.reports.length > 0, 15_000)).toBe(true);
    expect(seen.reports.map((r) => [r.platform, r.ok, r.signal])).toEqual([['windows', true, 'remembered']]);
    await tab.close();
  }, 60_000);

  test('without the rung (no grant): nothing switches, the page stays refused', async () => {
    const ws = await launch('linux');
    const { seen } = await agentOn(ws, { platform: 'linux', on: false });
    const tab = await open(ws, '/realty');
    await Bun.sleep(6000);
    expect(await tab.title()).toBe('Page blocked');
    expect([seen.applied, seen.reports]).toEqual([[], []]);
    await tab.close();
  }, 30_000);

  test('with recovery on, DataDome\'s device-check ban of Windows goes to the platform rung, not to an exit switch', async () => {
    const ws = await launch('windows');
    const { seen } = await agentOn(ws, { platform: 'windows', recover: true });
    const tab = await open(ws, '/dd');
    expect(await until(async () => seen.reports.length > 0, 30_000)).toBe(true);
    expect(seen.applied.map((x) => x.platform)).toEqual(['linux']);
    expect(seen.recovers.filter((b) => b.signal === 'datadome_banned')).toEqual([]);
    await tab.close();
  }, 60_000);
});
