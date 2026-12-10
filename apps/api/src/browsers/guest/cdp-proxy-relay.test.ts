// The CDP proxy's relay (cdp-proxy.cjs part 4, "The relay's own cost"): what one read of either socket brings goes
// on in one write, a frame's header with its payload; a command's method is read from its first keys, and a command
// whose method is not there is read in full as before; a client's payload is unmasked a word at a time, to the
// bytes it sent at every length and alignment. The proxy runs as the guest runs it (node, its own process), with a
// preload that counts the writes its sockets hand the kernel (fixtures/count-writes.cjs), between a raw client (its
// own handshake and frames, so the test knows its port and masks) and a stand-in Chromium.

import { afterAll, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerWebSocket } from 'bun';

type Msg = { id?: number; method?: string; params?: any; sessionId?: string; result?: any };
let seen: { m: Msg; text: string }[] = [];
const keepers = new WeakSet<object>(), spoke = new WeakSet<object>();
const BURST = 40;
const fake = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(req, server): Response | undefined {
    if (new URL(req.url).pathname === '/json/version') {
      return Response.json({ Browser: 'Chrome/155.0.8059.84', webSocketDebuggerUrl: `ws://127.0.0.1:${fake.port}/devtools/browser/fake-id` });
    }
    return server.upgrade(req) ? undefined : new Response('', { status: 404 });
  },
  websocket: {
    maxPayloadLength: 64 * 1024 * 1024,
    message(ws: ServerWebSocket<undefined>, data) {
      const text = String(data), m = JSON.parse(text) as Msg;
      if (!spoke.has(ws)) {
        spoke.add(ws);
        if (m.method === 'Target.setDiscoverTargets' && !m.sessionId) {
          keepers.add(ws);
          // A page, so the keeper (part 5) opens none.
          ws.send(JSON.stringify({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'P0', type: 'page', url: 'about:blank' } } }));
        }
      }
      if (keepers.has(ws)) return void ws.send(JSON.stringify({ id: m.id, result: {} }));
      seen.push({ m, text });
      const answer = JSON.stringify({ id: m.id, result: m.method === 'Test.echo' ? { text } : {} });
      // A burst Chromium writes at once (events a page load sends together), then the answer.
      if (m.method === 'Test.burst') {
        return void ws.cork(() => {
          for (let i = 0; i < BURST; i++) ws.send(JSON.stringify({ method: 'Network.dataReceived', params: { requestId: `r${i}`, dataLength: i } }));
          ws.send(answer);
        });
      }
      ws.send(answer);
    },
  },
});

const dir = mkdtempSync(join(tmpdir(), 'pt-relay-'));
const WRITES = join(dir, 'writes.json');
const spawnProxy = (port: number) => Bun.spawn(['node', '--require', join(import.meta.dir, 'fixtures', 'count-writes.cjs'), join(import.meta.dir, 'cdp-proxy.cjs')], {
  env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(fake.port), PT_PROXY_HOST: '127.0.0.1', PT_BROWSER_FP: '', PT_BROWSER_FP_FILE: '/nonexistent',
    PT_CDP_FILTER_FILE: '/nonexistent', PT_CDP_DOWNLOAD_DIR: '', PT_BROWSER_ACTION_SPEED: '1', PT_TEST_WRITES_FILE: WRITES },
  stdout: 'ignore', stderr: 'inherit',
});
// A port something else on the machine listens on ends the proxy at once (EADDRINUSE): another, below Linux's
// ephemeral range (#3934).
let PORT = 0, proxy: ReturnType<typeof spawnProxy> | null = null;
for (let tries = 0; tries < 5 && !proxy; tries++) {
  PORT = 21000 + Math.floor(Math.random() * 8000);
  const p = spawnProxy(PORT);
  for (const end = Date.now() + 10_000; p.exitCode === null && Date.now() < end; await Bun.sleep(50)) {
    const up = await new Promise<boolean>((r) => { const s = connect(PORT, '127.0.0.1'); s.once('connect', () => { s.destroy(); r(true); }); s.once('error', () => r(false)); });
    // Ours, not another process on that port: still running once something answered there.
    if (up) { await Bun.sleep(200); if (p.exitCode === null) proxy = p; break; }
  }
  if (!proxy) p.kill(9);
}
afterAll(() => { proxy?.kill(9); fake.stop(true); rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { seen = []; });

const settle = () => Bun.sleep(150);
const until = async (f: () => boolean, ms = 3000) => { for (const end = Date.now() + ms; !f() && Date.now() < end;) await Bun.sleep(10); return f(); };
/** The writes the proxy's sockets with this remote port have handed the kernel so far (the preload's file, 20 ms old at most). */
const writes = async (port: number | undefined) => { await Bun.sleep(60); try { return JSON.parse(readFileSync(WRITES, 'utf8'))[String(port)] ?? 0; } catch { return 0; } };

/** A client of its own making: the handshake, masked frames it builds (so it picks the keys), and the
 *  text messages it is sent, read off the stream. */
async function rawClient() {
  let sock: Socket | null = null;
  for (let i = 0; i < 100 && !sock; i++) {
    const s = connect(PORT, '127.0.0.1');
    sock = await new Promise<Socket | null>((r) => { s.once('connect', () => r(s)); s.once('error', () => r(null)); });
    if (!sock) await Bun.sleep(50);
  }
  const s = sock!;
  const got: string[] = [];
  let buf = Buffer.alloc(0), open = false;
  const opened = new Promise<void>((resolve) => {
    s.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (!open) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        expect(buf.toString('latin1', 0, 13)).toBe('HTTP/1.1 101 ');
        buf = buf.subarray(end + 4); open = true; resolve();
      }
      for (;;) {
        if (buf.length < 2) return;
        let n = buf[1] & 127, o = 2;
        if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); o = 4; } else if (n === 127) { if (buf.length < 10) return; n = Number(buf.readBigUInt64BE(2)); o = 10; }
        if (buf.length < o + n) return;
        if ((buf[0] & 15) === 1) got.push(buf.toString('utf8', o, o + n));
        buf = buf.subarray(o + n);
      }
    });
  });
  s.write('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
  await opened;
  const frame = (text: string, key = Buffer.from([Math.random() * 256, Math.random() * 256, Math.random() * 256, Math.random() * 256])) => {
    const p = Buffer.from(text), n = p.length;
    const h = n < 126 ? Buffer.from([0x81, 128 | n]) : n < 65536 ? Buffer.from([0x81, 128 | 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x81, 128 | 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; })()]);
    return Buffer.concat([h, key, Buffer.from(p.map((b, i) => b ^ key[i & 3]))]);
  };
  return { port: s.localPort!, got, send: (...texts: string[]) => s.write(Buffer.concat(texts.map((t) => frame(t)))), close: () => s.destroy() };
}

