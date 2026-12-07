// The CDP proxy's platform switch (PERSONA_FILE, the platform rung) against a real Chromium: a browser presenting
// Windows is given the Linux identity while it runs; the client's connection and its tab stay, and the tab's next
// document runs the new identity (the user agent it sends and reads, its client hints, navigator.platform), with no
// Chromium restart; a new tab's first request sends it too, though Chromium started with the Windows --user-agent. A
// nonce file the proxy could not remove (root's, in the guest) is no second switch: a later SIGUSR2 is a refit.
// Skipped where no Chromium is found: set PT_TEST_CHROME, or have playwright's in its cache.
import { afterAll, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fingerprintFor } from '../fingerprint';
import { identityOf } from '../platformAuto';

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
const PORT = 21000 + Math.floor(Math.random() * 8000);
const procs: { kill: (s?: number) => void }[] = [];
const profile = mkdtempSync(join(tmpdir(), 'pt-persona-test-'));
const launch = mkdtempSync(join(tmpdir(), 'pt-persona-launch-'));
afterAll(() => { for (const p of procs) p.kill(9); chmodSync(launch, 0o700); for (const d of [profile, launch]) rmSync(d, { recursive: true, force: true }); });

async function cdp(url: string) {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
  let id = 0; const pend = new Map<number, (r: any) => void>(); let closed = false;
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x); };
  w.onclose = () => { closed = true; };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => {
    const i = ++id; pend.set(i, (x) => r(x.result ?? x)); w.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  return { send, closed: () => closed, close: () => w.close() };
}
const until = async (f: () => boolean | Promise<boolean>, ms = 8000) => { for (const end = Date.now() + ms; !(await f()) && Date.now() < end;) await Bun.sleep(50); return f(); };
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64');

test.skipIf(!chrome)('a running browser switches from Windows to Linux: same client, same tab, the next document runs Linux', async () => {
  const version = /(\d+\.\d+\.\d+\.\d+)/.exec(Bun.spawnSync([chrome!, '--version']).stdout.toString())![1];
  const win = fingerprintFor('e2e-persona', { platform: 'windows' }, version);
  const lin = fingerprintFor('e2e-persona', { platform: 'linux' }, version);
  const fpFile = join(launch, 'fp');
  writeFileSync(fpFile, b64(win) + '\n');
  // As the guest starts it: the fingerprint's user agent on Chromium itself (image.ts, PT_BROWSER_UA).
  procs.push(Bun.spawn([chrome!, '--headless=new', '--no-sandbox', `--remote-debugging-port=${PORT + 1}`, `--user-data-dir=${profile}`, '--no-first-run', `--user-agent=${win.userAgent}`, 'about:blank'],
    { stdout: 'ignore', stderr: 'ignore' }));
  let log = '';
  const proxy = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...process.env, PT_PROXY_PORT: String(PORT), PT_CHROMIUM_PORT: String(PORT + 1), PT_PROXY_HOST: '127.0.0.1', PT_BROWSER_FP: '', PT_BROWSER_FP_FILE: fpFile },
    stdout: 'pipe', stderr: 'pipe',
  });
  procs.push(proxy);
  for (const s of [proxy.stdout, proxy.stderr]) (async () => { for await (const ch of s as any) log += Buffer.from(ch).toString(); })();
  // The page: the user agent it was sent with, and what it reads of itself.
  const site = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => new Response(
    `<title>p</title><script>window.__sent = ${JSON.stringify({ ua: req.headers.get('user-agent'), chp: req.headers.get('sec-ch-ua-platform') })};</script>`,
    { headers: { 'content-type': 'text/html' } }) });
  procs.push({ kill: () => site.stop(true) });
  let c: Awaited<ReturnType<typeof cdp>> | null = null;
  for (let i = 0; i < 100 && !c; i++) { await Bun.sleep(100); c = await cdp(`ws://127.0.0.1:${PORT}/`).catch(() => null); }
  expect(c).not.toBeNull();
  const { targetId } = await c!.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId: s } = await c!.send('Target.attachToTarget', { targetId, flatten: true });
  await c!.send('Page.enable', {}, s);
  const read = async () => (await c!.send('Runtime.evaluate', { returnByValue: true, expression: '({ sent: window.__sent, ua: navigator.userAgent, platform: navigator.platform, ch: navigator.userAgentData && navigator.userAgentData.platform })' }, s)).result?.value;
  const load = async () => { await c!.send('Page.navigate', { url: `http://127.0.0.1:${site.port}/` }, s); await until(async () => !!(await read())?.sent); return read(); };
  const before = await load();
  expect(before.ua).toContain('Windows NT 10.0');
  expect(before.sent).toEqual({ ua: before.ua, chp: '"Windows"' });
  expect([before.platform, before.ch]).toEqual(['Win32', 'Windows']);

  // The switch: the fingerprint with the Linux identity and a nonce beside it, then SIGUSR2 (as the agent does).
  writeFileSync(fpFile, b64({ ...win, ...identityOf(lin) }) + '\n');
  writeFileSync(join(launch, 'persona'), 'pl-e2e-1\n');
  // The launch directory as the guest has it for the proxy: not its own, so it cannot remove the nonce.
  chmodSync(launch, 0o555);
  proxy.kill('SIGUSR2');
  expect(await until(() => /persona pl-e2e-1: linux \(\d+ sessions\)/.test(log))).toBe(true);
  // The document already loaded keeps what it had; the next one is Linux, on the same connection and tab.
  expect((await read()).platform).toBe('Win32');
  const after = await load();
  expect(after.ua).toContain('X11; Linux x86_64');
  expect(after.sent).toEqual({ ua: after.ua, chp: '"Linux"' });
  expect([after.platform, after.ch]).toEqual(['Linux x86_64', 'Linux']);
  expect(c!.closed()).toBe(false);
  // A new tab is Linux from its first document: its first request's User-Agent and hints, and what it reads.
  const { targetId: t2 } = await c!.send('Target.createTarget', { url: `http://127.0.0.1:${site.port}/` });
  const { sessionId: s2 } = await c!.send('Target.attachToTarget', { targetId: t2, flatten: true });
  await until(async () => !!(await c!.send('Runtime.evaluate', { returnByValue: true, expression: 'window.__sent' }, s2)).result?.value);
  const fresh = (await c!.send('Runtime.evaluate', { returnByValue: true, expression: '({ sent: window.__sent, platform: navigator.platform })' }, s2)).result.value;
  expect(fresh.sent.ua).toContain('X11; Linux x86_64');
  expect(fresh.sent.chp).toBe('"Linux"');
  expect(fresh.platform).toBe('Linux x86_64');
  // The nonce file is still there (the proxy could not remove it): a later SIGUSR2 is a refit, not that switch again.
  expect(existsSync(join(launch, 'persona'))).toBe(true);
  proxy.kill('SIGUSR2');
  expect(await until(() => /refit: SIGUSR2 with no request/.test(log), 3000)).toBe(true);
  expect(log.match(/persona pl-e2e-1/g)?.length).toBe(1);
  c!.close();
}, 45_000);
