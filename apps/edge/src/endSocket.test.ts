// The end of a raw TCP socket: does the other side get every byte, whatever it says and however long it takes, and is
// what waits for it bounded? Real sockets; the reader has the small receive buffer of the CI machines, so most of the
// 4 MiB are still with the kernel of the sender when that one ends.
import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, promises as files, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Socket } from 'bun';
import { loadOrMakeIdentity } from './cpTls';
import { ALL_AT_ONCE, EACH_AT_ONCE, endAfterDelivery, ENDING_MAX, ENDING_MAX_EACH, END_STALL_MS, endsWaiting, PAUSED_MAX, READ_MAX, STEP_MS, type Ending } from './endSocket';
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

/** `n` sockets of a sandbox that have ended, each to a program that says nothing and never closes. `e` is what its handlers
 *  would call, `log` how it was paused and resumed since. `before`: what is done to it before its end. */
async function ended(n: number, { sandbox = 'a', before, by = endAfterDelivery, stallMs = 60_000, maxMs }: { sandbox?: string; before?: (s: Socket<any>) => void; by?: typeof endAfterDelivery; stallMs?: number; maxMs?: number } = {}) {
  const programs: Socket<any>[] = [];
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, socket: { open(s) { programs.push(s); }, data() {}, end() {} } });
  cleanups.push(() => l.stop(true));
  return Promise.all(Array.from({ length: n }, async () => {
    let e!: Ending;
    const me = Object.assign(await sender(l.port, 10, (s) => { before?.(s); return (e = by(s, sandbox, 'reader', { stallMs, maxMs })); }), { e, log: '', programs });
    for (const what of ['pause', 'resume'] as const) { const plain = me.socket[what]; me.socket[what] = () => { me.log += what[0]; return plain.call(me.socket); }; }
    return me;
  }));
}
/** drop() only counts them. */
const mib = (n: number) => ({ byteLength: n * (1 << 20) }) as Uint8Array;

let copies = 0;
/** endSocket.ts with a clock that stands still until it is moved, so that nothing depends on how busy the machine is. It is
 *  a copy of its own: no timer and no bytes of the tests before. */
async function byHand() {
  const { endAfterDelivery: by, endsWaiting, clock } = await import(`./endSocket.ts?${++copies}`) as typeof import('./endSocket');
  const jobs = new Set<{ at: number; run(): void }>(), warn = spyOn(console, 'warn').mockImplementation(() => {});
  cleanups.push(() => warn.mockRestore());
  let now = 0;
  clock.now = () => now;
  clock.later = (run, ms) => { const job = { at: now + ms, run }; jobs.add(job); return job; };
  return {
    by, endsWaiting, warn,
    /** Something takes so long, and no timer runs meanwhile. */
    takes(ms: number) { now += ms; },
    async forward(ms: number) {
      for (const end = now + ms; ;) {
        const [next] = [...jobs].filter((j) => j.at <= end).sort((a, b) => a.at - b.at);
        if (!next) { now = Math.max(now, end); return; }
        now = Math.max(now, next.at); jobs.delete(next); next.run();
        await Bun.sleep(1);   // what it began (reading the table, closing a socket) goes on
      }
    },
  };
}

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
    await sender(r.port, SIZE, (s) => endAfterDelivery(s, 'a', 'reader', { stallMs: WAIT }), opts.hostname);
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
  await sender(Number((await lines.read()).value), SIZE, (s) => endAfterDelivery(s, 'a', 'reader', { stallMs: WAIT * 10 }));
  expect((await lines.read()).value).toBe(`${SIZE} normal end\n`);
});

onLinux('a reader that takes its last bytes in crumbs cannot hold a socket for ever, and the log says what it had not taken', async () => {
  const { by, endsWaiting, warn, forward } = await byHand();
  const read = spyOn(files, 'readFile').mockImplementation((async (path: string) => readFileSync(path, 'latin1')) as unknown as typeof files.readFile);   // the real table, and at once
  cleanups.push(() => read.mockRestore());
  let pause = 1000;
  const r = reader({ pause: () => pause }), s = await sender(r.port, SIZE, (s) => by(s, 'a', 'reader', { maxMs: 1000 }));
  await until(() => endsWaiting() > 0);
  await forward(900);
  expect(s.gone).toBe(0);
  await forward(100);
  await until(() => s.gone > 0);
  pause = 5;
  expect(warn.mock.calls.flat().join()).toMatch(/^\[end-socket\] sandbox a, reader: closed with \d{6,} bytes not delivered yet, 1 s after the last progress, 1 s after its end$/);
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
  const [a, b] = await Promise.all([quiet.port, endless.port].map((port) => sender(port, 1000, (s) => endAfterDelivery(s, 'a', 'reader', { stallMs: WAIT * 5 }))));
  await until(() => a!.gone > 0 && stopped);
  for (const x of [a!, b!]) expect(x.gone - t0).toBeGreaterThan(WAIT * 5);
  expect(sent / (b!.gone - t0)).toBeLessThan(100_000);   // bytes per ms
});

