// The sandbox list and three background sweeps read the partial indexes of
// migrations/2026-12-07-sandboxes-list-and-sweep-indexes.sql, never every live
// sandbox's heap row and TOASTed metadata.
//
//   sandboxes_org_list_visible_idx  GET /v1/sandboxes: the page's id walk and
//                                   its total, as index-only scans
//   sandboxes_live_api_runner_idx   the runner guard's API runner pass
//                                   (apiGuardPass), the suspended-org stop
//                                   (stopSuspendedOrgs), regionRunnerCounts
//   sandboxes_live_budget_idx       the spend-cap reap (reapSandboxBudgets)
//
// PROD 2026-12-07 13:50-14:00 UTC: 1.1 GB of disk reads a minute, 55% of it
// sandboxes heap and TOAST. One org with 18,330 live sandboxes paged its list
// at 14-49 s a page, then 503s at 60-77 s; the guard's two passes took 27-29 s
// and the budget reap 25 s, each every 30 s.
//
// Real Postgres, the statements as the code sends them, the migration file
// itself. A partial index serves a query only when the planner can prove the
// query implies its predicate, so the plans are what is under test, and the
// rows each sweep picks must be exactly what they were.

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { NoopLogger } from 'drizzle-orm/logger';
import type { Logger } from 'drizzle-orm/logger';
import { PgDialect } from 'drizzle-orm/pg-core';
import type postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AuthCtx } from './auth';
import { sandboxesRoute } from './api/sandboxes';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg, makeTemplate } from './test/factories';
import { liveApiRunnerRows } from './runners/apiAbuse';
import { liveApiRunnersOfOrgs, stopSuspendedOrgs } from './runners/abuseResponse';
import { API_RUNNER_KEY, API_RUNNER_VALUE, regionRunnerCounts, setApiRunnerDeleter } from './runners/apiRunners';
import { budgetCandidatesSql } from './sandboxBudget';

const MIGRATION = readFileSync(join(import.meta.dir, '../migrations/2026-12-07-sandboxes-list-and-sweep-indexes.sql'), 'utf8');
const src = (f: string) => readFileSync(join(import.meta.dir, f), 'utf8');
const LIVE_API_RUNNER = (a: string) => `${a}.deleted_at IS NULL AND ${a}.state NOT IN ('deleted', 'failed-start') AND (${a}.metadata->>'runner') = 'api'`;

test('every indexed statement states its index predicate verbatim, with literals', () => {
  expect(MIGRATION).toContain(`WHERE deleted_at IS NULL AND (metadata->>'pool') IS DISTINCT FROM 'true';`);
  expect(MIGRATION).toContain(`WHERE deleted_at IS NULL AND state NOT IN ('deleted', 'failed-start') AND (metadata->>'runner') = 'api';`);
  expect(MIGRATION).toContain(`WHERE deleted_at IS NULL AND max_cost_micros IS NOT NULL;`);
  // The literal is the tag an API runner's create writes (apiRunners.ts API_RUNNER_METADATA).
  expect([API_RUNNER_KEY, API_RUNNER_VALUE]).toEqual(['runner', 'api']);
  expect(src('runners/apiAbuse.ts')).toContain(LIVE_API_RUNNER('s'));
  expect(src('runners/abuseResponse.ts')).toContain(LIVE_API_RUNNER('x'));
  expect(src('runners/apiRunners.ts')).toContain(LIVE_API_RUNNER('s'));
  // A parameter (metadata->>$1 = $2) can never match a partial index; nor can to_jsonb(s), which detoasts every column.
  for (const f of ['runners/apiAbuse.ts', 'runners/abuseResponse.ts']) {
    expect(src(f)).not.toContain('metadata->>${API_RUNNER_KEY}');
    expect(src(f)).not.toContain('to_jsonb(s)');
  }
  expect(src('api/sandboxes.ts')).toContain("sqlExpr`(metadata->>'pool') IS DISTINCT FROM 'true'`");
  expect(src('api/sandboxes.ts')).toContain('sqlExpr`deleted_at IS NULL`');
  expect(src('sandboxListOpening.ts')).toContain("sql`(metadata->>'pool') IS DISTINCT FROM 'true'`");
  expect(src('sandboxBudget.ts')).toContain('WHERE c.deleted_at IS NULL AND c.max_cost_micros IS NOT NULL');
});

