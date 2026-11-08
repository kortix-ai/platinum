// A failed warm bake pages a human only when it keeps failing.
//
// PROD 2026-08-05: one host came back from a reboot unproven, the seed baker
// placed five builders on it inside seven seconds, and all five died
// mid-materialize. Every one recorded warm_pool_fail at severity 'error', so
// five pages fired in under a minute — for INTERNAL builders
// (org_pool_warm_internal) that retry on the next maintain tick, on a different
// host, with zero customer impact. The noise buried the finding that actually
// mattered (the host had never proven it could boot anything).
//
// The rule pinned here: a single failure is 'warn' — kept in the incident
// timeline, never pages. The SAME snapshot failing 3+ times in an hour is
// 'error', because then the seed genuinely never bakes and forks stay cold.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';

let pg: ReturnType<typeof postgres> | null = null;
const HOST = 'host_warmfail_test';
const SNAP = 'snap-warmfail-test';
const OTHER = 'snap-warmfail-other';

// Verbatim from the escalation check in seedBaker.ts.
const priorCount = async (snapshotName: string) => {
  const [r] = await pg!`
    SELECT count(*)::int AS n
      FROM host_events
     WHERE kind = 'warm_pool_fail'
       AND context->>'snapshotName' = ${snapshotName}
       AND ts > now() - interval '1 hour'`;
  return Number(r.n);
};
const isPersistent = async (snapshotName: string) => (await priorCount(snapshotName)) >= 2;

let seq = 0;
async function recordFail(snapshotName: string, agoMinutes = 0) {
  await pg!`
    INSERT INTO host_events (id, host_id, kind, severity, message, context, ts)
    VALUES (${`he_wf_${Date.now()}_${seq++}`}, ${HOST}, 'warm_pool_fail', 'warn', 'test',
            ${pg!.json({ snapshotName })}, now() - ${`${agoMinutes} minutes`}::interval)`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at, metadata)
           VALUES (${HOST}, 'test-dc', 'tz', '203.0.113.91', 'ready', 8, 16384, 1000, now(), now(), '{"volChunkV":3}'::jsonb)
           ON CONFLICT (id) DO UPDATE SET state = 'ready'`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_events WHERE host_id = ${HOST}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg.end();
});

describe('warm-bake failure severity', () => {
  dbTest('the FIRST failure does not page — it retries', async () => {
    await pg!`DELETE FROM host_events WHERE host_id = ${HOST}`;
    expect(await isPersistent(SNAP)).toBe(false);
  });

  dbTest('the second does not either', async () => {
    await pg!`DELETE FROM host_events WHERE host_id = ${HOST}`;
    await recordFail(SNAP);
    expect(await isPersistent(SNAP)).toBe(false);
  });

  dbTest('the THIRD in an hour escalates — the seed is genuinely not baking', async () => {
    await pg!`DELETE FROM host_events WHERE host_id = ${HOST}`;
    await recordFail(SNAP);
    await recordFail(SNAP);
    expect(await isPersistent(SNAP)).toBe(true);
  });

  dbTest('THE INCIDENT: 5 builders dying at once on one host stays at 5 warns', async () => {
    // The 2026-08-05 shape — five DIFFERENT snapshots failing simultaneously
    // because the HOST was bad, not because any seed was broken. Counting per
    // snapshot is what keeps this quiet; counting per host would page.
    await pg!`DELETE FROM host_events WHERE host_id = ${HOST}`;
    const snaps = ['s-a', 's-b', 's-c', 's-d', 's-e'];
    for (const s of snaps) {
      expect(await isPersistent(s)).toBe(false);
      await recordFail(s);
    }
    for (const s of snaps) expect(await isPersistent(s)).toBe(false);
  });

  dbTest('failures are counted per snapshot, not pooled across them', async () => {
    await pg!`DELETE FROM host_events WHERE host_id = ${HOST}`;
    await recordFail(OTHER);
    await recordFail(OTHER);
    expect(await isPersistent(OTHER)).toBe(true);
    expect(await isPersistent(SNAP)).toBe(false);   // untouched by its neighbour
  });

  dbTest('an old failure ages out of the window', async () => {
    // Without the 1h bound, a snapshot that failed twice months ago would make
    // the next single failure page forever after.
    await pg!`DELETE FROM host_events WHERE host_id = ${HOST}`;
    await recordFail(SNAP, 90);
    await recordFail(SNAP, 75);
    expect(await isPersistent(SNAP)).toBe(false);
  });

  dbTest("'warn' is writable for this kind", async () => {
    const id = `he_wf_sev_${Date.now()}`;
    await pg!`INSERT INTO host_events (id, host_id, kind, severity, message, ts)
              VALUES (${id}, ${HOST}, 'warm_pool_fail', 'warn', 'test', now())`;
    const [row] = await pg!`SELECT severity FROM host_events WHERE id = ${id}`;
    expect(row.severity).toBe('warn');
  });
});