onLinux('a socket that sends more than it may is paused for a while, and once it is closed nothing is done to it any more', async () => {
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
  await Promise.all(all.map((r) => sender(r.port, SIZE / 4, (s) => endAfterDelivery(s, 'a', 'reader'))));
  await until(() => all.every((r) => r.saw.end !== ''));
  for (const r of all) expect(r.saw).toEqual({ got: SIZE / 4, end: 'normal' });
});

onLinux('a program that sent on and on and has closed now is done with after the pause', async () => {
  let goOn!: (rows: string) => void;
  const table = new Promise<string>((r) => { goOn = r; });   // the kernel is not asked meanwhile: one pause has to be enough
  const read = spyOn(files, 'readFile').mockImplementation((() => table) as unknown as typeof files.readFile);
  cleanups.push(() => { goOn(''); read.mockRestore(); });
  // With a small buffer here too: what the program has sent at its end does not fit in, so its end stays behind that.
  const r = reader({ pours: Infinity, pause: () => 20 }), s = await sender(r.port, SIZE, (s) => { ciReceiveBuffer(s); return endAfterDelivery(s, 'a', 'reader'); });
  await until(() => r.saw.end !== '');
  const closed = performance.now();
  await until(() => s.gone > 0);
  expect(performance.now() - closed).toBeLessThan(2500);
  expect(s.dropped).toBeGreaterThan(10 << 20);   // so its socket had been paused
});

onLinux('one sandbox has used all that may be read at once: the other one is not paused for it, and none of its sockets closed', async () => {
  const { by, forward } = await byHand(), a = await ended(128, { by }), b = await ended(65, { by, sandbox: 'b' });
  const saw = async () => { await Bun.sleep(50); return [a, b].map((all) => ({ paused: all.filter((x) => x.log).length, closed: all.filter((x) => x.gone).length })); };
  for (const x of a) x.e.drop(mib(10));   // 1.25 GiB, and none of them is past what a socket may take
  for (const x of b) x.e.drop({ byteLength: 2 } as Uint8Array);
  expect(await saw()).toEqual([{ paused: 0, closed: 0 }, { paused: 0, closed: 0 }]);
  for (const x of a) x.e.drop(mib(1));
  expect(await saw()).toEqual([{ paused: 128, closed: 128 - PAUSED_MAX }, { paused: 0, closed: 0 }]);
  // What A has sent beyond its part counts too: it takes 4 s until that has faded. After 2 s more there is room for 128 MiB.
  const left = a.filter((x) => !x.gone);
  for (const x of left) x.e.drop(mib(2));
  await forward(6000);
  for (const x of left) { x.log = ''; x.e.drop(mib(10)); }
  const free = left.filter((x) => !x.log).length;
  expect(free).toBeGreaterThanOrEqual(12);
  expect(free).toBeLessThanOrEqual(13);
});

/** `n` connections one after the other. Each has 512 KiB for us at its end, and closes. How many of them were read? */
function shortOnes(by: typeof endAfterDelivery, n: number, sandbox: string) {
  let read = 0;
  while (n--) {
    let paused = false;
    const nothing = () => {}, socket = { fd: 1, pause() { paused = true; }, resume: nothing, shutdown: nothing, end: nothing, terminate: nothing } as unknown as Socket<any>;
    const e = by(socket, sandbox, 'reader');
    if (!paused) { e.drop({ byteLength: READ_MAX } as Uint8Array); read++; }
    e.closed();
  }
  return read;
}

