// The end of a raw TCP socket: does the other side get every byte, whatever it says and however long it takes, and is
// what waits for it bounded? Real sockets; the reader has the small receive buffer of the CI machines, so most of the
// 4 MiB are still with the kernel of the sender when that one ends.
import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Socket } from 'bun';
import { loadOrMakeIdentity } from './cpTls';
import { endAfterDelivery, endsWaiting, ENDING_MAX, type Ending } from './endSocket';
import { prepareGuestWebSocket } from './guestWebSocket';
import { ciReceiveBuffer } from './receiveBuffer.fixture';
import { prepareTcpTunnel } from './tcpTunnel';
import type { ClientSocket } from './wsProxy';

const SIZE = 4 * 1024 * 1024, WAIT = 300;
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) try { cleanups.pop()!(); } catch {} });
async function until(cond: () => boolean, ms = 5000) { for (const end = Date.now() + ms; !cond() && Date.now() < end;) await Bun.sleep(5); }

/** Writes `size` bytes to a port, then ends as told. `gone` is when its own socket closed. */
async function sender(port: number, size: number, end: (s: Socket<any>) => Ending | void, hostname = '127.0.0.1', tls = false) {
  const me = { gone: 0, dropped: 0, socket: undefined as unknown as Socket<any> };
  let left = size, ending: Ending | void;
  const push = (s: Socket<any>) => { while (left) { const n = s.write(new Uint8Array(Math.min(left, 1 << 20))); if (n <= 0) return; left -= n; } ending ??= end(s); };
  me.socket = await Bun.connect({ hostname, port, ...(tls && { tls: { rejectUnauthorized: false } }), socket: {
    ...(tls ? { open() {}, handshake: push } : { open: push }), drain: push, data(_s, b) { me.dropped += b.byteLength; ending?.drop(b); }, close() { ending?.closed(); me.gone = performance.now(); },
  } });
  cleanups.push(() => me.socket.terminate());   // it must not take a place in the next test
  return me;
}

const block = new Uint8Array(1 << 20);
/** Sends as fast as the other side takes it, for ever. */
const pour = (s: Socket<any>) => { while (s.write(block) === block.length); };

/** Reads one piece, then does something else for `pause` ms. */
function reader(opts: { answers?: boolean; pours?: boolean; hostname?: string; pause(got: number): number }) {
  const saw = { got: 0, end: '' };
  const l = Bun.listen({ hostname: opts.hostname ?? '127.0.0.1', port: 0, socket: {
    open(s) { ciReceiveBuffer(s); s.pause(); setTimeout(() => s.resume(), 50); if (opts.pours) pour(s); },
    drain(s) { if (opts.pours) pour(s); },
    data(s, b) { saw.got += b.byteLength; if (opts.answers) s.write('ok'); s.pause(); setTimeout(() => s.resume(), opts.pause(saw.got)); },
    close(_s, e) { saw.end = e ? String((e as Error & { code?: string }).code ?? e) : 'normal'; },
  } });
  cleanups.push(() => l.stop(true));
  return { port: l.port, saw };
}

test.skipIf(process.platform !== 'linux')('a plain end() loses what a reader that answers has not got yet: why this file exists', async () => {
  const r = reader({ answers: true, pause: () => 5 });
  await sender(r.port, SIZE, (s) => { s.end(); });
  await until(() => r.saw.end !== '');
  expect(r.saw.got).toBeLessThan(SIZE);
});

let slept = false;
for (const [who, opts] of Object.entries<Parameters<typeof reader>[0]>({
  'a reader that answers': { answers: true, pause: () => 5 },
  'a reader that answers and takes longer than the wait': { answers: true, hostname: '::1', pause: () => 120 },   // IPv6 is a table of its own
  'a reader that sends for ever and takes longer than the wait': { pours: true, pause: () => 120 },
  'a silent reader that takes longer than the wait': { pause: () => 120 },
  'a silent reader that stops for longer than the wait': { pause: (got: number) => (got > SIZE / 4 && !slept ? (slept = true, WAIT * 3) : 5) },
})) {
  test.skipIf(process.platform !== 'linux')(`${who} gets every byte and a normal end`, async () => {
    const r = reader(opts), t0 = performance.now();
    await sender(r.port, SIZE, (s) => endAfterDelivery(s, 'reader', { stallMs: WAIT }), opts.hostname);
    await until(() => r.saw.end !== '', 8000);
    expect(r.saw).toEqual({ got: SIZE, end: 'normal' });
    if (who.includes('longer')) expect(performance.now() - t0).toBeGreaterThan(WAIT * 2);
  });
}

// Its kernel has the last 256 KiB long before it has read them. A socket closed by then answers its next write with a reset.
const strict = `
import socket, threading, time
l = socket.create_server(('127.0.0.1', 0)); print(l.getsockname()[1], flush=True); c, got, failed = l.accept()[0], 0, threading.Event()
def stream():
    try:
        while True: c.sendall(bytes(1 << 18))
    except OSError: failed.set()
threading.Thread(target=stream, daemon=True).start()
while not failed.is_set():
    b = c.recv(1 << 14)
    if not b: break
    got += len(b); time.sleep(.1 if got > ${SIZE - (1 << 18)} else 0)
print(got, 'gave up' if failed.is_set() else 'normal end', flush=True)
`;
test.skipIf(process.platform !== 'linux')('a program that streams, reads slowly and gives up at its first failed write gets every byte and a normal end', async () => {
  const p = Bun.spawn(['python3', '-c', strict], { stdout: 'pipe' }), lines = p.stdout.pipeThrough(new TextDecoderStream()).getReader();
  cleanups.push(() => p.kill());
  await sender(Number((await lines.read()).value), SIZE, (s) => endAfterDelivery(s, 'reader', { stallMs: WAIT * 10 }));
  expect((await lines.read()).value).toBe(`${SIZE} normal end\n`);
});

