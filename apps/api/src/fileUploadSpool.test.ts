import { afterEach, beforeEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_REQUEST_BODY_BYTES, SERVER_IDLE_TIMEOUT_S } from './limits';
import { _resetBodyBudgetForTests, bodyBudgetStats } from './bodyBudget';
import {
  _resetFileUploadSpoolForTests, _setFileUploadSpoolDirForTests, _setFileUploadSpoolFsForTests,
  _setFileUploadSpoolLimitsForTests, _setFileUploadSpoolReceiveTimeoutForTests, _setFileUploadSpoolReceiveTimersForTests,
  acquireFileUploadSpool, fileUploadSpoolLimitsFromEnv, fileUploadSpoolStats,
  FILE_UPLOAD_SPOOL_CHUNK_BYTES, FileUploadLengthMismatch, FileUploadReceiveTimeout, FileUploadSpoolExhausted,
  FileUploadTooLarge, spoolFileUpload, type ReceiveTimers,
} from './fileUploadSpool';

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

let root = '';
let spoolRoot = '';
beforeEach(() => {
  root = mkdtempSync('/tmp/pt-file-upload-spool-');
  spoolRoot = join(root, 'spool');
  _resetBodyBudgetForTests();
  _resetFileUploadSpoolForTests();
  _setFileUploadSpoolDirForTests(spoolRoot, join(root, 'fallback'));
  _setFileUploadSpoolLimitsForTests({ minFreeBytes: 0, waitMs: 2_000 });
});
afterEach(() => {
  _resetFileUploadSpoolForTests();
  _resetBodyBudgetForTests();
  try { chmodSync(root, 0o700); } catch {}
  rmSync(root, { recursive: true, force: true });
});

const streamOf = (...chunks: Uint8Array[]) => new ReadableStream<Uint8Array>({
  start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close(); },
});
/** Emits the given chunks, then never finishes. */
const stalledStream = (...chunks: Uint8Array[]) => new ReadableStream<Uint8Array>({
  start(controller) { for (const chunk of chunks) controller.enqueue(chunk); },
  pull() { return new Promise<void>(() => {}); },
});
/**
 * A virtual clock for the receive timers. Time moves only when a test (or a
 * clocked stream) advances it, so a receive-timeout test gives the same
 * answer on an idle laptop and on a loaded CI runner.
 */
function virtualClock() {
  let now = 0;
  let nextHandle = 0;
  const due = new Map<number, { at: number; fn: () => void }>();
  const timers: ReceiveTimers = {
    set(fn, ms) { const handle = ++nextHandle; due.set(handle, { at: now + ms, fn }); return handle; },
    clear(handle) { due.delete(handle as number); },
  };
  return {
    timers,
    get pending() { return due.size; },
    /** Moves time forward by `ms`, firing every timer that falls due, earliest first. */
    advance(ms: number) {
      const until = now + ms;
      for (;;) {
        let first: [number, { at: number; fn: () => void }] | undefined;
        for (const entry of due) if (entry[1].at <= until && (!first || entry[1].at < first[1].at)) first = entry;
        if (!first) break;
        due.delete(first[0]);
        now = first[1].at;
        first[1].fn();
      }
      now = until;
    },
  };
}
type VirtualClock = ReturnType<typeof virtualClock>;
/** Emits a one-byte chunk `count` times (Infinity: forever), then closes; each chunk costs `everyMs` of virtual time, spent as the reader asks for it. */
const clockedDripStream = (clock: VirtualClock, everyMs: number, count: number) => {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= count) { controller.close(); return; }
      clock.advance(everyMs);
      sent++;
      try { controller.enqueue(new Uint8Array([sent & 0xff])); } catch { /* cancelled by a timer that just fired */ }
    },
  }, { highWaterMark: 0 });
};
/**
 * Advances `clock` by `stepMs` per event-loop turn until `work` settles. Only a turn that moves time counts toward
 * `maxSteps`: while no timer is armed, `work` is in real file I/O (statfs, mkdir, open, write, close, rm) and the
 * loop waits for it on a real macrotask. It used to count every turn, and 10,000 setImmediate turns are ~20 ms:
 * a staging deploy (2026-11-15, d0b8e5dae) hit an I/O stall longer than that before the receive timers were
 * armed, the loop gave up, the clock never moved again, and the test hung to bun's 5 s timeout with its upload
 * file still open. Out of steps now throws instead of handing back a promise that can never settle.
 */
