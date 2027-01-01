// The platform rung against a fake CDP client (guest/captcha-agent.cjs): what it does to the refused document, when it
// leaves the page to recovery, an agent started again after a switch, and the guest's apply (files, rollback).
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { Agent, ddCheckFrame, readPlatformState, applyPlatformInGuest, PLATFORM_SWITCHES } = require('./captcha-agent.cjs');

const DD = 'geo.captcha-delivery.com';
const dir = mkdtempSync(join(tmpdir(), 'pt-platform-rung-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const ID = {
  linux: { platform: 'linux', userAgent: 'Mozilla/5.0 (X11; Linux x86_64) L' },
  windows: { platform: 'windows', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) W' },
};
const ddBan = (host: string | null = DD) => ({ url: 'https://www.yelp.com/search', status: 403, ready: 'complete', title: 'yelp.com', text: '', dd: { rt: 'c', t: 'bv', host } });
const cfBlock = { url: 'https://www.realty.example/', status: 403, ready: 'complete', title: 'Page blocked', text: 'your browser looks like an automated program', dd: null };

/** An agent on one page whose document is `facts`, with DataDome's ban frame under it when `frame`; recovery on. */
function make(o: { platform?: string; applyOk?: boolean; facts?: any; frame?: boolean; fp?: any; stateFile?: string | null; alt?: any }) {
  const platform = o.platform ?? 'windows';
  let fp = o.fp ?? { ...ID[platform as 'linux' | 'windows'], window: { width: 1, height: 1 } };
  const recovers: any[] = [], applied: string[] = [], navs: string[] = [], reports: any[] = [];
  const facts = o.facts ?? ddBan();
  const a = new Agent({ url: 'ws://x', auto: true, solving: false, recover: true, holdFile: join(dir, 'no-hold'),
    reportRecover: async (b: any) => { recovers.push(b); return { action: 'none', code: 'recover_off' }; }, reportRecoverResult: async () => {},
    platformAuto: { platform, alt: o.alt ?? { ...ID }, hosts: {} }, platformStateFile: o.stateFile ?? null,
    readFp: () => ({ ...fp }),
    applyPlatform: async (next: any) => { applied.push(`${next.platform}:${next.userAgent}`); if (o.applyOk !== false) fp = next; return o.applyOk !== false; },
    reportPlatform: async (b: any) => { reports.push(b); }, log: () => {} });
  a.c = { send: async (m: string) => {
    if (m === 'Page.getFrameTree') return { frameTree: { frame: { id: 'P' } } };
    if (m === 'Page.createIsolatedWorld') return { executionContextId: 1 };
    if (m === 'Runtime.evaluate') return { result: { value: facts } };
    if (m === 'Target.getTargets') return { targetInfos: [] };
    if (m === 'Network.getCookies') return { cookies: [] };
    if (m === 'Page.navigate' || m === 'Page.reload') { navs.push(m); return {}; }
    return {};
  } };
  const now = Date.now();
  a.targets.set('S', { targetId: 'P', type: 'page', url: facts.url, parent: null, navAt: now - 60_000, nav: 1, done: new Set(), timer: 0, judged: -1, recovered: -1, loaderId: null, doc: null, ddCheck: o.frame === false ? -1 : 1 });
  if (o.frame !== false) a.targets.set('F', { targetId: 'F', type: 'iframe', url: '', frameUrl: `https://${DD}/captcha/?t=bv&cid=x`, parent: 'S', pageNav: 1, navAt: now - 50_000, nav: 0, done: new Set(), timer: 0 });
  return { a, recovers, applied, navs, reports, fp: () => fp };
}
const looks = async (a: any, n = 5) => { for (let i = 0; i < n; i++) await a.pass('S'); };

describe('the refused document: switched once, then nothing else acts on it', () => {
  test('a device-check ban switched to Linux: one reload, no exit switch on the old document while the page loads again', async () => {
    const r = make({});
    await looks(r.a);
    expect(r.applied).toEqual([`linux:${ID.linux.userAgent}`]);
    expect(r.navs.length).toBe(1);
    expect(r.recovers).toEqual([]);
    const t = r.a.targets.get('S');
    expect(t.recovered).toBe(t.nav);
    expect(t.platDone).toBe(t.nav);
  });
});

describe('a page the rung does nothing for goes to recovery, not waited on for good', () => {
  test('the switch does not go on: recovery switches the exit', async () => {
    const r = make({ applyOk: false });
    await looks(r.a);
    expect(r.applied.length).toBe(1);
    expect(r.recovers.map((b) => b.signal)).toEqual(['datadome_banned']);
  });
  test('no fingerprint to switch: recovery', async () => {
    const r = make({});
    r.a.readFp = () => null;
    await looks(r.a);
    expect(r.applied).toEqual([]);
    expect(r.recovers.map((b) => b.signal)).toEqual(['datadome_banned']);
  });
  test('a ban whose block names no CAPTCHA host: recovery once the page settled', async () => {
    const r = make({ facts: ddBan(null) });
    await looks(r.a);
    expect(r.applied).toEqual([]);
    expect(r.recovers.map((b) => b.signal)).toEqual(['datadome_banned']);
  });
  test('the browser\'s switches spent: recovery', async () => {
    const r = make({});
    r.a.platformSwitches = PLATFORM_SWITCHES;
    await looks(r.a);
    expect(r.applied).toEqual([]);
    expect(r.recovers.map((b) => b.signal)).toEqual(['datadome_banned']);
  });
});

describe('an agent started again after a switch', () => {
  test('takes the platform from the fingerprint now and the identity it switched from from its state: it switches back right, and its bound holds', async () => {
    const stateFile = join(dir, 'state-restart.json');
    // The first agent: a Windows browser banned by DataDome, switched to Linux; its state written.
    const r1 = make({ stateFile });
    await looks(r1.a, 2);
    expect(r1.applied).toEqual([`linux:${ID.linux.userAgent}`]);
    expect(readPlatformState(stateFile).switches).toBe(1);
    // The agent again (its supervisor), its config as the create wrote it (windows) with only the Linux alternative.
    const r2 = make({ stateFile, fp: r1.fp(), facts: cfBlock, frame: false, alt: { linux: ID.linux } });
    expect(r2.a.platform).toBe('linux');
    expect(r2.a.platformSwitches).toBe(1);
    await looks(r2.a, 3);
    // A Linux-UA block on another host: back to the Windows identity the browser started with, not Linux again.
    expect(r2.applied).toEqual([`windows:${ID.windows.userAgent}`]);
    expect(r2.a.platformSwitches).toBe(2);
    expect(readPlatformState(stateFile)).toMatchObject({ switches: 2, hosts: { 'www.yelp.com': 'linux', 'www.realty.example': 'windows' } });
  });
});

describe('a page whose navigation the agent was not told about', () => {
  /** A tab attached at about:blank; `after` runs once the agent asked for the page's document, before the answer. */
  const attach = async (after?: (a: any) => void) => {
    const r = make({ platform: 'linux', facts: cfBlock, frame: false });
    const send = r.a.c.send;
    r.a.auto = false; // the looks are the test's
    r.a.c = { send: async (m: string) => {
      if (m !== 'Page.getFrameTree') return send(m);
      after?.(r.a);
      return { frameTree: { frame: { id: 'P2', url: cfBlock.url, loaderId: 'L1' } } };
    } };
    r.a.onEvent({ method: 'Target.attachedToTarget', params: { sessionId: 'S2', targetInfo: { targetId: 'P2', type: 'page', url: 'about:blank' } } });
    await Bun.sleep(5);
    return { ...r, t: r.a.targets.get('S2') };
  };
  test('it committed before Page.enable took effect: the page is read, and the refused document switched', async () => {
    const r = await attach();
    expect([r.t.url, r.t.loaderId]).toEqual([cfBlock.url, 'L1']);
    r.t.navAt -= 60_000;
    await r.a.pass('S2');
    expect(r.applied).toEqual([`windows:${ID.windows.userAgent}`]);
  });
  test('a navigation seen before the answer is newer: it stays', async () => {
    const url = 'https://next.example/';
    const r = await attach((a) => a.onEvent({ method: 'Page.frameNavigated', sessionId: 'S2', params: { frame: { id: 'P2', url, loaderId: 'L2' } } }));
    expect([r.t.url, r.t.loaderId]).toEqual([url, 'L2']);
  });
});

describe('DataDome\'s device check, as the rung reads it', () => {
  test('ddCheckFrame: its /interstitial/ frame on DataDome\'s host over https, or loopback under a loopback page', () => {
    expect(ddCheckFrame(`https://${DD}/interstitial/?cid=x`, 'https://www.yelp.com/')).toBe(true);
    expect(ddCheckFrame('https://evil.example/interstitial/?cid=x', 'https://evil.example/')).toBe(false);
    expect(ddCheckFrame(`http://${DD}/interstitial/`, 'https://www.yelp.com/')).toBe(false);
    expect(ddCheckFrame(`https://${DD}/captcha/?t=bv`, 'https://www.yelp.com/')).toBe(false);
    expect(ddCheckFrame('http://localhost:1/interstitial/?w=1', 'http://127.0.0.1:1/dd')).toBe(true);
    expect(ddCheckFrame('http://localhost:1/interstitial/', 'https://www.yelp.com/')).toBe(false);
  });
  test('a frame of an earlier document of the page does not speak for the document now', () => {
    const r = make({ frame: false });
    const pg = r.a.targets.get('S');
    pg.nav = 2;
    r.a.ddCheckSeen({ type: 'iframe', parent: 'S', pageNav: 1, frameUrl: `https://${DD}/interstitial/` });
    expect(pg.ddCheck).toBe(-1);
    r.a.ddCheckSeen({ type: 'iframe', parent: 'S', pageNav: 2, frameUrl: `https://${DD}/interstitial/` });
    expect(pg.ddCheck).toBe(2);
  });
  test('a frame attached on the device check (gone on to its CAPTCHA before its own navigations reach the agent): read from its URL at the attach', () => {
    const r = make({ frame: false });
    const pg = r.a.targets.get('S');
    r.a.c = { send: () => new Promise(() => {}) };
    r.a.onEvent({ method: 'Target.attachedToTarget', sessionId: 'S', params: { sessionId: 'F2', targetInfo: { targetId: 'F2', type: 'iframe', url: `https://${DD}/interstitial/?cid=x` } } });
    expect(pg.ddCheck).toBe(pg.nav);
  });
  test('without the rung nothing is read from it', () => {
    const a = new Agent({ url: 'ws://x', auto: true, solving: false, log: () => {} });
    const pg = { type: 'page', url: 'https://www.yelp.com/', nav: 1, ddCheck: -1 };
    a.targets.set('S', pg);
    a.ddCheckSeen({ type: 'iframe', parent: 'S', pageNav: 1, frameUrl: `https://${DD}/interstitial/` });
    expect(pg.ddCheck).toBe(-1);
  });
});

describe('applyPlatformInGuest: the launch file, the nonce, the proxy\'s answer', () => {
  const files = (n: string) => ({ fp: join(dir, `${n}.fp`), persona: join(dir, `${n}.persona`), log: join(dir, `${n}.log`) });
  const b64 = (o: any) => Buffer.from(JSON.stringify(o)).toString('base64') + '\n';
  test('no CDP proxy: nothing written', async () => {
    const f = files('nopid');
    writeFileSync(f.fp, b64({ platform: 'windows' }));
    expect(await applyPlatformInGuest({ platform: 'linux' }, 'n1', f, () => 0, 300)).toBe(false);
    expect(readFileSync(f.fp, 'utf8')).toBe(b64({ platform: 'windows' }));
    expect(existsSync(f.persona)).toBe(false);
  });
  test('no answer: the launch file as it was, the nonce removed', async () => {
    const f = files('silent');
    writeFileSync(f.fp, b64({ platform: 'windows' }));
    writeFileSync(f.log, '');
    // A proxy that takes the signal and never answers (a handler, so the signal does not end this test's process).
    const mute = () => {};
    process.on('SIGUSR2', mute);
    try {
      expect(await applyPlatformInGuest({ platform: 'linux' }, 'n2', f, () => process.pid, 400)).toBe(false);
    } finally { process.off('SIGUSR2', mute); }
    expect(readFileSync(f.fp, 'utf8')).toBe(b64({ platform: 'windows' }));
    expect(existsSync(f.persona)).toBe(false);
  });
  test('the proxy\'s line: the new fingerprint stays, the nonce removed', async () => {
    const f = files('answered');
    writeFileSync(f.fp, b64({ platform: 'windows' }));
    writeFileSync(f.log, 'earlier\n');
    // The proxy's answer comes once the nonce is there (this test's own SIGUSR2 handler stands in for it).
    const onSig = () => { const n = readFileSync(f.persona, 'utf8').trim(); appendFileSync(f.log, `[cdp-proxy] persona ${n}: linux (3 sessions)\n`); };
    process.on('SIGUSR2', onSig);
    try {
      expect(await applyPlatformInGuest({ platform: 'linux' }, 'n3', f, () => process.pid, 3000)).toBe(true);
    } finally { process.off('SIGUSR2', onSig); }
    expect(JSON.parse(Buffer.from(readFileSync(f.fp, 'utf8'), 'base64').toString())).toEqual({ platform: 'linux' });
    expect(existsSync(f.persona)).toBe(false);
  });
});
