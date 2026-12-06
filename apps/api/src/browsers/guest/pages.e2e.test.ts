// The page a client meets, run for real: a local Chromium started as the guest's supervisor starts it
// (image.ts CHROMIUM_FLAGS, CHROMIUM_START_URL, the fingerprint's switches) behind the guest's CDP
// proxy (cdp-proxy.cjs, part 5). The first page is a committed about:blank (a first page left on its
// empty document, URL '', made Playwright's connectOverCDP wait forever); a browser whose last page
// closed gets one back; a client that opens its own in time is not fought; and the keeper never
// touches a page a client has: a tab still loading, a tab on its empty document, a crashed tab.
// Skipped where no Chromium is found: set PT_TEST_CHROME, or have playwright's in its cache.

import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { CHROMIUM_FLAGS, CHROMIUM_START_URL, FINGERPRINT_FLAGS } from '../image';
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
const kills: (() => void)[] = [];
afterAll(() => { for (const k of kills) k(); });

type Client = { send: (method: string, params?: object, sessionId?: string) => Promise<any>; close: () => void };
async function cdp(url: string): Promise<Client> {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
  let id = 0; const pend = new Map<number, (r: any) => void>();
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => {
    const i = ++id; pend.set(i, (x) => r(x.result ?? x)); w.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  return { send, close: () => w.close() };
}

// Below the ephemeral range (32768+), where a port the kernel handed another socket can collide (#3934).
let port = 21000 + Math.floor(Math.random() * 4000);
/** A Chromium started as the supervisor starts it, and the guest's CDP proxy in front of it. */
async function guest() {
  const proxyPort = (port += 2), chromePort = proxyPort + 1;
  const profile = mkdtempSync(join(tmpdir(), 'pt-pages-test-'));
  const version = /(\d+\.\d+\.\d+\.\d+)/.exec(Bun.spawnSync([chrome!, '--version']).stdout.toString())![1];
  const env = { ...process.env, ...fingerprintEnv(fingerprintFor('pages', { country: 'US' }, version)) } as Record<string, string>;
  const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${chromePort}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
  const c = Bun.spawn(['sh', '-c', `TZ="\${PT_BROWSER_TZ:-UTC}" exec '${chrome}' ${flags} ${CHROMIUM_START_URL} ${FINGERPRINT_FLAGS}`], { env, stdout: 'ignore', stderr: 'ignore' });
  const p = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...env, PT_PROXY_PORT: String(proxyPort), PT_CHROMIUM_PORT: String(chromePort), PT_PROXY_HOST: '127.0.0.1' }, stdout: 'ignore', stderr: 'inherit',
  });
  kills.push(() => { p.kill(9); c.kill(9); rmSync(profile, { recursive: true, force: true }); });
  let client: Client | null = null;
  for (let i = 0; i < 100 && !client; i++) { await Bun.sleep(100); client = await cdp(`ws://127.0.0.1:${proxyPort}/`).catch(() => null); }
  expect(client).not.toBeNull();
  return { client: client!, connect: () => cdp(`ws://127.0.0.1:${proxyPort}/`) };
}

const pages = async (c: Client) => (await c.send('Target.getTargets')).targetInfos.filter((t: any) => t.type === 'page');
/** The page's main frame as the page itself has committed it (a URL-'' target has committed nothing). */
async function frameUrl(c: Client, targetId: string) {
  const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
  const tree = await c.send('Page.getFrameTree', {}, sessionId);
  await c.send('Target.detachFromTarget', { sessionId });
  return tree.frameTree.frame.url as string;
}
async function waitFor<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms: number): Promise<T> {
  const end = Date.now() + ms;
  let v = await read();
  while (!ok(v) && Date.now() < end) { await Bun.sleep(100); v = await read(); }
  return v;
}

test.skipIf(!chrome)('the first page a client meets is a committed about:blank, never the New Tab page or an empty document', async () => {
  const { client } = await guest();
  const first = await waitFor(() => pages(client), (p) => p.length > 0 && p[0].url !== '', 5000);
  expect(first.map((t: any) => t.url)).toEqual(['about:blank']);
  expect(await frameUrl(client, first[0].targetId)).toBe('about:blank');
  client.close();
}, 30_000);

test.skipIf(!chrome)('the last page closed comes back as about:blank after a second; a client that opens its own in time is not fought', async () => {
  const { client } = await guest();
  const [first] = await waitFor(() => pages(client), (p) => p.length > 0, 5000);
  await client.send('Target.closeTarget', { targetId: first.targetId });
  await Bun.sleep(300);
  expect(await pages(client)).toHaveLength(0);
  const back = await waitFor(() => pages(client), (p) => p.length > 0 && p[0].url === 'about:blank', 3000);
  expect(back.map((t: any) => t.url)).toEqual(['about:blank']);
  expect(await frameUrl(client, back[0].targetId)).toBe('about:blank');

  // Closing the last page and opening another within the second: only the client's page, not two.
  await client.send('Target.closeTarget', { targetId: back[0].targetId });
  await Bun.sleep(150);
  const { targetId: mine } = await client.send('Target.createTarget', { url: 'about:blank#mine' });
  await Bun.sleep(2000);
  expect((await pages(client)).map((t: any) => t.targetId)).toEqual([mine]);
  client.close();
}, 30_000);

