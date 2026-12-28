// Run: bun test src/telemetry/exportQueue.test.ts
import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Chunk } from './exportFormats';
import { ExportQueue, type ExportQueueOptions, type Gone } from './exportQueue';
import { EXPORT_BODY, GiB, KiB, MiB } from './limits';
import { headed, writeWhole } from './spool';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const HOUR = 3600_000;

function rig(o: Partial<ExportQueueOptions> = {}) {
  const dir = o.dir ?? join(mkdtempSync(join(tmpdir(), 'export-')), 'export');
  if (!o.dir) dirs.push(join(dir, '..'));
  const gone: [string, number, Gone][] = [], clock = { now: Date.now() };
  const q = new ExportQueue({ dir, dropped: (...x) => gone.push(x), free: async () => 100 * GiB, now: () => clock.now, ...o });
  return { q, dir, gone, clock };
}
/** One line that gzip cannot make smaller. */
const chunk = (text: string, bytes = 0): Chunk => ({ bytes: Buffer.from(`${text}${bytes ? ` ${crypto.getRandomValues(Buffer.alloc(Math.ceil(bytes * 0.75))).toString('base64')}` : ''}\n`), lines: 1 });
const first = (s: string) => s.split(' ')[0]!;
/** Takes all that waits for a target, as a receiver that is never down. Each body as the first word of its lines. */
async function takeAll(q: ExportQueue, target: string): Promise<string[][]> {
  const out: string[][] = [];
  for (let w = q.next(target); w; w = q.next(target)) {
    const r = (await q.read(w))!, text = Buffer.from(Bun.gunzipSync(r.gz)).toString();
    expect([w.lines, w.bytes]).toEqual([r.sizes.reduce((n, s) => n + s[1], 0), text.length]);
    expect(r.sizes.reduce((n, s) => n + s[0], 0)).toBe(text.length);
    out.push(text.trimEnd().split('\n').map(first));
    q.settle(w, r.sizes);
  }
  return out;
}

test('lines come out in order, in bodies of a bounded size, and nothing of them is left', async () => {
  const { q, dir, gone } = rig(), want: string[] = [];
  for (let i = 0; i < 60; i++) { q.push('alt_1', [chunk(`n${i}`, 50 * KiB)]); want.push(`n${i}`); if (i % 7 === 0) await q.flush(); }
  await q.flush(); await q.flush();
  expect(q.used('alt_1')).toMatchObject({ lines: 60 });
  const bodies = await takeAll(q, 'alt_1');
  expect(bodies.flat()).toEqual(want);
  // 17 of these are just under 900,000 bytes.
  expect(Math.max(...bodies.map((b) => b.length))).toBe(17);
  expect([q.used('alt_1'), readdirSync(join(dir, 'alt_1')), gone]).toEqual([{ lines: 0, size: 0, files: 0, at: null }, [], []]);
});

test('a target that is down has a few files, not one for each second; one that is being sent is not added to', async () => {
  const { q, clock } = rig();
  for (let i = 0; i < 100; i++) { q.push('alt_1', [chunk(`n${i}`)]); await q.flush(); clock.now += 1_000; }
  expect(q.used('alt_1').files).toBe(1);
  const w = q.next('alt_1')!;
  expect(q.next('alt_1')).toBeNull();
  q.push('alt_1', [chunk('while it is sent')]); await q.flush();
  expect([q.used('alt_1').files, q.used('alt_1').lines]).toEqual([2, 101]);
  q.back(w);
  expect((await takeAll(q, 'alt_1')).map((b) => b.length)).toEqual([100, 1]);
  // Lines of ten minutes are the most that grow old together.
  for (let i = 0; i < 60; i++) { q.push('alt_1', [chunk(`n${i}`)]); await q.flush(); clock.now += 60_000; }
  expect(q.used('alt_1').files).toBe(6);
});

