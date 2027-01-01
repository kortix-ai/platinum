// Direct TCP ingress on the host, proved with real sockets: a client connects to
// the public port on this edge and talks to a real guest listener, with no
// control plane in the byte path. The control plane is a fake bindings feed.
import { test, expect, afterEach } from 'bun:test';
import { createDirectTcp, DIRECT_TCP_KEEPALIVE_MS, type DirectBinding, type DirectReport } from './directTcp';
import { unfinished } from './endSocket';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) try { cleanups.pop()!(); } catch {} });

const freePort = () => { const l = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } }); const p = l.port; l.stop(true); return p; };

/** A guest that echoes, prefixed, and records what it received. */
function echoGuest() {
  const got: Uint8Array[] = [];
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: {
    data(s, b) { got.push(b.slice()); s.write(new TextEncoder().encode('echo:' + new TextDecoder().decode(b))); },
  } });
  cleanups.push(() => l.stop(true));
  return { port: l.port, got: () => new TextDecoder().decode(Buffer.concat(got)) };
}

/** Connect, send, and collect what comes back for `ms`. */
async function roundTrip(port: number, send: string, ms = 300): Promise<string> {
  const chunks: Uint8Array[] = [];
  const s = await Bun.connect({ hostname: '127.0.0.1', port, socket: { data(_s, b) { chunks.push(b.slice()); } } });
  s.write(send);
  await Bun.sleep(ms);
  s.end();
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function binding(over: Partial<DirectBinding> & { port: number; public_port: number }): DirectBinding {
  return { sbx_id: 'sbx_TEST1', internal_ip: '127.0.0.1', state: 'running', auto_resume: true, proxy_protocol: false, ...over };
}

test('a client on the public port reaches the guest and back, with the control plane only asked for bindings', async () => {
  const guest = echoGuest(), open = unfinished.size;
  const pub = freePort();
  const reports: DirectReport[] = [];
  const d = createDirectTcp({ hostname: '127.0.0.1', log: () => {},
    fetchBindings: async (r) => { reports.push(r); return [binding({ port: guest.port, public_port: pub })]; } });
  cleanups.push(() => d.stop());
  await d.refresh();
  expect(await roundTrip(pub, 'hello')).toBe('echo:hello');
  // The next poll reports the connection: one opened, for this sandbox.
  await d.refresh();
  expect(reports.at(-1)!.opened).toEqual({ sbx_TEST1: 1 });
  for (let i = 0; i < 40 && unfinished.size > open; i++) await Bun.sleep(25);
  expect(unfinished.size).toBeLessThanOrEqual(open);   // it has closed
});

test('proxy_protocol: the guest reads a PROXY v1 line with the client address before the client bytes', async () => {
  const guest = echoGuest();
  const pub = freePort();
  const d = createDirectTcp({ hostname: '127.0.0.1', log: () => {},
    fetchBindings: async () => [binding({ port: guest.port, public_port: pub, proxy_protocol: true })] });
  cleanups.push(() => d.stop());
  await d.refresh();
  await roundTrip(pub, 'hi');
  expect(guest.got()).toMatch(new RegExp(`^PROXY TCP4 127\\.0\\.0\\.1 127\\.0\\.0\\.1 \\d+ ${pub}\\r\\nhi$`));
});

test('a failed bindings poll keeps the listener: a control-plane outage does not drop players', async () => {
  const guest = echoGuest();
  const pub = freePort();
  let up = true;
  const d = createDirectTcp({ hostname: '127.0.0.1', log: () => {},
    fetchBindings: async () => { if (!up) throw new Error('control plane down'); return [binding({ port: guest.port, public_port: pub })]; } });
  cleanups.push(() => d.stop());
  await d.refresh();
  up = false;
  await d.refresh();
  expect(d.stats().listeners).toBe(1);
  expect(await roundTrip(pub, 'still')).toBe('echo:still');
});

test('an exposure the control plane stops listing is closed, and its port refuses new clients', async () => {
  const guest = echoGuest();
  const pub = freePort();
  let list = [binding({ port: guest.port, public_port: pub })];
  const d = createDirectTcp({ hostname: '127.0.0.1', log: () => {}, fetchBindings: async () => list });
  cleanups.push(() => d.stop());
  await d.refresh();
  list = [];
  await d.refresh();
  expect(d.stats().listeners).toBe(0);
  await expect(Bun.connect({ hostname: '127.0.0.1', port: pub, socket: { data() {} } })).rejects.toThrow();
});

test('a stopped sandbox with auto_resume is woken by the first connection, then reached', async () => {
  const guest = echoGuest();
  const pub = freePort();
  let woke = 0;
  const d = createDirectTcp({ hostname: '127.0.0.1', log: () => {},
    fetchBindings: async () => [binding({ port: guest.port, public_port: pub, state: 'stopped', internal_ip: null })],
    wake: async () => { woke++; return '127.0.0.1'; } });
  cleanups.push(() => d.stop());
  await d.refresh();
  expect(await roundTrip(pub, 'wake')).toBe('echo:wake');
  expect(woke).toBe(1);
});

test('a stopped sandbox WITHOUT auto_resume is refused, and nothing is woken', async () => {
  const pub = freePort();
  let woke = 0;
  const d = createDirectTcp({ hostname: '127.0.0.1', log: () => {},
    fetchBindings: async () => [binding({ port: 1, public_port: pub, state: 'stopped', internal_ip: null, auto_resume: false })],
    wake: async () => { woke++; return '127.0.0.1'; } });
  cleanups.push(() => d.stop());
  await d.refresh();
  expect(await roundTrip(pub, 'x', 200)).toBe('');
  expect(woke).toBe(0);
});

test('one client address cannot hold more than maxConnsPerIp connections on a port', async () => {
  const guest = echoGuest();
  const pub = freePort();
  const d = createDirectTcp({ hostname: '127.0.0.1', log: () => {}, maxConnsPerIp: 2,
    fetchBindings: async () => [binding({ port: guest.port, public_port: pub })] });
  cleanups.push(() => d.stop());
  await d.refresh();
  const held = await Promise.all([0, 1].map(() => Bun.connect({ hostname: '127.0.0.1', port: pub, socket: { data() {} } })));
  cleanups.push(() => held.forEach((s) => s.end()));
  await Bun.sleep(100);
  expect(d.stats().connections).toBe(2);
  expect(await roundTrip(pub, 'third', 200)).toBe('');
});

test('a large guest burst reaches a slow client intact (backpressure, not loss)', async () => {
  const size = 8 << 20;
  const body = new Uint8Array(size).map((_, i) => i & 0xff);
  // The guest writes the whole burst, continuing on drain after each short write.
  let sent = 0;
  const push = (s: { write(b: Uint8Array): number }) => { while (sent < size) { const n = s.write(body.subarray(sent)); sent += Math.max(n, 0); if (n <= 0) return; } };
  const g = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data(s) { push(s); }, drain(s) { push(s); } } });
  cleanups.push(() => g.stop(true));
  const pub = freePort();
  const d = createDirectTcp({ hostname: '127.0.0.1', log: () => {}, fetchBindings: async () => [binding({ port: g.port, public_port: pub })] });
  cleanups.push(() => d.stop());
  await d.refresh();
  let got = 0;
  const s = await Bun.connect({ hostname: '127.0.0.1', port: pub, socket: {
    open(sock) { sock.pause(); setTimeout(() => sock.resume(), 300); },
    data(_s, b) { got += b.byteLength; },
  } });
  s.write('go');
  for (let i = 0; i < 200 && got < size; i++) await Bun.sleep(25);
  s.end();
  expect(got).toBe(size);
});

test('every accepted direct-TCP client gets TCP keepalive before its guest leg is dialled', () => {
  // A client that vanished without a FIN held its slot of the port's 256 (and its IP's 64) forever.
  const src = readFileSync(join(import.meta.dir, 'directTcp.ts'), 'utf8');
  const open = src.indexOf('open(client) {');
  const keep = src.indexOf('client.setKeepAlive(true, DIRECT_TCP_KEEPALIVE_MS)', open);
  const dial = src.indexOf('void connectGuest(c)', open);
  expect(open).toBeGreaterThan(0);
  expect(keep).toBeGreaterThan(open);
  expect(dial).toBeGreaterThan(keep);
  expect(DIRECT_TCP_KEEPALIVE_MS).toBeGreaterThanOrEqual(30_000);
});