async function advanceUntilSettled<T>(clock: VirtualClock, stepMs: number, work: Promise<T>, maxSteps = 10_000) {
  let settled = false;
  const result = work.then((v) => ({ v }), (e) => ({ e })).finally(() => { settled = true; });
  for (let steps = 0; !settled;) {
    if (clock.pending === 0) { await new Promise<void>((r) => setTimeout(r, 1)); continue; }
    if (++steps > maxSteps) throw new Error(`still unsettled after ${maxSteps} steps of ${stepMs} ms virtual time`);
    await new Promise<void>((r) => setImmediate(r));
    if (clock.pending > 0) clock.advance(stepMs);
  }
  return result;
}

function uploadFiles(dir = root): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    let names: string[] = [];
    try { names = readdirSync(d); } catch { return; }
    for (const name of names) {
      const p = join(d, name);
      let isDir = false;
      try { isDir = statSync(p).isDirectory(); } catch { continue; }
      if (isDir) walk(p); else if (name.endsWith('.upload')) out.push(p);
    }
  };
  walk(dir);
  return out;
}
async function until(fn: () => boolean, ms = 1_000) {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error('condition not reached'); await Bun.sleep(2); }
}
function expectNothingHeld() {
  expect(fileUploadSpoolStats()).toMatchObject({ active: 0, usedBytes: 0, waiters: 0 });
  expect(bodyBudgetStats()).toMatchObject({ inUseBytes: 0, activeTransfers: 0, transferWaiters: 0 });
}

test('limits: 32 active / 4 GiB defaults, per-org share, and clamps', () => {
  expect(fileUploadSpoolLimitsFromEnv({})).toMatchObject({
    capacityBytes: 4 * GiB, maxActive: 32, maxPerOrg: 24, idleReceiveMs: 50_000, absoluteReceiveMs: 900_000,
    minFreeBytes: GiB, inputEnvelopeBytes: 2 * MiB, dir: '/var/lib/platinum/file-upload-spool',
  });
  const clamped = fileUploadSpoolLimitsFromEnv({
    PT_FILE_UPLOAD_SPOOL_BYTES: '1', PT_FILE_UPLOAD_SPOOL_MAX_ACTIVE: '2', PT_FILE_UPLOAD_SPOOL_MAX_PER_ORG: '99',
    PT_FILE_UPLOAD_SPOOL_IDLE_MS: '5000', PT_FILE_UPLOAD_SPOOL_ABSOLUTE_MS: '10', PT_FILE_UPLOAD_SPOOL_MIN_FREE_BYTES: '0',
    PT_FILE_UPLOAD_SPOOL_MAX_ACTIVE_BOGUS: 'x',
  });
  expect(clamped).toMatchObject({ capacityBytes: MAX_REQUEST_BODY_BYTES, maxActive: 2, maxPerOrg: 2, idleReceiveMs: 5000, absoluteReceiveMs: 5000, minFreeBytes: 0 });
  expect(fileUploadSpoolLimitsFromEnv({ PT_FILE_UPLOAD_SPOOL_MAX_ACTIVE: '-3', PT_FILE_UPLOAD_SPOOL_BYTES: 'lots' })).toMatchObject({ maxActive: 32, capacityBytes: 4 * GiB });
});

test('chunked file uploads spool to disk and replay in bounded chunks', async () => {
  const source = new Uint8Array(FILE_UPLOAD_SPOOL_CHUNK_BYTES * 2 + 7).map((_, i) => i % 251);
  const spool = await spoolFileUpload(streamOf(source.subarray(0, 11), source.subarray(11)), source.byteLength);
  try {
    expect(fileUploadSpoolStats()).toMatchObject({ active: 1, usedBytes: source.byteLength });
    const reader = (await spool.openReadable()).getReader();
    const received: Uint8Array[] = [];
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      expect(item.value.byteLength).toBeLessThanOrEqual(FILE_UPLOAD_SPOOL_CHUNK_BYTES);
      received.push(item.value);
    }
    const merged = new Uint8Array(source.byteLength); let at = 0;
    for (const chunk of received) { merged.set(chunk, at); at += chunk.byteLength; }
    expect(merged).toEqual(source);
  } finally { await spool.dispose(); }
  expectNothingHeld();
  expect(uploadFiles()).toEqual([]);
});