test('what waits is there after a crash, and only for root to read', async () => {
  const a = rig();
  a.q.push('alt_1', [chunk('one'), chunk('two')]); a.q.push('alt_2', [chunk('other')]);
  await a.q.flush();
  const file = join(a.dir, 'alt_1', readdirSync(join(a.dir, 'alt_1'))[0]!);
  expect([a.dir, join(a.dir, 'alt_1'), file].map((p) => (statSync(p).mode & 0o777).toString(8))).toEqual(['700', '700', '600']);
  // What a crash can leave, and what is not ours.
  writeFileSync(`${file}.tmp`, 'half'); writeFileSync(join(a.dir, 'stray'), 'x'); mkdirSync(join(a.dir, 'no target!'));
  writeFileSync(join(a.dir, 'alt_2', '00000000000001.seg'), 'not as it was written');
  const b = rig({ dir: a.dir });
  expect(b.gone).toEqual([['alt_2', 0, 'damaged']]);
  expect(readdirSync(a.dir).sort()).toEqual(['alt_1', 'alt_2']);
  b.q.push('alt_1', [chunk('three')]); await b.q.flush();
  expect([await takeAll(b.q, 'alt_1'), await takeAll(b.q, 'alt_2')]).toEqual([[['one', 'two', 'three']], [['other']]]);
});

test('over its room, or a day old, the oldest lines of a target go and are counted; another target keeps its own', async () => {
  const { q, gone, clock } = rig({ limits: { target: { bytes: 4 * MiB, files: 1_000, ms: 24 * HOUR } } });
  q.push('alt_2', [chunk('small')]);
  for (let i = 0; i < 12; i++) { q.push('alt_1', [chunk(`n${i}`, 800 * KiB)]); await q.flush(); }
  const lost = 12 - q.used('alt_1').lines;
  expect(q.used('alt_1').size).toBeLessThanOrEqual(4 * MiB);
  expect(gone).toEqual(Array.from({ length: lost }, () => ['alt_1', 1, 'full']));
  expect((await takeAll(q, 'alt_1')).flat()).toEqual(Array.from({ length: 12 - lost }, (_, i) => `n${i + lost}`));
  clock.now += 24 * HOUR + 1; gone.length = 0;
  q.push('alt_1', [chunk('new')]); await q.flush();
  expect([gone, q.used('alt_1').lines, q.used('alt_2').lines]).toEqual([[['alt_2', 1, 'old']], 1, 0]);

  const few = rig({ limits: { target: { bytes: 4 * MiB, files: 3, ms: 24 * HOUR }, body: 10 } });
  for (let i = 0; i < 5; i++) { few.q.push('alt_1', [chunk(`number-${i}`)]); await few.q.flush(); }
  expect([few.gone.length, (await takeAll(few.q, 'alt_1')).flat()]).toEqual([2, ['number-2', 'number-3', 'number-4']]);
});

test('a full box takes from the target with the most, and with little disk left the queues do not grow', async () => {
  const { q, gone } = rig({ limits: { box: 5 * MiB } });
  for (let i = 0; i < 8; i++) { q.push('alt_big', [chunk(`n${i}`, 800 * KiB)]); await q.flush(); if (i < 2) { q.push('alt_small', [chunk(`s${i}`, 800 * KiB)]); await q.flush(); } }
  expect(new Set(gone.map((g) => g[0]))).toEqual(new Set(['alt_big']));
  expect(q.used('alt_small').lines).toBe(2);
  expect(q.used('alt_big').size + q.used('alt_small').size).toBeLessThanOrEqual(5 * MiB);

  let free = 100 * GiB;
  const low = rig({ free: async () => free, limits: { lowDisk: MiB } });
  for (let i = 0; i < 3; i++) { low.q.push('alt_1', [chunk(`n${i}`, 800 * KiB)]); await low.q.flush(); }
  const before = low.q.used('alt_1').size;
  free = GiB;
  for (let i = 3; i < 6; i++) { low.q.push('alt_1', [chunk(`n${i}`, 790 * KiB)]); await low.q.flush(); }
  expect(low.q.used('alt_1').size).toBeLessThanOrEqual(before);
  // The new ones are kept, and a target that takes its lines goes on.
  expect((await takeAll(low.q, 'alt_1')).flat()).toEqual(['n3', 'n4', 'n5']);
  low.q.push('alt_1', [chunk('n6', 800 * KiB)]); await low.q.flush();
  expect((await takeAll(low.q, 'alt_1')).flat()).toEqual(['n6']);
});

test('memory is bounded, and is free again once lines are written or their target is gone', async () => {
  const { q, gone } = rig({ limits: { memory: 100, body: 1_000 } });
  q.push('alt_1', [chunk('a'.repeat(60))]); q.push('alt_2', [chunk('b'.repeat(60))]);
  expect(gone).toEqual([['alt_2', 1, 'memory']]);
  await q.flush();
  q.push('alt_2', [chunk('b'.repeat(60))]);
  await q.end(['alt_2']);
  q.push('alt_1', [chunk('c'.repeat(60))]); await q.flush();
  expect([gone.length, (await takeAll(q, 'alt_1')).flat().map((l) => l[0])]).toEqual([1, ['a', 'c']]);
});

