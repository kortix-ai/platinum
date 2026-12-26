// The public status page must not report "operational" during an outage.
//
// /status computed `placeable` by hand — ready + heartbeat + raw headroom +
// cpu_used_pct + proxy_reachable — while the scheduler enforces hostHealthGate(),
// which ALSO requires disk used% <= 90, load1 <= cpu_total x 1.5 and
// cordoned <> 'true', plus a RAM RESERVE line rather than raw headroom > 0.
//
// The gap is not theoretical. The reconciler cordons hosts on slow-boot and on
// disk pressure, and the cheapest path to a fleet-wide cordon is routine. With
// every host cordoned NOTHING can be scheduled — a total placement outage —
// while /status counted them all placeable and reported "operational". The
// 90-day uptime number is sampled from the same value, so the outage would also
// be missing from the historical record.
//
// A status page that cannot see an outage is worse than none: it gets used as
// evidence there isn't one.
//
// Same shape as the other 2026-08-11 bugs — two components answering the same
// question, only one authoritative. Fixed by REUSING the scheduler's exported
// predicate instead of restating it, so they cannot drift again.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import type postgres from 'postgres';
import { PgDialect } from 'drizzle-orm/pg-core';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { hostHealthGate } from './scheduler';
import { PLACEABLE_HOST } from './status';
import { __setConfigValueForTest } from './config';

let pg: ReturnType<typeof postgres> | null = null;
const H = 'host_statusplaceable';

/** The production predicate from status.ts, mirrored (hostHealthGate inlined). */
async function placeableCount(): Promise<number> {
  const rows = await pg!`
    SELECT count(*) AS n FROM hosts
     WHERE state = 'ready' AND last_heartbeat > now() - interval '60 seconds'
       AND (cpu_total - cpu_allocated) > 0
       AND (ram_total_mb * 0.8::float8 - ram_allocated_mb) > 0
       AND (disk_total_gb - disk_allocated_gb) > 0
       AND COALESCE((metadata->>'cpu_used_pct')::float, 100) < 90
       AND COALESCE((metadata->>'mem_used_pct')::float, 0) < 90
       AND COALESCE(proxy_reachable, true)
       AND COALESCE((1 - (metadata->'diskUsage'->>'fsAvailBytes')::float
                       / NULLIF((metadata->'diskUsage'->>'fsTotalBytes')::float, 0)) * 100, 0) <= 90
       AND COALESCE((metadata->>'load1')::float, 0) <= cpu_total * 1.5
       AND COALESCE(metadata->>'cordoned', '') <> 'true'
       AND id = ${H}`;
  return Number((rows[0] as any).n);
}

/**
 * THE SCHEDULER'S OWN FRAGMENT, rendered and executed — no hand copy. The mirror
 * above documents what /status asks; this proves the scheduler answers the same,
 * which is the property this whole file exists to defend. Hand-mirroring alone
 * cannot: the mirror is what drifted last time.
 */
async function schedulerAdmits(): Promise<boolean> {
  const q = new PgDialect().sqlToQuery(hostHealthGate());
  const rows = await pg!.unsafe(
    `SELECT count(*) AS n FROM hosts WHERE id = $${q.params.length + 1} AND (${q.sql})`,
    [...q.params, H] as any[],
  );
  return Number((rows[0] as any).n) === 1;
}

// pg.json(), NOT `${JSON.stringify(meta)}::jsonb` — that form writes a jsonb
// STRING, not an object. postgres.js infers type 0 (unspecified) for a JS
// string, the server's ParameterDescription then resolves $1 to jsonb because
// of the explicit cast (connection.js ParameterDescription backfills the OID),
// and Bind consequently runs the jsonb serializer — JSON.stringify — over the
// already-stringified JSON. The column ends up holding "{\"cpu_used_pct\":5,…}",
// jsonb_typeof = 'string', and every metadata->>'key' is NULL.
//
// That silently INVERTED this suite: COALESCE(metadata->>'cpu_used_pct', 100)
// fell back to 100, failing the < 90 gate, so the host was never placeable —
// the two "expect 1" cases failed and all five "expect 0" cases passed for the
// wrong reason (unreadable cpu%, not cordon/disk/load/RAM). Same bug class the
// file is about: a test that passes because its fixture isn't real.
async function setMeta(meta: Record<string, unknown>) {
  await pg!`UPDATE hosts SET metadata = ${pg!.json(meta as any)} WHERE id = ${H}`;
}

