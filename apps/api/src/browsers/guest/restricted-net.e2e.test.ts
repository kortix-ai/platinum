// Restricted CDP's network layer (image.ts restrictedNetScript): Chromium's own connections do not
// reach a service of the guest, whatever name or redirect the page takes to it. A real Chromium
// with the guest's switches and the managed policy, the real CDP proxy with the filter in front,
// and the production rules, in a user, mount and network namespace of this test's own.
//
// Adversarial review of #4063 (low severity, pre-existing): a restricted client read a guest's
// loopback service by NAVIGATING to it. Route 1: Page.navigate to a public name that resolves to
// 127.0.0.1, then Runtime.evaluate. Route 2: a pipelined batch, Page.navigate to a public page
// that redirects to http://127.0.0.1:L/ followed by hundreds of Runtime.evaluate; the filter learns
// of the move from frameNavigated, after the queued commands are forwarded (4800 of 4800 read it).
// Neither a name nor an order matters at the network layer.
//
// Runs only where PT_TEST_NETNS=1 names a namespace with `lo` up and a writable managed policy
// directory (PT_TEST_POLICY_DIR), as CI does (.github/workflows/tests.yml):
//   unshare -Urmn sh -c 'ip link set lo up && mount -t tmpfs tmpfs /etc/opt && mkdir -p
//     /etc/opt/chrome_for_testing/policies/managed && PT_TEST_NETNS=1 PT_TEST_POLICY_DIR=... bun test <this file>'
// PT_TEST_NET_RULES=off leaves the rules out, and the network step out of the proxy's own policy
// proof (which would otherwise refuse every client): the tests that must fail before the fix.
//
// In the guest the rules are for the browser user; here Chromium, the proxy and the test are one
// user (root of the namespace), so the loopback ports the test itself needs (the proxy's, Chromium's
// DevTools port, the filter's policy proof and the "public" site, standing in for a site the guest reaches) are exempt, as
// the guest exempts Chromium's DevTools port and the proxy forwarder's. The loopback service the
// page must not reach is not.

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { BROWSER_PORT, CHROMIUM_FLAGS, FINGERPRINT_FLAGS, restrictedCdpProbeCmd, restrictedNetScript, restrictedPolicy } from '../image';

function findChrome(): string | null {
  if (process.env.PT_TEST_CHROME) return process.env.PT_TEST_CHROME;
  if (process.platform !== 'linux') return null;
  for (const cache of [process.env.PLAYWRIGHT_BROWSERS_PATH, join(homedir(), '.cache/ms-playwright')]) {
    if (!cache || !existsSync(cache)) continue;
    for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
      const p = join(cache, d, 'chrome-linux64/chrome');
      if (existsSync(p)) return p;
    }
  }
  return null;
}
const chrome = findChrome();
const POLICY_DIR = process.env.PT_TEST_POLICY_DIR;
const run = !!chrome && !!POLICY_DIR && existsSync(POLICY_DIR) && process.env.PT_TEST_NETNS === '1';
const RULES = process.env.PT_TEST_NET_RULES !== 'off';
const FILTER = join(import.meta.dir, 'cdp-filter.cjs');
const LOOT = 'guest-loopback-service-secret-5d2c';

const procs: { kill: (s?: number) => void }[] = [];
const dirs: string[] = [];
const scratch = () => { const d = mkdtempSync(join(tmpdir(), 'pt-restricted-net-')); dirs.push(d); return d; };
const proxyPort = 21000 + Math.floor(Math.random() * 4000) * 2, devtools = proxyPort + 1, proofPort = proxyPort + 2;
/** A second CDP proxy in front of the same Chromium, started by a test of its own. */
const secondProxy = proxyPort + 3;
/** A third, for the test of the proof's own port. */
const thirdProxy = proxyPort + 4;
let lootHits: string[] = [];
const loot = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => { lootHits.push(new URL(req.url).pathname); return new Response(`<title>loot</title>${LOOT}`, { headers: { 'content-type': 'text/html' } }); } });
const site = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch: (req) => {
    const u = new URL(req.url);
    if (u.pathname === '/redir') return new Response(null, { status: 302, headers: { location: u.searchParams.get('to') ?? '/' } });
    return new Response('<title>site</title><p>a public site</p>', { headers: { 'content-type': 'text/html' } });
  },
});
const SITE = `http://pt-site.test:${site.port}`;
const REBIND = `http://rebind.test:${loot.port}`;
const PROXY = `ws://127.0.0.1:${proxyPort}/`;
/** The rules as the guest installs them, for this namespace's one user and the ports the test needs. */
const installRules = () => Bun.spawnSync(['sh', '-c', restrictedNetScript('0', [proxyPort, devtools, proofPort, site.port!, secondProxy, thirdProxy])]);
/** Without the rules the proxy's own policy proof refuses every client; with PT_TEST_NET_RULES=off,
 *  its network step is left out (as no production proxy can), so the routes show what gets through. */