let pg: ReturnType<typeof postgres> | null = null;
let big = '', other = '', susp = '', expired = '', tpl = '';
const P = `sbx_swx_${process.pid}_${Date.now().toString(36)}_`;
const bigLive: string[] = [];          // newest first, pool rows excluded
const bigRunning: string[] = [];
const runnersLive: Record<string, string[]> = {};
const capped: string[] = [];           // what the reap must look at, by id
const app = new Hono<{ Variables: { auth: AuthCtx } }>();
app.use('*', async (c, next) => { c.set('auth', { orgId: big, apiKeyId: null, role: 'org', scopes: [] }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);

/** The plan's nodes; `noSeqscan` leaves the planner only an index (or none) for the few-row sweeps. */
async function plan(text: string, params: unknown[], noSeqscan = true) {
  return pg!.begin(async (tx: any) => {
    if (noSeqscan) await tx`SET LOCAL enable_seqscan = off`;
    const [row] = await tx.unsafe(`EXPLAIN (FORMAT JSON) ${text}`, params as any[]) as any[];
    const nodes: any[] = [];
    (function walk(n: any) { nodes.push(n); (n.Plans ?? []).forEach(walk); })(row['QUERY PLAN'][0].Plan);
    return nodes.map((n) => `${n['Node Type']}${n['Index Name'] ? ` ${n['Index Name']}` : ''}`);
  });
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  // CI applies the hand lane before the suite; a local DB may not have this
  // file yet. One statement at a time: CONCURRENTLY refuses a multi-statement string.
  for (const stmt of MIGRATION.replace(/^--.*$/gm, '').split(/;|\\gexec/).map((s) => s.trim()).filter(Boolean)) {
    if (/^SELECT format/.test(stmt)) continue;   // the INVALID-copy cleanup; nothing to drop here
    await pg.unsafe(stmt);
  }
  [big, other, susp, expired] = [await makeOrg(pg), await makeOrg(pg), await makeOrg(pg), await makeOrg(pg)];
  tpl = await makeTemplate(pg);
  // A TOASTed metadata blob on every row (~3 KB, incompressible), as on prod.
  const fat = (extra: string) => `jsonb_build_object('blob', (SELECT string_agg(md5(random()::text || g || i), '') FROM generate_series(1, 100) i)) || '${extra}'::jsonb`;
  // The big org: 1,200 live rows at known, distinct times (12 of them pool VMs), 40 deleted.
  // ~1.2 KB inline on each (prod's heap holds ~1.6 KB a row), so the heap is
  // as wide per row as prod's and the planner weighs the same choice.
  await pg.unsafe(`INSERT INTO sandboxes (id, org_id, template_id, state, cpu, ram_mb, disk_gb, created_at, error_message, metadata)
    SELECT $1 || 'b' || lpad(g::text, 5, '0'), $2, $3, CASE WHEN g % 4 = 0 THEN 'running' ELSE 'stopped' END, 1, 512, 2,
           now() - (g || ' minutes')::interval, (SELECT string_agg(md5(g || '-' || i), '') FROM generate_series(1, 38) i),
           ${fat('{}')} || CASE WHEN g % 100 = 7 THEN '{"pool":"true"}'::jsonb ELSE '{}'::jsonb END
      FROM generate_series(1, 1200) g`, [P, big, tpl]);
  await pg.unsafe(`INSERT INTO sandboxes (id, org_id, template_id, state, cpu, ram_mb, disk_gb, created_at, deleted_at, metadata)
    SELECT $1 || 'bd' || g, $2, $3, 'deleted', 1, 512, 2, now() - (g || ' minutes')::interval, now(), ${fat('{}')}
      FROM generate_series(1, 40) g`, [P, big, tpl]);
  // Two rows at the SAME instant: the id breaks the tie, newest-first by id DESC.
  await pg`UPDATE sandboxes SET created_at = (SELECT created_at FROM sandboxes WHERE id = ${P + 'b00010'}) WHERE id = ${P + 'b00011'}`;
  for (const r of await pg`SELECT id, state FROM sandboxes WHERE org_id = ${big} AND deleted_at IS NULL
                            AND (metadata->>'pool') IS DISTINCT FROM 'true' ORDER BY created_at DESC, id DESC`) {
    bigLive.push(r.id);
    if (r.state === 'running') bigRunning.push(r.id);
  }
  // API runners (metadata runner=api) in three orgs: live running, live stopped,
  // failed-start, deleted, one with a runner_vms row (a GitHub runner), plus a
  // sandbox tagged with another runner value.
  for (const org of [other, susp, expired]) {
    runnersLive[org] = [];
    for (const [k, state, del] of [['r1', 'running', false], ['r2', 'stopped', false], ['f', 'failed-start', false], ['d', 'deleted', true], ['gh', 'running', false], ['x', 'running', false]] as const) {
      const id = `${P}${org.slice(-6)}_${k}`;
      await pg.unsafe(`INSERT INTO sandboxes (id, org_id, template_id, state, cpu, ram_mb, disk_gb, created_at, deleted_at, expires_at, metadata)
        SELECT $1, $2, $3, $4, 2, 4096, 10, now() - interval '5 minutes', CASE WHEN $5 THEN now() END,
               CASE WHEN $1 LIKE '%_r1' THEN now() + interval '1 hour' END,
               ${fat('{}')} || jsonb_build_object('runner', $6::text, 'res', jsonb_build_object('cpuPct', '3', 'at', now()::text))
          FROM generate_series(1, 1) g`, [id, org, tpl, state, del, k === 'x' ? 'github' : 'api']);
      if (k === 'gh') await pg`INSERT INTO runner_vms (sandbox_id, org_id, repo, label, runner_name, state) VALUES (${id}, ${org}, 'o/r', 'l', ${id}, 'busy')`;
      if (k === 'r1' || k === 'r2') runnersLive[org]!.push(id);
    }
  }
  // Spend caps: running (picked), stopped parent of a live child (picked),
  // stopped with only a deleted child, stopped alone, deleted (none picked).
  const cap = async (k: string, state: string, del = false, parent: string | null = null, maxCost: number | null = 1_000_000) => {
    await pg!`INSERT INTO sandboxes (id, org_id, template_id, parent_id, state, cpu, ram_mb, disk_gb, created_at, deleted_at, max_cost_micros)
              VALUES (${P + k}, ${other}, ${tpl}, ${parent}, ${state}, 1, 512, 2, now(), ${del ? new Date() : null}, ${maxCost})`;
    return P + k;
  };
  capped.push(await cap('cap_run', 'running'));
  capped.push(await cap('cap_parent', 'stopped'));
  await cap('cap_kid', 'running', false, P + 'cap_parent', null);
  await cap('cap_deadkid_parent', 'stopped');
  await cap('cap_deadkid', 'deleted', true, P + 'cap_deadkid_parent', null);
  await cap('cap_alone', 'stopped');
  await cap('cap_deleted', 'running', true);
  await cap('uncapped_run', 'running', false, null, null);
  capped.sort();
  await pg.unsafe('VACUUM (ANALYZE) sandboxes');
}, 120_000);

afterAll(async () => {
  setApiRunnerDeleter(null);
  if (!pg) return;
  const orgs = [big, other, susp, expired];
  await pg`DELETE FROM org_suspensions WHERE org_id IN ${pg(orgs)}`;
  await pg`DELETE FROM runner_vms WHERE org_id IN ${pg(orgs)}`;
  await pg`UPDATE sandboxes SET parent_id = NULL WHERE org_id IN ${pg(orgs)}`;
  await pg`DELETE FROM sandboxes WHERE org_id IN ${pg(orgs)}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  for (const o of orgs) await cleanupOrg(pg, o);
  await pg.end();
}, 60_000);

const page = async (q: string) => {
  const res = await app.request(`/v1/sandboxes?${q}`);
  expect(res.status, await res.clone().text()).toBe(200);
  return await res.json() as { rows: Array<{ id: string; state: string }>; total: number; has_more: boolean };
};

dbTest('the list pages every live non-pool row once, newest first, with the same total on every page', async () => {
  const seen: string[] = [];
  for (let off = 0; off < 1300; off += 100) {
    const p = await page(`limit=100&offset=${off}&paginated=true`);
    expect(p.total).toBe(bigLive.length);
    expect(p.has_more).toBe(off + p.rows.length < bigLive.length);
    seen.push(...p.rows.map((r) => r.id));
  }
  expect(bigLive.length).toBe(1188);   // 1,200 live - 12 pool VMs
  expect(seen).toEqual(bigLive);
  const running = await page('limit=200&offset=0&paginated=true&state=running');
  expect(running.total).toBe(bigRunning.length);
  expect(running.rows.map((r) => r.id)).toEqual(bigRunning.slice(0, 200));
}, 60_000);

dbTest('the list\'s id walk and its total are index-only scans of sandboxes_org_list_visible_idx', async () => {
  const proto: Logger = NoopLogger.prototype;
  const orig = proto.logQuery;
  const queries: Array<{ text: string; params: unknown[] }> = [];
  proto.logQuery = function (query: string, params: unknown[]) { queries.push({ text: query, params }); return orig.call(this, query, params); };
  try { await page('limit=100&offset=800&paginated=true'); } finally { proto.logQuery = orig; }
  const q = queries.find((x) => /in \(\s*SELECT id FROM sandboxes WHERE/i.test(x.text));
  expect(q, queries.map((x) => x.text).join('\n---\n')).toBeTruthy();
  const nodes = await plan(q!.text, q!.params, false);
  // Both reads of sandboxes by the list's WHERE: the OFFSET walk and the listTotal count.
  expect(nodes.filter((n) => n === 'Index Only Scan sandboxes_org_list_visible_idx').length, nodes.join(' | ')).toBe(2);
  expect(nodes.some((n) => /sandboxes_org_created_idx|sandboxes_org_live_count_idx|Bitmap Heap Scan/.test(n)), nodes.join(' | ')).toBe(false);
});

dbTest('the guard\'s API runner pass picks exactly the live API runners with no runner_vms row, by sandboxes_live_api_runner_idx', async () => {
  const rows = await liveApiRunnerRows(pg as any);
  const ids = rows.map((r) => r.id).filter((id) => id.startsWith(P)).sort();
  expect(ids).toEqual(Object.values(runnersLive).flat().sort());
  // expires_at is the column itself now: a Date or null, read without detoasting the row.
  const r1 = rows.find((r) => r.id.endsWith('_r1'))!;
  expect(new Date(r1.expires_at!).getTime()).toBeGreaterThan(Date.now());
  expect(rows.find((r) => r.id.endsWith('_r2'))!.expires_at).toBeNull();
  expect(r1.cpu_pct).toBe('3');
  const text = (await (liveApiRunnerRows(pg as any) as any).describe()).string as string;
  const nodes = await plan(text, []);
  expect(nodes, nodes.join(' | ')).toContain('Index Scan sandboxes_live_api_runner_idx');
});

dbTest('regionRunnerCounts counts the org\'s live API runners from the index alone', async () => {
  // r1, r2 and the GitHub-tagged gh row: the count never excluded runner_vms rows, and still does not.
  expect((await regionRunnerCounts(other)).api).toBe(3);
  expect((await regionRunnerCounts(big)).api).toBe(0);
  const nodes = await plan(`SELECT (SELECT count(*) FROM sandboxes s
             WHERE s.org_id = $1
               AND s.deleted_at IS NULL AND s.state NOT IN ('deleted', 'failed-start') AND (s.metadata->>'runner') = 'api')::int AS api`, [other]);
  expect(nodes.some((n) => n.endsWith('sandboxes_live_api_runner_idx')), nodes.join(' | ')).toBe(true);
});

dbTest('stopSuspendedOrgs reads nothing more with no active suspension, and stops exactly an active one\'s runners', async () => {
  const deletes: Array<[string, string, string]> = [];
  setApiRunnerDeleter(async (orgId, sandboxId, why) => { deletes.push([orgId, sandboxId, why]); return true; });
  // Only an expired suspension: nothing is stopped.
  await pg!`INSERT INTO org_suspensions (org_id, reason, suspended_by, expires_at) VALUES (${expired}, 'old', 'test', now() - interval '1 minute')`;
  expect(await stopSuspendedOrgs()).toEqual([]);
  expect(deletes).toEqual([]);
  // An active one: its live API runners are deleted and its GitHub runner VM stopped; nobody else's.
  await pg!`INSERT INTO org_suspensions (org_id, reason, suspended_by, expires_at) VALUES (${susp}, 'mining', 'test', now() + interval '1 day')`;
  const out = await stopSuspendedOrgs();
  const gh = `${P}${susp.slice(-6)}_gh`;
  expect([...out].sort()).toEqual([gh, ...runnersLive[susp]!].sort());
  expect(deletes.map(([o, id]) => `${o}/${id}`).sort()).toEqual(runnersLive[susp]!.map((id) => `${susp}/${id}`).sort());
  expect(deletes.every(([, , why]) => why === 'org suspended: mining')).toBe(true);
  expect((await pg!`SELECT state FROM runner_vms WHERE sandbox_id = ${gh}`)[0]!.state).toBe('reaping');
  const otherGh = `${P}${other.slice(-6)}_gh`;
  expect((await pg!`SELECT state FROM runner_vms WHERE sandbox_id = ${otherGh}`)[0]!.state).toBe('busy');
  const text = (await (liveApiRunnersOfOrgs(pg as any, [susp]) as any).describe()).string as string;
  const nodes = await plan(text, [[susp]]);
  expect(nodes, nodes.join(' | ')).toContain('Index Scan sandboxes_live_api_runner_idx');
});

dbTest('the budget reap looks at exactly the live capped sandboxes that run or parent a live child, by sandboxes_live_budget_idx', async () => {
  const q = new PgDialect().sqlToQuery(budgetCandidatesSql(500));
  const rows = await pg!.unsafe(q.sql, q.params as any[]) as any[];
  expect(rows.map((r) => r.id).filter((id: string) => id.startsWith(P)).sort()).toEqual(capped);
  const nodes = await plan(q.sql, q.params);
  expect(nodes.some((n) => n.endsWith('sandboxes_live_budget_idx')), nodes.join(' | ')).toBe(true);
  expect(nodes.some((n) => /sandboxes_live_state_idx|sandboxes_pkey/.test(n)), nodes.join(' | ')).toBe(false);
});
