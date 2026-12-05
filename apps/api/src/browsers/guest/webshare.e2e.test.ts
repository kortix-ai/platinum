// A Windows fingerprint's Web Share (stealth.cjs webShare), run for real: a local Chromium with the
// guest's switches and fingerprint env, behind the CDP proxy that injects the init script, read by
// a page's own script. Chrome has navigator.share on Windows and macOS and not on Linux, the build
// the guest runs. Skipped where no Chromium is found: set PT_TEST_CHROME, or have playwright's.

import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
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
// Below the ephemeral range, so no outgoing connection holds them.
const PORT = 23000 + Math.floor(Math.random() * 2000);
const profile = mkdtempSync(join(tmpdir(), 'pt-webshare-test-'));
const stop: (() => void)[] = [];
afterAll(() => { for (const s of stop) s(); rmSync(profile, { recursive: true, force: true }); });

// The page's own script, with no user activation.
const PAGE = `<!doctype html><script>
(async () => {
  const err = (e) => e.constructor.name + ': ' + (e.name !== e.constructor.name ? e.name + ': ' : '') + e.message;
  const settle = (f) => { try { return f().then(() => 'resolved', err); } catch (e) { return Promise.resolve('threw ' + err(e)); } };
  const N = Navigator.prototype, ts = (f) => Function.prototype.toString.call(f);
  const has = 'share' in navigator && 'canShare' in navigator;
  window.__pt = !has ? { has } : {
    has, secure: isSecureContext,
    shape: ['share', 'canShare'].map((k) => { const d = Object.getOwnPropertyDescriptor(N, k);
      return [k, d.writable, d.enumerable, d.configurable, d.value.length, d.value.name, 'prototype' in d.value, ts(d.value)].join(); }),
    can: [navigator.canShare({ url: 'https://example.com/a' }), navigator.canShare({ title: 't' }), navigator.canShare({}), navigator.canShare(),
      navigator.canShare({ url: 'javascript:alert(1)' }), navigator.canShare({ url: '/relative' })],
    canWrong: (() => { try { N.canShare.call({}); return 'no error'; } catch (e) { return err(e); } })(),
    canNotData: (() => { try { navigator.canShare(5); return 'no error'; } catch (e) { return err(e); } })(),
    noGesture: await settle(() => navigator.share({ url: 'https://example.com/' })),
    noFields: await settle(() => navigator.share({})),
    badUrl: await settle(() => navigator.share({ url: 'javascript:alert(1)' })),
    wrongThis: await settle(() => N.share.call({})),
  };
})();
</script>`;

async function cdp(url: string) {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
  let id = 0; const pend = new Map<number, (r: any) => void>();
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x.result ?? x); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => {
    const i = ++id; pend.set(i, r); w.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  return { send, close: () => w.close() };
}

test.skipIf(!chrome)('a Windows fingerprint has Chrome\'s Web Share, failing as Chrome\'s does; a Linux user agent has none', async () => {
  const version = /(\d+\.\d+\.\d+\.\d+)/.exec(Bun.spawnSync([chrome!, '--version']).stdout.toString())![1];
  const fp = fingerprintFor('webshare', { platform: 'windows' }, version);
  const env = { ...process.env, ...fingerprintEnv(fp) } as Record<string, string>;
  const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${PORT + 1}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
  const c1 = Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS}`], { env, stdout: 'ignore', stderr: 'ignore' });
  const c2 = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...env, PT_PROXY_PORT: String(PORT), PT_CHROMIUM_PORT: String(PORT + 1), PT_PROXY_HOST: '127.0.0.1' }, stdout: 'ignore', stderr: 'inherit',
  });
  stop.push(() => c1.kill(9), () => c2.kill(9));
  const site = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(PAGE, { headers: { 'content-type': 'text/html' } }) });
  stop.push(() => site.stop(true));
  let c: Awaited<ReturnType<typeof cdp>> | null = null;
  for (let i = 0; i < 100 && !c; i++) { await Bun.sleep(100); c = await cdp(`ws://127.0.0.1:${PORT}/`).catch(() => null); }
  expect(c).not.toBeNull();
  stop.push(() => c!.close());

  const read = async (linuxUa: boolean) => {
    const { targetId } = await c!.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await c!.send('Target.attachToTarget', { targetId, flatten: true });
    if (linuxUa) await c!.send('Emulation.setUserAgentOverride', { userAgent: fp.userAgent.replace('Windows NT 10.0; Win64; x64', 'X11; Linux x86_64') }, sessionId);
    await c!.send('Page.navigate', { url: `http://127.0.0.1:${site.port}/` }, sessionId);
    let r: any = null;
    for (let i = 0; i < 100 && !r; i++) {
      await Bun.sleep(100);
      r = (await c!.send('Runtime.evaluate', { expression: 'window.__pt', returnByValue: true }, sessionId)).result?.value ?? null;
    }
    return r;
  };

  const win = await read(false);
  expect(win).not.toBeNull();
  expect(win.has).toBe(true);
  expect(win.secure).toBe(true);
  expect(win.shape).toEqual(['share,true,true,true,0,share,false,function share() { [native code] }',
    'canShare,true,true,true,0,canShare,false,function canShare() { [native code] }']);
  expect(win.can).toEqual([true, true, false, false, false, true]);
  expect(win.canWrong).toBe('TypeError: Illegal invocation');
  expect(win.canNotData).toBe("TypeError: Failed to execute 'canShare' on 'Navigator': The provided value is not of type 'ShareData'.");
  expect(win.noGesture).toBe("DOMException: NotAllowedError: Failed to execute 'share' on 'Navigator': Must be handling a user gesture to perform a share request.");
  expect(win.noFields).toBe("TypeError: Failed to execute 'share' on 'Navigator': No known share data fields supplied. If using only new fields (other than title, text and url), you must feature-detect them first.");
  expect(win.badUrl).toBe("TypeError: Failed to execute 'share' on 'Navigator': Invalid URL");
  expect(win.wrongThis).toBe("TypeError: Failed to execute 'share' on 'Navigator': Illegal invocation");

  // A Linux user agent (here a client's override) keeps Chromium's own: no Web Share at all.
  expect(await read(true)).toEqual({ has: false });
}, 30_000);
