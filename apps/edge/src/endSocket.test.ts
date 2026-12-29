// The end of a raw TCP socket: does the other side get every byte, whatever it says and however long it takes, and is
// what waits for it bounded? Real sockets; the reader has the small receive buffer of the CI machines, so most of the
// 4 MiB are still with the kernel of the sender when that one ends.
import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, promises as files, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Socket } from 'bun';
import { loadOrMakeIdentity } from './cpTls';
import { ALL_AT_ONCE, endAfterDelivery, ENDING_MAX, ENDING_MAX_EACH, END_STALL_MS, endsWaiting, PAUSED_MAX, TURN_ALL, TURN_EACH, type Ending } from './endSocket';
import { ciReceiveBuffer } from './receiveBuffer.fixture';

const SIZE = 4 * 1024 * 1024, WAIT = 300;
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) try { cleanups.pop()!(); } catch {} });
async function until(cond: () => boolean) { for (const end = Date.now() + 20_000; !cond() && Date.now() < end;) await Bun.sleep(5); }
/** Elsewhere the kernel has no such table, and macOS closes a paused socket whose own side has ended. */
const onLinux = (name: string, run: () => Promise<void>) => test.skipIf(process.platform !== 'linux')(name, run, 30_000);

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

/** `n` sockets that have ended, each to a program that says nothing and never closes. `e` is what its handlers would call,
 *  `log` how it was paused and resumed since. `before`: what is done to it before its end. */
async function ended(n: number, opts: Parameters<typeof endAfterDelivery>[2] = { stallMs: 60_000 }, who: (i: number) => string = () => 'reader', before?: (s: Socket<any>) => void) {
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, socket: { data() {}, end() {} } });
  cleanups.push(() => l.stop(true));
  return Promise.all(Array.from({ length: n }, async (_, i) => {
    let e!: Ending;
    const me = Object.assign(await sender(l.port, 10, (s) => { before?.(s); return (e = endAfterDelivery(s, who(i), opts)); }), { e, log: '' });
    for (const what of ['pause', 'resume'] as const) { const plain = me.socket[what]; me.socket[what] = () => { me.log += what[0]; return plain.call(me.socket); }; }
    return me;
  }));
}
/** drop() only counts them. */
const mib = (n: number) => ({ byteLength: n * (1 << 20) }) as Uint8Array;

const block = new Uint8Array(1 << 20);

/** Reads one piece, then does something else for `pause` ms. It sends `pours` MiB meanwhile, as fast as they are taken. */
function reader(opts: { answers?: boolean; pours?: number; hostname?: string; pause(got: number): number }) {
  const saw = { got: 0, end: '' };
  let left = (opts.pours ?? 0) * (1 << 20);
  const send = (s: Socket<any>) => { while (left) { const n = s.write(block.subarray(0, left)); if (n <= 0) return; left -= n; } };
  const l = Bun.listen({ hostname: opts.hostname ?? '127.0.0.1', port: 0, socket: {
    open(s) { ciReceiveBuffer(s); s.pause(); setTimeout(() => s.resume(), 50); send(s); },
    drain: send,
    data(s, b) { saw.got += b.byteLength; if (opts.answers) s.write('ok'); s.pause(); setTimeout(() => s.resume(), opts.pause(saw.got)); },
    close(_s, e) { saw.end = e ? String((e as Error & { code?: string }).code ?? e) : 'normal'; },
  } });
  cleanups.push(() => l.stop(true));
  return { port: l.port, saw };
}

onLinux('a plain end() loses what a reader that answers has not got yet: why this file exists', async () => {
  const r = reader({ answers: true, pause: () => 5 });
  await sender(r.port, SIZE, (s) => { s.end(); });
  await until(() => r.saw.end !== '');
  expect(r.saw.got).toBeLessThan(SIZE);
});

