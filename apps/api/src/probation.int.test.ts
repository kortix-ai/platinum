// A cordon must stop ALL new placement, and a host must EARN its way back in.
//
// PROD 2026-08-05, on node-2's replacement (.125) during its own installation:
//
//     20:03:09  host_lost           (reboot)
//     20:09:44  host_recovered      (the agent's HTTP listener came back)
//     20:09:51  5 placements, all failed mid-materialize ('context canceled')
//     20:09:58  boot_health_cordon
//     20:10:47  MORE work placed — 49 seconds AFTER the cordon
//
// Two defects, one incident:
//
//   1. The lost → ready auto-revert accepted a single heartbeat as proof of
//      readiness. A heartbeat proves the agent's listener is up; it says nothing
//      about reaching S3, materializing a template, or booting a guest. The box
//      had a cold CAS and a still-starting agent.
//
//   2. The cordon that followed did not stop placement, because scheduleOnHost()
//      — the named-host path used by the seed baker, admin-pinned creates and
//      replica placement — never read metadata.cordoned. Only schedule()'s
//      hostHealthGate() did. That is why work landed 49s after the cordon.
//
// Both are pinned here. The second is the more dangerous of the two: it made
// EVERY cordon in the system partially decorative, no matter what set it.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { scheduleOnHost } from './scheduler';

let pg: ReturnType<typeof postgres> | null = null;
const HOST = 'host_probation_test';

// A host that satisfies every OTHER predicate in scheduleOnHost, so a refusal
// can only be the cordon. cpu_used_pct matters: the gate COALESCEs a missing
// value to 100, which would refuse for an unrelated reason and make the test
// pass for the wrong one.
async function resetHost(meta: Record<string, unknown> = {}) {
  // pg.json(), NOT JSON.stringify(...)::jsonb — postgres.js JSON-serializes a
  // string parameter, so the cast yields a jsonb STRING SCALAR rather than an
  // object. metadata->>'cordoned' is then NULL and every cordon assertion here
  // passes for the wrong reason.
  const md = pg!.json({ cpu_used_pct: 5, ...meta } as any);
  await pg!`
    INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb,
                       disk_total_gb, cpu_allocated, ram_allocated_mb, disk_allocated_gb,
                       last_heartbeat, created_at, metadata)
    VALUES (${HOST}, 'test-dc', 'tz', '203.0.113.90', 'ready', 64, 131072, 2000, 0, 0, 0,
            now(), now(), ${md})
    ON CONFLICT (id) DO UPDATE
      SET state = 'ready', last_heartbeat = now(),
          cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0,
          metadata = ${md}`;
  // Guard the harness itself: if the encoding regresses, fail here loudly
  // instead of silently making every cordon test vacuous.
  const [chk] = await pg!`SELECT jsonb_typeof(metadata) AS t FROM hosts WHERE id = ${HOST}`;
  if (chk.t !== 'object') throw new Error(`test harness: metadata is jsonb '${chk.t}', not an object`);
}

const cordonMeta = (reason: string) => ({
  cordoned: 'true', cordonReason: reason, cordonedAt: new Date().toISOString(),
});

const PROBE = { cpu: 1, ramMb: 1024, diskGb: 5 };

beforeAll(async () => { if (DB_READY) pg = intPg(); });
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_events WHERE host_id = ${HOST}`;
  await pg`DELETE FROM sandboxes WHERE host_id = ${HOST}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg.end();
});

describe('a cordon stops named-host placement, not just free-choice scheduling', () => {
  dbTest('an uncordoned host accepts placement (the control)', async () => {
    await resetHost();
    expect(await scheduleOnHost(HOST, PROBE)).not.toBeNull();
  });

  dbTest('THE BUG: a cordoned host must refuse it', async () => {
    // This is the 20:10:47 placement — 49s after boot-health cordoned the host.
    await resetHost(cordonMeta('boot_health'));
    expect(await scheduleOnHost(HOST, PROBE)).toBeNull();
  });

  dbTest('refuses regardless of WHICH cordon it is', async () => {
    // Every cordon reason in the system routed through this same blind spot.
    for (const reason of ['slow_boot', 'disk_pressure', 'cgroup_isolation', 'host_reset', 'probation', 'edge_down']) {
      await resetHost(cordonMeta(reason));
      expect(await scheduleOnHost(HOST, PROBE)).toBeNull();
    }
  });

  dbTest('a refused placement reserves NO capacity', async () => {
    // The UPDATE both gates and allocates. If a refusal ever leaked an
    // allocation, a cordoned host would slowly lose capacity it never used and
    // never get it back — invisible until it stopped accepting work.
    await resetHost(cordonMeta('boot_health'));
    await scheduleOnHost(HOST, PROBE);
    const [h] = await pg!`SELECT cpu_allocated, ram_allocated_mb, disk_allocated_gb FROM hosts WHERE id = ${HOST}`;
    expect(Number(h.cpu_allocated)).toBe(0);
    expect(Number(h.ram_allocated_mb)).toBe(0);
    expect(Number(h.disk_allocated_gb)).toBe(0);
  });

  dbTest('allowCordoned is the single deliberate exception — the probation probe', async () => {
    // The probe must reach a cordoned host; proving the cordon can be lifted is
    // its whole purpose. Nothing else in the codebase may pass this flag.
    await resetHost(cordonMeta('probation'));
    expect(await scheduleOnHost(HOST, { ...PROBE, allowCordoned: true })).not.toBeNull();
  });
});

