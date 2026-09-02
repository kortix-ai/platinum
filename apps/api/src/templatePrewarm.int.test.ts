// The first sandbox on a host must not pay to assemble the template.
//
// PROD 2026-08-05: first create of a template generation on a host cost p50
// 11.03s / p95 13.57s; every create after it on that host cost p50 1.57s. The
// cost is NOT S3 — 89% of slow materializes had s3_hit=0 bytes_fetched=0, i.e.
// the chunks were already local and the time went into reflink-assembling ~20480
// of them into a 20 GiB rootfs. Kortix spawns from ~86 template generations a
// week and the scheduler only prefers hosts that already hold the rootfs, so a
// fresh generation is a lottery whose winner pays ~11s of a real session. That
// is most of the gap against Daytona's ~6s.
//
// Everything here rides on ONE predicate: "does this host already have this
// template's rootfs assembled?" Get it wrong in the false direction and we
// re-warm forever in a loop; wrong the other way and we warm nothing and the
// tax stays. So the predicate is pinned against real Postgres, including the
// join key — presence entries are keyed by the on-disk DIRECTORY name, not the
// template id, which is the easiest thing to get wrong here.

import { expect, test, beforeAll, afterAll, describe } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import postgres from 'postgres';
import { dbTest, DB_READY } from './test/integration';

const PG_URL = process.env.DATABASE_URL
  ?? 'postgres://platinum_admin:devpass_change_me@127.0.0.1:5432/platinum';

let pg: ReturnType<typeof postgres> | null = null;
const HOST = 'host_prewarm_test';
const DIR = 'org_prewarmtest__tpl-alpha';
const ROOTFS = `/var/platinum/data/templates/${DIR}/rootfs.ext4`;

// Verbatim shape of the ENQUEUE-TIME recheck in templatePrewarm.ts.
//
// Different predicate from hostLacksRootfs above, and it is the one that broke.
// The scan below decides WHICH (host, template) pairs are missing; this one
// re-asks the same question inside the enqueue transaction, under the advisory
// lock, so the on-demand endpoint and the recurring pass cannot both insert.
//
// It is written with `@> jsonb_build_array(jsonb_build_object(...))` rather than
// the scan's `jsonb_array_elements` expansion, and that is what made it fragile:
// jsonb_build_object is VARIADIC "any", so it gives parse analysis no coercion
// target and an untyped parameter never resolves. Sent that way it does not
// return a wrong answer -- it refuses, with 42P18, on every single row.
const hostAlreadyHasRootfs = (p: any, dir: string) => p`
  SELECT (
    COALESCE(
      h.metadata->'templatePresence'->'templates',
      '[]'::jsonb
    ) @> jsonb_build_array(jsonb_build_object(
      'name', ${dir}::text,
      'hasRootfs', true
    ))
  ) AS skip
    FROM hosts h
   WHERE h.id = ${HOST}`;

// Verbatim shape of the presence check in templatePrewarm.ts.
const hostLacksRootfs = (p: any, dir: string) => p`
  SELECT h.id
    FROM hosts h
   WHERE h.id = ${HOST}
     AND h.state = 'ready'
     AND COALESCE(h.metadata->>'cordoned', '') <> 'true'
     AND extract(epoch from now() - h.last_heartbeat) < 60
     AND NOT EXISTS (
       SELECT 1
         FROM jsonb_array_elements(
                CASE WHEN jsonb_typeof(h.metadata->'templatePresence'->'templates') = 'array'
                     THEN h.metadata->'templatePresence'->'templates'
                     ELSE '[]'::jsonb END) e
        WHERE e.value->>'name' = ${dir}
          AND COALESCE((e.value->>'hasRootfs')::boolean, false)
     )`;

async function setHost(meta: Record<string, unknown>, opts: { state?: string; hbAgeSec?: number } = {}) {
  const md = pg!.json(meta as any);
  await pg!`
    INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
                       last_heartbeat, created_at, metadata)
    VALUES (${HOST}, 'test-dc', 'tz', '203.0.113.94', ${opts.state ?? 'ready'}, 8, 16384, 1000,
            now() - ${`${opts.hbAgeSec ?? 0} seconds`}::interval, now(), ${md})
    ON CONFLICT (id) DO UPDATE
      SET state = ${opts.state ?? 'ready'},
          last_heartbeat = now() - ${`${opts.hbAgeSec ?? 0} seconds`}::interval,
          metadata = ${md}`;
}

const presence = (entries: Array<{ name: string; hasRootfs: boolean }>) => ({
  templatePresence: { templates: entries.map((e) => ({ ...e, sizeBytes: 21474836480 })) },
});

