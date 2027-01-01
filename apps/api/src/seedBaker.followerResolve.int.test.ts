// A control-plane process that is not the region leader resolves warm snapshots too
// (flags.snapshot_resolve_followers, seedBaker.ts startSnapshotResolveFollower).
//
// Prod us-east 2026-12-25: 6/6 creates through the standby node cold-booted while 6/6 through the
// leader restored. snapshotConfigForTemplate reads three in-memory maps that only the leader's baker
// (maintainOnce) filled, so on every other process each create found no config.
//
// And the dynamic map was cleared BEFORE its per-family queries: every create that read it while one
// was in flight (each 2 s tick, on the leader too) found nothing and cold-booted.
//
// This file's process is a follower: it never starts the baker, and the leader predicate is injected.

import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg, makeTemplate } from './test/factories';
import {
  __clearResolvedForTests, __isBuiltForTests, __resetSnapshotResolveFollowerForTests, __setBuiltForTests,
  __setDynamicFamiliesForTests, refreshDynamicSnapshots, refreshStatefulTemplates, snapshotConfigForTemplate,
  snapshotResolveStatus, startSnapshotResolveFollower, stopSnapshotResolveFollower,
} from './seedBaker';
import { __setConfigValueForTest, K } from './config';
import { db } from './db/client';

const TAG = Math.random().toString(36).slice(2, 10);
const PREFIX = `zz-fdyn-${TAG}-`;
const TICK_MS = 40;

let pg: ReturnType<typeof intPg>;
let orgId = '';
let dynId = '';
let dynName = '';
let statefulId = '';
const made: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  // A dynamic family (none ships today) with one ready global gen spawned from just now.
  __setDynamicFamiliesForTests([{ prefix: PREFIX, cpu: 1, ramMb: 512, diskGb: 2 }]);
  dynId = await makeTemplate(pg);
  dynName = `${PREFIX}g1`;
  made.push(dynId);
  await pg`UPDATE templates SET name = ${dynName}, last_used_at = now() WHERE id = ${dynId}`;
  // A stateful template the org owns, new enough to be warm-eligible.
  statefulId = await makeTemplate(pg);
  made.push(statefulId);
  await pg`UPDATE templates SET org_id = ${orgId}, capture = 'stateful' WHERE id = ${statefulId}`;
});

