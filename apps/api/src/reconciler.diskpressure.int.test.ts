// Auto-archive escalates when a host's disk fills.
//
// WHY (prod node-1, 2026-08-03, disk at 82% of 6.78 TiB):
//
//   The host-side emergency valve (diskPressureHighWaterPct = 85) reclaims
//   deleted-sandbox dirs, then orphan template rootfs, then cas-gc. The first
//   two sets were empty and cas-gc found 15 GiB in a 3.6 TiB store. Every other
//   byte belonged to correctly-retained stopped sandboxes still inside their
//   auto_archive_days window. The valve would have fired at 85% and freed
//   nothing while the disk climbed to ENOSPC.
//
//   Archiving IS the reclaim path for that data — it offloads to S3, frees the
//   rootfs, and the box stays restorable. So the sweep archives the OLDEST
//   stopped boxes early once a host crosses 80%, below the valve rather than
//   racing it.
//
// This is a destructive escalation driven by a heartbeat field, so the blast
// radius is what gets pinned here: pressure must not archive boxes that opted
// out, must stay bounded per host, and must not leak across hosts.
//
// Real Postgres, own fixtures, drives the REAL enforceAutoArchive().

import { test, expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { enforceAutoArchive } from './reconciler';
import { setConfig, resetConfig, K } from './config';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
const hostIds: string[] = [];
const sbxIds: string[] = [];

/** A host reporting `usedFrac` of its disk consumed, exactly as the heartbeat does. */
async function hostAt(usedFrac: number | null): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  if (usedFrac !== null) {
    const total = 6_000_000_000_000;
    const avail = Math.round(total * (1 - usedFrac));
    // jsonb_build_object, not a JSON.stringify'd parameter — the latter lands as
    // a jsonb STRING rather than an object, and every ->> then yields NULL. The
    // real heartbeat writes an object (verified against prod: jsonb_typeof =
    // 'object'), so the fixture has to as well or the test proves nothing.
    await pg!`UPDATE hosts
                 SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
                       'diskUsage', jsonb_build_object(
                         'fsTotalBytes', ${total}::bigint, 'fsAvailBytes', ${avail}::bigint))
               WHERE id = ${id}`;
  }
  return id;
}

/**
 * A stopped sandbox that is WELL INSIDE its retention window — it must never be
 * archived on age alone, so anything that archives it did so because of pressure.
 */
async function freshStopped(hostId: string, o: { retentionDays?: number } = {}): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'stopped' });
  await pg!`UPDATE sandboxes
               SET state = 'stopped', auto_archive_days = ${o.retentionDays ?? 30},
                   stopped_at = now() - interval '1 hour', deleted_at = NULL
             WHERE id = ${id}`;
  sbxIds.push(id);
  return id;
}

const stateOf = async (id: string) =>
  (await pg!`SELECT state FROM sandboxes WHERE id = ${id}`)[0]!.state as string;
const archivingCount = async (ids: string[]) =>
  Number((await pg!`SELECT count(*)::int n FROM sandboxes
                     WHERE id = ANY(${ids}) AND state = 'archiving'`)[0]!.n);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  // Disk-pressure drains accumulate in-flight archives on ONE shared org across
  // subtests; isolate them from the orthogonal per-org heavy-op cap
  // (limits.org_max_heavy_inflight, default 8) by disabling it for this suite.
  // The real default is unchanged.
  await setConfig(K.ORG_MAX_HEAVY_INFLIGHT, 1000, 'diskpressure.int');
});
afterAll(async () => {
  if (!pg) return;
  await resetConfig(K.ORG_MAX_HEAVY_INFLIGHT, 'diskpressure.int');
  for (const id of sbxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const h of hostIds) {
    await pg`DELETE FROM host_commands WHERE host_id = ${h}`;
    await pg`DELETE FROM hosts WHERE id = ${h}`;
  }
  if (TPL) await pg`DELETE FROM templates WHERE id = ${TPL}`;
  if (ORG) await cleanupOrg(pg, ORG);
  await pg.end();
});

