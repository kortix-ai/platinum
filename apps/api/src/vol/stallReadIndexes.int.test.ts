// The indexes two background reads stand on (migrations/2026-11-03-sandboxes-deleted-id-index.sql,
// 2026-11-03-audit-events-action-created-index.sql), and the per-host live counts
// (2026-11-03-sandboxes-live-host-state-index.sql). On prod each read ran past 5 s on cold pages
// on a request-pool connection, and every statement queued behind it waited (2026-11-03).
//
// The plans are asked with sequential scans off: the test tables are tiny, and the question is
// whether an index answers the statement's own predicate, not which plan wins on ten rows.
import { expect } from 'bun:test';
import { dbTest, intPg } from '../test/integration';

const pg = intPg();

async function planOf(statement: string): Promise<string> {
  const rows = await pg.begin(async (tx: any) => {
    await tx.unsafe('SET LOCAL enable_seqscan = off');
    return tx.unsafe(`EXPLAIN (FORMAT JSON) ${statement}`);
  }) as Array<{ 'QUERY PLAN': unknown }>;
  return JSON.stringify(rows[0]['QUERY PLAN']);
}

dbTest('the minute reaper finds deleted sandboxes in sandboxes_deleted_id_idx, not their heap rows', async () => {
  // vol/gc.ts reapDeletedSandboxMounts, verbatim.
  const plan = await planOf(`
    UPDATE volume_mounts m SET state = 'unmounted', unmounted_at = now(), updated_at = now()
      FROM sandboxes s
     WHERE s.id = m.sandbox_id AND s.deleted_at IS NOT NULL AND s.deleted_at < now() - interval '10 minutes'
       AND m.unmounted_at IS NULL AND m.state <> 'unflushed'
       AND NOT EXISTS (SELECT 1 FROM host_commands c WHERE c.sandbox_id = s.id AND c.op = 'sandbox.delete'
                         AND c.status IN ('pending', 'in_progress') AND c.created_at > now() - interval '1 hour')`);
  expect(plan).toContain('sandboxes_deleted_id_idx');
});