// The auto-uncordon step clears on the ABSENCE of failed_start events. A
// cordoned host is given no work, so absence is guaranteed — it would lift
// probation having proven nothing, which is exactly the false confidence that
// let the scheduler load .125 seven seconds after it came back.
describe('probation cannot be cleared by absence of failure', () => {
  // Verbatim from the uncordon step's exclusion list in reconciler.ts.
  const clearable = (p: any) => p`
    SELECT h.id FROM hosts h
     WHERE h.state = 'ready'
       AND (h.metadata->>'cordoned') = 'true'
       AND COALESCE(h.metadata->>'cordonReason', '') <> 'cgroup_isolation'
       AND COALESCE(h.metadata->>'cordonReason', '') <> 'host_reset'
       AND COALESCE(h.metadata->>'cordonReason', '') <> 'probation'
       AND h.id = ${HOST}`;

  dbTest('an ordinary slow_boot cordon stays auto-clearable', async () => {
    await resetHost(cordonMeta('slow_boot'));
    expect((await clearable(pg!)).length).toBe(1);
  });

  dbTest('a probation cordon is NOT', async () => {
    await resetHost(cordonMeta('probation'));
    expect((await clearable(pg!)).length).toBe(0);
  });

  dbTest('neither are the two that were already exempt', async () => {
    for (const reason of ['cgroup_isolation', 'host_reset']) {
      await resetHost(cordonMeta(reason));
      expect((await clearable(pg!)).length).toBe(0);
    }
  });
});

describe('the probation verdict', () => {
  // PASS drops the cordon keys entirely; the host becomes schedulable again.
  dbTest('a verified host is fully un-cordoned and can take work', async () => {
    await resetHost(cordonMeta('probation'));
    await pg!`
      UPDATE hosts
         SET metadata = (COALESCE(metadata,'{}'::jsonb)
                         - 'cordoned' - 'cordonReason' - 'cordonedAt'
                         - 'probationAttemptAt' - 'probationFailures')
       WHERE id = ${HOST} AND COALESCE(metadata->>'cordonReason','') = 'probation'`;
    const [h] = await pg!`SELECT metadata FROM hosts WHERE id = ${HOST}`;
    expect(h.metadata.cordoned).toBeUndefined();
    expect(h.metadata.cordonReason).toBeUndefined();
    expect(await scheduleOnHost(HOST, PROBE)).not.toBeNull();
  });

  dbTest('a FAILED probe leaves the host cordoned and counts the attempt', async () => {
    await resetHost(cordonMeta('probation'));
    for (const expected of [1, 2, 3]) {
      const [r] = await pg!`
        UPDATE hosts
           SET metadata = COALESCE(metadata,'{}'::jsonb) || jsonb_build_object(
                 'probationFailures',
                 (COALESCE((metadata->>'probationFailures')::int, 0) + 1)::text)
         WHERE id = ${HOST} AND COALESCE(metadata->>'cordonReason','') = 'probation'
        RETURNING (metadata->>'probationFailures')::int AS n`;
      expect(Number(r.n)).toBe(expected);
    }
    // Still cordoned, still refusing work — the containment held throughout.
    expect(await scheduleOnHost(HOST, PROBE)).toBeNull();
  });

  dbTest("'host_verified' and 'probation_failed' are writable event kinds", async () => {
    for (const [kind, severity] of [['host_verified', 'info'], ['probation_failed', 'error']] as const) {
      const id = `he_prob_${kind}_${Date.now()}`;
      await pg!`INSERT INTO host_events (id, host_id, kind, severity, message, ts)
                VALUES (${id}, ${HOST}, ${kind}, ${severity}, 'test', now())`;
      const [row] = await pg!`SELECT kind, severity FROM host_events WHERE id = ${id}`;
      expect(row.kind).toBe(kind);
      expect(row.severity).toBe(severity);
    }
  });
});