const HEALTHY = {
  cpu_used_pct: 5.0,
  // (1 - MemAvailable/MemTotal) × 100 — the value measured on prod ams-1 on
  // 2026-08-13. Real fleet numbers that day: 15.9 / 13.8 / 10.8, so a healthy
  // host sits nowhere near the 90 refuse.
  mem_used_pct: 15.9,
  load1: 1.0,
  diskUsage: { fsTotalBytes: 1000, fsAvailBytes: 500 }, // 50% used
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await pg`DELETE FROM hosts WHERE id = ${H}`;
  await makeHost(pg, { id: H, state: 'ready' });
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM hosts WHERE id = ${H}`;
  await pg.end();
});
beforeEach(async () => {
  if (!pg) return;
  // Seed EXPLICITLY rather than leaning on the factory's defaults. An earlier
  // version relied on makeHost + UPDATE and every "expect 0" case passed
  // trivially because the row wasn't matching at all — the baseline was the
  // only thing that caught it. A test that passes because nothing exists is
  // exactly the failure mode this suite is about.
  const n = await pg`
    UPDATE hosts
       SET cpu_total = 240, ram_total_mb = 386303, disk_total_gb = 6000,
           cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0,
           gpu_total = 0, gpu_allocated = 0,
           proxy_reachable = true, last_heartbeat = now(), state = 'ready'
     WHERE id = ${H} RETURNING id`;
  if (n.length !== 1) throw new Error(`seed failed: host ${H} not present (${n.length} rows)`);
  await setMeta(HEALTHY);
});

dbTest('a healthy host is placeable — the baseline', async () => {
  // LOAD-BEARING. Every other case asserts 0, so all of them pass if the row
  // simply isn't there. This is the only test that proves the fixture is real.
  const rows = await pg!`SELECT state FROM hosts WHERE id = ${H}`;
  expect(rows.length).toBe(1);
  expect(await placeableCount()).toBe(1);
});

dbTest('THE OUTAGE: a CORDONED host is not placeable', async () => {
  // The reconciler cordons on slow-boot and disk pressure. Cordon the fleet and
  // nothing can be scheduled — this must not read as operational.
  await setMeta({ ...HEALTHY, cordoned: 'true' });
  expect(await placeableCount()).toBe(0);
});

dbTest('a DISK-SATURATED host is not placeable', async () => {
  // 95% used: past the scheduler's 90 hard floor. This is the 2026-07-21
  // archive-storm shape, where cpu% read fine and the host could not boot guests.
  await setMeta({ ...HEALTHY, diskUsage: { fsTotalBytes: 1000, fsAvailBytes: 50 } });
  expect(await placeableCount()).toBe(0);
});

dbTest('a LOAD-SATURATED host is not placeable', async () => {
  // load1 > cpu_total x 1.5 catches I/O-starved hosts whose cpu% reads low.
  await setMeta({ ...HEALTHY, load1: 400 }); // cpu_total 240 → limit 360
  expect(await placeableCount()).toBe(0);
});

dbTest('RAM past the RESERVE line is not placeable, though raw headroom remains', async () => {
  // The old query asked (ram_total - ram_allocated) > 0, so a host packed right
  // up to the reserve looked placeable while the scheduler would refuse it.
  // 90% allocated: raw headroom is positive, reserve headroom is not.
  await pg!`UPDATE hosts SET ram_allocated_mb = (386303 * 0.9)::int WHERE id = ${H}`;
  const raw = await pg!`SELECT (ram_total_mb - ram_allocated_mb) > 0 AS ok FROM hosts WHERE id = ${H}`;
  expect((raw[0] as any).ok).toBe(true);      // the OLD test would have passed
  expect(await placeableCount()).toBe(0);     // the real one does not
});

dbTest('a MEMORY-SATURATED host is not placeable', async () => {
  // The measured RAM backstop. ram_alloc_ratio bounds PROMISES; this is the only
  // thing that sees what the host is really using, so a host packed under the
  // ratio but genuinely out of memory used to look perfectly placeable.
  await setMeta({ ...HEALTHY, mem_used_pct: 96.2 });
  expect(await placeableCount()).toBe(0);
  expect(await schedulerAdmits()).toBe(false);
});

dbTest('missing metrics FAIL OPEN, so a metadata gap cannot fake an outage', async () => {
  // hostHealthGate is deliberately fail-open on absent metrics: a host that
  // stopped reporting load1/diskUsage must not be declared unplaceable, or one
  // reporting gap would paint a fleet-wide outage on the public page.
  //
  // mem_used_pct is the load-bearing case TODAY: the CP ships before the hosts
  // roll, so on day one no host in the fleet reports it. A fail-closed default
  // would take the whole fleet out of placement on deploy — this row has no
  // mem_used_pct and MUST stay placeable.
  await setMeta({ cpu_used_pct: 5.0 });
  expect(await placeableCount()).toBe(1);
  expect(await schedulerAdmits()).toBe(true);
});

dbTest('/status and the scheduler agree on memory across the whole range', async () => {
  // Both sides of the threshold, plus the boundary and the un-rolled fleet —
  // asserted against BOTH predicates. The `under` rows are what make this test
  // real: without them every case could return 0 for an unrelated reason and
  // still look like a working gate.
  //
  // The boundary is `< refuse`, mirroring the cpu twin's `< hostCpuRefusePct()`,
  // so exactly 90 refuses. Pinned because `<` vs `<=` is invisible in review.
  const cases: [number | null, boolean][] = [
    [null,  true],    // never reported it — the fleet as it stands today
    [0,     true],
    [15.9,  true],    // measured prod ams-1, 2026-08-13
    [89.9,  true],    // just under: must NOT be refused, or the knob is a lie
    [90,    false],   // exactly at: refused, same as cpu%
    [99.9,  false],
  ];
  for (const [mem, ok] of cases) {
    const meta: Record<string, unknown> = { ...HEALTHY };
    if (mem === null) delete meta.mem_used_pct; else meta.mem_used_pct = mem;
    await setMeta(meta);
    expect(await placeableCount(), `/status, mem_used_pct=${mem}`).toBe(ok ? 1 : 0);
    expect(await schedulerAdmits(), `scheduler, mem_used_pct=${mem}`).toBe(ok);
  }
});

dbTest('a cordoned host still counts as READY — degraded, not invisible', async () => {
  // capacityStatus compares ready vs placeable; if a cordon also dropped the
  // host from `ready`, the two would fall together and the page would show a
  // smaller-but-healthy fleet instead of a degraded one.
  await setMeta({ ...HEALTHY, cordoned: 'true' });
  const rows = await pg!`
    SELECT count(*) AS n FROM hosts
     WHERE id = ${H} AND state = 'ready' AND last_heartbeat > now() - interval '60 seconds'`;
  expect(Number((rows[0] as any).n)).toBe(1);
  expect(await placeableCount()).toBe(0);
});

/** /status's own placeable predicate (status.ts PLACEABLE_HOST), rendered and run for this host. */
async function statusAdmits(): Promise<boolean> {
  const q = new PgDialect().sqlToQuery(PLACEABLE_HOST());
  const rows = await pg!.unsafe(
    `SELECT count(*) AS n FROM hosts WHERE id = $${q.params.length + 1} AND (${q.sql})`,
    [...q.params, H] as any[],
  );
  return Number((rows[0] as any).n) === 1;
}

dbTest('a host past 1:1 vCPU is placeable while cpu_alloc_ratio leaves room', async () => {
  // Prod us-east 2026-12-20, cpu_alloc_ratio 1.5: hosts at 160/160 and 107/80 vCPU allocated, with
  // 80 and 13 vCPU still placeable. The scheduler kept placing; /status counted raw
  // cpu_total - cpu_allocated and alerted "at capacity" (507 times since 2026-11-19).
  try {
    __setConfigValueForTest('overcommit.cpu_alloc_ratio', 1.5);
    await pg!`UPDATE hosts SET cpu_allocated = 240 WHERE id = ${H}`;   // 1:1 full, 120 left at 1.5x
    expect(await statusAdmits()).toBe(true);
    await pg!`UPDATE hosts SET cpu_allocated = 360 WHERE id = ${H}`;   // full at 1.5x
    expect(await statusAdmits()).toBe(false);
    __setConfigValueForTest('overcommit.cpu_alloc_ratio', 1);
    await pg!`UPDATE hosts SET cpu_allocated = 240 WHERE id = ${H}`;   // full at 1:1
    expect(await statusAdmits()).toBe(false);
  } finally {
    __setConfigValueForTest('overcommit.cpu_alloc_ratio', 1);
  }
});