test('the clock of the machine is put back or forward: lines go after a day that went by, and what is there after a restart waits no longer than that', async () => {
  let ahead = 0;
  const { q, dir, gone, clock } = rig({ now: () => clock.now + ahead, steady: () => clock.now });
  q.push('alt_1', [chunk('one')]); await q.flush();
  ahead = 25 * HOUR; await q.flush();
  ahead = -25 * HOUR; clock.now += 24 * HOUR; await q.flush();
  expect([gone, q.used('alt_1').lines]).toEqual([[], 1]);
  clock.now += 1; await q.flush();
  expect([gone, q.used('alt_1').lines]).toEqual([[['alt_1', 1, 'old']], 0]);
  q.push('alt_1', [chunk('two')]); await q.flush();
  // By the clock of the machine it is of a day that is still to come.
  const next = rig({ dir, now: () => clock.now + ahead - 24 * HOUR, steady: () => clock.now });
  clock.now += 24 * HOUR; await next.q.flush(); expect(next.gone).toEqual([]);
  clock.now += 1; await next.q.flush(); expect(next.gone).toEqual([['alt_1', 1, 'old']]);
});

test('what is given up while it is written or sent goes as that ends, is counted once, and takes none with it that came after', async () => {
  let gate = Promise.withResolvers<void>();
  const { q, dir, gone } = rig({ write: async (path, parts) => { await gate.promise; await writeWhole(path, parts); } });
  q.push('alt_1', [chunk('one')]);
  const writing = q.flush(); await Bun.sleep(10);
  q.empty('alt_1', 'missing'); q.empty('alt_1', 'off'); q.push('alt_1', [chunk('two')]);
  expect([gone, q.used('alt_1').lines]).toEqual([[], 2]);
  gate.resolve(); await writing;
  expect([gone, q.used('alt_1').lines, readdirSync(join(dir, 'alt_1'))]).toEqual([[['alt_1', 1, 'missing']], 1, []]);
  await q.flush();
  // The receiver has the first of two, and then the target is given up.
  q.push('alt_1', [chunk('three')]); await q.flush();
  const w = q.next('alt_1')!, part = (await q.read(w, 1))!;
  q.empty('alt_1', 'off'); q.settle(w, part.sizes);
  expect([gone.slice(1), q.used('alt_1'), q.next('alt_1')]).toEqual([[['alt_1', 1, 'off']], { lines: 0, size: 0, files: 0, at: null }, null]);
});

test('a target that is no more has nothing left, whether it waited, was being written or was being sent', async () => {
  const { q, dir, gone } = rig();
  for (const t of ['alt_1', 'alt_2', 'alt_3']) q.push(t, [chunk(t)]);
  await q.flush();
  const sent = q.next('alt_2')!;
  q.push('alt_1', [chunk('more')]);
  const writing = q.flush();
  await q.end(['alt_1', 'alt_2', 'alt_never']); await writing;
  expect(readdirSync(dir)).toEqual(['alt_3']);
  expect(await q.read(sent)).toBeNull();
  q.settle(sent, [[7, 1]]);
  expect([q.next('alt_1'), q.next('alt_2'), (await takeAll(q, 'alt_3')).flat()]).toEqual([null, null, ['alt_3']]);
  expect(gone.filter((g) => g[2] !== 'damaged')).toEqual([]);
});

test('a disk that does not write costs the lines, which are counted, and nothing else', async () => {
  const { q, dir, gone } = rig();
  q.push('alt_1', [chunk('kept')]); await q.flush();
  const own = join(dir, 'alt_1');
  chmodSync(own, 0o500);
  // Root writes anyway: then the directory is a file.
  const root = process.getuid?.() === 0;
  if (root) { rmSync(own, { recursive: true }); writeFileSync(own, ''); }
  q.push('alt_1', [chunk('lost')]); await q.flush();
  if (root) rmSync(own); else chmodSync(own, 0o700);
  q.push('alt_1', [chunk('after')]); await q.flush();
  expect(gone.filter((g) => g[2] === 'disk')).toEqual([['alt_1', 1, 'disk']]);
  expect((await takeAll(q, 'alt_1')).flat().at(-1)).toBe('after');
  expect(q.used('alt_1')).toEqual({ lines: 0, size: 0, files: 0, at: null });
});