describe('escalation fires on pressure, not on age', () => {
  dbTest('a host at 82% archives a box that is nowhere near its window', async () => {
    const h = await hostAt(0.82);
    const id = await freshStopped(h);          // stopped 1h ago, 30-day retention
    await enforceAutoArchive();
    expect(await stateOf(id)).toBe('archiving');
  });

  dbTest('a host at 60% leaves the same box alone', async () => {
    const h = await hostAt(0.60);
    const id = await freshStopped(h);
    await enforceAutoArchive();
    expect(await stateOf(id)).toBe('stopped');
  });

  dbTest('a host that has never reported disk usage is not under pressure', async () => {
    // NULL-safe: COALESCE(used_frac, 0). A host with no diskUsage in its
    // heartbeat must not be treated as 100% full and drained.
    const h = await hostAt(null);
    const id = await freshStopped(h);
    await enforceAutoArchive();
    expect(await stateOf(id)).toBe('stopped');
  });

  dbTest('a host reporting fsTotalBytes = 0 does not divide-by-zero into a drain', async () => {
    const h = await makeHost(pg!, { state: 'ready' });
    hostIds.push(h);
    await pg!`UPDATE hosts
                 SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
                       'diskUsage', jsonb_build_object('fsTotalBytes', 0::bigint, 'fsAvailBytes', 0::bigint))
               WHERE id = ${h}`;
    const id = await freshStopped(h);
    await enforceAutoArchive();
    expect(await stateOf(id)).toBe('stopped');
  });
});

describe('blast radius', () => {
  dbTest('auto_archive_days = 0 is honoured EVEN under pressure', async () => {
    // An explicit "never auto-archive" opt-out. Archiving a box someone
    // deliberately pinned is a worse surprise than a full disk.
    const h = await hostAt(0.95);
    const id = await freshStopped(h, { retentionDays: 0 });
    await enforceAutoArchive();
    expect(await stateOf(id)).toBe('stopped');
  });

  dbTest('pressure on one host does not archive another host\'s boxes', async () => {
    const full = await hostAt(0.90);
    const roomy = await hostAt(0.20);
    const onFull = await freshStopped(full);
    const onRoomy = await freshStopped(roomy);
    await enforceAutoArchive();
    expect(await stateOf(onFull)).toBe('archiving');
    expect(await stateOf(onRoomy)).toBe('stopped');
  });

  dbTest('a running box is never archived, however full the host', async () => {
    const h = await hostAt(0.99);
    const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: h }, { state: 'running' });
    sbxIds.push(id);
    await enforceAutoArchive();
    expect(await stateOf(id)).toBe('running');
  });

  dbTest('the per-host cap still bounds a pressure drain', async () => {
    // The 2026-07-21 archive-storm fix caps how many archives a host takes per
    // tick. Pressure must not become a way around it — 254 at once is what
    // blew the visibility timeout and burned max_attempts on healthy boxes.
    const h = await hostAt(0.95);
    const ids = [];
    for (let i = 0; i < 12; i++) ids.push(await freshStopped(h));
    await enforceAutoArchive();
    const n = await archivingCount(ids);
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThan(ids.length);
  });

  dbTest('the oldest stopped box is drained first', async () => {
    const h = await hostAt(0.95);
    const newer = await freshStopped(h);
    const older = await freshStopped(h);
    await pg!`UPDATE sandboxes SET stopped_at = now() - interval '20 days' WHERE id = ${older}`;
    await pg!`UPDATE sandboxes SET stopped_at = now() - interval '1 hour'  WHERE id = ${newer}`;
    await enforceAutoArchive();
    expect(await stateOf(older)).toBe('archiving');
  });
});