test('a body shorter than Content-Length is rejected and leaves nothing behind', async () => {
  await expect(spoolFileUpload(streamOf(new Uint8Array([1, 2])), 3)).rejects.toBeInstanceOf(FileUploadLengthMismatch);
  expectNothingHeld();
  expect(uploadFiles()).toEqual([]);
});

test('a body longer than Content-Length is rejected before the excess is written', async () => {
  await expect(spoolFileUpload(streamOf(new Uint8Array([1]), new Uint8Array([2, 3])), 2)).rejects.toBeInstanceOf(FileUploadLengthMismatch);
  expectNothingHeld();
  expect(uploadFiles()).toEqual([]);
});

test('a body Bun cuts at maxRequestBodySize is FileUploadTooLarge (Bun already sent the client 413), not a generic failure', async () => {
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (sent++ < 2) c.enqueue(new Uint8Array(1024));
      else c.error(new Error('Request body exceeded maxRequestBodySize'));
    },
  });
  await expect(spoolFileUpload(body, null)).rejects.toBeInstanceOf(FileUploadTooLarge);
  expectNothingHeld();
  expect(uploadFiles()).toEqual([]);
});

test('the receive idle limit stays below Bun.serve idleTimeout so its 408 can be sent', () => {
  expect(SERVER_IDLE_TIMEOUT_S).toBe(60);
  expect(fileUploadSpoolLimitsFromEnv({ PT_FILE_UPLOAD_SPOOL_IDLE_MS: '120000' }).idleReceiveMs).toBe(50_000);
  expect(fileUploadSpoolLimitsFromEnv({ PT_FILE_UPLOAD_SPOOL_RECEIVE_MS: '30000' }).idleReceiveMs).toBe(30_000);
});

test('a declared length above the transport cap is refused before any admission', async () => {
  await expect(spoolFileUpload(streamOf(new Uint8Array([1])), MAX_REQUEST_BODY_BYTES + 1)).rejects.toBeInstanceOf(FileUploadTooLarge);
  expect(bodyBudgetStats().transfersAdmitted).toBe(0);
});

test('an undeclared upload reserves the transport cap on disk, then settles to its size at EOF', async () => {
  let push!: (chunk: Uint8Array | null) => void;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { push = (chunk) => (chunk ? controller.enqueue(chunk) : controller.close()); },
  });
  const pending = spoolFileUpload(body, null);
  push(new Uint8Array([1, 2]));
  await until(() => fileUploadSpoolStats().active === 1);
  expect(fileUploadSpoolStats().usedBytes).toBe(MAX_REQUEST_BODY_BYTES);
  push(new Uint8Array([3]));
  push(null);
  const spool = await pending;
  try {
    expect(spool.size).toBe(3);
    expect(fileUploadSpoolStats()).toMatchObject({ active: 1, usedBytes: 3, totalReservedBytes: 3 });
  } finally { await spool.dispose(); }
  expectNothingHeld();
});

test('memory admission is a small envelope, not the transport cap, and is released on abort', async () => {
  for (const declared of [MAX_REQUEST_BODY_BYTES, null]) {
    const abort = new AbortController();
    const upload = spoolFileUpload(stalledStream(), declared, abort.signal);
    await until(() => fileUploadSpoolStats().active === 1);
    expect(bodyBudgetStats().inUseBytes).toBe(2 * MiB);
    expect(bodyBudgetStats().activeTransfers).toBe(1);
    abort.abort();
    await expect(upload).rejects.toMatchObject({ name: 'AbortError' });
    expectNothingHeld();
  }
});

