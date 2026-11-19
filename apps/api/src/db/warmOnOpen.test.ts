import { expect, test } from 'bun:test';
import { applyWarmCap, armWarm, isLifecycleRequest, pinWarm, warmCapFor, warmOptsFor, warmPadFor, warmPinned, WARM_DEFAULT, WARM_MAX, WARM_PAD_DEFAULT, WARM_PAD_MAX, WARM_PAD_SUGGESTED } from './warmOnOpen';

test('PT_DB_WARM_ON_OPEN: unset is the default, 0 or junk is off, a number caps it', () => {
  expect(warmCapFor(undefined)).toBe(WARM_DEFAULT);
  expect(warmCapFor('')).toBe(WARM_DEFAULT);
  expect(warmCapFor('0')).toBe(0);
  expect(warmCapFor('off')).toBe(0);
  expect(warmCapFor('-3')).toBe(0);
  expect(warmCapFor('1.5')).toBe(0);
  expect(warmCapFor('64')).toBe(64);
  expect(warmCapFor('100000')).toBe(WARM_MAX);
});

test('an unprepared pool (PgBouncer, PT_DB_PREPARE=0) never warms', () => {
  expect(warmOptsFor('cp', false, '128')).toEqual({});
  expect(warmOptsFor('cp', true, '0')).toEqual({});
  const on = warmOptsFor('cp', true, undefined);
  expect(on.warm_statements).toBe(WARM_DEFAULT);
  expect(typeof on.onwarm).toBe('function');
});

test('PT_DB_WARM_PAD_BYTES: unset is OFF until measured, 0 or junk is off, a number sizes it up to 1 MiB', () => {
  expect(warmPadFor(undefined)).toBe(WARM_PAD_DEFAULT);
  expect(WARM_PAD_DEFAULT).toBe(0);
  expect(warmPadFor(String(WARM_PAD_SUGGESTED))).toBe(192 * 1024);
  expect(warmPadFor('')).toBe(WARM_PAD_DEFAULT);
  expect(warmPadFor('0')).toBe(0);
  expect(warmPadFor('off')).toBe(0);
  expect(warmPadFor('-1')).toBe(0);
  expect(warmPadFor('65536')).toBe(65536);
  expect(warmPadFor('99999999')).toBe(WARM_PAD_MAX);
  // A warming pool carries it; one that does not warm sends no primer either (it rides the warm-up).
  expect(warmOptsFor('cp', true, undefined, undefined).warm_pad_bytes).toBe(0);
  expect(warmOptsFor('cp', true, undefined, '196608').warm_pad_bytes).toBe(196608);
  expect(warmOptsFor('cp', true, undefined, '0').warm_pad_bytes).toBe(0);
  expect(warmOptsFor('cp', true, '0', undefined)).toEqual({});
});

test('an armed pool starts cold; the live cap opens it up to its env ceiling and closes it again', () => {
  const a = armWarm({ options: { warm: { max: 128 } } });
  const b = armWarm({ options: { warm: { max: 16 } } });
  const off = armWarm({ options: { warm: null } });
  expect(a.options.warm.max).toBe(0); // a process that never applies the cap never warms
  expect(b.options.warm.max).toBe(0);
  applyWarmCap(64);
  expect(a.options.warm.max).toBe(64);
  expect(b.options.warm.max).toBe(16); // the env ceiling wins
  expect(off.options.warm).toBeNull();
  applyWarmCap(0);
  expect(a.options.warm.max).toBe(0);
  expect(b.options.warm.max).toBe(0);
  applyWarmCap(40.9);
  expect(a.options.warm.max).toBe(40);
  applyWarmCap(NaN); // an unreadable config value closes it rather than opening it
  expect(a.options.warm.max).toBe(0);
});

// ── THE REGISTRY ACROSS A RESTART ────────────────────────────────────────────

import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedWarm, seedWarmFromSnapshot, warmEntries, warmSnapshotPath, writeWarmSnapshot, WARM_SNAPSHOT_MAX_AGE_MS } from './warmOnOpen';

const HALF = 300_000;
/** A client shaped like postgres() with warm options (index.js), min_score at 1/min. */
function fakeClient(max = 64, track = 8 * 64) {
  return { options: { warm: { max, track, half_life_ms: HALF, rank_half_life_ms: 24 * HALF, min_score: 5 / Math.LN2, max_score: 30 * 5 / Math.LN2, seen: new Map<string, any>() } } };
}
const entry = (text: string, score: number, types = [25], tx = false) =>
  ({ signature: types.join(',') + text, string: text, types, score, tx });