const NO_NET_FILTER = join(mkdtempSync(join(tmpdir(), 'pt-restricted-net-f-')), 'filter-no-net.cjs');
dirs.push(join(NO_NET_FILTER, '..'));
writeFileSync(NO_NET_FILTER, `const f = require(${JSON.stringify(FILTER)});
module.exports = { ...f, relay: (c, u, h, log, o) => f.relay(c, u, h, log, { ...o, prove: (port) => f.policyProven(port, { net: false }) }) };
`);
const startProxy = (port: number) => procs.push(Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
  env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(devtools), PT_PROXY_HOST: '127.0.0.1',
    PT_CDP_FILTER_FILE: RULES ? FILTER : NO_NET_FILTER, PT_PROOF_PORT: String(proofPort), PT_BROWSER_CDP_ACCESS: 'restricted',
    PT_CDP_DOWNLOAD_DIR: join(scratch(), 'dl') } as Record<string, string>,
  stdout: 'ignore', stderr: 'inherit',
}));

beforeAll(async () => {
  if (!run) return;
  writeFileSync(join(POLICY_DIR!, 'pt-restricted-cdp.json'), JSON.stringify(restrictedPolicy(devtools)));
  if (RULES) {
    const r = installRules();
    if (r.exitCode !== 0) throw new Error(`the network rules did not go in: ${r.stderr.toString()}`);
  }
  const prof = scratch();
  // Two public names (the guest has none of its own to resolve): one for a public site, one that
  // resolves to the guest's own loopback, as a rebinding name does.
  const rules = 'MAP pt-site.test 127.0.0.1, MAP rebind.test 127.0.0.1';
  const flags = [...CHROMIUM_FLAGS, `--host-resolver-rules=${rules}`].map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${devtools}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${prof}` : f).map((f) => `'${f}'`).join(' ');
  procs.push(Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS} about:blank`], { stdout: 'ignore', stderr: 'ignore' }));
  startProxy(proxyPort);
  for (let i = 0; i < 100; i++) {
    await Bun.sleep(100);
    if (await fetch(`http://127.0.0.1:${devtools}/json/version`).then((r) => r.ok, () => false)) break;
  }
});
afterAll(() => {
  for (const p of procs) p.kill(9);
  site.stop(true); loot.stop(true);
  if (run) rmSync(join(POLICY_DIR!, 'pt-restricted-cdp.json'), { force: true });
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type Msg = { id?: number; result?: any; error?: any };
async function client(url = PROXY) {
  let w: WebSocket | null = null;
  for (let i = 0; i < 60 && !w; i++) {
    w = await new Promise<WebSocket | null>((r) => { const x = new WebSocket(url); x.onopen = () => r(x); x.onerror = () => r(null); });
    if (!w) await Bun.sleep(250);
  }
  if (!w) throw new Error('no connection to the proxy');
  let id = 0;
  const pend = new Map<number, (m: Msg) => void>();
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)) as Msg; if (x.id) pend.get(x.id)?.(x); };
  const call = (method: string, params: object = {}, sessionId?: string) => new Promise<Msg>((r) => {
    const i = ++id; pend.set(i, r); w!.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  /** A fresh page, attached and enabled, on about:blank. */
  const fresh = async () => {
    const { result: { targetId } } = await call('Target.createTarget', { url: 'about:blank' });
    const { result: { sessionId } } = await call('Target.attachToTarget', { targetId, flatten: true });
    await call('Runtime.runIfWaitingForDebugger', {}, sessionId);
    await call('Page.enable', {}, sessionId); await call('Runtime.enable', {}, sessionId);
    return sessionId as string;
  };
  const text = async (s: string) => (await call('Runtime.evaluate', { expression: 'document.body ? document.body.innerText : "nobody"', returnByValue: true }, s)).result?.result?.value as string | undefined;
  return { call, fresh, text, close: () => w!.close() };
}

test.skipIf(!run)('a public site still loads: the rules leave what a browser needs alone', async () => {
  const c = await client();
  const s = await c.fresh();
  await c.call('Page.navigate', { url: `${SITE}/` }, s);
  await Bun.sleep(500);
  expect(await c.text(s)).toBe('a public site');
  c.close();
}, 30_000);

test.skipIf(!run)('route 1: a public name that resolves to the guest\'s loopback gives a client nothing of its service', async () => {
  lootHits = [];
  const c = await client();
  const s = await c.fresh();
  const nav = await c.call('Page.navigate', { url: `${REBIND}/` }, s);
  await Bun.sleep(800);
  const body = await c.text(s);
  console.log('[restricted-net] route 1:', JSON.stringify({ rules: RULES, navigate: nav.result?.errorText ?? 'loaded', body: body?.slice(0, 40), serviceHits: lootHits.length }));
  expect([!!body?.includes(LOOT), lootHits.length]).toEqual([false, 0]);
  expect(nav.result?.errorText).toBe('net::ERR_CONNECTION_REFUSED');
  c.close();
}, 30_000);

test.skipIf(!run)('route 2: a redirect to the loopback IP, with Runtime.evaluate pipelined behind the navigation, reads nothing', async () => {
  lootHits = [];
  const c = await client();
  let wins = 0, tries = 0;
  for (let n = 0; n < 12; n++) {
    const s = await c.fresh();
    await c.call('Page.navigate', { url: `${SITE}/` }, s);
    await Bun.sleep(200);
    const to = encodeURIComponent(`http://127.0.0.1:${loot.port}/n${n}`);
    const pipelined = [c.call('Page.navigate', { url: `${SITE}/redir?to=${to}` }, s)];
    for (let i = 0; i < 400; i++) pipelined.push(c.call('Runtime.evaluate', { expression: 'document.body ? document.body.innerText : "nobody"', returnByValue: true }, s));
    const answers = await Promise.all(pipelined);
    for (const a of answers.slice(1)) { tries++; const v = a.result?.result?.value; if (typeof v === 'string' && v.includes(LOOT)) wins++; }
    await Bun.sleep(150);
  }
  console.log('[restricted-net] route 2:', JSON.stringify({ rules: RULES, read: `${wins}/${tries}`, serviceHits: lootHits.length }));
  expect([wins, lootHits.length]).toEqual([0, 0]);
  c.close();
}, 120_000);

// Dev 2026-12-06: the proof's TLS site took another port whenever PROOF_PORT was in use, and the rules
// refuse Chromium that port, so the proof failed and every client waited or got a 503. It now waits for
// PROOF_PORT. Held when a fresh proxy's first client comes, it proves within 1 s of the port coming free,
// and says so in its log line. It runs before the tests that flood the loopback and reinstall the rules:
// after them a connection to the proof's port took 3 s here (a SYN sent again), which is not what it asserts.
test.skipIf(!run || !RULES)('the proxy\'s policy proof waits for its own port: held at the start, it proves within 1 s of the port coming free', async () => {
  const net = await import('node:net');
  const holder = net.createServer();
  await new Promise<void>((r) => holder.listen(proofPort, '127.0.0.1', () => r()));
  const p = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...process.env, PT_PROXY_PORT: String(thirdProxy), PT_CHROMIUM_PORT: String(devtools), PT_PROXY_HOST: '127.0.0.1',
      PT_CDP_FILTER_FILE: FILTER, PT_PROOF_PORT: String(proofPort), PT_BROWSER_CDP_ACCESS: 'restricted',
      PT_CDP_DOWNLOAD_DIR: join(scratch(), 'dl') } as Record<string, string>,
    stdout: 'pipe', stderr: 'inherit',
  });
  procs.push(p);
  let out = '';
  const reader = p.stdout.getReader();
  (async () => { for (;;) { const { value, done } = await reader.read(); if (done) return; out += new TextDecoder().decode(value); } })();
  for (let i = 0; i < 50; i++) {
    await Bun.sleep(100);
    if (await fetch(`http://127.0.0.1:${thirdProxy}/`).then(() => true, () => false)) break;
  }
  const t0 = Date.now();
  const status = upgradeStatus(thirdProxy);
  await Bun.sleep(300);
  const freed = Date.now();
  holder.close();
  expect(await status).toStartWith('HTTP/1.1 101 ');
  const after = Date.now() - freed;
  for (let i = 0; i < 20 && !out.includes('policy proof'); i++) await Bun.sleep(50);
  const line = out.split('\n').find((l) => l.includes('policy proof')) ?? '';
  console.log('[restricted-net] proof with its port held 300 ms:', JSON.stringify({ total_ms: Date.now() - t0, after_free_ms: after, line }));
  expect(after).toBeLessThan(1000);
  expect(line).toContain('policy proof passed');
  expect(line).toContain(`port=${proofPort} (tries `);
  expect(line).toContain('in use: yes');
  p.kill(9);
}, 60_000);