test('a cancelled partial upload leaves no file and releases slot, envelope and transfer', async () => {
  const abort = new AbortController();
  const upload = spoolFileUpload(stalledStream(new Uint8Array(1000), new Uint8Array(1000)), 10_000, abort.signal);
  await until(() => uploadFiles().length === 1 && statSync(uploadFiles()[0]).size === 2000);
  abort.abort();
  await expect(upload).rejects.toMatchObject({ name: 'AbortError' });
  expect(uploadFiles()).toEqual([]);
  expectNothingHeld();
});

test('the idle receive timeout resets on every chunk, so a slow but steady upload completes', async () => {
  // 30 chunks 15 virtual ms apart take 450 ms, three times the 150 ms idle
  // limit, so only a timer that resets on every chunk lets it finish. The
  // clock is virtual: on real timers this flaked twice on loaded runners
  // (deploy-cp 41783236926, then PR CI 41913629203 after #2623's 10x margin).
  const clock = virtualClock();
  _setFileUploadSpoolReceiveTimersForTests(clock.timers);
  _setFileUploadSpoolReceiveTimeoutForTests(150, 5_000);
  const spool = await spoolFileUpload(clockedDripStream(clock, 15, 30), null);
  try { expect(spool.size).toBe(30); } finally { await spool.dispose(); }
  expect(fileUploadSpoolStats().receiveTimeouts).toBe(0);
  expectNothingHeld();
});

async function expectIdleTimeout() {
  const clock = virtualClock();
  _setFileUploadSpoolReceiveTimersForTests(clock.timers);
  _setFileUploadSpoolReceiveTimeoutForTests(20, 5_000);
  const settled = await advanceUntilSettled(clock, 20, spoolFileUpload(stalledStream(new Uint8Array([1])), null));
  if (!('e' in settled)) throw new Error('an idle upload completed');
  const error = settled.e as FileUploadReceiveTimeout;
  expect(error).toBeInstanceOf(FileUploadReceiveTimeout);
  expect(error?.kind).toBe('idle');
  expect(error?.message).toContain('file upload receive timed out');
  expect(uploadFiles()).toEqual([]);
  expectNothingHeld();
}

test('an idle upload times out as idle and is not mistaken for EOF', expectIdleTimeout);

test('the idle timeout test holds on a slow disk: real I/O before the timers are armed spends no virtual time', async () => {
  // A loaded runner's statfs, 60 ms of real time: three times what 10,000 event-loop turns took (advanceUntilSettled).
  _setFileUploadSpoolFsForTests({ statfs: async (path) => { await new Promise((r) => setTimeout(r, 60)); return statfs(path); } });
  await expectIdleTimeout();
});

test('the absolute receive timeout ends a trickle that never goes idle', async () => {
  const clock = virtualClock();
  _setFileUploadSpoolReceiveTimersForTests(clock.timers);
  _setFileUploadSpoolReceiveTimeoutForTests(60, 120);
  const error = await spoolFileUpload(clockedDripStream(clock, 10, Infinity), null).catch((e) => e);
  expect(error).toBeInstanceOf(FileUploadReceiveTimeout);
  expect(error.kind).toBe('absolute');
  expect(uploadFiles()).toEqual([]);
  expectNothingHeld();
});

test('an input chunk larger than the accounted envelope fails closed', async () => {
  _setFileUploadSpoolLimitsForTests({ maxInputChunkBytes: 4 });
  await expect(spoolFileUpload(streamOf(new Uint8Array(8)), 8)).rejects.toMatchObject({ reason: 'chunk-oversize' });
  expect(fileUploadSpoolStats().chunkOversize).toBe(1);
  expect(uploadFiles()).toEqual([]);
  expectNothingHeld();
});

test('a failed upload whose body cancel never settles still fails and releases everything', async () => {
  // Measured on a booted control plane: a spool write that hit ENOSPC awaited
  // the request body's cancel(), which never settled while the client was
  // still sending. The handler hung with its transfer slot, memory envelope,
  // disk reservation and open file until the process restarted.
  _setFileUploadSpoolLimitsForTests({ maxInputChunkBytes: 4 });
  let cancels = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(new Uint8Array(8)); },
    cancel() { cancels++; return new Promise<void>(() => {}); },
  });
  const outcome = await Promise.race([
    spoolFileUpload(body, null).then(() => 'resolved', (error) => error),
    new Promise((resolve) => setTimeout(() => resolve('hung'), 1000)),
  ]);
  expect(outcome).toMatchObject({ reason: 'chunk-oversize' });
  expect(cancels).toBe(1);
  expect(uploadFiles()).toEqual([]);
  expectNothingHeld();
});