/** A local site: `/` links nowhere, `/slow` answers after `ms`. */
function site(ms: number) {
  const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async (req) => {
    if (new URL(req.url).pathname === '/slow') await Bun.sleep(ms);
    return new Response('<title>t</title><p>hi</p>', { headers: { 'content-type': 'text/html' } });
  } });
  kills.push(() => srv.stop(true));
  return `http://127.0.0.1:${srv.port}`;
}

test.skipIf(!chrome)('a tab still loading after its opener closed (URL \'\' or about:blank, no opener) is never closed, a client connecting or not', async () => {
  const { client, connect } = await guest();
  const [first] = await waitFor(() => pages(client), (p) => p.length > 0, 5000);
  const origin = site(4000);
  const { targetId: opener } = await client.send('Target.createTarget', { url: `${origin}/` });
  // The opener's own document, committed: a target names its navigation's URL from the start, and a
  // window.open from the empty document before it loses its tab's navigation once the opener commits.
  await waitFor(() => frameUrl(client, opener), (u) => u.startsWith(origin), 5000);
  await client.send('Target.closeTarget', { targetId: first.targetId });
  // A target=_blank click: the new tab is on its empty document until its page arrives; then its opener
  // closes. Chromium names that tab '' or about:blank as timing goes (7 and 8 runs in 15 with no proxy).
  const { sessionId } = await client.send('Target.attachToTarget', { targetId: opener, flatten: true });
  await client.send('Runtime.evaluate', { expression: `window.open('/slow', '_blank'); 1`, userGesture: true }, sessionId);
  const loading = await waitFor(() => pages(client), (p) => p.some((t: any) => t.targetId !== opener), 3000);
  const tab = loading.find((t: any) => t.targetId !== opener)!;
  await client.send('Target.closeTarget', { targetId: opener });
  const alone = await waitFor(() => pages(client), (p) => p.length === 1, 2000);
  expect(alone.map((t: any) => [t.targetId, t.openerId ?? null])).toEqual([[tab.targetId, null]]);
  expect(['', 'about:blank']).toContain(alone[0].url);
  client.close();
  // Past the old 1.5 s "stuck" mark, a client connects; the tab stays, and its page arrives.
  await Bun.sleep(1800);
  const next = await connect();
  const done = await waitFor(() => pages(next), (p) => p.some((t: any) => t.url === `${origin}/slow`), 5000);
  expect(done.map((t: any) => [t.targetId, t.url])).toEqual([[tab.targetId, `${origin}/slow`]]);
  next.close();
}, 30_000);

test.skipIf(!chrome)('clients connecting at once never open or close a page, even beside a tab on its empty document', async () => {
  const { client, connect } = await guest();
  const [first] = await waitFor(() => pages(client), (p) => p.length > 0, 5000);
  // A tab whose first load was cancelled: a server that never answers holds it; stopping it leaves URL ''.
  const hole = net.createServer((s) => { s.on('error', () => {}); }).listen(0, '127.0.0.1');
  kills.push(() => hole.close());
  await new Promise((r) => hole.once('listening', r));
  const { targetId: stuck } = await client.send('Target.createTarget', { url: `http://127.0.0.1:${(hole.address() as net.AddressInfo).port}/` });
  await Bun.sleep(300);
  const { sessionId } = await client.send('Target.attachToTarget', { targetId: stuck, flatten: true });
  await client.send('Page.stopLoading', {}, sessionId);
  await client.send('Target.detachFromTarget', { sessionId });
  await client.send('Target.closeTarget', { targetId: first.targetId });
  await waitFor(() => pages(client), (p) => p.length === 1 && p[0].url === '', 2000);
  await Bun.sleep(1800);
  const many = await Promise.all(Array.from({ length: 5 }, () => connect()));
  await Bun.sleep(2500);
  expect((await pages(client)).map((t: any) => [t.targetId, t.url])).toEqual([[stuck, '']]);
  for (const c of [client, ...many]) c.close();
}, 30_000);

test.skipIf(!chrome)('a crashed tab is still a tab: no second page opens beside it', async () => {
  const { client } = await guest();
  const [first] = await waitFor(() => pages(client), (p) => p.length > 0, 5000);
  const { sessionId } = await client.send('Target.attachToTarget', { targetId: first.targetId, flatten: true });
  void client.send('Page.crash', {}, sessionId);
  await Bun.sleep(2500);
  expect((await pages(client)).map((t: any) => t.targetId)).toEqual([first.targetId]);
  client.close();
}, 30_000);
