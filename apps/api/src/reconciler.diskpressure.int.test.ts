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

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { enforceAutoArchive } from './reconciler';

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
});
afterAll(async () => {
  if (!pg) return;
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