test('uploads beyond the spool slots wait for a slot instead of refusing at once', async () => {
  _setFileUploadSpoolLimitsForTests({ maxActive: 1, maxPerOrg: 1 });
  const abort = new AbortController();
  const first = spoolFileUpload(stalledStream(), null, abort.signal, { orgId: 'a' });
  await until(() => fileUploadSpoolStats().active === 1);
  const second = spoolFileUpload(streamOf(new Uint8Array([9])), 1, undefined, { orgId: 'b' });
  await until(() => fileUploadSpoolStats().waiters === 1);
  abort.abort();
  await expect(first).rejects.toMatchObject({ name: 'AbortError' });
  const spool = await second;
  expect(spool.size).toBe(1);
  await spool.dispose();
  expectNothingHeld();
});

test('one org cannot take every spool slot: its extra upload waits, another org is admitted past it', async () => {
  _setFileUploadSpoolLimitsForTests({ maxActive: 4, maxPerOrg: 2 });
  const abort = new AbortController();
  const held = [0, 1].map(() => spoolFileUpload(stalledStream(), null, abort.signal, { orgId: 'noisy' }));
  const heldSettled = Promise.allSettled(held);
  await until(() => fileUploadSpoolStats().active === 2);
  const queued = spoolFileUpload(streamOf(new Uint8Array([1])), 1, undefined, { orgId: 'noisy' });
  await until(() => fileUploadSpoolStats().waiters === 1);
  // A capped org's waiter is not head-of-line: another org is admitted at once.
  const other = await spoolFileUpload(streamOf(new Uint8Array([2])), 1, undefined, { orgId: 'quiet' });
  expect(fileUploadSpoolStats()).toMatchObject({ waiters: 1, active: 3 });
  await other.dispose();
  expect(fileUploadSpoolStats().waiters).toBe(1);
  // One of the org's own slots frees: its queued upload proceeds.
  abort.abort();
  const spool = await queued;
  expect(spool.size).toBe(1);
  await spool.dispose();
  const settled = await heldSettled;
  expect(settled.map((r) => r.status === 'rejected' && (r.reason as Error).name)).toEqual(['AbortError', 'AbortError']);
  expectNothingHeld();
});

test('an org still capped when its wait ends is refused as org-cap', async () => {
  _setFileUploadSpoolLimitsForTests({ maxActive: 4, maxPerOrg: 1 });
  const held = await acquireFileUploadSpool(1, 0, undefined, 'noisy');
  const refused = await acquireFileUploadSpool(1, 30, undefined, 'noisy').catch((e) => e);
  expect(refused).toBeInstanceOf(FileUploadSpoolExhausted);
  expect(refused.reason).toBe('org-cap');
  expect(fileUploadSpoolStats()).toMatchObject({ waiters: 0, refusedOrgCap: 1 });
  held();
  expect(fileUploadSpoolStats()).toMatchObject({ active: 0, orgs: 0 });
});

test('one org may queue at most half the waiter list', async () => {
  _setFileUploadSpoolLimitsForTests({ maxActive: 1, maxPerOrg: 1, maxWaiters: 4 });
  const held = await acquireFileUploadSpool(1, 0, undefined, 'noisy');
  const abort = new AbortController();
  const queued = [0, 1].map(() => acquireFileUploadSpool(1, 5_000, abort.signal, 'noisy'));
  const queuedSettled = Promise.allSettled(queued);
  await until(() => fileUploadSpoolStats().waiters === 2);
  await expect(acquireFileUploadSpool(1, 5_000, abort.signal, 'noisy')).rejects.toMatchObject({ reason: 'org-cap' });
  const quiet = acquireFileUploadSpool(1, 5_000, abort.signal, 'quiet');
  const quietSettled = Promise.allSettled([quiet]);
  await until(() => fileUploadSpoolStats().waiters === 3);
  abort.abort();
  const settled = [...await queuedSettled, ...await quietSettled];
  expect(settled.every((r) => r.status === 'rejected' && (r.reason as Error).name === 'AbortError')).toBe(true);
  held();
  expect(fileUploadSpoolStats()).toMatchObject({ active: 0, waiters: 0, orgs: 0 });
});

