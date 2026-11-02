// SPREADING THE BACKUP WAVE.
//
// claimDueBackups() historically fills every host to BACKUP_INFLIGHT_PER_HOST
// (archiveGate's capacity) in a SINGLE reconciler cycle, and each row it enqueues
// fires wakeHost() — so a cohort of sandboxes coming due together yanks a host
// out of its /commands/poll long-poll several times in one 10s tick, which is the
// exact window a committing create misses its wake and waits a poll fallback.
// Measured on prod 2026-10-14: the cohorts self-synchronise (finish together →
// free slots together → refill together), enqueue bursts reached 19-20 in one
// cycle, and all five hosts held >=3 backups in-flight for 70 of 361 minutes.
//
// backup.max_new_claims_per_host_per_cycle caps how many NEW claims a host takes
// per cycle so a burst drains over several ticks. It is a TIMING reshaper, not an
// exclusion: the data-safety contract this suite pins is
//
//   1. DEFAULT 0 is byte-for-byte the old behaviour (fill to capacity);
//   2. the cap bounds per-host claims per cycle when it is below the free slots;
//   3. it never exceeds the free-slot count — LEAST(free, cap), so the in-flight
//      invariant (never more than archiveGate's capacity in flight) is unchanged;
//   4. it is PER HOST, so a busy host's cap cannot starve a peer;
//   5. under the cap the survivors are the HIGHEST priority (a never-backed-up
//      durability-floor box is claimed before a stale-but-safe one), so the cap
//      can only ever defer an already-safe copy;
//   6. NOTHING due is skipped — the rows held back this cycle are claimed next.
//
// Drives the reconciler's REAL claimDueBackups() against real Postgres, like the
// sibling backup suites, so the predicate cannot drift away from these claims.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY, parkAmbientBackups } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, makeHostCommand, cleanupOrg } from './test/factories';
import { BACKUP_INFLIGHT_PER_HOST, claimDueBackups } from './reconciler';
import { setConfig, resetConfig, cfgNumber, K } from './config';

const SPREAD_KEY = K.BACKUP_MAX_NEW_CLAIMS_PER_HOST_PER_CYCLE;

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let tplId = '';
const hostIds: string[] = [];
const sbxIds: string[] = [];
let unpark: (() => Promise<void>) | null = null;

/** A ready, heartbeating host in the region the reconciler scopes to. */
async function host(): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`UPDATE hosts SET last_heartbeat = now() WHERE id = ${id}`;
  return id;
}

/**
 * A running sandbox on `hostId`.
 *   lastBackupMin — minutes since its last completed backup, or null for NEVER.
 *   createdMinAgo — age (default well past FIRST_BACKUP_AFTER_MIN so a null-backup
 *                   box is due).
 */
async function sbx(
  hostId: string,
  o: { lastBackupMin?: number | null; createdMinAgo?: number; intervalMin?: number } = {},
): Promise<string> {
  const id = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: 'running' });
  sbxIds.push(id);
  await pg!`
    UPDATE sandboxes
       SET created_at          = now() - make_interval(mins => ${o.createdMinAgo ?? 600}),
           last_backup_at      = ${o.lastBackupMin == null ? null
                                    : pg!`now() - make_interval(mins => ${o.lastBackupMin})`},
           backup_interval_min = ${o.intervalMin ?? 60},
           backup_state        = null,
           deleted_at          = null,
           metadata            = null
     WHERE id = ${id}`;
  return id;
}

/** An OPEN sandbox.backup command: counts toward the host's in-flight (busy). */
async function inflightBackup(hostId: string): Promise<void> {
  // A throwaway sandbox so the live row raises the host's busy count without
  // colliding with the due fixtures under test.
  const filler = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: 'running' });
  sbxIds.push(filler);
  await makeHostCommand(pg!, { hostId, sandboxId: filler }, { op: 'sandbox.backup', status: 'in_progress' });
}