test('whatever fails on the way to the disk, the lines are counted, and the file and the memory are free again', async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'export-')), 'export'), own = join(dir, 'alt_1'), gz = Buffer.from('not gzip');
  dirs.push(join(dir, '..'));
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, `${String(Date.now()).padStart(14, '0')}.seg`), Buffer.concat([headed({ at: Date.now(), lines: 3, bytes: 90, sizes: [[90, 3]] }, gz).front, gz]));
  const { q, gone } = rig({ dir, limits: { memory: 100, body: 1_000 } }), was = q.used('alt_1');
  // Each fills the memory. The file they are to be added to is as it was written, and does not unzip.
  for (let i = 0; i < 3; i++) { q.push('alt_1', [chunk('x'.repeat(98))]); await q.flush(); }
  expect(gone).toEqual([['alt_1', 1, 'disk'], ['alt_1', 1, 'disk'], ['alt_1', 1, 'disk']]);
  expect([was.lines, q.used('alt_1')]).toEqual([3, was]);
  q.settle(q.next('alt_1')!, [[90, 3]]);
  q.push('alt_1', [chunk('after')]); await q.flush();
  expect((await takeAll(q, 'alt_1')).flat()).toEqual(['after']);
});

test('the folder cannot be synced after the file has its name: the lines are there, and are not called lost as well', async () => {
  let fails = false;
  const { q, dir, gone } = rig({ write: async (path, parts) => { await writeWhole(path, parts); if (fails) throw Object.assign(new Error('sync'), { code: 'EIO' }); } });
  // A new file, and one that is added to.
  for (const [target, first] of [['alt_1', true], ['alt_2', false]] as const) {
    fails = first; q.push(target, [chunk('a')]); await q.flush();
    fails = true; q.push(target, [chunk('b')]); await q.flush();
    const own = join(dir, target);
    expect(q.used(target)).toMatchObject({ lines: 2, files: 1, size: readdirSync(own).reduce((n, f) => n + statSync(join(own, f)).size, 0) });
    expect((await takeAll(q, target)).flat()).toEqual(['a', 'b']);
  }
  expect(gone).toEqual([]);
});

test('a file that was sent in part has the rest, which is added to, is told as lost, or goes on after a restart', async () => {
  const { q, dir, gone } = rig();
  const words = async (from: ExportQueue, most?: number) => { const w = from.next('alt_1')!, part = (await from.read(w, most))!; return { w, part, lines: Buffer.from(Bun.gunzipSync(part.gz)).toString().trimEnd().split('\n') }; };
  q.push('alt_1', ['a', 'b', 'c', 'd'].map((x) => chunk(x))); await q.flush();
  const one = await words(q, 5);
  expect([one.lines, one.part.sizes]).toEqual([['a', 'b'], [[2, 1], [2, 1]]]);
  q.settle(one.w, one.part.sizes);
  q.push('alt_1', [chunk('e')]); await q.flush();
  expect(q.used('alt_1')).toMatchObject({ lines: 3, files: 1 });
  const again = new ExportQueue({ dir, dropped: () => {} });
  expect([(await words(again)).lines, again.used('alt_1').lines]).toEqual([['c', 'd', 'e'], 3]);
  const two = await words(q, 0);
  q.settle(two.w, two.part.sizes, 'refused');
  // What is on its way is not taken from whoever sends it.
  const three = await words(q, 0);
  q.empty('alt_1', 'off');
  expect([three.lines, q.used('alt_1').lines]).toEqual([['d'], 2]);
  q.settle(three.w, three.part.sizes);
  q.push('alt_1', [chunk('f')]); q.empty('alt_1', 'off');
  expect([gone, q.used('alt_1').lines, readdirSync(join(dir, 'alt_1'))]).toEqual([[['alt_1', 1, 'refused'], ['alt_1', 1, 'off'], ['alt_1', 1, 'off']], 0, []]);
});