test.skipIf(process.platform !== 'linux')('a reader that takes its last bytes in crumbs cannot hold a socket for ever, and the log says what it had not taken', async () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {}), t0 = performance.now();
  cleanups.push(() => warn.mockRestore());
  const r = reader({ pause: () => 250 }), s = await sender(r.port, SIZE, (s) => endAfterDelivery(s, 'reader', { maxMs: WAIT * 2 }));
  await until(() => s.gone > 0);
  expect(s.gone - t0).toBeGreaterThan(WAIT * 2);
  expect(warn.mock.calls.flat().join()).toMatch(/reader: closed with \d{6,} bytes not delivered yet, \d s after the last progress, \d s after its end/);
  await until(() => r.saw.end !== '', 8000);
  expect(r.saw).toEqual({ got: SIZE, end: 'normal' });   // it says nothing, so the kernel goes on delivering
});

test('a program that does not close is let go after the wait, and one that sends for ever is not read at full speed until then', async () => {
  let sent = 0, stopped = false;
  const quiet = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, socket: { data() {}, end() {} } });
  const count = (s: Socket<any>) => { for (;;) { const n = s.write(block); if (n <= 0) return; sent += n; if (n < block.length) return; } };
  const endless = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, socket: { open: count, drain: count, data() {}, end() {}, close() { stopped = true; } } });
  cleanups.push(() => quiet.stop(true), () => endless.stop(true));
  const t0 = performance.now();
  const [a, b] = await Promise.all([quiet.port, endless.port].map((port) => sender(port, 1000, (s) => endAfterDelivery(s, 'reader', { stallMs: WAIT * 5 }))));
  await until(() => a!.gone > 0 && stopped);
  for (const x of [a!, b!]) {
    expect(x.gone - t0).toBeGreaterThan(WAIT * 5);
    expect(x.gone - t0).toBeLessThan(WAIT * 10);
  }
  expect(sent).toBeLessThan(32 * 1024 * 1024);
});

test('however many programs send for ever, only a few at a time are read for nobody', async () => {
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, socket: { open: pour, drain: pour, data() {}, end() {} } });
  cleanups.push(() => l.stop(true));
  const all = await Promise.all(Array.from({ length: 128 }, () => sender(l.port, 10, (s) => { ciReceiveBuffer(s); return endAfterDelivery(s, 'reader'); })));
  await Bun.sleep(1200);   // two or three looks, with 32 turns each
  const again = all.filter((x) => x.dropped > 2 << 20).length;   // the first turn is over before that
  expect(again).toBeGreaterThan(0);
  expect(again).toBeLessThanOrEqual(96);
});

test('only so many sockets wait: one more is closed at once, and there is room again when the others have closed', async () => {
  const held: Socket<any>[] = [];
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, socket: { open(s) { held.push(s); }, data() {}, end() {} } });
  cleanups.push(() => l.stop(true));
  const one = () => sender(l.port, 10, (s) => endAfterDelivery(s, 'reader'));
  const all = await Promise.all(Array.from({ length: ENDING_MAX }, one));
  await until(() => held.length === ENDING_MAX);
  expect(all.filter((x) => x.gone).length).toBe(0);
  expect((await one()).gone).toBeGreaterThan(0);
  // Over TLS, end() alone would wait for the other side for ever.
  const id = loadOrMakeIdentity(mkdtempSync(join(tmpdir(), 'pt-end-')));
  const secure = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, tls: { cert: id.certPem, key: id.keyPem }, socket: { data() {}, end() {} } });
  cleanups.push(() => secure.stop(true));
  const overTls = await sender(secure.port, 10, (s) => endAfterDelivery(s, 'reader'), undefined, true);
  await until(() => overTls.gone > 0, 1000);
  expect(overTls.gone).toBeGreaterThan(0);
  for (const s of held.splice(0)) s.end();
  await until(() => all.every((x) => x.gone));
  const next = await one();
  await Bun.sleep(20);
  expect(next.gone).toBe(0);
  for (const s of held) s.end();
  await until(() => next.gone > 0);
});

for (const [who, prepare] of Object.entries({
  'the TCP tunnel': (port: number) => prepareTcpTunnel({ hostname: '127.0.0.1', port }),
  'the WebSocket leg': (port: number) => prepareGuestWebSocket({ hostname: '127.0.0.1', port, pathAndQs: '/', headers: {} }, { maxMessageBytes: 1 << 20 }),
})) {
  test(`${who} gives its place back as soon as the guest has closed`, async () => {
    const guest = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req, s) => (s.upgrade(req) ? undefined : new Response('no')), websocket: { message() {} } });
    cleanups.push(() => guest.stop(true));
    const p = await prepare(guest.port!);
    p.attach({ data: {}, send: () => 1, close() {} } as unknown as ClientSocket);
    p.close(1000, 'client closed');
    expect(endsWaiting()).toBe(1);
    await until(() => endsWaiting() === 0, 1000);
    expect(endsWaiting()).toBe(0);
  });
}