test('default limits: 16 parallel 10 MiB uploads from one org all run at once, and a second org is still admitted', async () => {
  _resetFileUploadSpoolForTests();
  _setFileUploadSpoolDirForTests(spoolRoot, join(root, 'fallback'));
  _setFileUploadSpoolLimitsForTests({ minFreeBytes: 0 });
  const size = 10 * MiB;
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const gated = (fill: number) => {
    let sent = 0;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        await gate;
        if (sent >= size) { controller.close(); return; }
        const n = Math.min(MiB, size - sent);
        sent += n;
        controller.enqueue(new Uint8Array(n).fill(fill));
      },
    });
  };
  // Each upload releases its slot as soon as it completes, as the route's `finally` does.
  const run = (fill: number) => spoolFileUpload(gated(fill), size, undefined, { orgId: 'fanout' })
    .then(async (spool) => { const n = spool.size; await spool.dispose(); return n; });
  const uploads = Array.from({ length: 16 }, (_, i) => run(i));
  await until(() => fileUploadSpoolStats().active === 16, 5_000);
  expect(fileUploadSpoolStats()).toMatchObject({ waiters: 0, refusedOrgCap: 0, refusedBusy: 0 });
  // The same org floods past its share: the extra uploads queue, they do not fail.
  const flood = Array.from({ length: 12 }, (_, i) => run(100 + i));
  await until(() => fileUploadSpoolStats().active === 24 && fileUploadSpoolStats().waiters === 4, 5_000);
  // Another org is admitted while the flood waits.
  const other = await spoolFileUpload(streamOf(new Uint8Array([7])), 1, undefined, { orgId: 'other' });
  expect(fileUploadSpoolStats()).toMatchObject({ active: 25, waiters: 4 });
  await other.dispose();
  open();
  expect(await Promise.all([...uploads, ...flood])).toEqual(Array(28).fill(size));
  expect(fileUploadSpoolStats()).toMatchObject({ refusedOrgCap: 0, refusedBusy: 0 });
  expectNothingHeld();
}, 30_000);

test('a queued disconnected upload is removed immediately', async () => {
  _setFileUploadSpoolLimitsForTests({ maxActive: 2, maxPerOrg: 3 });
  const held = await Promise.all([acquireFileUploadSpool(1), acquireFileUploadSpool(1)]);
  const abort = new AbortController();
  const waiting = acquireFileUploadSpool(1, 500, abort.signal);
  await until(() => fileUploadSpoolStats().waiters === 1);
  abort.abort();
  await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
  expect(fileUploadSpoolStats()).toMatchObject({ waiters: 0, orgs: 1 });
  for (const release of held) release();
  expect(fileUploadSpoolStats()).toMatchObject({ active: 0, orgs: 0 });
});

test('admission refuses when the filesystem is short of free space, counting unwritten reservations', async () => {
  _setFileUploadSpoolLimitsForTests({ minFreeBytes: 10 * MiB });
  _setFileUploadSpoolFsForTests({ statfs: async () => ({ bavail: 200 * MiB / 4096, bsize: 4096 }) });
  const abort = new AbortController();
  // Holds 128 MiB of unwritten reservation.
  const undeclared = spoolFileUpload(stalledStream(), null, abort.signal);
  await until(() => uploadFiles().length === 1);
  const refused = await spoolFileUpload(streamOf(new Uint8Array(4)), 64 * MiB).catch((e) => e);
  expect(refused).toBeInstanceOf(FileUploadSpoolExhausted);
  expect(refused.reason).toBe('disk-short');
  expect(fileUploadSpoolStats().refusedDiskShort).toBe(1);
  const small = await spoolFileUpload(streamOf(new Uint8Array(4)), 4);
  await small.dispose();
  abort.abort();
  await expect(undeclared).rejects.toMatchObject({ name: 'AbortError' });
  expect(uploadFiles()).toEqual([]);
  expectNothingHeld();
});

