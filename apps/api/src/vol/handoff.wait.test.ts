// A handoff wait reads the commit's containing head once, and stops reading
// when its client goes away.
//
// waitApplied re-reads every 250 ms for up to 50 s. Each read looked up the
// first head that contains the commit again, although that head cannot change
// once there is one (on_head is never cleared, head seqs only grow); and a wait
// whose client had hung up read on to its deadline. The database is stubbed
// with spies on the real `db`: the reads are counted, not run.
// Run: `bun test src/vol/handoff.wait.test.ts`
import { afterEach, expect, spyOn, test } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { db } from '../db/client';
import { waitApplied } from './handoff';

const dialect = new PgDialect();
let commitRow: Record<string, unknown> = { id: 'vc_side', onHead: false, seq: null };
let mergedInto: Array<{ id: string; seq: number }> = [];
let mountSeq = 1;
const reads = { commit: 0, merge: 0, mounts: 0 };

const select = spyOn(db, 'select').mockImplementation((() => ({
  from: () => ({ where: () => ({ limit: async () => { reads.commit++; return [commitRow]; } }) }),
})) as any);
const execute = spyOn(db, 'execute').mockImplementation((async (q: any) => {
  const text = dialect.sqlToQuery(q).sql;
  if (text.includes('merged_from')) { reads.merge++; return mergedInto; }
  if (text.includes('FROM volume_mounts')) {
    reads.mounts++;
    return [{ id: 'vm_1', sandbox_id: 'sbx_1', mounted_commit_id: 'vc_h', state: 'mounted', unmounted_at: null, seq: mountSeq }];
  }
  throw new Error(`unexpected statement: ${text}`);
}) as any);

afterEach(() => {
  commitRow = { id: 'vc_side', onHead: false, seq: null };
  mergedInto = [];
  mountSeq = 1;
  reads.commit = reads.merge = reads.mounts = 0;
});

test('once a head contains the commit, later reads skip the lookup', async () => {
  mergedInto = [{ id: 'vc_h2', seq: 2 }];
  const r = await waitApplied('vol_1', 'vc_side', null, 700);
  expect(r).toMatchObject({ applied: false, head_commit_id: 'vc_h2' });
  expect(r.mounts).toEqual([{ mount_id: 'vm_1', sandbox_id: 'sbx_1', mounted_commit_id: 'vc_h', applied: false }]);
  // Every 250 ms for 700 ms, plus the final read: the mounts each time, the head once.
  expect(reads.mounts).toBeGreaterThanOrEqual(3);
  expect(reads.commit).toBe(1);
  expect(reads.merge).toBe(1);
});

test('a commit still merging is looked up on every read until a head holds it, then the wait ends', async () => {
  const t0 = Date.now();
  setTimeout(() => { mergedInto = [{ id: 'vc_h2', seq: 2 }]; }, 400);
  setTimeout(() => { mountSeq = 2; }, 900);
  const r = await waitApplied('vol_1', 'vc_side', null, 10_000);
  expect(r).toMatchObject({ applied: true, head_commit_id: 'vc_h2' });
  expect(Date.now() - t0).toBeLessThan(2_500);
  // Looked up until found (~2 reads before 400 ms), never after.
  expect(reads.commit).toBeGreaterThanOrEqual(2);
  expect(reads.commit).toBeLessThan(reads.mounts);
  expect(reads.merge).toBe(reads.commit);
});

test('a commit on head is found by its own row and never looked up again', async () => {
  commitRow = { id: 'vc_h', onHead: true, seq: 3 };
  mountSeq = 3;
  const r = await waitApplied('vol_1', 'vc_h', 'vm_1', 1_000);
  expect(r).toMatchObject({ applied: true, head_commit_id: 'vc_h' });
  expect([reads.commit, reads.merge, reads.mounts]).toEqual([1, 0, 1]);
});

test('a wait whose client went away stops reading at its next read', async () => {
  mergedInto = [{ id: 'vc_h2', seq: 2 }];
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), 300);
  const t0 = Date.now();
  const r = await waitApplied('vol_1', 'vc_side', null, 10_000, ctrl.signal);
  const ms = Date.now() - t0;
  expect(r).toMatchObject({ applied: false, head_commit_id: 'vc_h2' });
  expect(ms).toBeGreaterThanOrEqual(290);
  expect(ms).toBeLessThan(800);
  const after = reads.mounts;
  await Bun.sleep(600);
  expect(reads.mounts).toBe(after);
});

test('an already aborted wait does not read at all', async () => {
  const ctrl = new AbortController();
  ctrl.abort();
  const r = await waitApplied('vol_1', 'vc_side', null, 10_000, ctrl.signal);
  expect(r).toEqual({ commit_id: 'vc_side', head_commit_id: null, applied: false, mounts: [] });
  expect([reads.commit, reads.merge, reads.mounts]).toEqual([0, 0, 0]);
});

test('the spies stood in for every read', () => {
  expect(select).toHaveBeenCalled();
  expect(execute).toHaveBeenCalled();
});