let slept = false;
for (const [who, opts] of Object.entries<Parameters<typeof reader>[0]>({
  'a reader that answers': { answers: true, pause: () => 5 },
  'a reader that answers and takes longer than the wait': { answers: true, hostname: '::1', pause: () => 120 },   // IPv6 is a table of its own
  'a reader that sends for ever and takes longer than the wait': { pours: Infinity, pause: () => 120 },
  'a silent reader that takes longer than the wait': { pause: () => 120 },
  'a silent reader that stops for longer than the wait': { pause: (got: number) => (got > SIZE / 4 && !slept ? (slept = true, WAIT * 3) : 5) },
})) {
  onLinux(`${who} gets every byte and a normal end`, async () => {
    const r = reader(opts), t0 = performance.now();
    await sender(r.port, SIZE, (s) => endAfterDelivery(s, 'reader', { stallMs: WAIT }), opts.hostname);
    await until(() => r.saw.end !== '');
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
onLinux('a program that streams, reads slowly and gives up at its first failed write gets every byte and a normal end', async () => {
  const p = Bun.spawn(['python3', '-c', strict], { stdout: 'pipe' }), lines = p.stdout.pipeThrough(new TextDecoderStream()).getReader();
  cleanups.push(() => p.kill());
  await sender(Number((await lines.read()).value), SIZE, (s) => endAfterDelivery(s, 'reader', { stallMs: WAIT * 10 }));
  expect((await lines.read()).value).toBe(`${SIZE} normal end\n`);
});

onLinux('a reader that takes its last bytes in crumbs cannot hold a socket for ever, and the log says what it had not taken', async () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {}), t0 = performance.now();
  cleanups.push(() => warn.mockRestore());
  let pause = 1000;
  const r = reader({ pause: () => pause }), s = await sender(r.port, SIZE, (s) => endAfterDelivery(s, 'reader', { maxMs: WAIT * 2 }));
  await until(() => s.gone > 0);
  pause = 5;
  expect(s.gone - t0).toBeGreaterThan(WAIT * 2);
  expect(warn.mock.calls.flat().join()).toMatch(/reader: closed with \d{6,} bytes not delivered yet, \d s after the last progress, \d s after its end/);
  await until(() => r.saw.end !== '');
  expect(r.saw).toEqual({ got: SIZE, end: 'normal' });   // it says nothing, so the kernel goes on delivering
});

onLinux('a program that does not close is let go after the wait, and one that sends for ever is not read at full speed until then', async () => {
  let sent = 0, stopped = false;
  const quiet = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, socket: { data() {}, end() {} } });
  const count = (s: Socket<any>) => { for (;;) { const n = s.write(block); if (n <= 0) return; sent += n; if (n < block.length) return; } };
  const endless = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, socket: { open: count, drain: count, data() {}, end() {}, close() { stopped = true; } } });
  cleanups.push(() => quiet.stop(true), () => endless.stop(true));
  const t0 = performance.now();
  const [a, b] = await Promise.all([quiet.port, endless.port].map((port) => sender(port, 1000, (s) => endAfterDelivery(s, 'reader', { stallMs: WAIT * 5 }))));
  await until(() => a!.gone > 0 && stopped);
  for (const x of [a!, b!]) expect(x.gone - t0).toBeGreaterThan(WAIT * 5);
  expect(sent / (b!.gone - t0)).toBeLessThan(100_000);   // bytes per ms
});

onLinux('a socket that sends more than it may is paused until the next turn, and once it is closed nothing is done to it any more', async () => {
  const [a, b] = await ended(2);
  a!.e.drop(mib(6)); a!.e.drop(mib(4));
  expect(a!.log).toBe('');
  a!.e.drop(mib(1));
  expect(a!.log).toBe('p');
  await until(() => a!.log === 'pr');
  a!.e.drop(mib(9));
  b!.e.drop(mib(11)); b!.e.closed(); b!.e.drop(mib(11));
  await Bun.sleep(700);
  expect([a!.log, b!.log]).toEqual(['pr', 'p']);
});

onLinux('many programs that end at the same moment and still send a few MB: each gets every byte and a normal end', async () => {
  const all = Array.from({ length: PAUSED_MAX * 2 }, () => reader({ pours: 5, pause: () => 5 }));
  await Promise.all(all.map((r) => sender(r.port, SIZE / 4, (s) => endAfterDelivery(s, 'reader'))));
  await until(() => all.every((r) => r.saw.end !== ''));
  for (const r of all) expect(r.saw).toEqual({ got: SIZE / 4, end: 'normal' });
});