test('the registry lives in PT_DB_WARM_SNAPSHOT, else the unit\'s StateDirectory, else nowhere', () => {
  expect(warmSnapshotPath({ PT_DB_WARM_SNAPSHOT: '/tmp/w.json', STATE_DIRECTORY: '/var/lib/platinum' })).toBe('/tmp/w.json');
  expect(warmSnapshotPath({ PT_DB_WARM_SNAPSHOT: '', STATE_DIRECTORY: '/var/lib/platinum' })).toBeNull();
  expect(warmSnapshotPath({ STATE_DIRECTORY: '/var/lib/platinum' })).toBe('/var/lib/platinum/db-warm.json');
  expect(warmSnapshotPath({ STATE_DIRECTORY: '/var/lib/platinum/:/var/lib/other' })).toBe('/var/lib/platinum/db-warm.json');
  expect(warmSnapshotPath({})).toBeNull(); // a dev box or a test never writes one
});

test('a seeded entry must be one the driver could have built: its signature is exactly its types and text', () => {
  const c = fakeClient();
  const good = entry('select v from t where id = $1', 20);
  const added = seedWarm(c, [
    good,
    { ...entry('select 1 where $1', 20), signature: '25select 2 where $1' }, // signature does not match the text
    entry('select x from t where id = $1', 20, [25.5 as any]),
    entry('select x from t where id = $1', 20, []),
    entry('select y from t where id = $1', Number.NaN),
    entry('select z from t where id = $1', -1),
    entry('a'.repeat(16385), 20),
    null, 'junk', 42,
  ]);
  expect(added).toBe(1);
  expect([...c.options.warm.seen.keys()]).toEqual([good.signature]);
});

test('scores decay by the snapshot\'s age; one decayed below the warm threshold is not seeded', () => {
  const c = fakeClient();
  const min = c.options.warm.min_score;
  seedWarm(c, [entry('select a from t where id = $1', min * 8), entry('select b from t where id = $1', min * 3)], 2 * HALF);
  // Two half-lives: 8x -> 2x stays (above 1/min), 3x -> 0.75x does not.
  expect([...c.options.warm.seen.values()].map((e) => [e.string, Math.round(e.n / min * 100) / 100]))
    .toEqual([['select a from t where id = $1', 2]]);
});

test('a statement\'s long-run rank survives a swap; a snapshot from before it existed starts from its score', () => {
  const c = fakeClient();
  const min = c.options.warm.min_score;
  const old = entry('select a from t where id = $1', min * 8);
  const ranked = { ...entry('select b from t where id = $1', min * 8), rank: min * 100 };
  seedWarm(c, [old, ranked], 0);
  const by = (sql: string) => [...c.options.warm.seen.values()].find((e: any) => e.string === sql) as any;
  expect(by(old.string).rank).toBe(old.score);
  expect(by(ranked.string).rank).toBe(ranked.rank);
  const written = warmEntries(c).find((e) => e.string === ranked.string)!;
  expect(written.rank).toBeGreaterThan(written.score);
});

test('the requests a caller is blocked on are the sandbox create, start, stop and their aliases', () => {
  for (const p of ['/v1/sandboxes', '/v1/sandboxes/sbx_1/start', '/v1/sandboxes/sbx_1/stop', '/v1/sandboxes/sbx_1/resume',
    '/v1/sandboxes/sbx_1/pause', '/v1/sandboxes/sbx_1/restart']) expect(isLifecycleRequest('POST', p)).toBe(true);
  expect(isLifecycleRequest('GET', '/v1/sandboxes')).toBe(false);
  expect(isLifecycleRequest('POST', '/v1/sandboxes/sbx_1/exec')).toBe(false);
  expect(isLifecycleRequest('POST', '/v1/volumes')).toBe(false);
});

test('pinWarm marks what runs inside it, across awaits, and nothing outside', async () => {
  expect(warmPinned()).toBe(false);
  const seen = await pinWarm(async () => { await Bun.sleep(1); return warmPinned(); });
  expect(seen).toBe(true);
  expect(warmPinned()).toBe(false);
});

test('a pin survives a swap', () => {
  const c = fakeClient();
  const pinned = { ...entry('select p from t where id = $1', c.options.warm.min_score * 8), pin: true };
  seedWarm(c, [pinned], 0);
  expect(warmEntries(c).find((e) => e.string === pinned.string)!.pin).toBe(true);
});