beforeAll(async () => { if (DB_READY) pg = postgres(PG_URL, { max: 4, connect_timeout: 5 }); });
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg.end();
});

describe('does this host already have the rootfs?', () => {
  dbTest('THE CASE: host has never seen the template → warm it', async () => {
    await setHost(presence([]));
    expect((await hostLacksRootfs(pg!, DIR)).length).toBe(1);
  });

  dbTest('host already has it assembled → do NOT warm (or we loop forever)', async () => {
    await setHost(presence([{ name: DIR, hasRootfs: true }]));
    expect((await hostLacksRootfs(pg!, DIR)).length).toBe(0);
  });

  dbTest('knows the template but has no rootfs → still warm it', async () => {
    // hasRootfs:false is the real shape for a template the host has heard of
    // (chunks present) but never assembled. That is exactly the 11s case.
    await setHost(presence([{ name: DIR, hasRootfs: false }]));
    expect((await hostLacksRootfs(pg!, DIR)).length).toBe(1);
  });

  dbTest('a DIFFERENT template being present does not count', async () => {
    await setHost(presence([{ name: 'org_other__tpl-beta', hasRootfs: true }]));
    expect((await hostLacksRootfs(pg!, DIR)).length).toBe(1);
  });

  dbTest('the join key is the DIRECTORY, not the template id', async () => {
    // Presence entries are keyed by the on-disk dir (org_x__name). Matching on
    // the template id silently never matches, so we would warm the same rootfs
    // on every cycle forever while the host already had it.
    await setHost(presence([{ name: 'tpl_01KZB0NHBFR5VHDJE6VS8EDRKE', hasRootfs: true }]));
    expect((await hostLacksRootfs(pg!, DIR)).length).toBe(1);
    await setHost(presence([{ name: DIR, hasRootfs: true }]));
    expect((await hostLacksRootfs(pg!, DIR)).length).toBe(0);
  });

  dbTest('the directory is extracted correctly from rootfs_path', async () => {
    const [r] = await pg!`SELECT (regexp_match(${ROOTFS}, '/templates/([^/]+)/'))[1] AS dir`;
    expect(r.dir).toBe(DIR);
  });

  dbTest('a malformed rootfs_path yields NULL and is skipped, not warmed blindly', async () => {
    const [r] = await pg!`SELECT (regexp_match('/no/templates/here', '/templates/([^/]+)/'))[1] AS dir`;
    expect(r.dir).toBeNull();
  });

  dbTest('THE 2026-08-21 REGRESSION: the recheck must PARSE, not just be correct', async () => {
    // This assertion is about the statement being accepted at all. An untyped
    // ${dir} here raises 42P18 "could not determine data type of parameter $1"
    // before a single row is read, and prewarmTemplates() catches that per row
    // and console.warn()s it -- so the pass reports nothing, warms nothing, and
    // looks idle rather than broken. It ran that way in prod for 12 days.
    //
    // Executing it at all is the point; the skip value is checked below.
    await setHost(presence([]));
    const rows = await hostAlreadyHasRootfs(pg!, DIR);
    expect(rows.length).toBe(1);
  });

  dbTest('the recheck agrees with the scan: absent → warm, present → skip', async () => {
    // Same question as hostLacksRootfs, asked the other way round. If these two
    // ever disagree the pass enqueues work the recheck then refuses, forever.
    await setHost(presence([]));
    expect((await hostAlreadyHasRootfs(pg!, DIR))[0].skip).toBe(false);
    expect((await hostLacksRootfs(pg!, DIR)).length).toBe(1);

    await setHost(presence([{ name: DIR, hasRootfs: true }]));
    expect((await hostAlreadyHasRootfs(pg!, DIR))[0].skip).toBe(true);
    expect((await hostLacksRootfs(pg!, DIR)).length).toBe(0);

    // Known but unassembled is the 11s case: not a skip.
    await setHost(presence([{ name: DIR, hasRootfs: false }]));
    expect((await hostAlreadyHasRootfs(pg!, DIR))[0].skip).toBe(false);

    // A different template present must not satisfy this one.
    await setHost(presence([{ name: 'org_other__tpl-beta', hasRootfs: true }]));
    expect((await hostAlreadyHasRootfs(pg!, DIR))[0].skip).toBe(false);
  });

  dbTest('missing/!array templatePresence is treated as "has nothing"', async () => {
    // A host that has never reported presence must still be warmable, and the
    // CASE guard must not throw on a non-array value.
    await setHost({});
    expect((await hostLacksRootfs(pg!, DIR)).length).toBe(1);
    await setHost({ templatePresence: { templates: {} } as any });
    expect((await hostLacksRootfs(pg!, DIR)).length).toBe(1);
  });
});