test('how far a file was sent is on the disk before the next part goes; while the disk does not take it, unsaved() says how many lines go twice', async () => {
  const { q, dir } = rig(), own = join(dir, 'alt_1'), part = async (from: ExportQueue, n: number) => { const w = from.next('alt_1')!, p = (await from.read(w, 2 * n))!; from.settle(w, p.sizes); return p.sizes.length; };
  const next = () => { const x = new ExportQueue({ dir, dropped: () => {} }); return x.used('alt_1').lines; };
  q.push('alt_1', Array.from({ length: 20 }, () => chunk('a'))); await q.flush();
  expect([await part(q, 5), q.unsaved(), next()]).toEqual([5, 0, 15]);
  // Something is in its way.
  const [file] = readdirSync(own).filter((f) => f.endsWith('.seg')), way = join(own, file!.replace('.seg', '.done.tmp'));
  mkdirSync(way);
  expect([await part(q, 5), q.unsaved()]).toEqual([5, 10]);
  await q.flush();
  expect(q.unsaved()).toBe(10);
  // Out of the way: the next flush writes it.
  rmSync(way, { recursive: true });
  await q.flush();
  expect([q.unsaved(), next()]).toEqual([0, 10]);
  // What it says is of no use without the lines, and goes with them.
  while (q.used('alt_1').lines) await part(q, 5);
  expect([readdirSync(own), next(), readdirSync(dir)]).toEqual([[], 0, []]);
  // Not a number: from the beginning.
  const b = rig(); b.q.push('alt_1', [chunk('a'), chunk('b')]); await b.q.flush();
  const seg = join(b.dir, 'alt_1', readdirSync(join(b.dir, 'alt_1'))[0]!);
  writeFileSync(seg.replace('.seg', '.done'), '');
  expect(new ExportQueue({ dir: b.dir, dropped: () => {} }).used('alt_1').lines).toBe(2);
});

test('the head of a file has room for a body of the shortest chunks there can be', async () => {
  const { q, gone } = rig(), one: Chunk = { bytes: Buffer.from('\n'), lines: 1 };
  q.push('alt_1', Array(EXPORT_BODY).fill(one)); await q.flush();
  const w = q.next('alt_1')!;
  expect([w.lines, (await q.read(w))!.sizes.length, gone]).toEqual([EXPORT_BODY, EXPORT_BODY, []]);
  expect(w.size).toBeGreaterThan(5 * MiB);
}, 30_000);

test('whatever happens in whatever order, each line is taken once, or counted as gone, or waits; the sizes are those of the disk', async () => {
  let lost = 0;
  const { q, dir, clock } = rig({ dropped: (_, lines) => { lost += lines; }, limits: { target: { bytes: 300 * KiB, files: 6, ms: HOUR }, box: 700 * KiB, memory: 200 * KiB, body: 60 * KiB } });
  const ids = ['alt_1', 'alt_2', 'alt_3', 'alt_4'], pick = <T>(of: T[]) => of[Math.floor(Math.random() * of.length)]!, busy: { w: NonNullable<ReturnType<typeof q.next>>; t: string }[] = [];
  let pushed = 0, taken = 0;
  const flushes: Promise<void>[] = [];
  for (let i = 0; i < 1_500; i++) {
    const r = Math.random(), t = pick(ids);
    if (r < 0.6) { q.push(t, [chunk(`${i}`, Math.random() * 30 * KiB)]); pushed++; }
    else if (r < 0.75) flushes.push(q.flush());
    else if (r < 0.9) { const w = q.next(t); if (w) busy.push({ w, t }); }
    else if (busy.length) { const { w } = busy.splice(Math.floor(Math.random() * busy.length), 1)[0]!; if (Math.random() < 0.5) q.back(w); else if (Math.random() < 0.2) q.settle(w, (await q.read(w, 0))!.sizes, 'refused'); else { const part = (await q.read(w, Math.random() * 60 * KiB))!; expect(Buffer.from(Bun.gunzipSync(part.gz)).length).toBe(part.sizes.reduce((n, s) => n + s[0], 0)); taken += part.sizes.length; q.settle(w, part.sizes); } }
    clock.now += Math.random() * 5_000;
    // A slow disk has its turn too, or there would be nothing to take.
    if (i % 40 === 0) await q.flush(); else if (i % 5 === 0) await Bun.sleep(0);
  }
  for (const { w } of busy) q.back(w);
  await Promise.all(flushes); await q.flush(); await q.flush();
  const waits = ids.map((t) => q.used(t));
  expect(taken + lost + waits.reduce((n, u) => n + u.lines, 0)).toBe(pushed);
  expect([taken > 50, lost > 50]).toEqual([true, true]);
  ids.forEach((t, i) => { const d = join(dir, t); expect(existsSync(d) ? readdirSync(d).filter((f) => f.endsWith('.seg')).reduce((n, f) => n + statSync(join(d, f)).size, 0) : 0).toBe(waits[i]!.size); });
  expect(waits.every((u) => u.size <= 300 * KiB && u.files <= 6)).toBe(true);
}, 30_000);
