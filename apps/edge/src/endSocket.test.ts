// The end of a raw TCP socket: does the other side get every byte, whatever it says and however long it takes, and is
// what waits for it bounded? Real sockets; the reader has the small receive buffer of the CI machines, so most of the
// 4 MiB are still with the kernel of the sender when that one ends.
import { afterEach, expect, spyOn, test } from 'bun:test';
import { fstatSync, mkdtempSync, promises as files, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Socket } from 'bun';
import { loadOrMakeIdentity } from './cpTls';
import { ALL_AT_ONCE, EACH_AT_ONCE, EARLY_MAX, EARLY_MAX_EACH, endAfterDelivery, ENDING_MAX, ENDING_MAX_EACH, END_STALL_MS, endsWaiting, FEW, PAUSED_MAX, QUEUED_MAX, QUEUED_MAX_EACH, QUIET_MS, READ_MAX, STEP_MS, Talk, undelivered, UPLOAD, type Ending } from './endSocket';
import { ciReceiveBuffer, smallSendBuffer } from './receiveBuffer.fixture';

const SIZE = 4 * 1024 * 1024, WAIT = 300;
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) try { cleanups.pop()!(); } catch {} });
async function until(cond: () => boolean) { for (const end = Date.now() + 20_000; !cond() && Date.now() < end;) await Bun.sleep(5); }
/** The kernel's own table, but at once, however busy the machine is. */
function tableAtOnce() {
  const read = spyOn(files, 'readFile').mockImplementation((async (path: string) => readFileSync(path, 'latin1')) as unknown as typeof files.readFile);
  cleanups.push(() => read.mockRestore());
}
/** Elsewhere the kernel has no such table, and macOS closes a paused socket whose own side has ended. */
const onLinux = (name: string, run: () => Promise<void>) => test.skipIf(process.platform !== 'linux')(name, run, 30_000);

/** Writes `size` bytes to a port, then ends as told: `early` with most of them still queued here. `gone` is when its own socket closed. */
async function sender(port: number, size: number, end: (s: Socket<any>, queued: () => number) => Ending | void, { hostname = '127.0.0.1', tls = false, early = false } = {}) {
  const me = { gone: 0, dropped: 0, socket: undefined as unknown as Socket<any> };
  let left = size, ending: Ending | void;
  const push = (s: Socket<any>) => {
    if (early && !ending) smallSendBuffer(s);
    while (left) { const n = s.write(new Uint8Array(Math.min(left, 1 << 20))); if (n <= 0) break; left -= n; }
    if (early || !left) ending ??= end(s, () => left);
    if (!left) ending?.written();
  };
  me.socket = await Bun.connect({ hostname, port, ...(tls && { tls: { rejectUnauthorized: false } }), socket: {
    ...(tls ? { open() {}, handshake: push } : { open: push }), drain: push, data(_s, b) { me.dropped += b.byteLength; ending?.drop(b); }, close() { ending?.closed(); me.gone = performance.now(); },
  } });
  cleanups.push(() => me.socket.terminate());   // it must not take a place in the next test
  return me;
}

/** `n` sockets of a sandbox that have ended, each to a program that says nothing and never closes. `e` is what its handlers
 *  would call, `log` how it was paused, resumed and shut down since. `before`: what is done to it before its end. `queued`: so many bytes
 *  are still queued for it at its end, `q` is how many it says now. */
async function ended(n: number, { sandbox = 'a', before, by = endAfterDelivery, stallMs = 60_000, maxMs, queued = 0 }: { sandbox?: string; before?: (s: Socket<any>) => void; by?: typeof endAfterDelivery; stallMs?: number; maxMs?: number; queued?: number } = {}) {
  const programs: Socket<any>[] = [];
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, socket: { open(s) { programs.push(s); }, data() {}, end() {} } });
  cleanups.push(() => l.stop(true));
  return Promise.all(Array.from({ length: n }, async () => {
    let e!: Ending;
    const q = { bytes: queued };
    const me = Object.assign(await sender(l.port, 10, (s) => { before?.(s); e = by(s, sandbox, 'reader', { stallMs, maxMs, queued: () => q.bytes }); return { ...e, written() {} }; }), { e, q, log: '', programs });
    for (const what of ['pause', 'resume', 'shutdown'] as const) { const plain = me.socket[what]; me.socket[what] = () => { me.log += what[0]; return plain.call(me.socket); }; }
    return me;
  }));
}
/** drop() only counts them. */
const mib = (n: number) => ({ byteLength: n * (1 << 20) }) as Uint8Array;
/** From now on the kernel's table is what the test says: `left` bytes of each of these are still to be delivered. */
function table<T extends { socket: Socket<any> }>(all: T[], left: (x: T) => number) {
  const inodes = all.map((x) => [x, fstatSync((x.socket as Socket<any> & { fd: number }).fd).ino] as const);
  const row = ([x, inode]: (typeof inodes)[number]) => `   0: 0100007F:1F90 0100007F:B3C2 01 ${left(x).toString(16).toUpperCase().padStart(8, '0')}:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000000000000000 20 4 30 10 -1\n`;
  const read = spyOn(files, 'readFile').mockImplementation((async (path: string) => `head\n${path.endsWith('6') ? '' : inodes.map(row).join('')}`) as unknown as typeof files.readFile);
  cleanups.push(() => read.mockRestore());
}

