// When a shared volume gets a version: once its head stands still for
// IDLE_MS, or MAX_MS into continuous writes; never twice for one state.
import { beforeEach, describe, expect, test } from 'bun:test';
import { __resetCheckpointsForTests, IDLE_MS, MAX_MS, noteSharedfsWrite, runSharedfsCheckpoints, versionSharedfsWrite, WRITE_VERSIONS_PER_MIN } from './sharedfsCheckpoint';

function fake(live: string[] = ['v']) {
  let head = 'h0';
  const snaps: Array<{ name: string; stamp: string; kind: string }> = [];
  const deps: any = {
    live: async () => live,
    // a head named noise-… moved with no file changed
    changes: async (_v: string, from: string | null, to: string) => ({ changed: to.startsWith('noise') ? 0 : from ? 1 : 3, deleted: 0, truncated: false }),
    batch: async (items: Array<{ id: string }>) => ({ volumes: Object.fromEntries(items.map((i) => [i.id, { head, exists: true }])), errors: {} }),
    history: {
      snapshots: async () => ({ head, snapshots: snaps }),
      snapshot: async (_v: string, o: any) => { const s = { name: o.name, stamp: o.at, kind: o.name.split('-')[0] }; snaps.push(s); return s; },
    },
  };
  return { deps, snaps, write: (h: string) => { head = h; } };
}

describe('checkpoints', () => {
  beforeEach(() => __resetCheckpointsForTests());

  test('a burst of writes is one version, after the head stands still', async () => {
    const f = fake();
    await runSharedfsCheckpoints(0, f.deps); // first sight of h0 with no snapshot: dirty, not settled
    f.write('h1'); await runSharedfsCheckpoints(1_000, f.deps);
    f.write('h2'); await runSharedfsCheckpoints(2_000, f.deps);
    expect(f.snaps.length).toBe(0);
    await runSharedfsCheckpoints(2_000 + IDLE_MS, f.deps);
    expect(f.snaps.map((s) => [s.stamp, s.kind])).toEqual([['h2', 'sync']]);
    expect(f.snaps[0]!.name).toMatch(/~c3~d0$/); // its change counts, in its name
    await runSharedfsCheckpoints(2_000 + 3 * IDLE_MS, f.deps);
    expect(f.snaps.length).toBe(1);
  });

  test('continuous writes get a version every MAX_MS at most', async () => {
    const f = fake();
    let n = 0;
    for (let t = 0; t <= 3 * MAX_MS; t += 5_000) { f.write(`h${++n}`); await runSharedfsCheckpoints(t, f.deps); }
    // one at MAX_MS into the run, the next MAX_MS after the next change: 2 in 3 * MAX_MS of writes
    expect(f.snaps.length).toBe(2);
  });

  test('a files API write makes the version an api one; a state a commit already names gets none', async () => {
    const f = fake([]);
    noteSharedfsWrite('v');
    f.write('h1');
    await runSharedfsCheckpoints(0, f.deps);
    await runSharedfsCheckpoints(IDLE_MS, f.deps);
    expect(f.snaps.map((s) => s.kind)).toEqual(['api']);
    // a restore took its own commit at h2
    f.write('h2');
    f.snaps.push({ name: 'restore-1', stamp: 'h2', kind: 'restore' });
    noteSharedfsWrite('v');
    await runSharedfsCheckpoints(IDLE_MS + 1, f.deps);
    await runSharedfsCheckpoints(3 * IDLE_MS, f.deps);
    expect(f.snaps.map((s) => s.kind)).toEqual(['api', 'restore']);
  });

  test('a head that moves with no file changed neither delays a version nor makes one', async () => {
    const f = fake();
    await runSharedfsCheckpoints(0, f.deps); // h0, never versioned: dirty
    for (let t = 2_000; t < IDLE_MS + 2_000; t += 2_000) { f.write(`noise${t}`); await runSharedfsCheckpoints(t, f.deps); }
    expect(f.snaps.length).toBe(1); // h0's change settled at IDLE_MS despite the moving head
    for (let t = 20_000; t < 120_000; t += 5_000) { f.write(`noise${t}`); await runSharedfsCheckpoints(t, f.deps); }
    expect(f.snaps.length).toBe(1); // bookkeeping alone is never a version
  });

  test('an unmounted volume with nothing pending is not read', async () => {
    const f = fake([]);
    let reads = 0;
    const batch = f.deps.batch;
    f.deps.batch = async (items: any) => { reads += items.length; return batch(items); };
    await runSharedfsCheckpoints(0, f.deps);
    expect(reads).toBe(0);
  });
});

// A files API write is a version as it lands, as a block write is a commit.
describe('a files API write', () => {
  beforeEach(() => __resetCheckpointsForTests());

  test('is a version at its own stamp, with its change counts; the pass then has nothing to version', async () => {
    const f = fake([]);
    f.write('h1');
    expect(await versionSharedfsWrite('v', 'h1', { changed: 1, deleted: 0 }, f.deps.history, 0)).toBe(true);
    f.write('h2');
    expect(await versionSharedfsWrite('v', 'h2', { changed: 0, deleted: 1 }, f.deps.history, 1)).toBe(true);
    expect(f.snaps.map((s) => [s.stamp, s.kind])).toEqual([['h1', 'api'], ['h2', 'api']]);
    expect(f.snaps[1]!.name).toMatch(/~c0~d1$/);
    await runSharedfsCheckpoints(2, f.deps);
    await runSharedfsCheckpoints(2 + 3 * IDLE_MS, f.deps);
    expect(f.snaps.length).toBe(2);
  });

  test(`past ${WRITE_VERSIONS_PER_MIN} a minute, the rest of the burst is one version once it settles`, async () => {
    const f = fake([]);
    for (let i = 1; i <= WRITE_VERSIONS_PER_MIN + 10; i++) { f.write(`h${i}`); await versionSharedfsWrite('v', `h${i}`, { changed: 1, deleted: 0 }, f.deps.history, i); }
    expect(f.snaps.length).toBe(WRITE_VERSIONS_PER_MIN);
    await runSharedfsCheckpoints(100, f.deps);
    await runSharedfsCheckpoints(100 + IDLE_MS, f.deps);
    expect(f.snaps.length).toBe(WRITE_VERSIONS_PER_MIN + 1);
    expect(f.snaps.at(-1)!.stamp).toBe(`h${WRITE_VERSIONS_PER_MIN + 10}`);
    // a new minute: versions again
    f.write('next');
    expect(await versionSharedfsWrite('v', 'next', { changed: 1, deleted: 0 }, f.deps.history, 60_001)).toBe(true);
  });

  test('a snapshot refused once is retried; one that keeps failing leaves the write to the pass', async () => {
    const f = fake([]);
    const snapshot = f.deps.history.snapshot;
    let fails = 1;
    f.deps.history.snapshot = async (v: string, o: any) => { if (fails-- > 0) throw new Error('snapshot stamp is in the future'); return snapshot(v, o); };
    f.write('h1');
    expect(await versionSharedfsWrite('v', 'h1', { changed: 1, deleted: 0 }, f.deps.history, 0)).toBe(true);
    fails = 99;
    f.write('h2');
    expect(await versionSharedfsWrite('v', 'h2', { changed: 1, deleted: 0 }, f.deps.history, 1)).toBe(false);
    f.deps.history.snapshot = snapshot;
    await runSharedfsCheckpoints(2, f.deps);
    await runSharedfsCheckpoints(2 + IDLE_MS, f.deps);
    expect(f.snaps.map((s) => [s.stamp, s.kind])).toEqual([['h1', 'api'], ['h2', 'api']]);
  });
});