test('an rm failure keeps only disk quota, releases everything else, and retries', async () => {
  let failures = 2;
  _setFileUploadSpoolFsForTests({
    retryDelaysMs: [5, 5, 5],
    rm: async (path, options) => {
      if (path.endsWith('.upload') && failures > 0) { failures--; throw Object.assign(new Error('EIO'), { code: 'EIO' }); }
      await rm(path, options);
    },
  });
  const spool = await spoolFileUpload(streamOf(new Uint8Array(100)), 100);
  await spool.dispose();
  expectNothingHeld();
  expect(fileUploadSpoolStats()).toMatchObject({ retainedBytes: 100, retainedFiles: 1, totalReservedBytes: 100, rmFailures: 1 });
  expect(uploadFiles()).toHaveLength(1);
  await until(() => fileUploadSpoolStats().retainedFiles === 0);
  expect(fileUploadSpoolStats()).toMatchObject({ retainedBytes: 0, totalReservedBytes: 0, orphans: 0 });
  expect(uploadFiles()).toEqual([]);
});

test('after retries give up the orphan stays counted until an admission scan removes it', async () => {
  let broken = true;
  _setFileUploadSpoolFsForTests({
    retryDelaysMs: [5],
    rm: async (path, options) => {
      if (broken && path.endsWith('.upload')) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      await rm(path, options);
    },
  });
  const spool = await spoolFileUpload(streamOf(new Uint8Array(50)), 50);
  await spool.dispose();
  await until(() => fileUploadSpoolStats().orphans === 1);
  expect(fileUploadSpoolStats()).toMatchObject({ retainedBytes: 50, active: 0 });
  broken = false;
  const release = await acquireFileUploadSpool(1);
  expect(fileUploadSpoolStats()).toMatchObject({ retainedBytes: 0, retainedFiles: 0 });
  release();
  expect(uploadFiles()).toEqual([]);
});

test('an unusable spool directory falls back to a private tmpdir directory', async () => {
  writeFileSync(join(root, 'not-a-dir'), '');
  _setFileUploadSpoolDirForTests(join(root, 'not-a-dir', 'spool'), join(root, 'fallback'));
  const spool = await spoolFileUpload(streamOf(new Uint8Array([1])), 1);
  try {
    expect(fileUploadSpoolStats().dir).toBe(join(root, 'fallback'));
    expect(spool.path.startsWith(join(root, 'fallback'))).toBe(true);
  } finally { await spool.dispose(); }
});

test('the fallback directory is refused when it is not private', async () => {
  writeFileSync(join(root, 'not-a-dir'), '');
  const fallback = join(root, 'shared');
  mkdirSync(fallback); chmodSync(fallback, 0o777);
  _setFileUploadSpoolDirForTests(join(root, 'not-a-dir', 'spool'), fallback);
  await expect(spoolFileUpload(streamOf(new Uint8Array([1])), 1)).rejects.toMatchObject({ reason: 'unavailable' });
  expectNothingHeld();
});

test('a young loose root file is counted without deletion; an old one is reclaimed', async () => {
  mkdirSync(spoolRoot, { recursive: true });
  const young = join(spoolRoot, 'young.upload');
  const old = join(spoolRoot, 'old.upload');
  writeFileSync(young, new Uint8Array(123));
  writeFileSync(old, new Uint8Array(456));
  const dayAgo = (Date.now() - 25 * 60 * 60_000) / 1000;
  utimesSync(old, dayAgo, dayAgo);
  const spool = await spoolFileUpload(streamOf(new Uint8Array([7])), 1);
  try {
    expect(fileUploadSpoolStats()).toMatchObject({ usedBytes: 1, externalBytes: 123, totalReservedBytes: 124, reclaimedFiles: 1 });
    expect(existsSync(young)).toBe(true);
    expect(existsSync(old)).toBe(false);
  } finally { await spool.dispose(); }
  expect(fileUploadSpoolStats()).toMatchObject({ usedBytes: 0, externalBytes: 123 });
});