test('what one read from Chromium brings reaches the client in one write, every message in order', async () => {
  const c = await rawClient();
  c.send(JSON.stringify({ id: 1, method: 'Test.echo', params: {} }));
  expect(await until(() => c.got.length === 1)).toBe(true);
  const before = await writes(c.port);
  c.send(JSON.stringify({ id: 2, method: 'Test.burst', params: {} }));
  expect(await until(() => c.got.length === 2 + BURST)).toBe(true);
  expect(c.got.slice(1).map((t) => JSON.parse(t))).toEqual([
    ...Array.from({ length: BURST }, (_, i) => ({ method: 'Network.dataReceived', params: { requestId: `r${i}`, dataLength: i } })), { id: 2, result: {} }]);
  // One write a read: 41 messages in one or two reads (one write a message before: 41).
  expect(await writes(c.port) - before).toBeLessThanOrEqual(2);
  c.close();
});

test('a client command reaches Chromium in one write: its frame\'s header with its payload', async () => {
  const c = await rawClient();
  c.send(JSON.stringify({ id: 1, method: 'Test.echo', params: {} }));
  expect(await until(() => c.got.length === 1)).toBe(true);
  const before = await writes(fake.port);
  for (let i = 2; i <= 11; i++) {
    c.send(JSON.stringify({ id: i, method: 'Test.echo', params: { i } }));
    expect(await until(() => c.got.length === i)).toBe(true);
  }
  // Ten commands, ten writes (twenty before: a header, then a payload).
  expect(await writes(fake.port) - before).toBe(10);
  c.close();
});

test('a command\'s method is read from its first keys, spaced or not; one whose method comes later is read in full, as before', async () => {
  const c = await rawClient();
  // Action speed (part 9) changes a PNG capture, so what reaches Chromium shows whether the proxy read it.
  c.send(
    '{"id":1,"method":"Page.captureScreenshot","params":{}}',
    '{"id": 2, "method": "Page.captureScreenshot", "params": {"format": "png"}}',
    '{"params":{},"sessionId":"S1","id":3,"method":"Page.captureScreenshot"}',
    '{"method":"Page.captureScreenshot","id":4}',
    '{"id":5,"method":"Runtime.evaluate","params":{"expression":"\\"Page.captureScreenshot\\""}}',
    '{"id":6,"params":{"method":"Page.captureScreenshot"},"method":"Runtime.evaluate"}',
  );
  expect(await until(() => c.got.length === 6)).toBe(true);
  const sent = (id: number) => seen.find((x) => x.m.id === id)!;
  expect(sent(1).m.params).toEqual({ optimizeForSpeed: true });
  expect(sent(2).m.params).toEqual({ format: 'png', optimizeForSpeed: true });
  expect(sent(3).m).toEqual({ id: 3, method: 'Page.captureScreenshot', params: { optimizeForSpeed: true }, sessionId: 'S1' });
  expect(sent(4).m.params).toEqual({ optimizeForSpeed: true });
  // Not a capture: as sent, byte for byte.
  expect(sent(5).text).toBe('{"id":5,"method":"Runtime.evaluate","params":{"expression":"\\"Page.captureScreenshot\\""}}');
  expect(sent(6).text).toBe('{"id":6,"params":{"method":"Page.captureScreenshot"},"method":"Runtime.evaluate"}');
  c.close();
});

test('a client payload unmasks to the bytes it sent at every length and alignment, several frames to a write', async () => {
  const c = await rawClient();
  const texts: string[] = [];
  // Lengths around every 4-byte phase and each header size (7, 16 and 64 bits), in frames sent together, so
  // payloads start at every offset of the proxy's buffer; multi-byte characters too.
  const pad = (n: number, ch: string) => { let s = ''; while (s.length < n) s += ch; return s.slice(0, n); };
  let id = 1;
  for (const n of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 63, 64, 65, 123, 124, 125, 126, 127, 65531, 65532, 65533, 65534, 65535, 65536, 65537, 1_000_003]) {
    texts.push(JSON.stringify({ id: id++, method: 'Test.echo', params: { s: pad(n, 'aé€😀') } }));
  }
  for (let i = 0; i < texts.length; i += 5) c.send(...texts.slice(i, i + 5));
  expect(await until(() => c.got.length === texts.length, 10_000)).toBe(true);
  for (const [i, t] of texts.entries()) expect(seen[i].text).toBe(t);
  c.close();
});
