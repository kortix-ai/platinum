// A shared volume restores one at a time (vol/sharedfsHistory.ts sfsRestore):
// a restore from a drive's block commit copies the whole tree into the volume,
// 8 files at once, and nothing else bounded how many ran side by side.
import { afterEach, expect, test } from 'bun:test';
import { __setSfsHistoryForTests, sfsRestore, type SfsHistory } from './sharedfsHistory';

const STAMP = (c: string) => c.repeat(20);

function history(gate: Promise<void>, calls: string[]): SfsHistory {
  return {
    snapshots: async () => ({ head: STAMP('b'), snapshots: [] }),
    snapshot: async (_vol, o) => ({ name: o.name, stamp: STAMP('c'), kind: o.kind, ns: 1 }),
    unsnapshot: async () => true,
    fork: async () => ({ stamp: STAMP('d') }),
    retain: async () => ({ kept: 0 }),
    restore: async (vol) => {
      calls.push(vol);
      await gate;
      return { stamp: STAMP('c'), created: 0, updated: 1, removed: 0, unchanged: 0, skipped: 0, chunks_referenced: 0, bytes_referenced: 0 };
    },
  };
}

afterEach(() => __setSfsHistoryForTests(null));

test('a second restore of a volume while one runs is 409; another volume, and the same one after, restore', async () => {
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  const calls: string[] = [];
  __setSfsHistoryForTests(history(gate, calls));
  const vol = { id: 'vol_r1', name: 'r1', orgId: 'org_1', headCommitId: null } as any;

  const first = sfsRestore(vol, STAMP('a'), '/');
  const other = sfsRestore({ ...vol, id: 'vol_r2', name: 'r2' }, STAMP('a'), '/');
  for (let i = 0; i < 20 && calls.length < 2; i++) await Bun.sleep(1);
  const second = sfsRestore(vol, STAMP('a'), '/').then(() => 'ran', (e) => e);
  await Bun.sleep(5);
  // Before: the second restore ran beside the first.
  expect(calls).toEqual(['vol_r1', 'vol_r2']);
  open();
  expect(await second).toMatchObject({ status: 409, code: 'restore_in_progress' });
  await first;
  await other;
  await sfsRestore(vol, STAMP('a'), '/');
  expect(calls).toEqual(['vol_r1', 'vol_r2', 'vol_r1']);
});

test('a restore that fails lets the next one run', async () => {
  const calls: string[] = [];
  const h = history(Promise.resolve(), calls);
  __setSfsHistoryForTests({ ...h, restore: async () => { throw new Error('metad down'); } });
  const vol = { id: 'vol_r3', name: 'r3', orgId: 'org_1', headCommitId: null } as any;
  await expect(sfsRestore(vol, STAMP('a'), '/')).rejects.toThrow('metad down');
  __setSfsHistoryForTests(h);
  await sfsRestore(vol, STAMP('a'), '/');
  expect(calls).toEqual(['vol_r3']);
});