test('a pinned statement under the rate floor stays in the snapshot and the seed on its rank; an unpinned one does not', () => {
  const c = fakeClient();
  const warm = c.options.warm as { pin_min_rank?: number };
  warm.pin_min_rank = 0.5;
  const rare = c.options.warm.min_score / 4;   // about one use in the last minutes
  const pinned = { ...entry('insert into m (id) values ($1)', rare, [25], true), rank: 3, pin: true };
  const plain = { ...entry('select q from t where id = $1', rare), rank: 3 };
  expect(seedWarm(c, [pinned, plain], 0)).toBe(1);
  expect(warmEntries(c).map((e) => e.string)).toEqual([pinned.string]);
  delete warm.pin_min_rank;                       // an old driver build: the rate floor alone, as before
  expect(warmEntries(c)).toEqual([]);
});

test('a statement the new process already ran keeps its own count', () => {
  const c = fakeClient();
  const mine = entry('select v from t where id = $1', 40);
  c.options.warm.seen.set(mine.signature, { ...mine, n: 3, at: performance.now() });
  expect(seedWarm(c, [mine, entry('select w from t where id = $1', 40)])).toBe(1);
  expect(c.options.warm.seen.get(mine.signature).n).toBe(3);
});

test('when the registry is full the least used seeded entries are the ones evicted', () => {
  const c = fakeClient(64, 3);
  seedWarm(c, [10, 50, 20, 40, 30].map((n) => entry(`select ${n} from t where id = $1`, n)));
  expect([...c.options.warm.seen.values()].map((e) => e.n).sort((a, b) => a - b)).toEqual([30, 40, 50]);
});

test('a written registry seeds an armed pool in a new process; old, foreign or broken files seed nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-warm-'));
  try {
    const path = join(dir, 'db-warm.json');
    const old = armWarm(fakeClient(), 'cp-test-old');
    applyWarmCap(64);
    const now = performance.now();
    old.options.warm.seen.set('25select a from t where id = $1', { signature: '25select a from t where id = $1', string: 'select a from t where id = $1', types: [25], n: 30, at: now, tx: true });
    old.options.warm.seen.set('25select b from t where id = $1', { signature: '25select b from t where id = $1', string: 'select b from t where id = $1', types: [25], n: 0.5, at: now, tx: false });
    expect(warmEntries(old).map((e) => e.string)).toEqual(['select a from t where id = $1']); // 0.5 is below 1/min

    const t0 = Date.now();
    expect(await writeWarmSnapshot(path, t0)).toBeGreaterThanOrEqual(1);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    expect(doc.v).toBe(1);
    expect(JSON.stringify(doc)).not.toMatch(/"n":/); // scores only, never a parameter value: there are none to write

    // The new process: same pool name, empty registry. A different pool name is not seeded from it.
    const fresh = armWarm(fakeClient(), 'cp-test-old');
    const other = armWarm(fakeClient(), 'cp-test-other');
    const r = await seedWarmFromSnapshot(path, t0 + 30_000);
    expect(r?.ageMs).toBe(30_000);
    expect([...fresh.options.warm.seen.keys()]).toEqual(['25select a from t where id = $1']);
    expect(fresh.options.warm.seen.get('25select a from t where id = $1').tx).toBe(true);
    expect(other.options.warm.seen.size).toBe(0);

    expect(await seedWarmFromSnapshot(path, t0 + WARM_SNAPSHOT_MAX_AGE_MS + 1)).toBeNull();
    expect(await seedWarmFromSnapshot(join(dir, 'missing.json'))).toBeNull();
    writeFileSync(path, '{not json');
    expect(await seedWarmFromSnapshot(path)).toBeNull();
    writeFileSync(path, JSON.stringify({ v: 2, at: Date.now(), pools: {} }));
    expect(await seedWarmFromSnapshot(path)).toBeNull();
  } finally {
    applyWarmCap(0);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a pool whose live cap is 0 writes nothing: the kill switch stops the registry too', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-warm-'));
  try {
    const c = armWarm(fakeClient(), 'cp-test-off');
    c.options.warm.seen.set('25select a from t where id = $1', { signature: '25select a from t where id = $1', string: 'select a from t where id = $1', types: [25], n: 30, at: performance.now(), tx: false });
    applyWarmCap(0);
    expect(await writeWarmSnapshot(join(dir, 'w.json'))).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