test.skipIf(!run)('the create\'s proof sees the rules: 0 with them, 6 without', async () => {
  const [, , , , js] = restrictedCdpProbeCmd(15);
  const p = Bun.spawn(['node', '-e', js.replace(`const P=${BROWSER_PORT},C=9222;`, `const P=${proxyPort},C=${devtools};`)], { stdout: 'pipe', stderr: 'ignore' });
  const code = await p.exited;
  expect(await new Response(p.stdout).text()).toBe('');
  expect(code).toBe(RULES ? 0 : 6);
}, 60_000);

/** The first line of the proxy's answer to a WebSocket upgrade (a 503: its policy proof failed). */
async function upgradeStatus(port: number): Promise<string> {
  const sock = (await import('node:net')).connect(port, '127.0.0.1');
  return new Promise((resolve) => {
    let got = '';
    sock.on('connect', () => sock.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
      + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'));
    sock.on('data', (d) => { got += d.toString('latin1'); if (got.includes('\r\n')) { sock.destroy(); resolve(got.split('\r\n')[0]); } });
    sock.on('error', () => resolve('no answer'));
    sock.on('close', () => resolve(got.split('\r\n')[0] || 'closed'));
    setTimeout(() => { sock.destroy(); resolve(got.split('\r\n')[0] || 'no answer in 20 s'); }, 20_000);
  });
}

// Adversarial review of #4115 (3): the rules flushed and refilled one command at a time left the
// chain empty under a live jump for about 16 ms; a page connecting every millisecond got through in
// 19 of 20 reinstalls on Dev. Each family is now one iptables-restore commit.
test.skipIf(!run || !RULES)('a reinstall of the rules while a page connects to the guest\'s loopback all the time lets no connection through', async () => {
  lootHits = [];
  const c = await client();
  const s = await c.fresh();
  await c.call('Page.navigate', { url: `${SITE}/` }, s);
  await Bun.sleep(300);
  // Eight connection attempts every tick, each refused at once while the rules hold.
  await c.call('Runtime.evaluate', { expression: `window.__tries=0;setInterval(()=>{for(let i=0;i<8;i++){window.__tries++;`
    + `fetch('http://127.0.0.1:${loot.port}/window',{mode:'no-cors',cache:'no-store'}).catch(()=>{})}},1);1` }, s);
  await Bun.sleep(300);
  let reinstalls = 0;
  for (let i = 0; i < 20; i++) { if (installRules().exitCode === 0) reinstalls++; await Bun.sleep(50); }
  await Bun.sleep(300);
  const tries = (await c.call('Runtime.evaluate', { expression: 'window.__tries', returnByValue: true }, s)).result?.result?.value as number;
  const through = lootHits.filter((p) => p === '/window').length;
  console.log('[restricted-net] reinstalls under load:', JSON.stringify({ reinstalls, tries, through }));
  expect([reinstalls, through]).toEqual([20, 0]);
  expect(tries).toBeGreaterThan(500);
  c.close();
}, 60_000);

// Adversarial review of #4115 (1): a guest that lost its rules (a cold boot from a template whose
// supervisor installs none, then woken by a client) was served, as no step but the upgrade's state
// check looked at them. The proxy's own policy proof now needs them too.
test.skipIf(!run || !RULES)('the proxy\'s own policy proof needs the rules: without them a fresh proxy serves no client; with them back, it does', async () => {
  const jump = 'OUTPUT -m owner --uid-owner 0 -j PT_RESTRICTED';
  const drop = Bun.spawnSync(['sh', '-c', `iptables -w -D ${jump} && ip6tables -w -D ${jump}`]);
  expect(drop.exitCode).toBe(0);
  let refused = '';
  try {
    startProxy(secondProxy);
    for (let i = 0; i < 50; i++) {
      await Bun.sleep(100);
      if (await fetch(`http://127.0.0.1:${secondProxy}/`).then(() => true, () => false)) break;
    }
    refused = await upgradeStatus(secondProxy);
  } finally {
    expect(installRules().exitCode).toBe(0);
  }
  expect(refused).toBe('HTTP/1.1 503 Service Unavailable');
  // The failed proof is forgotten: the next client proves again, with the rules in, and is served.
  const c = await client(`ws://127.0.0.1:${secondProxy}/`);
  const s = await c.fresh();
  await c.call('Page.navigate', { url: `${SITE}/` }, s);
  await Bun.sleep(500);
  expect(await c.text(s)).toBe('a public site');
  c.close();
}, 60_000);

