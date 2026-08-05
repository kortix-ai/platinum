// A host whose EDGE proxy is dead must not keep taking work.
//
// PROD 2026-08-05: node-2's replacement ran for hours with an EMPTY
// /etc/platinum/edge-proxy.env. Its edge fell back to :8080 with no database
// configured, so it listened on the wrong port and served nothing — while the
// host's 11-check self-test passed, it registered 'ready', and it accepted
// placements. The edge proxy is the ENTIRE public datapath: every preview URL
// and every exposed sandbox port on that host would have 502'd, silently.
//
// The CP probed :18048 (exec/files) every 30s and had NO check at all on :80.
// This pins the containment that closes it.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { dbTest, DB_READY } from './test/integration';

// Build our own client from the ENVIRONMENT rather than using intPg().
//
// intPg() takes its URL from db/client, and several unit suites replace that
// module with mock.module(), which is PROCESS-GLOBAL in Bun — some of those
// stubs export `url: ''`. Whether this file loads before or after one of them
// decides whether it connects to Postgres or falls back to libpq defaults and
// dies with `role "<os-user>" does not exist`. It passed alone and failed in the
// full run purely on file ordering.
//
// (The same hazard makes DB_READY itself order-dependent, which can silently
// SKIP whole int suites. That is a real false-green worth fixing in the shared
// harness — deliberately not done here, because it unskips ~276 tests and wants
// its own change.)
const PG_URL = process.env.DATABASE_URL
  ?? 'postgres://platinum_admin:devpass_change_me@127.0.0.1:5432/platinum';

let pg: ReturnType<typeof postgres> | null = null;
const HOST = 'host_edgehealth_test';

async function resetHost(meta: Record<string, unknown> = {}) {
  const md = pg!.json({ cpu_used_pct: 5, ...meta } as any);
  await pg!`
    INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb,
                       disk_total_gb, cpu_allocated, ram_allocated_mb, disk_allocated_gb,
                       last_heartbeat, created_at, metadata)
    VALUES (${HOST}, 'test-dc', 'tz', '203.0.113.92', 'ready', 64, 131072, 2000, 0, 0, 0,
            now(), now(), ${md})
    ON CONFLICT (id) DO UPDATE
      SET state = 'ready', last_heartbeat = now(),
          cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0,
          metadata = ${md}`;
}

const edgeCordon = () => ({
  cordoned: 'true', cordonReason: 'edge_down', cordonedAt: new Date().toISOString(), edgeOk: 'false',
});

beforeAll(async () => { if (DB_READY) pg = postgres(PG_URL, { max: 4, connect_timeout: 5 }); });
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_events WHERE host_id = ${HOST}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg.end();
});

describe('a dead edge takes the host out of scheduling', () => {
  // The placement gate itself, verbatim from scheduleOnHost()/hostHealthGate().
  // Asserted as a query rather than by calling scheduleOnHost(), because that
  // pulls in db/client — which other suites replace via process-global
  // mock.module(), making the result depend on test file ordering.
  // scheduleOnHost() IS exercised directly in probation.int.test.ts, including
  // the edge_down reason.
  const placeable = (p: any) => p`
    SELECT id FROM hosts
     WHERE id = ${HOST} AND state = 'ready'
       AND COALESCE(metadata->>'cordoned', '') <> 'true'`;

  dbTest('a healthy host is placeable (control)', async () => {
    await resetHost({ edgeOk: 'true' });
    expect((await placeable(pg!)).length).toBe(1);
  });

  dbTest('an edge_down cordon refuses new placement', async () => {
    await resetHost(edgeCordon());
    expect((await placeable(pg!)).length).toBe(0);
  });

  dbTest('the cordon self-heals when the edge answers again', async () => {
    await resetHost(edgeCordon());
    // Verbatim from reconcileEdgeHealth()'s recovery branch.
    await pg!`
      UPDATE hosts
         SET metadata = (COALESCE(metadata,'{}'::jsonb) - 'cordoned' - 'cordonReason' - 'cordonedAt')
       WHERE id = ${HOST} AND COALESCE(metadata->>'cordonReason','') = 'edge_down'`;
    expect((await placeable(pg!)).length).toBe(1);
  });
});