onLinux('a sandbox that has used its part: what comes then is paused before its first read, so many short connections get no more than what fades', async () => {
  const { by, forward } = await byHand();
  for (const x of await ended(ALL_AT_ONCE / EACH_AT_ONCE + 1, { by })) x.e.drop(mib(10));
  expect(shortOnes(by, 1000, 'a')).toBe(0);
  expect(shortOnes(by, 100, 'b')).toBe(100);
  let read = 0;
  for (let i = 0; i < 200; i++) { await forward(10); read += shortOnes(by, 10, 'a'); }   // 2 s, 1,000 a second
  expect(read).toBeLessThanOrEqual(2000 / STEP_MS + 1);
});

onLinux('sandboxes that do this one after the other: the second gets half of what the first one had, the third a third', async () => {
  const { by, forward } = await byHand();
  expect(['a', 'b', 'c'].map((sandbox) => shortOnes(by, 3000, sandbox))).toEqual([1, 2, 3].map((n) => Math.floor(ALL_AT_ONCE / n / READ_MAX) + 1));
  await forward(100);   // what each of them had fades, so the third one is below its third again
  expect(shortOnes(by, 3000, 'c')).toBeGreaterThan(0);
});

onLinux('two sandboxes for some seconds, the reads in any order: one floods and gets what is left, the other gets all it sends and keeps its sockets', async () => {
  const { by, forward } = await byHand(), a = await ended(100, { by }), b = await ended(10, { by, sandbox: 'b' });
  const open = (x: (typeof a)[number]) => !x.gone && !x.log.endsWith('p'), got = new Map([...a, ...b].map((x) => [x, 0]));
  let seed = 1;
  const any = () => (seed = (seed * 48271) % 2147483647);
  /** Every 10 ms each socket of A that is not paused has eight more reads for us, and in the first of them each of B has `reads`. */
  const second = async (reads: number) => {
    const before = new Map(got);
    let most = 0;
    for (let i = 0; i < 100; i++) {
      const now = new Set<unknown>();
      for (const [, x] of [...a.flatMap((x) => Array<typeof x>(8).fill(x)), ...b.flatMap((x) => Array<typeof x>(i ? 0 : reads).fill(x))].map((x) => [any(), x] as const).sort(([x], [y]) => x - y)) {
        if (!open(x)) continue;
        x.e.drop({ byteLength: READ_MAX } as Uint8Array); got.set(x, got.get(x)! + 1); now.add(x);
      }
      most = Math.max(most, now.size);
      await forward(10);
    }
    const left = a.filter((x) => !x.gone), since = (x: (typeof a)[number]) => got.get(x)! - before.get(x)!;
    return { left: left.length, least: Math.min(...left.map(since)), most, b: b.map(since) };
  };
  expect(await second(1)).toMatchObject({ left: PAUSED_MAX, b: b.map(() => 1) });
  for (let i = 0; i < 4; i++) {
    const { most, least, ...rest } = await second(1);
    expect(rest).toEqual({ left: PAUSED_MAX, b: b.map(() => 1) });
    expect(least).toBeGreaterThan(0);   // each of A goes on in every second,
    expect(most).toBeLessThanOrEqual(b.length + 4);   // but never many of them at the same moment
  }
  expect(b.map((x) => x.log + (x.gone ? 'closed' : '')).join('')).toBe('');
  const all = [...got.values()].reduce((x, y) => x + y) * READ_MAX;
  expect(all).toBeGreaterThan(ALL_AT_ONCE);
  expect(all).toBeLessThanOrEqual(ALL_AT_ONCE + (5000 / STEP_MS + a.length + 5 * b.length) * READ_MAX);   // A had 200 GiB for us
  // Sockets of B that are past their own share are paused too. For the places they need, A pays.
  const { left, b: gotB } = await second(30);
  expect({ left, gotB }).toEqual({ left: PAUSED_MAX - b.length, gotB: b.map(() => 21) });
  expect(b.map((x) => x.log + (x.gone ? 'closed' : ''))).toEqual(b.map(() => 'pr'));
});

