// Multi-host data-layer test track — (4) scheduler PLACEMENT + per-host CEILING.
//
// The candidate gate in tryAllocateOnAnyHost (scheduler.ts:96-122) is the single
// thing standing between "place a sandbox" and "overcommit a host / ship a box to
// a dead host / herd every spawn onto one box". This test pins it two ways, the
// same belt-and-suspenders shape as scheduler.region.test.ts:
//   (1) SOURCE guard — the real predicate must keep every load-bearing exclusion
//       (catches a silent removal; runs everywhere, no DB).
//   (2) BEHAVIORAL — replicate the EXACT candidate WHERE + locality ORDER BY
//       against a throwaway table of synthetic hosts and assert which are
//       placeable + the ordering. DB-gated (runs on the CP / CI). Creates only a
//       `_pt_sched_place_<pid>` temp table — never touches the live `hosts` row.
//
// Run: `bun test src/scheduler.placement.test.ts`
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { PgDialect } from 'drizzle-orm/pg-core';
import { dbTest, intPg } from './test/integration';
import { diskOverProvisionGate } from './scheduler';
import { cfgNumber, effectiveConfig, K } from './config';

const SRC = readFileSync(join(import.meta.dir, 'scheduler.ts'), 'utf8');

// ── (1) SOURCE GUARDS ────────────────────────────────────────────────────────
// If any clause below is renamed/removed, the behavioral replica drifts from the
// real scheduler and silently stops testing reality — so fail loudly here first.
test('scheduler candidate gate keeps every load-bearing exclusion', () => {
  const need: [RegExp, string][] = [
    [/state = 'ready'/, 'only place on ready hosts'],
    [/\(ram_total_mb \* \$\{ramAllocRatioSql\(\)\} - ram_allocated_mb\)\s*>=/, 'RAM reserve via ram_alloc_ratio, per host pool (new placement only)'],
    [/\(disk_total_gb - disk_allocated_gb\)\s*>=/, 'strict free-disk gate'],
    [/extract\(epoch from now\(\) - last_heartbeat\) < 30/, 'fresh-heartbeat (30s) gate'],
    [/COALESCE\(\(metadata->>'cpu_used_pct'\)::float, 100\)\s*</, 'fail-CLOSED cpu_used_pct saturation gate'],
    // The MEASURED RAM backstop — the twin ram_alloc_ratio never had, and the
    // reason the ratio could not be raised. Fail-OPEN (0) on purpose, unlike
    // cpu%: the CP ships before the agents report the field, so a fail-closed
    // default would refuse the entire fleet on deploy. Its behavioral proof runs
    // the REAL rendered fragment in statusPlaceable.int.test.ts rather than the
    // hand replica below, which deliberately has no second copy to drift.
    [/COALESCE\(\(metadata->>'mem_used_pct'\)::float, 0\)\s*</, 'fail-OPEN mem_used_pct saturation gate'],
    [/COALESCE\(proxy_reachable, true\)/, 'reachability gate'],
    // ::float8: an untyped bind of a fractional ratio (1.3) is inferred as the
    // integer column's type and 500s every create (cpuAllocRatio.float8.test.ts).
    // cpuAllocRatioSql() renders that cast itself, per host pool.
    [/cpu_total \* \$\{cpuAllocRatioSql\(\)\} - cpu_allocated/, 'CPU overcommit via cpu_alloc_ratio, per host pool'],
    // Match the CALL, not its argument text. Pinning `diskOverProvisionGate()`
    // with empty parens broke the moment the incoming sandbox started being
    // sized instead of charged a flat constant — the guard was still wired in.
    [/AND \$\{diskOverProvisionGate\(/, 'thin-provision over-provision guard (ENOSPC fix)'],
    [/\$\{hosts\.secretPolicyV\}\s*>=\s*\$\{minSecretPolicyV\}/, 'minimum secrets datapath version'],
  ];
  for (const [re, why] of need) expect(re.test(SRC), `scheduler.ts must keep: ${why}`).toBe(true);
});

// Config defaults the real query reads: overcommit.cpu_alloc_ratio=1.0 (RAM/disk
// strict), overcommit.host_cpu_refuse_pct=85. Mirror as literals so the replica
// matches production placement exactly.
const RATIO = 1.0, REFUSE = 85;
// Mirrors the overcommit.ram_alloc_ratio default in config.ts: the RAM reserve
// applied to NEW placement only.
const RAM_RATIO = 0.8;
const REQ = { cpu: 2, ramMb: 6144, diskGb: 10 };   // a typical kortix box

const COLS = 'id,state,region,family,cpu_total,cpu_allocated,ram_total_mb,ram_allocated_mb,disk_total_gb,disk_allocated_gb,gpu_total,gpu_allocated,last_heartbeat,proxy_reachable,metadata';

async function withTable(fn: (db: ReturnType<typeof drizzle>, pg: postgres.Sql, T: string, id: ReturnType<typeof sql.identifier>) => Promise<void>) {
  const pg = intPg(2);
  const db = drizzle(pg);
  const T = `_pt_sched_place_${process.pid}_${Math.floor(performance.now())}`;
  const id = sql.identifier(T);
  try {
    await pg.unsafe(`CREATE TABLE ${T} (
      id text, state text, region text, family text,
      cpu_total int, cpu_allocated int, ram_total_mb int, ram_allocated_mb int,
      disk_total_gb int, disk_allocated_gb int, gpu_total int, gpu_allocated int,
      last_heartbeat timestamptz, proxy_reachable boolean, metadata jsonb,
      -- NOT NULL DEFAULT 0 in the real schema; defaulted here so the existing
      -- rows in every other case behave like a host that predates the datapath.
      secret_policy_v int DEFAULT 0)`);
    await fn(db, pg, T, id);
  } finally {
    await pg.unsafe(`DROP TABLE IF EXISTS ${T}`).catch(() => {});
    await pg.end();
  }
}

// EXACT candidate WHERE from scheduler.ts:98-122 (datacenters=['nl-ams'], no
// exclude/family/snapshot prefs) against the throwaway table.
function placeable(id: ReturnType<typeof sql.identifier>, dcs: string[], minSecretPolicyV = 0) {
  return sql`
    SELECT id FROM ${id}
    WHERE state = 'ready'
      AND (cpu_total * ${RATIO} - cpu_allocated) >= ${REQ.cpu}
      AND (ram_total_mb * ${RAM_RATIO}::float8 - ram_allocated_mb) >= ${REQ.ramMb}
      AND (disk_total_gb - disk_allocated_gb) >= ${REQ.diskGb}
      AND (gpu_total - gpu_allocated) >= 0
      AND region = ANY(ARRAY[${sql.join(dcs.map((d) => sql`${d}`), sql`, `)}]::text[])
      AND extract(epoch from now() - last_heartbeat) < 30
      AND COALESCE((metadata->>'cpu_used_pct')::float, 100) < ${REFUSE}
      AND COALESCE(proxy_reachable, true)
      AND secret_policy_v >= ${minSecretPolicyV}
    ORDER BY id`;
}

dbTest('only a ready+capable+fresh+unsaturated+reachable in-region host is placeable', async () => {
  await withTable(async (db, _pg, _T, id) => {
    const base = { state: 'ready', region: 'nl-ams', family: '', cpu_total: 240, cpu_allocated: 0,
      ram_total_mb: 386303, ram_allocated_mb: 0, disk_total_gb: 5935, disk_allocated_gb: 0,
      gpu_total: 0, gpu_allocated: 0, hb: 'now()', reach: true, meta: '{"cpu_used_pct":5}' } as const;
    // one fully-placeable baseline + one host per exclusion reason (each fails
    // for EXACTLY one gate, so the expected survivor is unambiguous).
    const rows = [
      { ...base, id: 'ok' },
      { ...base, id: 'ram_full', ram_allocated_mb: 386303 - 4096 },     // free 4 GB < 6 GB req  → RAM ceiling
      // 20 GB RAW free, but allocatable is 386303*0.8 = 309042 and allocated is
      // 366303 → over the reserve line, so no NEW placement lands here.
      { ...base, id: 'ram_reserve', ram_allocated_mb: 386303 - 20000 },
      { ...base, id: 'disk_full', disk_allocated_gb: 5935 - 5 },        // free 5 GB < 10 GB req → strict disk
      { ...base, id: 'cpu_over', cpu_allocated: 239 },                  // 240*1 - 239 = 1 < 2   → CPU (ratio=1)
      { ...base, id: 'cpu_sat', meta: '{"cpu_used_pct":90}' },          // 90 >= 85              → saturation
      { ...base, id: 'cpu_missing', meta: '{}' },                       // NULL→100 >= 85        → fail-CLOSED
      { ...base, id: 'unreachable', reach: false },                     //                       → reachability
      { ...base, id: 'draining', state: 'draining' },                   //                       → not ready
      { ...base, id: 'stale', hb: "now() - interval '60 seconds'" },    // 60s > 30s             → stale heartbeat
      { ...base, id: 'wrong_region', region: 'fr-par' },               // not in [nl-ams]       → region
    ];
    for (const r of rows) {
      await db.execute(sql`INSERT INTO ${id} (${sql.raw(COLS)}) VALUES (
        ${r.id},${r.state},${r.region},${r.family},${r.cpu_total},${r.cpu_allocated},${r.ram_total_mb},${r.ram_allocated_mb},
        ${r.disk_total_gb},${r.disk_allocated_gb},${r.gpu_total},${r.gpu_allocated},${sql.raw(r.hb)},${r.reach},${r.meta}::jsonb)`);
    }
    const got = (await db.execute(placeable(id, ['nl-ams']))) as any[];
    expect(got.map((x) => x.id)).toEqual(['ok']);   // every other host excluded for exactly one gate
  });
});

dbTest('template-locality outranks an equally-idle host (deterministic boost beats the random lottery)', async () => {
  await withTable(async (db, _pg, _T, id) => {
    const TPL = 'org_x__kortix-default-abc';
    // two equally-idle, equally-free, both-placeable hosts; only `local` carries
    // the rootfs (templatePresence hasRootfs=true). The locality CASE (DESC) must
    // rank it first on EVERY draw despite the random() term in the weight.
    const common = "'ready','nl-ams','',240,0,386303,0,5935,0,0,0, now(), true";
    await db.execute(sql`INSERT INTO ${id} (${sql.raw(COLS)}) VALUES
      ('local', ${sql.raw(common)}, ${JSON.stringify({ cpu_used_pct: 5, templatePresence: { templates: [{ name: TPL, hasRootfs: true }] } })}::jsonb),
      ('remote',${sql.raw(common)}, ${JSON.stringify({ cpu_used_pct: 5, templatePresence: { templates: [] } })}::jsonb)`);

    // EXACT locality ORDER BY from scheduler.ts:162-177.
    const order = sql`
      SELECT id FROM ${id}
      ORDER BY
        (CASE WHEN EXISTS (
           SELECT 1 FROM jsonb_array_elements(COALESCE(metadata->'templatePresence'->'templates', '[]'::jsonb)) p
            WHERE p->>'name' = ${TPL} AND (p->>'hasRootfs')::boolean = true
        ) THEN 1 ELSE 0 END) DESC,
        ( power(GREATEST(100.0 - COALESCE((metadata->>'cpu_used_pct')::float, 100), 1)::float, 2)
          * ((GREATEST(ram_total_mb - ram_allocated_mb, 1)::float * 100.0) / GREATEST(ram_total_mb, 1)::float)
          * random() ) DESC
      LIMIT 1`;
    for (let i = 0; i < 25; i++) {
      const top = (await db.execute(order)) as any[];
      expect(top[0]?.id, 'host carrying the rootfs must always win the locality boost').toBe('local');
    }
  });
});

// ── OVER-PROVISION GUARD (thin-provision ENOSPC fix) ─────────────────────────
// Behavioral proof of the diskOverProvisionGate projection against real Postgres.
//
// This used to re-type the formula as a local `sql` literal. That copy is exactly
// how the guard's own tests drifted: when the gate moved from count(*) × a flat
// 40 GiB to SUM(GREATEST(template size, disk_gb)), the copy kept asserting the
// deleted arithmetic and kept passing, while the unit fence went red.
//
// So we now execute THE REAL FRAGMENT: render diskOverProvisionGate() and re-point
// its table names at throwaway tables. There is no second copy of the formula to
// drift, and every assertion below is a property the gate must hold no matter how
// it is written.
const WORST = 40 * 1024 * 1024 * 1024;   // WORST_CASE_ROOTFS_BYTES (mirror scheduler.ts)
const FRAC = 0.85;                        // DISK_OVERCOMMIT_SAFE_FRAC (mirror scheduler.ts)
const GIB = 1024 * 1024 * 1024;

// (1) SOURCE: the constants in scheduler.ts must match what this replica asserts,
// else the behavioral test silently drifts from production.
test('over-provision guard constants match the scheduler source', () => {
  expect(SRC.includes('WORST_CASE_ROOTFS_BYTES = 40 * 1024 * 1024 * 1024')).toBe(true);
  expect(SRC.includes('DISK_OVERCOMMIT_SAFE_FRAC = 0.85')).toBe(true);
});

dbTest('over-provision guard sums per-sandbox ceilings, charges the worst case for an unsized template, and fails open', async () => {
  const pg = intPg(2);
  const sfx = `${process.pid}_${Math.floor(performance.now())}`;
  const H = `_pt_ovp_hosts_${sfx}`, S = `_pt_ovp_sbx_${sfx}`, T = `_pt_ovp_tpl_${sfx}`;
  // THE REAL PREDICATE, re-pointed at throwaway tables. No hand-copied formula.
  const q = new PgDialect().sqlToQuery(diskOverProvisionGate());
  const pred = q.sql
    .replaceAll('"sandboxes"', `"${S}"`)
    .replaceAll('"templates"', `"${T}"`)
    .replaceAll('"hosts"', `"${H}"`);
  // If the fragment ever names a table we did not re-point (a rename, a schema
  // qualifier), this test would quietly run against the LIVE sandboxes/hosts rows
  // and assert nonsense. Fail loudly instead.
  for (const real of ['"sandboxes"', '"templates"', '"hosts"'])
    expect(pred, `re-point missed ${real} — the test would read the LIVE table`).not.toContain(real);
  // fsTotal 6.8 TB (the prod host .121 disk) → safe budget 0.85 × 6800 = 5780 GiB,
  // minus the 40 GiB reserved for the box being placed = 5740 GiB for live boxes.
  const fsTotal = Math.round(6800 * GIB);
  const withDisk = JSON.stringify({ diskUsage: { fsTotalBytes: fsTotal } });
  const boxes = (host: string, n: number, tpl: string, diskGb: number, state = 'running') =>
    `INSERT INTO "${S}" (id, host_id, template_id, disk_gb, state, deleted_at)
     SELECT '${host}-' || g, '${host}', '${tpl}', ${diskGb}, '${state}', NULL
       FROM generate_series(1, ${n}) g`;
  try {
    await pg.unsafe(`CREATE TABLE "${H}" (id text primary key, metadata jsonb, vol_l1_max_bytes bigint, vol_overlay_bytes bigint)`);
    await pg.unsafe(`CREATE TABLE "${T}" (id text primary key, total_size_bytes bigint)`);
    await pg.unsafe(`CREATE TABLE "${S}" (id text, host_id text, template_id text,
                     disk_gb int, state text, deleted_at timestamptz)`);
    // 'thin' = an 8 GiB template, 'fat' = FATTER than the 40 GiB worst case,
    // 'unsized' = a legacy row with no manifest.
    await pg.unsafe(`INSERT INTO "${T}" (id, total_size_bytes) VALUES
      ('thin', ${8 * GIB}), ('fat', ${60 * GIB}), ('unsized', NULL)`);
    await pg.unsafe(`INSERT INTO "${H}" (id, metadata) VALUES
      ('empty', '${withDisk}'), ('thin_fleet', '${withDisk}'), ('fat_fleet', '${withDisk}'),
      ('legacy', '${withDisk}'), ('big_disk', '${withDisk}'), ('stopped_only', '${withDisk}'),
      ('no_metric', '{}'), ('vol_cache', '${withDisk}'), ('vol_overlay', '${withDisk}')`);
    // The volume daemon's disk is committed too. vol_cache: the thin fleet's
    // 2000 GiB plus an L1 cache entitled to 3800 GiB = 5800 > 5740 -> REFUSE.
    // vol_overlay: the same fleet plus 3000 GiB of overlays S3 has not taken
    // yet and a 500 GiB cache = 5500 <= 5740 -> PASS.
    await pg.unsafe(`UPDATE "${H}" SET vol_l1_max_bytes = ${3800 * GIB} WHERE id = 'vol_cache'`);
    await pg.unsafe(`UPDATE "${H}" SET vol_l1_max_bytes = ${500 * GIB}, vol_overlay_bytes = ${3000 * GIB} WHERE id = 'vol_overlay'`);
    await pg.unsafe(boxes('vol_cache', 200, 'thin', 10));
    await pg.unsafe(boxes('vol_overlay', 200, 'thin', 10));

    // thin_fleet: 200 × GREATEST(8, 10) GiB = 2000 GiB  <= 5740 -> PASS.
    //   The OLD count(*) form charged 201 × 40 = 8040 GiB and REFUSED this host.
    //   This is the entire point of the change: real headroom, wrongly refused.
    await pg.unsafe(boxes('thin_fleet', 200, 'thin', 10));
    // fat_fleet: 100 × 60 GiB = 6000 GiB > 5740 -> REFUSE.
    //   The OLD form charged 101 × 40 = 4040 GiB and PASSED it — straight to the
    //   ENOSPC this guard exists to prevent. The new form must not regress that.
    await pg.unsafe(boxes('fat_fleet', 100, 'fat', 10));
    // legacy: 200 unsized templates -> 40 GiB each = 8000 GiB -> REFUSE.
    //   Load-bearing: GREATEST IGNORES NULLs, so dropping the COALESCE would
    //   charge only disk_gb (200 × 10 = 2000) and let this host through.
    await pg.unsafe(boxes('legacy', 200, 'unsized', 10));
    // big_disk: thin template but 200 GiB requested -> disk_gb arm wins,
    // 40 × 200 = 8000 GiB -> REFUSE. Template-size-only accounting would charge
    // 40 × 8 = 320 GiB and pass.
    await pg.unsafe(boxes('big_disk', 40, 'thin', 200));
    // stopped_only: 500 fat boxes that have released their rootfs -> project 0.
    await pg.unsafe(boxes('stopped_only', 500, 'fat', 10, 'stopped'));
    // no_metric: a genuinely over-committed fleet, but no fsTotalBytes -> FAIL-OPEN.
    await pg.unsafe(boxes('no_metric', 500, 'fat', 10));

    const got = await pg.unsafe(`SELECT id FROM "${H}" WHERE ${pred} ORDER BY id`, q.params as any[]);
    // 'empty' also proves SUM-over-zero-rows projects 0, not NULL: a NULL would
    // COALESCE the whole predicate to true and fail open on EVERY host.
    expect(got.map((x: any) => x.id).sort())
      .toEqual(['empty', 'no_metric', 'stopped_only', 'thin_fleet', 'vol_overlay']);
  } finally {
    for (const t of [S, T, H]) await pg.unsafe(`DROP TABLE IF EXISTS "${t}"`).catch(() => {});
    await pg.end();
  }
});

// The reserve is only as good as its config plumbing: no DB row must yield the
// code default, and the registry bounds must keep an operator from setting a
// value that would either disable the reserve silently or starve the fleet.
//
// The max was 1.0 while nothing measured real memory: the knob could only ever
// RESERVE. It is now 1.5, so it can OVERCOMMIT — derived from residency measured
// on prod 2026-08-13/14 (cold guests 16.7% resident, restored 100.1%, 40.2% of
// boots restore) against the 90 refuse; see the config.ts block. The bound and
// the measured gate are pinned together in hostHealthGate.test.ts.
test('overcommit.ram_alloc_ratio defaults to the replica literal and stays bounded', () => {
  expect(cfgNumber(K.RAM_ALLOC_RATIO)).toBe(RAM_RATIO);   // defs-map fallback, no DB row
  const def = effectiveConfig().find((d) => d.key === K.RAM_ALLOC_RATIO)!;
  expect(def.source).toBe('default');
  expect([def.min, def.max]).toEqual([0.5, 1.5]);         // 1.6 / 0 are rejected by isValid
});

// ── secrets datapath floor ───────────────────────────────────────────────────
//
// The source guard above only proves the clause is PRESENT. This proves it
// selects: a sandbox carrying a live org-secret binding must never be placed on
// a host that cannot substitute the credential.
//
// That host is not otherwise distinguishable. It is ready, fresh, idle,
// reachable, in-region and has capacity — every other gate admits it. It fails
// on one thing: its agent predates the secrets datapath (or was rolled back, or
// came up without anti-spoof enforcing), so it advertises secret_policy_v = 0.
// Placed there, it would apply the derived transform rule verbatim and put the
// literal `pt_secret_…` placeholder on the tenant's real outbound request.
dbTest('a host that cannot carry secrets is excluded ONLY when the sandbox needs one', async () => {
  await withTable(async (db, _pg, _T, id) => {
    const common = "'ready','nl-ams','',240,0,386303,0,5935,0,0,0, now(), true, '{\"cpu_used_pct\":5}'::jsonb";
    await db.execute(sql`INSERT INTO ${id} (${sql.raw(COLS)}, secret_policy_v) VALUES
      ('capable',   ${sql.raw(common)}, 1),
      ('incapable', ${sql.raw(common)}, 0)`);

    // No binding on the sandbox → floor 0 → BOTH hosts stay placeable. The gate
    // must not quietly shrink the pool for the sandboxes that carry no secret,
    // which is nearly all of them.
    const none = (await db.execute(placeable(id, ['nl-ams'], 0))) as any[];
    expect(none.map((x) => x.id)).toEqual(['capable', 'incapable']);

    // A live binding → floor 1 → only the capable host survives.
    const needs = (await db.execute(placeable(id, ['nl-ams'], 1))) as any[];
    expect(needs.map((x) => x.id)).toEqual(['capable']);
  });
});

dbTest('a credential-bearing sandbox is placed NOWHERE rather than on an incapable host', async () => {
  await withTable(async (db, _pg, _T, id) => {
    // The whole fleet is un-upgraded. Refusing to place is the required outcome:
    // booting it somewhere it cannot be armed is how the placeholder reaches the
    // wire. "No capacity" is the correct, safe answer here.
    const common = "'ready','nl-ams','',240,0,386303,0,5935,0,0,0, now(), true, '{\"cpu_used_pct\":5}'::jsonb";
    await db.execute(sql`INSERT INTO ${id} (${sql.raw(COLS)}, secret_policy_v) VALUES
      ('old_a', ${sql.raw(common)}, 0),
      ('old_b', ${sql.raw(common)}, 0)`);

    expect(((await db.execute(placeable(id, ['nl-ams'], 1))) as any[]).length).toBe(0);
    // …and the same fleet still takes every ordinary sandbox.
    expect(((await db.execute(placeable(id, ['nl-ams'], 0))) as any[]).length).toBe(2);
  });
});

// The floor is enforced on the ALLOCATING statement too, not just the candidate
// SELECT. A gate on the read alone loses the race it exists to prevent: two
// concurrent placements can both read a capable host, and the UPDATE is what
// actually commits a sandbox to it. scheduler.ts must carry the clause in every
// place it names a host — the candidate CTE, the allocate UPDATE, scheduleOnHost
// and reserveCapacity — so a rolled-back host cannot be claimed by any route.
test('the secrets floor is on every host-selecting statement, not just the candidate read', () => {
  const occurrences = SRC.match(/\$\{hosts\.secretPolicyV\}\s*>=\s*\$\{minSecretPolicyV\}/g) ?? [];
  expect(occurrences.length).toBeGreaterThanOrEqual(4);
});