afterAll(async () => {
  stopSnapshotResolveFollower('shutdown');
  __resetSnapshotResolveFollowerForTests();
  __clearResolvedForTests();
  __setConfigValueForTest(K.SNAPSHOT_RESOLVE_FOLLOWERS, undefined);
  __setDynamicFamiliesForTests([]);
  if (!pg) return;
  for (const id of made) await pg`DELETE FROM templates WHERE id = ${id}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

beforeEach(() => {
  __resetSnapshotResolveFollowerForTests();
  __clearResolvedForTests();
  __setConfigValueForTest(K.SNAPSHOT_RESOLVE_FOLLOWERS, undefined);
});

const dynCfg = () => snapshotConfigForTemplate(dynName, dynId, null);
const statefulCfg = () => snapshotConfigForTemplate(statefulId, statefulId, orgId);

async function until(ok: () => boolean, ms = 3_000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (ok()) return true;
    await Bun.sleep(10);
  }
  return ok();
}

dbTest('(a) flag on: a follower process resolves a stateful and a dynamic template, read-only, and survives a DB error', async () => {
  // As a follower that never baked: nothing resolved.
  expect(dynCfg()).toBeUndefined();
  expect(statefulCfg()).toBeUndefined();
  // The baker's per-host cache holds a capture no template wants any more; only the baker prunes it.
  __setBuiltForTests(`host_${TAG}|stateful-gone-${TAG}`, true);

  // One DB error first: the pass fails, is logged, and the next tick tries again.
  const real = db.execute.bind(db);
  let fail = 1;
  const exec = spyOn(db, 'execute').mockImplementation(((q: any) => {
    if (fail-- > 0) return Promise.reject(new Error('connection reset (test)'));
    return real(q);
  }) as any);
  try {
    __setConfigValueForTest(K.SNAPSHOT_RESOLVE_FOLLOWERS, true);
    let leader = false;
    startSnapshotResolveFollower(() => leader, TICK_MS);

    expect(await until(() => !!dynCfg() && !!statefulCfg())).toBe(true);
    expect(dynCfg()).toMatchObject({ template: dynName, snapshotName: `warm-${dynName}` });
    expect(statefulCfg()).toMatchObject({ snapshotName: `stateful-${statefulId}`, templateId: statefulId, stateful: true });
    const s = snapshotResolveStatus(leader);
    expect(s.follower.running).toBe(true);
    expect(s.follower.failures).toBe(1);
    expect(s.follower.passes).toBeGreaterThanOrEqual(1);
    expect(s.follower.lastError).toBeNull();
    // Read-only: the follower left the baker's cache alone; the leader's refresh prunes it.
    expect(__isBuiltForTests(`host_${TAG}|stateful-gone-${TAG}`)).toBe(true);

    // This process takes the lease: the loop stops for good, and picks up nothing after.
    leader = true;
    expect(await until(() => !snapshotResolveStatus(leader).follower.running, 2_000)).toBe(true);
    expect(snapshotResolveStatus(leader).follower.stoppedBecause).toBe('leader');
    const late = await makeTemplate(pg);
    made.push(late);
    await pg`UPDATE templates SET org_id = ${orgId}, capture = 'stateful' WHERE id = ${late}`;
    await Bun.sleep(TICK_MS * 6);
    expect(snapshotConfigForTemplate(late, late, orgId)).toBeUndefined();
  } finally {
    exec.mockRestore();
    stopSnapshotResolveFollower('shutdown');
  }
  await refreshStatefulTemplates();
  expect(__isBuiltForTests(`host_${TAG}|stateful-gone-${TAG}`)).toBe(false);
}, 20_000);

dbTest('(a2) a pass in flight when this process takes the lease is discarded: the baker alone writes the configs from then on', async () => {
  __setConfigValueForTest(K.SNAPSHOT_RESOLVE_FOLLOWERS, true);
  const real = db.execute.bind(db);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let inFlight = 0;
  const exec = spyOn(db, 'execute').mockImplementation((async (q: any) => {
    inFlight++;
    await gate;
    return real(q);
  }) as any);
  let leader = false;
  try {
    startSnapshotResolveFollower(() => leader, TICK_MS);
    expect(await until(() => inFlight > 0)).toBe(true);
    // The lease comes here while the pass reads: the next tick stops the loop, the pass lands after.
    leader = true;
    expect(await until(() => !snapshotResolveStatus(leader).follower.running, 2_000)).toBe(true);
    release();
    await Bun.sleep(TICK_MS * 6);
    expect(dynCfg()).toBeUndefined();
    expect(statefulCfg()).toBeUndefined();
    expect(snapshotResolveStatus(leader).follower).toMatchObject({ running: false, stoppedBecause: 'leader', passes: 0 });
  } finally {
    release();
    exec.mockRestore();
    stopSnapshotResolveFollower('shutdown');
  }
}, 20_000);

dbTest('(b) during a dynamic refresh\'s query, snapshotConfigForTemplate still returns the previous config', async () => {
  await refreshDynamicSnapshots();
  const before = dynCfg();
  expect(before).toMatchObject({ snapshotName: `warm-${dynName}` });

  // Hold the family's query in flight, as a slow database does on every 2 s tick.
  const real = db.execute.bind(db);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let inFlight = 0;
  const exec = spyOn(db, 'execute').mockImplementation((async (q: any) => {
    inFlight++;
    await gate;
    return real(q);
  }) as any);
  try {
    const refresh = refreshDynamicSnapshots();
    try {
      expect(await until(() => inFlight > 0)).toBe(true);
      // What a create reads here: the previous config, not nothing.
      const during = Array.from({ length: 20 }, () => dynCfg());
      expect(during.filter((c) => c === undefined).length).toBe(0);
      expect(during[0]).toEqual(before!);
    } finally {
      release();
      await refresh;
    }
  } finally {
    exec.mockRestore();
  }
  expect(dynCfg()).toMatchObject({ snapshotName: `warm-${dynName}` });
}, 20_000);

dbTest('(c) flag off: no follower pass (no query, nothing resolved); turned on, the same loop resolves; off again, it drops them', async () => {
  const real = db.execute.bind(db);
  let queries = 0;
  const exec = spyOn(db, 'execute').mockImplementation(((q: any) => { queries++; return real(q); }) as any);
  try {
    startSnapshotResolveFollower(() => false, TICK_MS);
    await Bun.sleep(TICK_MS * 8);
    expect(queries).toBe(0);
    expect(dynCfg()).toBeUndefined();
    expect(statefulCfg()).toBeUndefined();
    expect(snapshotResolveStatus(false).follower.passes).toBe(0);

    // Live within the config refresh: no restart.
    __setConfigValueForTest(K.SNAPSHOT_RESOLVE_FOLLOWERS, true);
    expect(await until(() => !!dynCfg() && !!statefulCfg())).toBe(true);
    expect(queries).toBeGreaterThan(0);

    // Off again: the follower drops what it resolved (its creates cold-boot as before), no stale configs.
    __setConfigValueForTest(K.SNAPSHOT_RESOLVE_FOLLOWERS, undefined);
    expect(await until(() => !dynCfg() && !statefulCfg())).toBe(true);
  } finally {
    exec.mockRestore();
    stopSnapshotResolveFollower('shutdown');
  }
}, 20_000);

test('server.ts starts the follower loop outside the leader callback and stops it on shutdown', () => {
  const src = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
  const follower = src.indexOf('startSnapshotResolveFollower(() => regionLeader.isLeader());');
  const baker = src.indexOf('regionLeader.runAsLeader(() => {\n  startSeedBaker();');
  expect(follower).toBeGreaterThan(0);
  expect(baker).toBeGreaterThan(follower);
  const shutdown = src.slice(src.indexOf('async function gracefulShutdown('));
  expect(shutdown.indexOf("stopSnapshotResolveFollower('shutdown');")).toBeGreaterThan(0);
  expect(shutdown.indexOf("stopSnapshotResolveFollower('shutdown');")).toBeLessThan(shutdown.indexOf('releaseLeadership()'));
});