let copies = 0;
/** endSocket.ts with a clock that stands still until it is moved, so that nothing depends on how busy the machine is. It is
 *  a copy of its own: no timer and no bytes of the tests before. */
async function byHand() {
  const { endAfterDelivery: by, endsWaiting, breakOff, clock, Talk } = await import(`./endSocket.ts?${++copies}`) as typeof import('./endSocket');
  const jobs = new Set<{ at: number; run(): void }>(), warn = spyOn(console, 'warn').mockImplementation(() => {});
  cleanups.push(() => warn.mockRestore());
  let now = 0;
  clock.now = () => now;
  clock.later = (run, ms) => { const job = { at: now + ms, run }; jobs.add(job); return job; };
  return {
    by, endsWaiting, breakOff, warn, Talk,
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

/** Reads one piece, then does something else for `pause` ms, or until that is over. It sends `pours` MiB meanwhile, as fast as they are taken. */
function reader(opts: { answers?: boolean; pours?: number; hostname?: string; pause(got: number): number | Promise<void> }) {
  const saw = { got: 0, end: '' };
  let left = (opts.pours ?? 0) * (1 << 20);
  const send = (s: Socket<any>) => { while (left) { const n = s.write(block.subarray(0, left)); if (n <= 0) return; left -= n; } };
  const l = Bun.listen({ hostname: opts.hostname ?? '127.0.0.1', port: 0, socket: {
    open(s) { ciReceiveBuffer(s); s.pause(); setTimeout(() => s.resume(), 50); send(s); },
    drain: send,
    data(s, b) {
      saw.got += b.byteLength; if (opts.answers) s.write('ok'); s.pause();
      const pause = opts.pause(saw.got);
      void (typeof pause === 'number' ? Bun.sleep(pause) : pause).then(() => s.resume());
    },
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

for (const [who, opts] of Object.entries<Parameters<typeof reader>[0]>({
  'a reader that answers': { answers: true, pause: () => 5 },
  'a reader that answers and takes longer than the wait': { answers: true, hostname: '::1', pause: () => 120 },   // IPv6 is a table of its own
  'a reader that sends for ever and takes longer than the wait': { pours: Infinity, pause: () => 120 },
  'a silent reader that takes longer than the wait': { pause: () => 120 },
})) {
  onLinux(`${who} gets every byte and a normal end, also if most of them were still queued here`, async () => {
    await Promise.all([false, true].map(async (early) => {
      const r = reader(opts), t0 = performance.now();
      let here = 0;
      await sender(r.port, SIZE, (s, queued) => { here = queued(); return endAfterDelivery(s, 'a', 'reader', { stallMs: WAIT, queued }); }, { hostname: opts.hostname, early });
      await until(() => r.saw.end !== '');
      expect({ most: here > SIZE / 2, ...r.saw }).toEqual({ most: early, got: SIZE, end: 'normal' });
      if (who.includes('longer')) expect(performance.now() - t0).toBeGreaterThan(WAIT * 2);
    }));
  });
}

onLinux('a silent reader that stops for longer than the wait gets every byte and a normal end, or a reset if some of them were still queued here', async () => {
  const [all, some] = await Promise.all([false, true].map(async (early) => {
    const r = reader({ pause: (got) => (got > SIZE / 4 ? until(() => s?.gone > 0) : 5) });   // until it is given up
    let s!: Awaited<ReturnType<typeof sender>>;
    s = await sender(r.port, SIZE, (s, queued) => endAfterDelivery(s, 'a', 'reader', { stallMs: WAIT, queued }), { early });
    await until(() => r.saw.end !== '');
    expect(s.gone).toBeGreaterThan(0);
    return r.saw;
  }));
  expect(all).toEqual({ got: SIZE, end: 'normal' });
  expect(some!.end).toBe('ECONNRESET');
  expect(some!.got).toBeLessThan(SIZE);
});

onLinux('a socket that is not read for now is written all the same', async () => {
  const { by } = await byHand(), r = reader({ pours: 1, pause: () => 5 });   // the clock stands still, so it stays paused
  let here = 0;
  const s = await sender(r.port, SIZE, (s, queued) => { here = queued(); const e = by(s, 'a', 'reader', { queued }); e.drop(mib(11)); return e; }, { early: true });
  await until(() => r.saw.end !== '');
  expect({ most: here > SIZE / 2, read: s.dropped, ...r.saw }).toEqual({ most: true, read: 0, got: SIZE, end: 'normal' });
});

onLinux('bytes that only went from the queue to the kernel are no progress, those that were delivered are. The longest wait holds for a queue too', async () => {
  const { by, warn, forward } = await byHand(), KiB = 1 << 10;
  const [[moves, taken], [crumbs]] = await Promise.all([ended(2, { by, stallMs: END_STALL_MS, queued: 10_000 * KiB }), ended(1, { by, sandbox: 'b', stallMs: END_STALL_MS, maxMs: END_STALL_MS + 3000, queued: 10_000 * KiB })]) as [Awaited<ReturnType<typeof ended>>, Awaited<ReturnType<typeof ended>>];
  const kernel = new Map([moves!, taken!, crumbs!].map((x) => [x, 4000 * KiB]));
  table([moves!, taken!, crumbs!], (x) => {
    const left = kernel.get(x)!;
    x.q.bytes -= x === crumbs ? 1 : 100 * KiB;   // while the table is read
    if (x === moves) kernel.set(x, left + 100 * KiB);
    return left;
  });
  const gone = async () => { await Bun.sleep(20); return [moves!, taken!, crumbs!].map((x) => x.gone > 0); };
  await forward(END_STALL_MS);
  expect(await gone()).toEqual([false, false, false]);
  await forward(500);
  expect(await gone()).toEqual([true, false, false]);
  await forward(2400);
  expect(await gone()).toEqual([true, false, false]);
  await forward(100);
  expect(await gone()).toEqual([true, false, true]);
  expect(warn.mock.calls.map(String)).toEqual([
    `[end-socket] sandbox a, reader: closed with ${14_000 * KiB} bytes not delivered yet, 15 s after the last progress, 16 s after its end`,
    `[end-socket] sandbox b, reader: closed with ${14_000 * KiB - 34} bytes not delivered yet, 1 s after the last progress, 18 s after its end`,
  ]);
});

onLinux('a program that is busy with others takes nothing for 10 s: its socket is still there, also if its sandbox has no place and no room left', async () => {
  const { by, forward } = await byHand();
  await ended(ENDING_MAX_EACH, { by });
  const all = [...await ended(1, { by, stallMs: END_STALL_MS, queued: 2 * QUEUED_MAX_EACH }), ...await ended(1, { by, sandbox: 'b', stallMs: END_STALL_MS, queued: 1000 })];
  table(all, () => 1000);
  await forward(10_000);
  await Bun.sleep(20);
  expect(all.map((x) => x.gone)).toEqual([0, 0]);
});

onLinux('one sandbox has filled its part of the room for queues: its next one is reset after the first seconds, those of others are not, and later there is room again', async () => {
  const { by, warn, forward, endsWaiting } = await byHand(), queue = 16 << 20, most = QUEUED_MAX_EACH / queue;
  const slow = (n: number, sandbox: string) => ended(n, { by, sandbox, stallMs: END_STALL_MS, queued: queue });
  const rest = async (all: Array<{ gone: number }>) => { await Bun.sleep(20); return all.filter((x) => !x.gone).length; };
  const a = [...await slow(most, 'a'), ...await slow(1, 'a')], b = await slow(2, 'b');
  let left = 1 << 22;
  const taking = (...all: typeof a) => table(all, () => --left);   // each of them takes something all the time
  taking(...a, ...b);
  await forward(END_STALL_MS - 100);
  expect([await rest(a), await rest(b)]).toEqual([most + 1, 2]);
  await forward(200);
  expect([await rest(a), await rest(b)]).toEqual([most, 2]);
  expect(a.at(-1)!.gone).toBeGreaterThan(0);   // those that wait longer keep their place
  expect(warn.mock.calls.map(String)).toEqual([
    `[end-socket] ${most} sockets of sandbox a with 128 MiB in this process wait for their end: more are closed at once and can lose their last bytes`,
    expect.stringMatching(/^\[end-socket\] sandbox a, reader: closed with \d+ bytes not delivered yet, \d s after the last progress, 15 s after its end$/),
  ]);
  // One of them has shrunk, another one is gone: room for one more. An end without a queue needs none.
  a[0]!.q.bytes = queue / 2; a[1]!.q.bytes = queue / 2;
  const more = [...await slow(1, 'a'), ...await slow(1, 'a'), ...await ended(1, { by, sandbox: 'a' })];
  taking(...a.slice(0, most), ...b, ...more);
  await forward(END_STALL_MS + 500);
  expect([await rest(a), await rest(b), more.map((x) => x.gone > 0)]).toEqual([most, 2, [false, true, false]]);
  // All sandboxes together have an end too, and it is not that of the sockets.
  const others = [...await slow(most - 2, 'b'), ...await slow(most, 'c'), ...await slow(most, 'd'), ...await slow(1, 'e')], quiet = await ended(1, { by, sandbox: 'e' });
  taking(...a.slice(0, most), ...b, ...more.filter((x) => !x.gone), ...others, ...quiet);
  await forward(END_STALL_MS + 500);
  expect([await rest(others), others.at(-1)!.gone > 0, await rest(quiet), await rest(b)]).toEqual([others.length - 1, true, 1, 2]);
  expect(QUEUED_MAX).toBe(4 * QUEUED_MAX_EACH);
  for (const x of [...a, ...b, ...more, ...others, ...quiet]) x.e.closed();
  expect(endsWaiting()).toBe(0);
});

onLinux('a sandbox without a free place: its socket with a queue has the first seconds all the same, and is closed at once when the queue is written', async () => {
  const { by, forward } = await byHand();
  await ended(ENDING_MAX_EACH, { by });
  const [slow, quick] = await ended(2, { by, stallMs: END_STALL_MS, queued: 1000 }), [other] = await ended(1, { by, sandbox: 'b', stallMs: END_STALL_MS, queued: 1000 });
  let left = 1000;
  table([slow!, quick!, other!], () => --left);
  const gone = async () => { await Bun.sleep(20); return [slow!, quick!, other!].map((x) => x.gone > 0); };
  await forward(END_STALL_MS - 100);
  expect(await gone()).toEqual([false, false, false]);
  quick!.q.bytes = 0; quick!.e.written();
  expect(await gone()).toEqual([false, true, false]);
  await forward(500);
  expect(await gone()).toEqual([true, true, false]);
});

test('so many sockets may be in their first seconds with a queue, of one sandbox and of all: one more is reset at once, and there is room again when others have written theirs', async () => {
  const { by, warn, takes, endsWaiting } = await byHand(), nothing = () => {}, reset: string[] = [];
  const end = (sandbox: string, queue = 1) => {
    const q = { bytes: queue }, socket = { fd: 1, pause: nothing, resume: nothing, shutdown: nothing, end: nothing, terminate() { reset.push(sandbox); } };
    return { q, ...by(socket as unknown as Socket<any>, sandbox, 'reader', { queued: () => q.bytes }) };
  };
  const all = (sandbox: string) => Array.from({ length: EARLY_MAX_EACH }, () => end(sandbox));
  const [first] = all('a');
  expect([reset, endsWaiting()]).toEqual([[], EARLY_MAX_EACH]);
  end('a');
  expect([reset, endsWaiting()]).toEqual([['a'], EARLY_MAX_EACH]);
  first!.q.bytes = 0; first!.written();   // from now on it has a place
  end('a');
  expect([reset, endsWaiting()]).toEqual([['a'], EARLY_MAX_EACH + 1]);
  for (const sandbox of ['b', 'c', 'd']) all(sandbox);
  expect(EARLY_MAX).toBe(4 * EARLY_MAX_EACH);
  takes(60_000);
  end('e');
  expect(reset).toEqual(['a', 'e']);
  end('e', 0);   // this one needs none of that
  expect([reset, endsWaiting()]).toEqual([['a', 'e'], EARLY_MAX + 2]);
  expect(warn.mock.calls.map(String)).toEqual([`${EARLY_MAX_EACH} sockets of sandbox a`, `${EARLY_MAX} sockets`].map((who) =>
    `[end-socket] ${who} with a queue in this process wait for their end: more are closed at once and can lose their last bytes`));
});

/** What a client and its program have said when that one closes: it `said` so much, and was `quiet` for so long then. */
const talked = (said: number, { quiet = 0, ahead = 0, pause = 0, now = performance.now(), talk = new Talk() } = {}) => Object.assign(talk, { said, saidAt: now - quiet, ahead, heardAt: now, pause });

/** Ends a socket that has not been read for a moment, as that of a client that sends more than its program takes. */
function endPaused(s: Socket<any>, end: () => Ending): Ending {
  let e: Ending | undefined;
  s.pause(); setTimeout(() => { e = end(); }, 100);
  return { drop: (b) => e?.drop(b), written() {}, closed: () => e?.closed() };
}
for (const [who, { end, quiet, ahead, behind, ...opts }] of Object.entries<{ quiet?: number; ahead?: number; behind?: boolean; end: string; answers?: boolean; pours?: number }>({
  'answers': { answers: true, end: 'normal' },
  'is in the middle of an upload': { pours: Infinity, end: 'ECONNRESET' },
  'has just finished an upload': { ahead: SIZE, end: 'normal' },
  'has just finished an upload, and answers': { answers: true, ahead: SIZE, behind: true, end: 'normal' },
  'says nothing to a program that had been quiet': { quiet: QUIET_MS * 2, end: 'normal' },
  'answers a program that had been quiet, but not until it had everything': { answers: true, quiet: QUIET_MS * 2, behind: true, end: 'normal' },
})) {
  onLinux(`a client whose program has closed gets every byte, and if it ${who} a ${end === 'normal' ? 'normal end' : 'reset'} behind them`, async () => {
    tableAtOnce();
    const r = reader({ ...opts, pause: () => 20 });
    await sender(r.port, SIZE, (s) => endPaused(s, () => endAfterDelivery(s, 'a', 'client', { stallMs: 60_000, talk: talked(SIZE, { quiet, ahead }), behind })));
    await until(() => r.saw.end !== '');
    expect(r.saw).toEqual({ got: SIZE, end });
  });
}

/** A client whose program closes now. `left`: what the kernel says is not delivered yet, of this client only. No timer runs by itself. */
async function clientOf(said: number, { behind, lost, ...how }: { quiet?: number; ahead?: number; pause?: number; behind?: boolean; lost?: boolean }, left: number) {
  const { by, endsWaiting, breakOff, takes, forward, warn, Talk } = await byHand(), saw: string[] = [], kernel = { left, reads: 0, says: undefined as Promise<void> | undefined }; let client!: Socket<any>, ino = 0, ends = 0;
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, socket: { open(s) { client = s; }, data() {}, end() { saw.push('end'); }, close(_s, e) { if (e) saw.push('reset'); } } });
  const read = spyOn(files, 'readFile').mockImplementation((async () => {
    kernel.reads++;
    await kernel.says;
    return `\n 0: 0100007F:1F90 0100007F:B3C2 04 ${kernel.left.toString(16).toUpperCase().padStart(8, '0')}:00000000 01:00000014 00000000  1000        0 ${ino} 2\n`;
  }) as unknown as typeof files.readFile);
  cleanups.push(() => l.stop(true), () => read.mockRestore());
  const me = await sender(l.port, 10, (s) => {
    const plain = s.shutdown;
    s.shutdown = () => { ends++; plain.call(s); };
    ino = fstatSync((s as any).fd).ino;
    const e = by(s, 'a', 'client', { talk: talked(said, { ...how, now: 0, talk: new Talk() }), behind, lost });
    takes(1);
    return e;
  });
  const now = async (ms = 0) => { await Bun.sleep(50); await forward(ms); await Bun.sleep(20); return saw.join(); };
  await now();   // what it had sent by then was read
  return {
    kernel, endsWaiting, breakOff, takes, warn,
    /** How often our end was sent. */
    ends: () => ends,
    /** What the client has seen, and what `ms` later. */
    now,
    async says(bytes: number) { const all = me.dropped + bytes; client.write(block.subarray(0, bytes)); await until(() => me.dropped >= all || me.gone > 0); return now(); },
  };
}

const never = new Promise<void>(() => {});
onLinux('a client is reset as soon as it has sent more than an answer, if the rest for it is on its way for sure. Else it gets that first', async () => {
  for (const rest of [FEW, FEW + 1]) {
    const c = await clientOf(SIZE, { ahead: FEW }, rest);
    expect([await c.says(UPLOAD), await c.says(1)]).toEqual(['end', rest === FEW ? 'end,reset' : 'end']);
    if (rest === FEW) continue;
    for (const left of [FEW, 0]) {   // the last bytes of a long answer need not be on their way
      c.kernel.left = left;
      expect(await c.now(100)).toBe(left ? 'end' : 'end,reset');
    }
  }
});

onLinux('a client may answer as much as its program has said in all: 10 KiB at least, 64 KiB at most. More is an upload', async () => {
  for (const [said, may] of [[1, FEW], [FEW + 1, FEW + 1], [UPLOAD, UPLOAD], [UPLOAD + 1, UPLOAD]] as const) {
    const c = await clientOf(said, {}, 0);
    expect([said, await c.says(may), await c.says(1)]).toEqual([said, 'end', 'end,reset']);
  }
});

onLinux('a client that sends more than an answer to a few words is reset at once: they are on their way, so the kernel is not asked, nor waited for', async () => {
  for (const said of [FEW, FEW + 1]) {
    let c = await clientOf(said, {}, 1 << 20);
    expect([await c.says(said), await c.says(1), c.kernel.reads > 0]).toEqual(['end', said > FEW ? 'end' : 'end,reset', said > FEW]);
    c = await clientOf(said, {}, 1 << 20);
    c.kernel.says = never;
    expect([await c.now(500), await c.says(said), await c.says(1), c.kernel.reads]).toEqual(['end', 'end', said > FEW ? 'end' : 'end,reset', 1]);
  }
});

for (const [who, how] of Object.entries({ 'a client that had just sent a lot': { ahead: FEW + 1 }, 'the client of a program that had been quiet': { quiet: QUIET_MS + 1 } })) {
  onLinux(`${who} has nothing to answer: a word brings the reset, but not before it has the rest`, async () => {
    let c = await clientOf(SIZE, how, FEW);
    expect([await c.now(), await c.says(1)]).toEqual(['end', 'end,reset']);
    for (const said of [SIZE, 2 * FEW]) {
      c = await clientOf(said, how, FEW + 1);
      expect([await c.now(), await c.says(Math.min(said, UPLOAD)), await c.says(1)]).toEqual(['end', 'end', 'end']);   // it may answer that
      c.kernel.left = 0;
      expect([said, await c.now(100)]).toEqual([said, 'end,reset']);
    }
  });
  onLinux(`${who} is closed at once if its program has said little in all`, async () => {
    for (const said of [0, FEW, FEW + 1]) {
      const c = await clientOf(said, how, 1 << 20);
      expect([await c.now(), c.endsWaiting(), await c.says(1), c.kernel.reads > 0]).toEqual(said > FEW ? ['end', 1, 'end', true] : ['end', 0, 'end,reset', false]);
    }
  });
  onLinux(`${who} may answer if the last words of its program had to wait for it, also if it has read them before the kernel says so`, async () => {
    const c = await clientOf(SIZE, { ...how, behind: true }, 0);
    expect([await c.now(), await c.says(UPLOAD), await c.says(1)]).toEqual(['end', 'end', 'end,reset']);
  });
}

onLinux('a client that was just sending sees no end before it is silent for twice its longest pause, a second at most. If it goes on it has to be quiet, or sees none at all', async () => {
  const how = { ahead: FEW + 1, pause: 20 };
  let c = await clientOf(SIZE, how, 0);
  expect([await c.now(38), await c.now(1)]).toEqual(['', 'end']);
  c = await clientOf(SIZE, how, 0);
  expect([await c.now(38), await c.says(1)]).toEqual(['', 'reset']);
  c = await clientOf(SIZE, how, FEW + 1);
  expect([await c.now(38), await c.says(1)]).toEqual(['', '']);   // it has yet to read, so it may answer
  expect([await c.now(QUIET_MS - 1), await c.now(1)]).toEqual(['', 'end']);
  c = await clientOf(SIZE, { ...how, pause: QUIET_MS - 1 }, 0);
  expect([await c.now(QUIET_MS - 2), await c.now(1)]).toEqual(['', 'end']);
  c = await clientOf(SIZE, { ...how, ahead: FEW }, 0);
  expect(await c.now()).toBe('end');   // this one had only answered
});

onLinux('a client in the middle of an upload that has our end already must not take it for the answer: the reset does not wait for a kernel that says nothing', async () => {
  const c = await clientOf(SIZE, {}, 1 << 20), { kernel } = c, late = Promise.withResolvers<void>();
  expect([await c.says(UPLOAD), await c.says(1)]).toEqual(['end', 'end']);
  // It has yet to read. So the kernel is asked every 50 ms, however often the client says something.
  const before = kernel.reads;
  expect([await c.now(1000), await c.says(1), await c.says(1), kernel.reads - before]).toEqual(['end', 'end', 'end', 2 * 20]);
  c.takes(1000);
  expect(await c.now()).toBe('end');   // this process had stood still, not the kernel
  kernel.says = late.promise;
  expect(await c.now(199)).toBe('end');
  late.resolve();
  expect(await c.now()).toBe('end');   // it says so once more
  kernel.says = never;
  expect([await c.now(150), await c.now(1)]).toEqual(['end', 'end,reset']);   // its last word came 200 ms ago
  expect(c.warn.mock.calls.flat().join()).toMatch(/^\[end-socket\] sandbox a, client: closed with 1048576 bytes not delivered yet, 2 s after the last progress, 2 s after its end$/);
});

onLinux('a client in the middle of an upload that has seen no end from us gets a reset, however late: also when its time is over', async () => {
  const c = await clientOf(SIZE, { ahead: FEW + 1, pause: 20 }, 1 << 20);
  c.kernel.says = never;
  expect([await c.says(1), await c.now(END_STALL_MS - 100)]).toEqual(['', '']);
  expect(await c.now(200)).toBe('reset');
});

onLinux('our end is sent once, also if the first look at the kernel says that the client may answer after all', async () => {
  const c = await clientOf(SIZE, { quiet: QUIET_MS + 1 }, FEW + 1);
  expect([await c.now(500), await c.says(UPLOAD), c.ends()]).toEqual(['end', 'end', 1]);
});

onLinux('a client whose program was reset never sees an end from us: it gets everything there is, however little the program had said and whatever the client says, and then a reset', async () => {
  for (const [said, how] of [[SIZE, {}], [SIZE, { behind: true }], [SIZE, { ahead: FEW + 1, pause: 20 }], [FEW, {}], [FEW, { ahead: FEW + 1 }], [0, { quiet: QUIET_MS + 1 }]] as const) {
    const c = await clientOf(said, { ...how, lost: true }, 1);
    expect([said, how, await c.now(500), await c.says(1), await c.says(UPLOAD), await c.now(QUIET_MS)]).toEqual([said, how, '', '', '', '']);
    c.kernel.left = 0;
    expect([said, how, await c.now(50), c.ends()]).toEqual([said, how, 'reset', 0]);
  }
  // Nor does one that does not take it, or if the kernel says nothing: then it is over after the wait as well.
  for (const says of [undefined, never]) {
    const c = await clientOf(SIZE, { lost: true }, 1 << 20);
    if (says) c.kernel.says = says;
    expect([await c.now(END_STALL_MS - 100), await c.now(700), c.ends()]).toEqual(['', 'reset', 0]);
    expect(c.warn.mock.calls.at(-1)!.join()).toMatch(new RegExp(`^\\[end-socket\\] sandbox a, client: closed with ${says ? 'an unknown number of' : 1 << 20} bytes not delivered yet, 15 s after the last progress, 15 s after its end$`));
  }
});

onLinux('when this process exits, a client in the middle of an upload is reset, and no other one that waits for its end', async () => {
  const seen: string[] = [];
  for (const [how, bytes] of [[{}, 0], [{}, UPLOAD], [{}, UPLOAD + 1], [{ ahead: FEW + 1, pause: QUIET_MS / 2 }, 0]] as const) {
    const c = await clientOf(SIZE, how, 1 << 20);
    if (bytes) await c.says(bytes);
    c.breakOff();
    seen.push(await c.now());
  }
  expect(seen).toEqual(['end', 'end', 'end,reset', 'reset']);
});

onLinux('what a client had sent when its program closed is read first, if its socket was paused: one in the middle of an upload sees no end', async () => {
  const seen: unknown[] = [];
  for (const has of [UPLOAD, UPLOAD + 1]) {
    const saw: string[] = []; let e: Ending | undefined;
    const l = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, socket: { open(s) { s.write(block.subarray(0, has)); }, data() {}, end() { saw.push('end'); }, close(_s, err) { if (err) saw.push('reset'); } } });
    cleanups.push(() => l.stop(true));
    const { socket } = await sender(l.port, 10, (s) => { s.pause(); return { drop: (b) => e?.drop(b), written() {}, closed: () => e?.closed() }; });
    await Bun.sleep(50);   // all of it has arrived
    e = endAfterDelivery(socket, 'a', 'client', { talk: talked(SIZE) });
    await until(() => saw.length > 0);
    seen.push(saw);
  }
  expect(seen).toEqual([['end'], ['reset']]);
});

test('a client is ahead with what it has said since it was quiet, less what its program has said to that', async () => {
  const { Talk, takes } = await byHand(), t = new Talk(), now = () => [t.said, t.ahead, t.pause, t.uploads(t.heardAt), t.uploads(t.heardAt + QUIET_MS - 1), t.uploads(t.heardAt + QUIET_MS)];
  t.client(FEW); takes(7); t.client(3); takes(2); t.program(2);
  expect(now()).toEqual([2, FEW + 1, 7, true, true, false]);
  t.program(1);
  expect(now()).toEqual([3, FEW, 7, false, false, false]);
  t.program(1 << 20); takes(QUIET_MS - 3); t.client(5);
  expect(now()).toEqual([(1 << 20) + 3, 5, QUIET_MS - 1, false, false, false]);
  takes(QUIET_MS); t.client(8);
  expect(now()).toEqual([(1 << 20) + 3, 8, 0, false, false, false]);
});

onLinux('our end for a client whose program had been quiet does not overtake what is still queued here, whatever that program is said to have said', async () => {
  const saw = await Promise.all([SIZE, 1].map(async (said) => {
    const r = reader({ pause: () => 60 });   // for longer than the first look
    await sender(r.port, SIZE, (s, queued) => endAfterDelivery(s, 'a', 'client', { queued, talk: talked(said, { quiet: QUIET_MS * 2 }) }), { early: true });
    await until(() => r.saw.end !== '');
    return r.saw;
  }));
  expect(saw).toEqual([{ got: SIZE, end: 'normal' }, { got: SIZE, end: 'normal' }]);
});

onLinux('a table that was read before the last bytes for a client says nothing about them', async () => {
  const { by, endsWaiting, forward } = await byHand(), old = Promise.withResolvers<void>();
  await ended(1, { by });
  const r = reader({ pours: Infinity, pause: () => 20 });
  let e: Ending | undefined, reads = 0;
  const { socket } = await sender(r.port, 10, () => ({ drop: (b) => e?.drop(b), written() {}, closed: () => e?.closed() }));
  while (await undelivered(socket) !== 0) await Bun.sleep(5);   // these 10 it has
  const read = spyOn(files, 'readFile').mockImplementation((async (path: string) => { const rows = readFileSync(path, 'latin1'); reads++; await old.promise; return rows; }) as unknown as typeof files.readFile);
  cleanups.push(() => { old.resolve(); read.mockRestore(); });
  await forward(500);
  expect(reads).toBe(1);   // it lists this client, with nothing left to deliver
  for (let left = SIZE; left; await Bun.sleep(5)) left -= Math.max(0, socket.write(new Uint8Array(left)));
  e = by(socket, 'a', 'client', { talk: talked(SIZE, { now: 500 }) });
  await until(() => endsWaiting() === 2);
  old.resolve();
  await Bun.sleep(20);   // that answer is in before the clock goes on
  for (let i = 0; i < 1000 && r.saw.end === ''; i++) { await forward(10); await Bun.sleep(5); }
  expect(r.saw.got).toBe(SIZE + 10);
});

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
  tableAtOnce();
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
  b!.e.drop(mib(11)); b!.e.closed(); b!.e.drop(mib(11)); b!.e.written();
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
  const held: Socket<any>[] = []; let resets = 0;
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, socket: { open(s) { held.push(s); }, data() {}, end() {}, close(_s, e) { if (e) resets++; } } });
  cleanups.push(() => l.stop(true));
  let ports = 0;
  const one = (sandbox: string) => sender(l.port, 10, (s) => endAfterDelivery(s, sandbox, `port ${ports++ % 4}`)), all: Awaited<ReturnType<typeof one>>[] = [];
  for (const sandbox of ['a', 'b', 'c', 'd']) {
    all.push(...await Promise.all(Array.from({ length: ENDING_MAX_EACH }, () => one(sandbox))));
    if (sandbox === 'a') expect((await one(sandbox)).gone).toBeGreaterThan(0);
  }
  await until(() => held.length === ENDING_MAX + 1);
  expect(all.filter((x) => x.gone).length).toBe(0);
  expect([(await one('e')).gone > 0, resets]).toEqual([true, 0]);
  const cut = await sender(l.port, 10, (s) => endAfterDelivery(s, 'e', 'client', { talk: talked(10), lost: true }));
  await until(() => resets > 0);
  expect([cut.gone > 0, resets]).toEqual([true, 1]);   // not a normal end, even so
  // Over TLS, end() alone would wait for the other side for ever.
  const dir = mkdtempSync(join(tmpdir(), 'pt-end-')), id = loadOrMakeIdentity(dir);
  rmSync(dir, { recursive: true });
  const secure = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, tls: { cert: id.certPem, key: id.keyPem }, socket: { data() {}, end() {} } });
  cleanups.push(() => secure.stop(true));
  const overTls = await sender(secure.port, 10, (s) => endAfterDelivery(s, 'e', 'reader'), { tls: true });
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