// ── the 90s slow-boot cordon must measure THIS ATTEMPT ──────────────────────
// 2026-08-07 audit. s.created_at is the row's age, not "how long this host has
// been trying to boot it", and the difference cordons healthy hosts:
//
//   - our own seed baker inserts 'provisioning' rows and then waits 300s for
//     them BY DESIGN (cold-boot 8 GiB image, first-time CAS materialize from
//     S3). The CP cordoned the host at 90s for work it was deliberately
//     waiting 300s for.
//   - a re-homed retry reuses the ORIGINAL created_at, so it is over 90s before
//     the new host has done anything: cordon contagion from a sick host to a
//     healthy receiving one.
//
// Each firing costs a severity='error' host_event, a separate captureException,
// a host_cordoned CRITICAL, and a healthy host pulled out of placement mid-burst.
describe('slow-boot cordon: the clock starts when THIS host picked up the work', () => {
  dbTest('a FRESH command on an old row does not count as a stuck boot', async () => {
    const hostId = await makeHost(pg!, { state: 'ready' });
    const sbx = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'provisioning' });
    try {
      // The row is old — exactly the re-homed-retry and seed-baker shape.
      await pg!`UPDATE sandboxes SET created_at = now() - interval '30 minutes',
                                     internal_ip = NULL, state = 'provisioning' WHERE id = ${sbx}`;
      // …but this host picked the work up seconds ago.
      await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, picked_at)
                VALUES (${`cmd_fresh_${Date.now()}`}, ${hostId}, ${sbx}, 'sandbox.create', '{}'::jsonb,
                        'in_progress', now(), now())`;

      const n = await stuckBootCount(pg!, hostId);
      expect(n, 'a boot that started seconds ago is not stuck').toBe(0);
    } finally {
      await pg!`DELETE FROM host_commands WHERE sandbox_id = ${sbx}`;
      await pg!`DELETE FROM sandboxes WHERE id = ${sbx}`;
      await pg!`DELETE FROM hosts WHERE id = ${hostId}`;
    }
  });

  dbTest('a genuinely slow boot on THIS host still counts', async () => {
    // The detector must keep its teeth: this is the 2026-07-21 shape.
    const hostId = await makeHost(pg!, { state: 'ready' });
    const sbx = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'provisioning' });
    try {
      await pg!`UPDATE sandboxes SET internal_ip = NULL, state = 'provisioning' WHERE id = ${sbx}`;
      await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, picked_at)
                VALUES (${`cmd_slow_${Date.now()}`}, ${hostId}, ${sbx}, 'sandbox.create', '{}'::jsonb,
                        'in_progress', now() - interval '5 minutes', now() - interval '5 minutes')`;
      expect(await stuckBootCount(pg!, hostId), 'five minutes on THIS host is stuck').toBeGreaterThan(0);
    } finally {
      await pg!`DELETE FROM host_commands WHERE sandbox_id = ${sbx}`;
      await pg!`DELETE FROM sandboxes WHERE id = ${sbx}`;
      await pg!`DELETE FROM hosts WHERE id = ${hostId}`;
    }
  });

  dbTest('an ORPHANED provisioning row (no live command) still counts', async () => {
    // Dropping these would blind the detector to the case it was built for.
    const hostId = await makeHost(pg!, { state: 'ready' });
    const sbx = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'provisioning' });
    try {
      await pg!`UPDATE sandboxes SET created_at = now() - interval '20 minutes',
                                     internal_ip = NULL, state = 'provisioning' WHERE id = ${sbx}`;
      expect(await stuckBootCount(pg!, hostId), 'nothing owns it — it is stuck').toBeGreaterThan(0);
    } finally {
      await pg!`DELETE FROM sandboxes WHERE id = ${sbx}`;
      await pg!`DELETE FROM hosts WHERE id = ${hostId}`;
    }
  });
});

/** The cordon's own predicate, kept in step with reconciler.ts by the guard below. */
async function stuckBootCount(pgc: any, hostId: string): Promise<number> {
  const rows = await pgc`
    SELECT count(*)::int AS n FROM sandboxes s
     WHERE s.host_id = ${hostId} AND s.deleted_at IS NULL
       AND s.state IN ('starting','provisioning')
       AND s.internal_ip IS NULL
       AND COALESCE(
             (SELECT MAX(COALESCE(hc.picked_at, hc.created_at))
                FROM host_commands hc
               WHERE hc.sandbox_id = s.id
                 AND hc.status IN ('pending','in_progress')),
             s.created_at) < NOW() - INTERVAL '90 seconds'`;
  return rows[0].n;
}

test('the test predicate matches the reconciler, exactly', async () => {
  // Two copies of a rule drift. This fails if reconciler.ts stops anchoring the
  // clock to the driving command.
  const src = await Bun.file('src/reconciler.ts').text();
  // `stuckBootsFor(alias)` since the peer guard has to ask the same question of
  // a host's neighbours; this is still the one and only definition of "stuck".
  const i = src.indexOf('const stuckBootsFor');
  expect(i).toBeGreaterThan(-1);
  const expr = src.slice(i, src.indexOf('`;', i));
  expect(expr, 'must anchor to the driving command, not the row age')
    .toContain('MAX(COALESCE(hc.picked_at, hc.created_at))');
  expect(expr, 'and must still fall back to created_at for orphans')
    .toContain('s.created_at)');
});