dbTest('a read of one audit action over the last hour reads that action only (audit_events_action_created_idx)', async () => {
  // capacitySampler.ts loadCapacityPlans, verbatim; admin.ts capacity.json and billing.ts filter the same way.
  const plan = await planOf(`
    SELECT org_id, count(*)::int AS n FROM audit_events
     WHERE action = 'sandbox.create.pool_exceeded' AND created_at > now() - interval '1 hour' AND org_id IS NOT NULL
     GROUP BY org_id`);
  expect(plan).toContain('audit_events_action_created_idx');
  expect(plan).toMatch(/"Index Cond":"\(\(action = 'sandbox\.create\.pool_exceeded'::text\) AND/);
});

dbTest('the prewarm read of template commands reads those commands only (host_commands_template_ops_created_idx)', async () => {
  // templatePrewarm.ts recent_cmds, verbatim (PUBLISH_WINDOW '2 hours').
  const plan = await planOf(`
    SELECT c.host_id, c.op, c.status, c.created_at, c.payload->>'templateId' AS template_id
      FROM host_commands c
     WHERE c.created_at > NOW() - INTERVAL '2 hours'
       AND (c.op LIKE 'template.%' OR c.op = 'volume.gateway.mkrootfs')`);
  expect(plan).toContain('host_commands_template_ops_created_idx');
});

dbTest('the live rows per host are indexed with their state (sandboxes_live_host_state_idx)', async () => {
  // api/cluster.ts GET /hosts counts each host's live sandboxes, and the region roll
  // planner its running ones, in correlated subqueries. Prod 2026-11-03: 14.5-35 s
  // (a 503 at the statement timeout) reading ~11k heap rows per host on cold pages.
  // Which index prod's planner picks is a question of prod's statistics (a near-empty
  // test table makes every index cost the same); the evidence carries prod's plan.
  const [idx] = await pg`SELECT indexdef, i.indisvalid FROM pg_indexes x
                           JOIN pg_index i ON i.indexrelid = to_regclass(x.indexname)
                          WHERE x.tablename = 'sandboxes' AND x.indexname = 'sandboxes_live_host_state_idx'`;
  expect(idx?.indisvalid).toBe(true);
  expect(idx?.indexdef).toContain('USING btree (host_id, state) WHERE (deleted_at IS NULL)');
});

// boxRestart.ts advanceRestarts runs every reconciler tick. With no index on the
// restart phase it read the whole sandboxes heap and detoasted every row's
// metadata to find none (prod 2026-11-04: 106k buffers, 1.9-10 s, nearly every
// second). The statement is taken from the source, so the index and the query
// cannot drift apart: a rewritten predicate the partial index no longer
// implies fails here.
dbTest('the restart pass finds running restarts in sandboxes_restart_active_idx, not the heap', async () => {
  const src = await Bun.file(new URL('../boxRestart.ts', import.meta.url)).text();
  const body = src.slice(src.indexOf('export async function advanceRestarts'));
  const m = body.match(/db\.execute\(sql`([\s\S]*?)`\)/);
  expect(m, 'advanceRestarts no longer has its SELECT').not.toBeNull();
  // The region scope the reconciler adds is left TRUE: on these empty tables
  // sandboxes_region_idx costs the same as the partial index, while on prod the
  // region matches nearly every row and the empty partial index wins. What is
  // asked here is whether the statement's own predicate implies the index's.
  const statement = m![1].replace('${sandboxes}', 'sandboxes').replace('${scope}', 'TRUE');
  expect(statement).not.toContain('${');
  const plan = await planOf(statement);
  expect(plan).toContain('sandboxes_restart_active_idx');
  expect(plan).not.toContain('"Node Type":"Seq Scan"');
});

dbTest('the status page counts recent creates from host_commands_create_ops_created_idx, not every recent command', async () => {
  // status.ts computeComponents, the provisioning SLI, verbatim from the source.
  const src = await Bun.file(new URL('../status.ts', import.meta.url)).text();
  const ops = src.match(/const CREATE_OPS_SQL = sql`([^`]*)`/);
  expect(ops, 'status.ts no longer defines CREATE_OPS_SQL').not.toBeNull();
  const m = src.match(/const prov = \(\(await statusDb\(\)\.execute\(sql`([\s\S]*?)`\)/);
  expect(m, 'computeComponents no longer has its provisioning read').not.toBeNull();
  const statement = m![1].replace('${CREATE_OPS_SQL}', ops![1]);
  expect(statement).not.toContain('${');
  const plan = await planOf(statement);
  expect(plan).toContain('host_commands_create_ops_created_idx');
  expect(plan).not.toContain('host_cmd_created_idx');
});

dbTest('the stuck-transition pass finds each box\'s latest lifecycle command in one probe (host_commands_sbx_lifecycle_latest_idx)', async () => {
  // reconciler.ts selectStuckTransitionRows: latestCmdCte over LIFECYCLE_OPS_SQL,
  // both taken from the source so a change to either is what gets planned.
  const src = await Bun.file(new URL('../reconciler.ts', import.meta.url)).text();
  const ops = src.match(/const LIFECYCLE_OPS_SQL = sql`([^`]*)`/);
  expect(ops, 'reconciler.ts no longer defines LIFECYCLE_OPS_SQL').not.toBeNull();
  const fn = src.slice(src.indexOf('export function latestCmdCte'));
  const body = fn.match(/return sql`([\s\S]*?)`;/);
  expect(body, 'latestCmdCte no longer returns its statement').not.toBeNull();
  const statement = body![1]
    .replace('${pick}', 'hc.op, hc.status, hc.created_at, hc.finished_at')
    .replace('${sandboxes}', 'sandboxes').replace('${hostCommands}', 'host_commands')
    .replace('${ops}', ops![1]).replace('${states}', "('stopping','starting','resuming')");
  expect(statement).not.toContain('${');
  const plan = await planOf(statement);
  expect(plan).toContain('host_commands_sbx_lifecycle_latest_idx');
  // In the index's order: the newest lifecycle command is the first entry, no sort.
  expect(plan).not.toContain('"Node Type":"Sort"');
});

dbTest('a boot reads each folder drive\'s images by their full key, never every image of the volume (subimagesOfSandbox)', async () => {
  // vol/mounts.ts subimagesOfSandbox, verbatim. Prod 2026-11-04: written with
  // commit_id IN (head, mounted) as a join filter, the key was probed on
  // volume_id alone and a Kortix drive read 6,074 folder images (48.7 ms) in
  // every create and start of a box with folder drives.
  const src = await Bun.file(new URL('./mounts.ts', import.meta.url)).text();
  const fn = src.slice(src.indexOf('async function subimagesOfSandbox'));
  const m = fn.match(/ex\.execute\(sql`([\s\S]*?)`\)/);
  expect(m, 'subimagesOfSandbox no longer has its read').not.toBeNull();
  const statement = m![1].replaceAll('${volumeMounts}', 'volume_mounts').replaceAll('${volumes}', 'volumes')
    .replaceAll('${volumeSubimages}', 'volume_subimages').replace('${sandboxId}', "'sbx_plan_probe'");
  expect(statement).not.toContain('${');
  const plan = JSON.parse(await planOf(statement));
  const reads: any[] = [];
  const walk = (n: any) => { if (n['Relation Name'] === 'volume_subimages') reads.push(n); for (const c of n.Plans ?? []) walk(c); };
  walk(plan[0].Plan);
  expect(reads.length).toBeGreaterThan(0);
  // Every read of the images names the commit in its index condition.
  for (const r of reads) expect(String(r['Index Cond'] ?? '')).toContain('commit_id');
});

dbTest('a create checks a mounted volume through the live partial indexes, not its whole mount history', async () => {
  // vol/rootVolume.ts assertSingleWriter, the per-volume read, verbatim. Prod 2026-11-04: a shared
  // Kortix drive with 17,157 mount rows (1,245 live) cost 15.5 ms and 782 buffers per create.
  const src = await Bun.file(new URL('./rootVolume.ts', import.meta.url)).text();
  const fn = src.slice(src.indexOf('export async function assertSingleWriter'));
  const m = fn.match(/const mounts = prepared\.map\(\(p\) => send\(tx\.execute\(sql`([\s\S]*?)`\)/);
  expect(m, 'assertSingleWriter no longer reads the live mounts').not.toBeNull();
  const statement = m![1].replaceAll('${p.vol.id}', "'vol_plan_probe'");
  expect(statement).not.toContain('${');
  const plan = await planOf(statement);
  expect(plan).toContain('volume_mounts_live_sole_idx');
  expect(plan).toContain('volume_mounts_live_volume_idx');
  expect(plan).not.toContain('volume_mounts_volume_state_idx');
});