onLinux('a program that sent on and on and has closed now is done with after the pause', async () => {
  let goOn!: (rows: string) => void;
  const table = new Promise<string>((r) => { goOn = r; });   // the kernel is not asked meanwhile: one pause has to be enough
  const read = spyOn(files, 'readFile').mockImplementation((() => table) as unknown as typeof files.readFile);
  cleanups.push(() => { goOn(''); read.mockRestore(); });
  // With a small buffer here too: what the program has sent at its end does not fit in, so its end stays behind that.
  const r = reader({ pours: Infinity, pause: () => 20 }), s = await sender(r.port, SIZE, (s) => { ciReceiveBuffer(s); return endAfterDelivery(s, 'reader'); });
  await until(() => r.saw.end !== '');
  const closed = performance.now();
  await until(() => s.gone > 0);
  expect(performance.now() - closed).toBeLessThan(2500);
  expect(s.dropped).toBeGreaterThan(10 << 20);   // so its socket had been paused
});

onLinux('many that send a bit less than one may: together they are read so much at once and so much in each turn, and all have a share in it', async () => {
  const [clock, ...all] = await ended(PAUSED_MAX), piece = mib(.5), turns = 6, shares: number[] = [];
  let read = 0;
  for (let turn = 0; turn < turns; turn++) {
    const had = all.map(() => 0);
    for (let i = 0; i < 18; i++) all.forEach((x, n) => { if (!x.log.endsWith('p')) { x.e.drop(piece); read += piece.byteLength; had[n]!++; } });
    shares.push(Math.min(...had));
    clock!.e.drop(mib(11));   // more than one may: it goes on when the next turn begins
    await until(() => clock!.log.endsWith('r'));
  }
  expect(read).toBeLessThanOrEqual(ALL_AT_ONCE + (turns - 1) * TURN_ALL + all.length * piece.byteLength);   // they had 3.3 GiB for us
  expect(read).toBeGreaterThan(ALL_AT_ONCE);
  expect(Math.min(...shares)).toBeGreaterThan(0);
  expect([clock!, ...all].filter((x) => x.gone).length).toBe(0);
});

onLinux('only so many are paused at a time: for one more the one that has sent most is closed, and the next turn has room again', async () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  cleanups.push(() => warn.mockRestore());
  const all = await ended(PAUSED_MAX + 2), [most, left, one, ...others] = all, gone = () => all.filter((x) => x.gone);
  most!.e.drop(mib(12)); left!.e.drop(mib(11));
  left!.e.closed();   // its other side has closed: a place is free again
  for (const x of others) x.e.drop(mib(11));
  expect(gone()).toEqual([]);
  one!.e.drop(mib(11));
  await until(() => gone().length > 0);
  expect(gone()).toEqual([most!]);
  expect(warn.mock.calls.flat().join()).toMatch(/^\[end-socket\] 64 sockets whose other side sends on and on wait for their end: more are closed at once and can lose their last bytes$/);
  await until(() => [one!, ...others].every((x) => x.log === 'pr'));
  for (const x of [one!, ...others]) x.e.drop(mib(11));
  expect(gone()).toEqual([most!]);
});

onLinux('only so many sockets wait, a quarter of them for one other side: one more is closed at once, and there is room again when the others have closed', async () => {
  const held: Socket<any>[] = [];
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, socket: { open(s) { held.push(s); }, data() {}, end() {} } });
  cleanups.push(() => l.stop(true));
  const one = (who: string) => sender(l.port, 10, (s) => endAfterDelivery(s, who)), all: Awaited<ReturnType<typeof one>>[] = [];
  for (const who of ['a', 'b', 'c', 'd']) {
    all.push(...await Promise.all(Array.from({ length: ENDING_MAX_EACH }, () => one(who))));
    if (who === 'a') expect((await one(who)).gone).toBeGreaterThan(0);
  }
  await until(() => held.length === ENDING_MAX + 1);
  expect(all.filter((x) => x.gone).length).toBe(0);
  expect((await one('e')).gone).toBeGreaterThan(0);
  // Over TLS, end() alone would wait for the other side for ever.
  const dir = mkdtempSync(join(tmpdir(), 'pt-end-')), id = loadOrMakeIdentity(dir);
  rmSync(dir, { recursive: true });
  const secure = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, tls: { cert: id.certPem, key: id.keyPem }, socket: { data() {}, end() {} } });
  cleanups.push(() => secure.stop(true));
  const overTls = await sender(secure.port, 10, (s) => endAfterDelivery(s, 'e'), undefined, true);
  await until(() => overTls.gone > 0);
  expect(overTls.gone).toBeGreaterThan(0);
  for (const s of held.splice(0)) s.end();
  await until(() => all.every((x) => x.gone));
  const next = await one('a');
  await Bun.sleep(20);
  expect(next.gone).toBe(0);
  for (const s of held) s.end();
  await until(() => next.gone > 0);
});