// A template whose rootfs_path disagrees with the reaper's keep-set must NEVER
// be prewarmed — warming it starts an infinite fight.
//
// PROD 2026-08-06: this pass warmed two templates ~465 times each per host over
// three hours (1078 real materializations of disk + S3 I/O) because the host
// deleted each one ~15s after it was created:
//
//   19:36:24  prewarm materialize=5363ms (tpl_01KWH25GMN...)
//   19:36:39  heartbeat: reaped 1 orphaned template dir(s)
//
// We materialize into templates.rootfs_path. The reaper's keep-set derives
// lower(org_id)||'__'||name. For a template whose ORG CHANGED after the build,
// rootfs_path still carries the OLD org prefix, so every directory we created
// was — by the reaper's own rule — an orphan.
describe('never warm what the reaper will delete', () => {
  const derivedDir = (rootfsPath: string) => (rootfsPath.match(/\/templates\/([^/]+)\//) ?? [])[1];
  const keepDir = (orgId: string | null, name: string) =>
    orgId === null ? name : `${orgId.toLowerCase()}__${name}`;
  const agrees = (rootfsPath: string, orgId: string | null, name: string) =>
    derivedDir(rootfsPath) === keepDir(orgId, name);

  dbTest('THE LOOP: a template whose org changed after build is skipped', async () => {
    // The exact prod values.
    const path = '/var/platinum/data/templates/org_01kvjsrfeqqqk4g1xgxt9sxkpt__kortix-default-2d43c6bc5aed/rootfs.ext4';
    expect(agrees(path, 'org_01KVE121TXMT2H3JW4RAETZ3FV', 'kortix-default-2d43c6bc5aed')).toBe(false);
  });

  dbTest('a normal template still qualifies', async () => {
    const path = '/var/platinum/data/templates/org_01kvjsrfeqqqk4g1xgxt9sxkpt__kortix-default-0e6b991361dc/rootfs.ext4';
    expect(agrees(path, 'org_01KVJSRFEQQQK4G1XGXT9SXKPT', 'kortix-default-0e6b991361dc')).toBe(true);
  });

  dbTest('an org-less (global) template qualifies on bare name', async () => {
    expect(agrees('/var/platinum/data/templates/base-debian/rootfs.ext4', null, 'base-debian')).toBe(true);
  });

  dbTest('the org comparison is case-insensitive, as the keep-set is', async () => {
    // hosts.ts lowercases org_id; rootfs_path is already lowercase on disk.
    const path = '/var/platinum/data/templates/org_01kvjsrfeqqqk4g1xgxt9sxkpt__x/rootfs.ext4';
    expect(agrees(path, 'ORG_01KVJSRFEQQQK4G1XGXT9SXKPT', 'x')).toBe(true);
  });

  dbTest('a malformed rootfs_path never qualifies', async () => {
    expect(agrees('/no/templates/here', 'org_a', 'x')).toBe(false);
  });
});

describe('which hosts are eligible at all', () => {
  dbTest('a CORDONED host is never prewarmed', async () => {
    // It is taking no work, so warming it spends disk I/O for nothing — and a
    // cordon often means the host is already unwell.
    await setHost({ ...presence([]), cordoned: 'true', cordonReason: 'edge_down' });
    expect((await hostLacksRootfs(pg!, DIR)).length).toBe(0);
  });

  dbTest('a host with a stale heartbeat is skipped', async () => {
    await setHost(presence([]), { hbAgeSec: 120 });
    expect((await hostLacksRootfs(pg!, DIR)).length).toBe(0);
  });

  dbTest('a non-ready host is skipped', async () => {
    for (const state of ['lost', 'draining', 'quarantined', 'installing', 'verifying']) {
      await setHost(presence([]), { state });
      expect((await hostLacksRootfs(pg!, DIR)).length).toBe(0);
    }
  });
});

// ── 2026-08-18: this pass was 85% of the entire database's runtime ───────────
//
// The primary sat at 97% CPU. One query owned it: 6045 calls/24h, p50 1191 ms,
// 84.94% of total runtime — the prewarm scan. EXPLAIN (ANALYZE) named it:
//
//   SubPlan 1
//     -> Function Scan on jsonb_array_elements e
//        (actual time=0.800..0.800 rows=0.17 LOOPS=1512)
//        Rows Removed by Filter: 298
//        Buffers: shared hit=14112
//
// 1512 loops x 0.8 ms = ~1210 ms of a 1278 ms execution. Postgres inlines a
// plain CTE, so the presence anti-join ran once per (host x candidate template)
// pair — 3 x 504 — and each run re-detoasted and re-parsed that host's whole
// `metadata` jsonb (41-52 kB on prod) to look up ONE directory name among ~298.
//
// Expanding the presence array once per host instead made it 1277.774 ms ->
// 17.732 ms, a 72x reduction, returning the same rows. Equivalence was proven on
// live data first: the two presence formulations produce identical (host_id,
// dir) sets over every template dir on prod — 256 each, 0 in either EXCEPT
// direction.
//
// The 16 behavioural tests above are the semantic guarantee and all pass
// unchanged. These pin the SHAPE, because the bug is a planner behaviour that a
// behavioural test cannot see: drop MATERIALIZED and every assertion above still
// passes while the 1512 loops come straight back.

test('only the recurring selector expands path presence, once per host', () => {
  const src = readFileSync(join(import.meta.dir, 'templatePrewarm.ts'), 'utf8')
    .split('\n').filter((l) => !l.trim().startsWith('--') && !l.trim().startsWith('//')).join('\n');

  const exactStart = src.indexOf('export async function requestTemplateMaterialization');
  const recurringStart = src.indexOf('export async function prewarmTemplates');
  const exact = src.slice(exactStart, recurringStart);
  const recurring = src.slice(recurringStart);

  expect((exact.match(/jsonb_array_elements/g) ?? []).length).toBe(0);
  expect(exact).not.toContain('templatePresence');
  expect(exact).toContain('recentTemplateMaterialization(templateId');
  expect((recurring.match(/jsonb_array_elements/g) ?? []).length).toBe(1);
  const presenceIdx = recurring.indexOf('presence AS MATERIALIZED');
  const expandIdx = recurring.indexOf('jsonb_array_elements');
  expect(presenceIdx, 'the presence CTE is gone — the anti-join is correlated again').toBeGreaterThan(-1);
  expect(expandIdx, 'the array expansion escaped the presence CTE').toBeGreaterThan(presenceIdx);
});

test('MATERIALIZED is present on all three CTEs — it is the fix, not decoration', () => {
  // Without it the planner re-inlines `presence` into the anti-join and the
  // quadratic loop count returns. This is the single line that separates
  // 17 ms from 1278 ms.
  const src = readFileSync(join(import.meta.dir, 'templatePrewarm.ts'), 'utf8');
  for (const cte of ['ready_hosts AS MATERIALIZED', 'presence AS MATERIALIZED', 'hot AS MATERIALIZED']) {
    expect(src, `${cte} lost its MATERIALIZED — the planner will inline it and the 1512-loop plan returns`)
      .toContain(cte);
  }
});

test('the main WHERE anti-joins against the presence SET, not against the jsonb', () => {
  // The exact regression to catch: someone "simplifies" the join back into a
  // correlated subquery over h.metadata.
  const src = readFileSync(join(import.meta.dir, 'templatePrewarm.ts'), 'utf8')
    .split('\n').filter((l) => !l.trim().startsWith('--') && !l.trim().startsWith('//')).join('\n');
  expect(src, 'the anti-join no longer uses the precomputed presence set')
    .toMatch(/NOT EXISTS\s*\(\s*SELECT 1 FROM presence p WHERE p\.host_id = rh\.id AND p\.dir = hot\.dir\s*\)/);
  expect(src, "the main query reaches into a host's metadata jsonb again — that is the quadratic path")
    .not.toMatch(/CROSS JOIN hot[\s\S]{0,900}metadata->'templatePresence'/);
});

test('the enqueue-time recheck still casts its bind parameter', () => {
  // Runs without a database on purpose: the failure this guards is a PARSE
  // error, so it reproduces anywhere the statement is sent, and the cheapest
  // place to catch its removal is the source. jsonb_build_object is
  // VARIADIC "any" and offers no coercion target, so dropping the ::text puts
  // prewarming back to 42P18 on every row -- silently, because the per-row
  // catch downgrades it to a console.warn.
  const src = readFileSync(join(import.meta.dir, 'templatePrewarm.ts'), 'utf8');
  expect(src, "jsonb_build_object's 'name' parameter lost its ::text cast — prewarm will 42P18 on every row")
    .toMatch(/jsonb_build_object\(\s*(?:--[^\n]*\n\s*)*'name',\s*\$\{r\.dir\}::text/);
});