/** Run the real claim, then undo the flip so each test stays independent. */
async function claimRows(): Promise<{ id: string; host_id: string }[]> {
  const rows = await claimDueBackups();
  if (rows.length) await pg!`UPDATE sandboxes SET backup_state = NULL WHERE id IN ${pg!(rows.map((r) => r.id))}`;
  return rows;
}
const claimFor = async (hostId: string): Promise<string[]> =>
  (await claimRows()).filter((r) => r.host_id === hostId).map((r) => r.id);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  unpark = await parkAmbientBackups(pg);
  orgId = await makeOrg(pg);
  tplId = await makeTemplate(pg);
});
afterAll(async () => {
  if (!pg) return;
  await resetConfig(SPREAD_KEY, 'test').catch(() => {});
  for (const id of sbxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  if (tplId) await pg`DELETE FROM templates WHERE id = ${tplId}`;
  for (const id of hostIds) await pg`DELETE FROM hosts WHERE id = ${id}`;
  if (orgId) await cleanupOrg(pg, orgId);
  await unpark?.();
  await pg.end();
});

describe('the spread knob defaults to OFF — current behaviour is unchanged', () => {
  dbTest('default value is 0 (disabled)', () => {
    expect(cfgNumber(SPREAD_KEY)).toBe(0);
  });

  dbTest('with the knob off, a host is filled to archiveGate capacity in one cycle', async () => {
    await resetConfig(SPREAD_KEY, 'test');
    const h = await host();
    for (let i = 0; i < BACKUP_INFLIGHT_PER_HOST + 2; i++) await sbx(h, { lastBackupMin: 90 });
    // Exactly the free-slot count (no in-flight ⇒ all 4 slots free).
    expect((await claimFor(h)).length).toBe(BACKUP_INFLIGHT_PER_HOST);
  });
});

describe('with the knob on, per-host per-cycle claims are capped', () => {
  dbTest('cap=2 claims at most 2 on a host that has 6 due', async () => {
    await setConfig(SPREAD_KEY, 2, 'test');
    const h = await host();
    for (let i = 0; i < 6; i++) await sbx(h, { lastBackupMin: 90 });
    expect((await claimFor(h)).length).toBe(2);
  });

  dbTest('cap=1 claims exactly 1', async () => {
    await setConfig(SPREAD_KEY, 1, 'test');
    const h = await host();
    for (let i = 0; i < 5; i++) await sbx(h, { lastBackupMin: 90 });
    expect((await claimFor(h)).length).toBe(1);
  });

  dbTest('a cap ABOVE the free slots is a no-op — it is LEAST(free, cap)', async () => {
    // cap 10 > capacity 4 ⇒ still bounded by the free slots, never above.
    await setConfig(SPREAD_KEY, 10, 'test');
    const h = await host();
    for (let i = 0; i < 6; i++) await sbx(h, { lastBackupMin: 90 });
    expect((await claimFor(h)).length).toBe(BACKUP_INFLIGHT_PER_HOST);
  });

  dbTest('the cap never exceeds the FREE slots: 2 in-flight + cap 3 ⇒ claims 2', async () => {
    // archiveGate invariant is unchanged: free = capacity - busy = 4 - 2 = 2,
    // and LEAST(2, 3) = 2. The cap must not re-open an occupied slot.
    await setConfig(SPREAD_KEY, 3, 'test');
    const h = await host();
    await inflightBackup(h);
    await inflightBackup(h);
    for (let i = 0; i < 4; i++) await sbx(h, { lastBackupMin: 90 });
    expect((await claimFor(h)).length).toBe(2);
  });
});

describe('the cap is PER HOST and PRESERVES PRIORITY', () => {
  dbTest('cap=1 claims one PER host, not one across the fleet', async () => {
    await setConfig(SPREAD_KEY, 1, 'test');
    const a = await host();
    const b = await host();
    for (let i = 0; i < 3; i++) await sbx(a, { lastBackupMin: 90 });
    for (let i = 0; i < 3; i++) await sbx(b, { lastBackupMin: 90 });
    const rows = await claimRows();
    if (rows.length) await pg!`UPDATE sandboxes SET backup_state = NULL WHERE id IN ${pg!(rows.map((r) => r.id))}`;
    expect(rows.filter((r) => r.host_id === a).length).toBe(1);
    expect(rows.filter((r) => r.host_id === b).length).toBe(1);
  });

  dbTest('under cap=1 the durability-floor box wins: never-backed-up beats stale-but-safe', async () => {
    // The node-2 floor must survive the cap. With one slot this cycle, the box
    // with NO off-host copy is the one that must get it.
    await setConfig(SPREAD_KEY, 1, 'test');
    const h = await host();
    const neverBackedUp = await sbx(h, { lastBackupMin: null, createdMinAgo: 30 });
    await sbx(h, { lastBackupMin: 90 });
    await sbx(h, { lastBackupMin: 120 });
    const got = await claimFor(h);
    expect(got).toEqual([neverBackedUp]);
  });
});

describe('NOTHING due is skipped — the wave drains across cycles', () => {
  dbTest('cap=2 over 4 due: cycle 1 takes the 2 oldest, cycle 2 takes the other 2', async () => {
    await setConfig(SPREAD_KEY, 2, 'test');
    const h = await host();
    // Distinct ages so priority order (oldest copy first) is deterministic.
    const s = [
      await sbx(h, { lastBackupMin: 200 }),
      await sbx(h, { lastBackupMin: 180 }),
      await sbx(h, { lastBackupMin: 160 }),
      await sbx(h, { lastBackupMin: 140 }),
    ];
    const all = new Set(s);

    // Cycle 1: claim 2 and LEAVE them pending by registering in-flight commands,
    // exactly as the enqueue loop would after a real claim — so cycle 2 sees them
    // as busy and reaches the remaining two.
    const first = await claimDueBackups();
    const firstIds = first.map((r) => r.id).filter((id) => all.has(id));
    expect(firstIds.length).toBe(2);
    for (const id of firstIds) {
      await makeHostCommand(pg!, { hostId: h, sandboxId: id }, { op: 'sandbox.backup', status: 'in_progress' });
    }

    // Cycle 2: the two held-back rows are now the due ones and are claimed.
    const second = await claimDueBackups();
    const secondIds = second.map((r) => r.id).filter((id) => all.has(id));
    expect(secondIds.length).toBe(2);

    // Union is all four — none was skipped, none claimed twice.
    const union = new Set([...firstIds, ...secondIds]);
    expect(union.size).toBe(4);
    for (const id of s) expect(union.has(id)).toBe(true);
  });
});