const fails = () => { throw new Error('injected'); };
onLinux('a socket that cannot be closed, or an error while the table is read, keeps no other one waiting', async () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  cleanups.push(() => warn.mockRestore());
  const [bad] = await ended(1, { stallMs: WAIT }), good = await ended(2, { stallMs: WAIT });
  bad!.socket.end = fails;
  await until(() => good.every((x) => x.gone));
  expect([bad!, ...good].map((x) => x.gone > 0)).toEqual([true, true, true]);
  const read = spyOn(files, 'readFile').mockImplementationOnce((async () => ({ matchAll: fails })) as unknown as typeof files.readFile);
  cleanups.push(() => read.mockRestore());
  const [next] = await ended(1, { stallMs: WAIT });
  await until(() => next!.gone > 0);
  expect(read).toHaveBeenCalled();
  expect(next!.gone).toBeGreaterThan(0);
});

onLinux('a socket that cannot wait is closed at once and holds no place', async () => {
  const others = endsWaiting();
  for (const breaks of [
    (s: Socket<any>) => { Object.defineProperty(s, 'fd', { value: 987_654 }); },
    (s: Socket<any>) => { s.shutdown = fails; },
    (s: Socket<any>) => { const plain = s.resume; s.resume = () => { s.resume = plain; return fails(); }; },
  ]) {
    const [x] = await ended(1, {}, undefined, breaks);
    expect(x!.gone).toBeGreaterThan(0);
    expect(endsWaiting()).toBe(others);
  }
});

onLinux('the table of the kernel is read only if an end takes long, and the longer that takes, the less often', async () => {
  const read = spyOn(files, 'readFile').mockImplementation((async () => { await Bun.sleep(50); return ''; }) as unknown as typeof files.readFile);
  cleanups.push(() => read.mockRestore());
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, socket: { data() {}, end() {} } });
  cleanups.push(() => l.stop(true));
  const looks = () => read.mock.calls.filter(([file]) => file === '/proc/self/net/tcp').length;
  const quick = reader({ pause: () => 0 });
  await sender(quick.port, 10, (s) => endAfterDelivery(s, 'reader'));
  await Bun.sleep(700);
  expect([quick.saw.end, looks()]).toEqual(['normal', 0]);
  await sender(l.port, 10, (s) => endAfterDelivery(s, 'reader'));
  await until(() => looks() > 0);
  await Bun.sleep(1500);
  expect(looks()).toBe(1);   // the two halves of it take 100 ms, so it is left alone for 2 s
});

onLinux('a table that never comes: the limits hold without it', async () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {}), plain = performance.now.bind(performance);
  let goOn!: (rows: string) => void, later = 0;
  const table = new Promise<string>((r) => { goOn = r; });
  const read = spyOn(files, 'readFile').mockImplementation((() => table) as unknown as typeof files.readFile), now = spyOn(performance, 'now').mockImplementation(() => plain() + later);
  cleanups.push(() => { goOn(''); for (const x of [warn, read, now]) x.mockRestore(); });
  const [stalled] = await ended(1, { stallMs: WAIT }), [crumbs] = await ended(1, { stallMs: 60_000, maxMs: WAIT });
  await until(() => crumbs!.gone > 0);
  expect([crumbs!.gone > 0, stalled!.gone]).toEqual([true, 0]);   // an answer may still say that bytes were taken
  later = END_STALL_MS;
  await until(() => stalled!.gone > 0);
  expect(stalled!.gone).toBeGreaterThan(0);
  expect(read).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls.flat().join()).toMatch(/reader: closed with an unknown number of bytes not delivered yet, \d s after the last progress/);
});
