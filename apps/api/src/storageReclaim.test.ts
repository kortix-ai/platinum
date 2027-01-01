// A REAPER THAT NOTHING CALLS IS A COMMENT.
//
// #1286 shipped reapArchiveTarballs with no caller at all — no route, no loop,
// no script — so with its flag on it still deleted nothing, while prod/archives
// grew from 71.7 TiB (2026-09-25) to 92.5 TiB (2026-09-29) behind it. These
// guards fail if either redundant-copy reaper loses the loop that runs it, and
// pin the loop's stopping rules, which decide how long a pass holds S3.
import { test, expect } from 'bun:test';
import { storageReclaimPass, RECLAIM_BATCH } from './storageReclaim';

const src = (f: string) => Bun.file(`${import.meta.dir}/${f}`).text();

test('server.ts starts the storage-reclaim loop, and the loop calls BOTH reapers', async () => {
  const server = await src('server.ts');
  expect(server).toMatch(/startStorageReclaimLoop\(\s*\(\)\s*=>\s*regionLeader\.isLeader\(\)\s*\)/);
  const mod = await src('storageReclaim.ts');
  expect(mod).toMatch(/tarballs:\s*reapArchiveTarballs,\s*backups:\s*reapArchivedBackups/);
});

test('both reapers are reachable by an operator', async () => {
  const admin = await src('api/admin.ts');
  expect(admin).toContain(".post('/archive-tarballs/reap'");
  expect(admin).toContain(".post('/archived-backups/reap'");
});

const ok = { ok: true as const };
function scripted(pages: Array<{ gate?: any; candidates: number; deleted: number; bytes?: number }>) {
  const calls: number[] = [];
  let i = 0;
  const fn = async (o: { dryRun: boolean; limit: number }) => {
    expect(o.dryRun).toBe(false);
    calls.push(o.limit);
    const p = pages[i++] ?? { candidates: 0, deleted: 0 };
    return { gate: p.gate ?? ok, candidates: p.candidates, deleted: p.deleted, bytes: p.bytes ?? p.deleted };
  };
  return { fn, calls };
}

test('a pass drains full batches, then moves on to backups', async () => {
  const t = scripted([{ candidates: RECLAIM_BATCH, deleted: RECLAIM_BATCH }, { candidates: 3, deleted: 3 }, { candidates: 0, deleted: 0 }]);
  const b = scripted([{ candidates: 7, deleted: 7 }]);
  const r = await storageReclaimPass({ tarballs: t.fn, backups: b.fn }, 60_000);
  expect(r.tarballs).toBe(RECLAIM_BATCH + 3);
  expect(r.backups).toBe(7);
  expect(t.calls.every((l) => l === RECLAIM_BATCH)).toBe(true);
});

test('A REFUSED GATE STOPS THAT REAPER AT ONCE, and the other still runs', async () => {
  const t = scripted([{ gate: { ok: false, reason: 'flag off' }, candidates: 0, deleted: 0 }, { candidates: 9, deleted: 9 }]);
  const b = scripted([{ candidates: 2, deleted: 2 }]);
  const r = await storageReclaimPass({ tarballs: t.fn, backups: b.fn }, 60_000);
  expect(t.calls.length).toBe(1);
  expect(r.tarballs).toBe(0);
  expect(r.backups).toBe(2);
});

test('a batch with refusals ends the pass for that reaper — the same rows sort first again', async () => {
  const t = scripted([{ candidates: 10, deleted: 8 }, { candidates: 10, deleted: 10 }]);
  const b = scripted([]);
  const r = await storageReclaimPass({ tarballs: t.fn, backups: b.fn }, 60_000);
  expect(t.calls.length).toBe(1);
  expect(r.tarballs).toBe(8);
});

test('the time budget bounds a pass even when every batch is full', async () => {
  let clock = 0;
  const t = scripted(Array.from({ length: 100 }, () => ({ candidates: RECLAIM_BATCH, deleted: RECLAIM_BATCH })));
  const b = scripted([{ candidates: 1, deleted: 1 }]);
  const fn = async (o: any) => { clock += 1_000; return t.fn(o); };
  const r = await storageReclaimPass({ tarballs: fn, backups: b.fn }, 5_000, () => clock);
  expect(t.calls.length).toBe(5);
  // The budget is shared, so an exhausted pass does not start the second reaper.
  expect(r.backups).toBe(0);
});
