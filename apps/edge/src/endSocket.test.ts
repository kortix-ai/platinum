// The end of a raw TCP socket: does the other side get every byte, whatever it says and however long it takes, and is
// what waits for it bounded? Real sockets; the reader has the small receive buffer of the CI machines, so most of the
// 4 MiB are still with the kernel of the sender when that one ends.
import { afterEach, expect, test } from 'bun:test';
import type { Socket } from 'bun';
import { endAfterDelivery, ENDING_MAX, type Ending } from './endSocket';
import { ciReceiveBuffer } from './receiveBuffer.fixture';

const SIZE = 4 * 1024 * 1024, WAIT = 300;
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) try { cleanups.pop()!(); } catch {} });
async function until(cond: () => boolean, ms = 5000) { for (const end = Date.now() + ms; !cond() && Date.now() < end;) await Bun.sleep(5); }

/** Writes `size` bytes to a port, then ends as told. `gone` is when its own socket closed. */
async function sender(port: number, size: number, end: (s: Socket<any>) => Ending | void) {
  const me = { gone: 0, socket: undefined as unknown as Socket<any> };
  let left = size, ending: Ending | void;
  const push = (s: Socket<any>) => { while (left) { const n = s.write(new Uint8Array(Math.min(left, 1 << 20))); if (n <= 0) return; left -= n; } ending ??= end(s); };
  me.socket = await Bun.connect({ hostname: '127.0.0.1', port, socket: {
    open: push, drain: push, data(_s, b) { ending?.drop(b); }, close() { ending?.closed(); me.gone = performance.now(); },
  } });
  return me;
}

/** Reads one piece, then does something else for `pause` ms. */
function reader(opts: { answers?: boolean; pause(got: number): number }) {
  const saw = { got: 0, end: '' };
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: {
    open(s) { ciReceiveBuffer(s); s.pause(); setTimeout(() => s.resume(), 50); },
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
  expect(r.saw.got).toBeLessThan(SIZE / 2);
});

let slept = false;
for (const [who, opts] of Object.entries({
  'a reader that answers': { answers: true, pause: () => 5 },
  'a reader that answers and takes longer than the wait': { answers: true, pause: () => 120 },
  'a silent reader that takes longer than the wait': { pause: () => 120 },
  'a silent reader that stops for longer than the wait': { pause: (got: number) => (got > SIZE / 4 && !slept ? (slept = true, WAIT * 3) : 5) },
})) {
  test.skipIf(process.platform !== 'linux')(`${who} gets every byte and a normal end`, async () => {
    const r = reader(opts), t0 = performance.now();
    await sender(r.port, SIZE, (s) => endAfterDelivery(s, WAIT));
    await until(() => r.saw.end !== '', 8000);
    expect(r.saw).toEqual({ got: SIZE, end: 'normal' });
    if (who.includes('longer')) expect(performance.now() - t0).toBeGreaterThan(WAIT * 2);
  });
}

test('a program that does not close is let go after the wait, one that sends for ever long before', async () => {
  const block = new Uint8Array(1 << 20);
  let sent = 0, stopped = false;
  const quiet = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, socket: { data() {}, end() {} } });
  const pour = (s: Socket<any>) => { for (;;) { const n = s.write(block); if (n <= 0) return; sent += n; if (n < block.length) return; } };
  const endless = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, socket: { open: pour, drain: pour, data() {}, end() {}, close() { stopped = true; } } });
  cleanups.push(() => quiet.stop(true), () => endless.stop(true));
  const t0 = performance.now();
  const [a, b] = await Promise.all([quiet.port, endless.port].map((port) => sender(port, 1000, (s) => endAfterDelivery(s, WAIT * 5))));
  await until(() => a!.gone > 0 && stopped);
  expect(a!.gone - t0).toBeGreaterThan(WAIT * 5);
  expect(a!.gone - t0).toBeLessThan(WAIT * 10);
  expect(b!.gone - t0).toBeLessThan(WAIT * 2);
  expect(sent).toBeLessThan(32 * 1024 * 1024);
});

test('only so many sockets wait: one more is closed at once, and there is room again when the others have closed', async () => {
  const held: Socket<any>[] = [];
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, socket: { open(s) { held.push(s); }, data() {}, end() {} } });
  cleanups.push(() => l.stop(true));
  const one = () => sender(l.port, 10, (s) => endAfterDelivery(s));
  const all = await Promise.all(Array.from({ length: ENDING_MAX }, one));
  await until(() => held.length === ENDING_MAX);
  expect(all.filter((x) => x.gone).length).toBe(0);
  expect((await one()).gone).toBeGreaterThan(0);
  for (const s of held.splice(0)) s.end();
  await until(() => all.every((x) => x.gone));
  const next = await one();
  await Bun.sleep(20);
  expect(next.gone).toBe(0);
  for (const s of held) s.end();
  await until(() => next.gone > 0);
});