onLinux('only so many are paused at a time: for one more the one that has sent most is closed, and there is room again when they have gone on', async () => {
  const { by, warn, forward } = await byHand(), all = await ended(PAUSED_MAX + 2, { by }), [most, left, one, ...others] = all, gone = () => all.filter((x) => x.gone);
  most!.e.drop(mib(12)); left!.e.drop(mib(11));
  left!.e.closed();   // its other side has closed: a place is free again
  for (const x of others) x.e.drop(mib(11));
  expect(gone()).toEqual([]);
  one!.e.drop(mib(11));
  await until(() => gone().length > 0);
  expect(gone()).toEqual([most!]);
  expect(warn.mock.calls.flat().join()).toMatch(/^\[end-socket\] 64 sockets whose other side sends on and on wait for their end: more are closed at once and can lose their last bytes$/);
  await forward(1100);
  expect([one!, ...others].filter((x) => x.log !== 'pr')).toEqual([]);
  for (const x of [one!, ...others]) x.e.drop(mib(11));
  await Bun.sleep(50);
  expect(gone()).toEqual([most!]);
});

onLinux('two sandboxes, each far from its part, need more pauses than there are: the one with more of them pays, not the one that has sent more', async () => {
  const { by } = await byHand(), b = await ended(32, { by, sandbox: 'b' }), a = await ended(33, { by });
  for (const x of b) x.e.drop({ byteLength: 356 / 32 * (1 << 20) } as Uint8Array);
  for (const x of a) x.e.drop(mib(10.5));   // 346.5 MiB
  await Bun.sleep(50);
  expect([a, b].map((all) => all.filter((x) => x.gone).length)).toEqual([1, 0]);
});

onLinux('as many paused sockets of each sandbox: the one that has sent more pays, not the one of the largest socket', async () => {
  const { by } = await byHand(), [a, b, c] = await Promise.all([['a', 32], ['b', 32], ['c', 1]].map(([sandbox, n]) => ended(n as number, { by, sandbox: sandbox as string })));
  for (const x of a!) x.e.drop(mib(11));
  for (const [i, x] of b!.entries()) x.e.drop(mib(i ? 10.5 : 12));
  c![0]!.e.drop(mib(10.5));
  await Bun.sleep(50);
  expect([a, b, c].map((all) => all!.filter((x) => x.gone).length)).toEqual([1, 0, 0]);
});

onLinux('only so many sockets wait, a quarter of them for one sandbox, whatever its ports: one more is closed at once, and there is room again when the others have closed', async () => {
  const held: Socket<any>[] = [];
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, socket: { open(s) { held.push(s); }, data() {}, end() {} } });
  cleanups.push(() => l.stop(true));
  let ports = 0;
  const one = (sandbox: string) => sender(l.port, 10, (s) => endAfterDelivery(s, sandbox, `port ${ports++ % 4}`)), all: Awaited<ReturnType<typeof one>>[] = [];
  for (const sandbox of ['a', 'b', 'c', 'd']) {
    all.push(...await Promise.all(Array.from({ length: ENDING_MAX_EACH }, () => one(sandbox))));
    if (sandbox === 'a') expect((await one(sandbox)).gone).toBeGreaterThan(0);
  }
  await until(() => held.length === ENDING_MAX + 1);
  expect(all.filter((x) => x.gone).length).toBe(0);
  expect((await one('e')).gone).toBeGreaterThan(0);
  // Over TLS, end() alone would wait for the other side for ever.
  const dir = mkdtempSync(join(tmpdir(), 'pt-end-')), id = loadOrMakeIdentity(dir);
  rmSync(dir, { recursive: true });
  const secure = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, tls: { cert: id.certPem, key: id.keyPem }, socket: { data() {}, end() {} } });
  cleanups.push(() => secure.stop(true));
  const overTls = await sender(secure.port, 10, (s) => endAfterDelivery(s, 'e', 'reader'), undefined, true);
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
  const read = spyOn(files, 'readFile').mockImplementationOnce((async () => ({ split: fails })) as unknown as typeof files.readFile);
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
    const [x] = await ended(1, { before: breaks });
    expect(x!.gone).toBeGreaterThan(0);
    expect(endsWaiting()).toBe(others);
  }
});