test('owner directories: dead PID and stale heartbeat are reclaimed, a fresh live owner is kept', async () => {
  mkdirSync(spoolRoot, { recursive: true });
  const dead = join(spoolRoot, '.owner-99999999-crashed');
  mkdirSync(dead); writeFileSync(join(dead, 'dead.upload'), new Uint8Array(9));
  // Same live PID (a restarted container CP is PID 1 again) but no heartbeat for 11 minutes.
  const stale = join(spoolRoot, `.owner-${process.pid}-previous-boot`);
  mkdirSync(stale); writeFileSync(join(stale, 'stale.upload'), new Uint8Array(13));
  const elevenMinAgo = (Date.now() - 11 * 60_000) / 1000;
  utimesSync(stale, elevenMinAgo, elevenMinAgo);
  const live = join(spoolRoot, `.owner-${process.pid}-blue`);
  mkdirSync(live); const liveFile = join(live, 'live.upload'); writeFileSync(liveFile, new Uint8Array(11));
  const first = await spoolFileUpload(streamOf(new Uint8Array([1])), 1);
  try {
    expect(existsSync(dead)).toBe(false);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(liveFile)).toBe(true);
    expect(fileUploadSpoolStats()).toMatchObject({ externalBytes: 11, reclaimedOwners: 2 });
  } finally { await first.dispose(); }
  rmSync(liveFile);
  const release = await acquireFileUploadSpool(1);
  expect(fileUploadSpoolStats().externalBytes).toBe(0);
  release();
});

test.skipIf(isRoot)('spool admission fails closed (503-able) when existing-owner accounting cannot be read', async () => {
  // Resolve the directory first, so the failure is a scan failure, not a fallback.
  (await acquireFileUploadSpool(1))();
  chmodSync(spoolRoot, 0o000);
  try {
    await expect(spoolFileUpload(streamOf(new Uint8Array([1])), 1)).rejects.toMatchObject({ reason: 'unavailable' });
    expectNothingHeld();
  } finally { chmodSync(spoolRoot, 0o700); }
});

test('transfer and memory refusals surface as a spool 503, never a raw budget error', async () => {
  const { acquireBodyTransfer, BODY_BUDGET_MAX_TRANSFERS_PER_ORG } = await import('./bodyBudget');
  const slots = await Promise.all(Array.from({ length: BODY_BUDGET_MAX_TRANSFERS_PER_ORG }, () => acquireBodyTransfer('busy-org', 0)));
  const error = await spoolFileUpload(streamOf(new Uint8Array([1])), 1, undefined, { orgId: 'busy-org' }).catch((e) => e);
  expect(error).toBeInstanceOf(FileUploadSpoolExhausted);
  expect(error.reason).toBe('org-cap');
  for (const release of slots) release();
  expectNothingHeld();
});

test('splitBodyChunks re-cuts a large upstream chunk into views of it, in order, and passes a cancel through', async () => {
  const { splitBodyChunks } = await import('./fileUploadSpool');
  const big = new Uint8Array(5 * 1024 * 1024 + 7);
  for (let i = 0; i < big.length; i++) big[i] = i % 251;
  const small = new Uint8Array([1, 2, 3]);
  const source = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(big); c.enqueue(new Uint8Array(0)); c.enqueue(small); c.close(); },
  });
  const out: Uint8Array[] = [];
  for await (const chunk of splitBodyChunks(source, 1024 * 1024)) out.push(chunk);
  expect(out.map((c) => c.byteLength)).toEqual([1048576, 1048576, 1048576, 1048576, 1048576, 7, 3]);
  expect(out.slice(0, 6).every((c) => c.buffer === big.buffer)).toBe(true); // views, not copies
  const joined = new Uint8Array(out.reduce((n, c) => n + c.byteLength, 0));
  let at = 0; for (const c of out) { joined.set(c, at); at += c.byteLength; }
  expect(joined.subarray(0, big.length)).toEqual(big);
  expect([...joined.subarray(big.length)]).toEqual([1, 2, 3]);

  let cancelled: unknown;
  const endless = new ReadableStream<Uint8Array>({
    pull(c) { c.enqueue(new Uint8Array(8)); },
    cancel(reason) { cancelled = reason; },
  });
  const reader = splitBodyChunks(endless, 4).getReader();
  expect((await reader.read()).value?.byteLength).toBe(4);
  await reader.cancel('client went away');
  expect(cancelled).toBe('client went away');
});