onLinux('the table of the kernel is read only if an end takes long, and the longer that keeps this process busy, the less often. The longest wait holds in between', async () => {
  const { by, endsWaiting, takes, forward } = await byHand(); let late = 400, half = 0;
  const read = spyOn(files, 'readFile').mockImplementation((async () => { takes(late / 2); return { split() { takes(half); return ['', '']; } }; }) as unknown as typeof files.readFile);
  cleanups.push(() => read.mockRestore());
  /** How often it was read `ms` later. */
  const reads = async (ms: number) => { await forward(ms); return read.mock.calls.length / 2; };
  const [quick] = await ended(1, { by });
  quick!.e.closed();
  expect(await reads(700)).toBe(0);
  const [long] = await ended(1, { by, maxMs: 1250 }), [quiet] = await ended(1, { by });
  expect(await reads(600)).toBe(1);   // it came 400 ms late, but that was no work here
  late = 0; half = 30;
  expect(await reads(500)).toBe(2);   // its two halves took 60 ms, so it is left alone for 600 ms
  expect([await reads(500), endsWaiting()]).toEqual([2, 1]);
  expect(await reads(500)).toBe(3);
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

onLinux('a socket that ends while the table is read is judged from the next one on: its row there can be from before its last bytes', async () => {
  const { by, forward } = await byHand();
  await ended(1, { by });
  let go!: () => void, left = 1;   // all that it had then was delivered
  const late = new Promise<void>((r) => { go = r; });
  const read = spyOn(files, 'readFile').mockImplementationOnce((async (path: string) => { await late; return files.readFile(path, 'latin1'); }) as unknown as typeof files.readFile);
  cleanups.push(() => read.mockRestore());
  await forward(500);
  const [x] = await ended(1, { by, stallMs: END_STALL_MS });
  table([x!], () => left);
  go();
  await Bun.sleep(20);
  const gone = async () => { await Bun.sleep(20); return x!.gone > 0; };
  for (let i = 1; i <= 32; i++) { left = SIZE - i; await forward(500); }
  expect(await gone()).toBe(false);
  await forward(END_STALL_MS);   // nothing more is taken
  expect(await gone()).toBe(true);
});

onLinux('an answer of the kernel that takes longer than the wait does not end what came after the question', async () => {
  const { by, forward } = await byHand(), late = Promise.withResolvers<void>();
  const read = spyOn(files, 'readFile').mockImplementation((async (path: string) => { const rows = readFileSync(path, 'latin1'); await late.promise; return rows; }) as unknown as typeof files.readFile);
  cleanups.push(() => { late.resolve(); read.mockRestore(); });
  const one = () => ended(1, { by, stallMs: 1000 }), [asked] = await one(), gone = async (ms: number) => { await forward(ms); await Bun.sleep(20); return [asked!, next!].map((x) => x.gone > 0); };
  await forward(500);
  const [next] = await one();
  expect([read.mock.calls.length, ...await gone(2000)]).toEqual([1, false, false]);
  late.resolve();
  expect(await gone(500)).toEqual([false, false]);
  expect(await gone(2000)).toEqual([true, true]);   // no byte is taken any more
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
  expect(warn.mock.calls.flat().join()).toMatch(/sandbox a, reader: closed with an unknown number of bytes not delivered yet, 16 s after the last progress/);
});

// Its timers go on until a GiB that it has read for nobody has faded: 16 s.
const idle = `
import { endAfterDelivery } from './endSocket.ts';
const program = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data(s) { s.end(); } } });
let end;
await Bun.connect({ hostname: '127.0.0.1', port: program.port, socket: {
  open(s) { s.write('abc'); end = endAfterDelivery(s, 'a', 'reader'); end.drop({ byteLength: 1 << 30 }); },
  data() {}, close() { end.closed(); program.stop(); },
} });
`;
test('no timer keeps a process alive that has nothing else to do', async () => {
  const child = Bun.spawn([process.execPath, '-e', idle], { cwd: import.meta.dir, stdout: 'inherit', stderr: 'inherit' });
  cleanups.push(() => child.kill());
  expect(await child.exited).toBe(0);
}, 10_000);