onLinux('the table of the kernel is read only if an end takes long, and the longer that takes, the less often. The longest wait holds in between', async () => {
  const { by, endsWaiting, takes, forward } = await byHand();
  const read = spyOn(files, 'readFile').mockImplementation((async () => { takes(50); return ''; }) as unknown as typeof files.readFile);
  cleanups.push(() => read.mockRestore());
  const [quick] = await ended(1, { by });
  quick!.e.closed();
  await forward(700);
  expect(read).toHaveBeenCalledTimes(0);
  const [long] = await ended(1, { by, maxMs: 750 }), [quiet] = await ended(1, { by });
  await forward(600);
  expect(read).toHaveBeenCalledTimes(2);   // the two halves of it took 100 ms, so it is left alone for 2 s
  await forward(500);
  expect([read.mock.calls.length, endsWaiting()]).toEqual([2, 1]);
  await forward(1000);
  expect(read).toHaveBeenCalledTimes(2);
  await forward(1000);
  expect(read).toHaveBeenCalledTimes(4);
  await Bun.sleep(20);
  expect([long!.gone > 0, quiet!.gone]).toEqual([true, 0]);
});

onLinux('a program that has closed while its socket is paused is done with once two whole tables in a row do not list it, and the log says so', async () => {
  const { by, warn, forward } = await byHand(), [closes, stays, open] = await Promise.all(['a', 'b', 'c'].map(async (sandbox) => (await ended(1, { by, sandbox }))[0]!));
  const real = (path: string) => readFileSync(path, 'latin1');
  let table = real;
  const read = spyOn(files, 'readFile').mockImplementation((async (path: string) => table(path)) as unknown as typeof files.readFile);
  cleanups.push(() => read.mockRestore());
  /** The next look. Two of them are paused all the time until then. */
  const look = async () => {
    for (let i = 0; i < 2; i++) { for (const x of [closes!, stays!]) x.e.drop(mib(11)); await forward(250); }
    await Bun.sleep(20);
    return [closes!, stays!, open!].map((x) => (x.gone ? 'gone' : 'here'));
  };
  // Their own rows are missing in all of these, but none of these tables says that they are over.
  const none = (path: string) => `${real(path).split('\n')[0]}\n`, row = `   0: 0100007F:1F90 0100007F:B3C2 01 00000000:00000000 00:00000000 00000000  1000        0 7 1 0000000000000000 20 4 30 10 -1`;
  for (const [what, broken] of Object.entries<typeof real>({
    'is empty': () => '',
    'breaks off in its first line': (path) => none(path).slice(0, 20),
    'breaks off in a row': (path) => none(path) + row.slice(0, 60),
    'breaks off behind the row that we need': (path) => none(path) + row,
    'has a line that cannot be read': (path) => `${none(path)}   0: what is this\n${row}\n`,
    'is there for one kind of address only': (path) => (path.endsWith('6') ? '' : none(path)),
  })) {
    table = broken;
    for (let i = 0; i < 3; i++) expect([what, ...await look()]).toEqual([what, 'here', 'here', 'here']);
    // One that is whole does not say it either.
    table = none;
    expect([what, ...await look()]).toEqual([what, 'here', 'here', 'here']);
    table = real;
    expect([what, ...await look()]).toEqual([what, 'here', 'here', 'here']);
  }
  expect(warn).not.toHaveBeenCalled();
  closes!.programs[0]!.end();
  await Bun.sleep(50);
  expect(await look()).toEqual(['here', 'here', 'here']);
  expect(await look()).toEqual(['gone', 'here', 'here']);
  expect(warn.mock.calls.flat().join()).toMatch(/^\[end-socket\] sandbox a, reader: closed as the kernel does not list the connection any more, \d+ s after its end$/);
  // Nor does one that is read do so, whatever the table says: its close event comes.
  table = none;
  await look();
  expect(await look()).toEqual(['gone', 'gone', 'here']);
});

onLinux('a table that never comes: the limits hold without it', async () => {
  const { by, warn, forward } = await byHand();
  const read = spyOn(files, 'readFile').mockImplementation((() => new Promise(() => {})) as unknown as typeof files.readFile);
  cleanups.push(() => read.mockRestore());
  const [stalled] = await ended(1, { by, stallMs: 1000 }), [crumbs] = await ended(1, { by, maxMs: 1000 });
  const gone = async () => { await Bun.sleep(20); return [stalled!, crumbs!].map((x) => x.gone > 0); };
  await forward(1000);
  expect(await gone()).toEqual([false, true]);   // an answer may still say that bytes were taken
  await forward(END_STALL_MS);
  expect(await gone()).toEqual([true, true]);
  expect(read).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls.flat().join()).toMatch(/sandbox a, reader: closed with an unknown number of bytes not delivered yet, 6 s after the last progress/);
});