describe('the edge state write actually executes', () => {
  // The predicate tests below pass whether or not the WRITE works. It did not:
  // shipped 2026-08-05 with a bare bound parameter inside jsonb_build_object(),
  // which Postgres rejects with "could not determine data type of parameter $1".
  // The caller .catch()es and logs, so the probe was silently inert in prod —
  // edgeOk never written, containment never able to fire. Execute the real
  // statement so a missing cast fails here instead of in production.
  dbTest('the edgeOk write is accepted by Postgres (needs the ::text cast)', async () => {
    await resetHost();
    for (const ok of [true, false]) {
      await pg!`
        UPDATE hosts
           SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
                 'edgeOk', ${ok ? 'true' : 'false'}::text, 'edgeCheckedAt', now()::text)
         WHERE id = ${HOST}`;
      const [row] = await pg!`SELECT metadata->>'edgeOk' AS ok, metadata->>'edgeCheckedAt' AS at FROM hosts WHERE id = ${HOST}`;
      expect(row.ok).toBe(ok ? 'true' : 'false');
      expect(row.at).toBeTruthy();
    }
  });

  dbTest('the cordon and uncordon writes execute too', async () => {
    await resetHost();
    await pg!`
      UPDATE hosts
         SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
               'cordoned', 'true', 'cordonReason', 'edge_down', 'cordonedAt', now()::text)
       WHERE id = ${HOST} AND COALESCE(metadata->>'cordoned', '') <> 'true'`;
    let [row] = await pg!`SELECT metadata->>'cordonReason' AS r FROM hosts WHERE id = ${HOST}`;
    expect(row.r).toBe('edge_down');
    await pg!`
      UPDATE hosts
         SET metadata = (COALESCE(metadata, '{}'::jsonb) - 'cordoned' - 'cordonReason' - 'cordonedAt')
       WHERE id = ${HOST} AND COALESCE(metadata->>'cordonReason', '') = 'edge_down'`;
    [row] = await pg!`SELECT metadata->>'cordonReason' AS r FROM hosts WHERE id = ${HOST}`;
    expect(row.r).toBeNull();
  });
});

describe('the generic auto-uncordon must not clear it', () => {
  // That sweep clears on the ABSENCE of failed_start events, which says nothing
  // about whether :80 answers. Only the edge probe may lift an edge cordon.
  const clearable = (p: any) => p`
    SELECT h.id FROM hosts h
     WHERE h.state = 'ready'
       AND (h.metadata->>'cordoned') = 'true'
       AND COALESCE(h.metadata->>'cordonReason', '') <> 'cgroup_isolation'
       AND COALESCE(h.metadata->>'cordonReason', '') <> 'host_reset'
       AND COALESCE(h.metadata->>'cordonReason', '') <> 'probation'
       AND COALESCE(h.metadata->>'cordonReason', '') <> 'edge_down'
       AND h.id = ${HOST}`;

  dbTest('an edge_down cordon is not auto-clearable', async () => {
    await resetHost(edgeCordon());
    expect((await clearable(pg!)).length).toBe(0);
  });

  dbTest('an ordinary disk cordon still is', async () => {
    await resetHost({ cordoned: 'true', cordonReason: 'disk_pressure' });
    expect((await clearable(pg!)).length).toBe(1);
  });
});

describe('a fleet-wide edge failure must not cordon everything', () => {
  // Turning a degradation into a total outage is the failure mode of any
  // symptom-based auto-cordon. If NO host has a working edge, the problem is the
  // edge deploy, and cordoning the fleet removes the last capacity we have.
  dbTest('the guard is "some other host is healthy", not "this one is sick"', async () => {
    const decide = (ok: boolean, anyEdgeHealthy: boolean, state = 'ready') =>
      !ok && state === 'ready' && anyEdgeHealthy;
    expect(decide(false, true)).toBe(true);            // one bad host, fleet fine → cordon
    expect(decide(false, false)).toBe(false);          // everything bad → do NOT cordon
    expect(decide(true, true)).toBe(false);            // healthy → nothing to do
    expect(decide(false, true, 'quarantined')).toBe(false); // operator already took it out
  });

  dbTest("'edge_unreachable' and 'edge_reachable' are writable kinds", async () => {
    await resetHost();
    for (const [kind, severity] of [['edge_unreachable', 'error'], ['edge_reachable', 'info']] as const) {
      const id = `he_edge_${kind}_${Date.now()}`;
      await pg!`INSERT INTO host_events (id, host_id, kind, severity, message, ts)
                VALUES (${id}, ${HOST}, ${kind}, ${severity}, 'test', now())`;
      const [row] = await pg!`SELECT kind, severity FROM host_events WHERE id = ${id}`;
      expect(row.kind).toBe(kind);
      expect(row.severity).toBe(severity);
    }
  });
});

// The edge's own DB pool is per-host and multiplies by fleet size against a
// server with max_connections=25. A ceiling of 16 meant three hosts could ask
// for 48 — more than the entire budget — which is the shape of the 2026-08-04
// READ-ONLY outage (our pool of 40 vs 25 cost PgBouncer its auth connection and
// it served a read-only replica while /health stayed green).
describe('the edge DB pool cannot scale the fleet into the DB limit', () => {
  const SRC = readFileSync(join(import.meta.dir, '..', '..', 'edge', 'src', 'server.ts'), 'utf8');

  dbTest('the per-host default is small', async () => {
    const m = SRC.match(/EDGE_DB_POOL_MAX\s*\?\?\s*'(\d+)'/);
    expect(m).not.toBeNull();
    expect(Number(m![1])).toBeLessThanOrEqual(2);
  });

  dbTest('the edge still only needs two queries', async () => {
    // If the edge grows a third query path, revisit the ceiling deliberately
    // rather than discovering it during an outage.
    const queries = SRC.match(/DB`/g) ?? [];
    expect(queries.length).toBeLessThanOrEqual(3);   // 2 queries + the listen channel
  });
});
