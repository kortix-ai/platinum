// Six reconciler passes join a sandbox to its newest host_command among some
// ops. They computed it as DISTINCT ON (sandbox_id) over every matching command
// in the table; prod 2026-10-16 that read ~186k rows (median 9.2 s) to serve 13
// sandboxes, in front of every user's placement query. latestCmdCte drives the
// same CTE from the sandboxes in the pass's own state(s) instead, one index probe
// each. This pins that it returns the SAME rows as the old query for every call
// site, on a fixture with long, interleaved command histories, and that the plan
// is the per-sandbox probe rather than a sort of the whole table.
import { afterAll, beforeAll, expect } from 'bun:test';
import { sql, type SQL } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeTemplate } from './test/factories';

const pg = intPg();
let orgId = '';
let hostId = '';
let templateId = '';
const made: string[] = [];
let setup: Promise<void> = Promise.resolve();

const CREATE = ['sandbox.create', 'sandbox.restore_clone', 'sandbox.restore_from_backup', 'sandbox.fork'];
const LIFECYCLE = ['sandbox.stop', 'sandbox.start', 'sandbox.resume', 'sandbox.resize_boot', 'sandbox.clone', 'sandbox.restore'];
const OTHER = ['sandbox.unarchive', 'sandbox.archive', 'sandbox.delete', 'sandbox.fetch_snap', 'sandbox.exec_env'];
const STATUSES = ['pending', 'in_progress', 'done', 'failed', 'timeout', 'cancelled'];

// Every call site in reconciler.ts, as (states, ops, columns).
const SITES: Array<{ name: string; states: string[]; ops: string[]; cols: string[] }> = [
  { name: 'reconcileProvisioningRows', states: ['provisioning'], ops: CREATE, cols: ['status'] },
  { name: 'selectStuckTransitionRows', states: ['stopping', 'starting', 'resuming'], ops: LIFECYCLE, cols: ['op', 'status', 'created_at', 'finished_at'] },
  { name: 'reconcileStuckArchive(unarchive)', states: ['unarchiving'], ops: ['sandbox.unarchive'], cols: ['host_id', 'created_at', 'status'] },
  { name: 'reconcileStuckArchive(archive)', states: ['archiving'], ops: ['sandbox.archive'], cols: ['host_id', 'created_at', 'status', 'error_message'] },
  { name: 'reconcileRestoringFailures', states: ['restoring'], ops: ['sandbox.restore_from_backup'], cols: ['status', 'error_message'] },
  { name: 'reconcileFailedColdBoots', states: ['failed-start'], ops: ['sandbox.create', 'sandbox.restore_clone'], cols: ['op', 'status', 'error_message'] },
];
const STATES = [...new Set(SITES.flatMap(s => s.states)), 'running', 'stopped', 'archived'];

const list = (xs: string[]): SQL => sql`(${sql.join(xs.map(x => sql`${x}`), sql`, `)})`;

// The seed (36 sandboxes' histories, 40k bulk rows, ANALYZE) takes 3-4 s on an
// idle database, too close to bun's 5 s default hook deadline: a CI shard
// running ~1.8x slower than usual timed it out before any test ran. Both hooks
// get room for a slow database.
const HOOK_MS = 60_000;

beforeAll(() => {
  if (!DB_READY) return;
  setup = seedFixture();
  return setup;
}, HOOK_MS);

async function seedFixture(): Promise<void> {
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg, {});
  // Deterministic pseudo-random histories: every state, live and tombstoned,
  // 20-60 commands each over all op families, distinct timestamps per sandbox.
  let seed = 7;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const ops = [...CREATE, ...LIFECYCLE, ...OTHER];
  const historyAt = Date.now();
  for (const state of STATES) {
    // Prepare each state's four histories in deterministic RNG order, then bulk
    // insert that bounded batch with the same sandbox/watermark factory values.
    const batch = Array.from({ length: 4 }, () => {
      const id = `sbx_lchistory_${hostId}_${made.length}`;
      made.push(id);
      const n = 20 + rnd(41);
      const used = new Set<number>();
      // Keep all 20-60 rows, op/status families and timestamps unchanged.
      const commands = Array.from({ length: n }, (_, i) => {
        let sec = rnd(30 * 86400);
        while (used.has(sec)) sec++;
        used.add(sec);
        return {
          id: `cmd_lchistory_${id}_${i}`,
          host_id: hostId,
          sandbox_id: id,
          op: ops[rnd(ops.length)],
          payload: pg.json({}),
          status: STATUSES[rnd(STATUSES.length)],
          created_at: new Date(historyAt - sec * 1000),
          finished_at: rnd(2) ? new Date(historyAt - sec * 1000 + 5000) : null,
          attempts: 0,
          max_attempts: 1,
          error_message: rnd(3) ? null : `err ${i}`,
        };
      });
      return { id, commands };
    });
    const ids = batch.map(({ id }) => id);
    // makeSandbox needs two round trips per row. Keep its explicit defaults and
    // billing anchors, but write four rows per statement and await every write.
    await pg`INSERT INTO sandboxes
               (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_by, created_at, runtime)
             SELECT id, ${orgId}, ${templateId}, ${hostId}, ${state}, 1, 512, 2, NULL, now(), 'microvm'
               FROM unnest(${pg.array(ids)}::text[]) AS fixture(id)`;
    await pg`INSERT INTO sandbox_billing_watermark
               (sandbox_id, billed_through, storage_billed_through, updated_at)
             SELECT id, now(), now(), now()
               FROM unnest(${pg.array(ids)}::text[]) AS fixture(id)
             ON CONFLICT (sandbox_id) DO NOTHING`;
    // Retain the UPDATE edge: inserting deleted_at directly skips its ledger trigger.
    await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${ids[3]}`;
    await pg`INSERT INTO host_commands ${pg(batch.flatMap(({ commands }) => commands),
      'id', 'host_id', 'sandbox_id', 'op', 'payload', 'status', 'created_at',
      'finished_at', 'attempts', 'max_attempts', 'error_message')}`;
  }
  // Bulk history for sandboxes outside the fixture (no FK on sandbox_id), so the
  // planner sees a table where the old shape is a whole-table sort.
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, attempts, max_attempts)
           SELECT ${`cmd_lcbulk_${hostId}_`} || g, ${hostId}, ${`sbx_lcbulk_${hostId}_`} || (g % 2000),
                  (ARRAY['sandbox.stop','sandbox.start','sandbox.create','sandbox.archive'])[1 + g % 4],
                  '{}'::jsonb, 'done', now() - (g || ' seconds')::interval, 0, 1
             FROM generate_series(1, 40000) g`;
  await pg`ANALYZE host_commands`;
  await pg`ANALYZE sandboxes`;
}

afterAll(async () => {
  if (!DB_READY) return pg.end();
  try {
    // A hook deadline does not cancel its async producer. Join even a failed
    // setup before deleting, so no INSERT can land behind teardown.
    await setup.catch(() => {});
    if (hostId) await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
    if (orgId) {
      await pg`DELETE FROM sandbox_billing_watermark
                WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${orgId})`;
      await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
    }
    if (templateId) await pg`DELETE FROM templates WHERE id = ${templateId}`;
    if (hostId) await pg`DELETE FROM hosts WHERE id = ${hostId}`;
    if (orgId) {
      await cleanupOrg(pg, orgId);
      await pg`DELETE FROM sandbox_deletions WHERE org_id = ${orgId}`;
    }
  } finally {
    await pg.end();
  }
}, HOOK_MS);

const norm = (rows: any[]) => JSON.stringify(rows.map(r => Object.fromEntries(Object.entries(r)
  .map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v]))).sort((a: any, b: any) => String(a.sandbox_id).localeCompare(String(b.sandbox_id))));

for (const site of SITES) {
  dbTest(`${site.name}: the latest command per sandbox is the one the old DISTINCT ON picked`, async () => {
    const { latestCmdCte } = await import('./reconciler');
    const { dbControl: db } = await import('./db/client');
    const cols = sql.raw(site.cols.join(', '));
    const ids = list(made);
    // The old CTE, verbatim in shape, restricted to the rows each pass's WHERE then keeps.
    const old = await db.execute(sql`
      WITH latest AS (
        SELECT DISTINCT ON (sandbox_id) sandbox_id, ${cols}
          FROM host_commands
         WHERE sandbox_id IS NOT NULL AND op IN ${list(site.ops)}
         ORDER BY sandbox_id, created_at DESC, id DESC)
      SELECT l.* FROM latest l JOIN sandboxes s ON s.id = l.sandbox_id
       WHERE s.state IN ${list(site.states)} AND s.deleted_at IS NULL AND s.id IN ${ids}`) as any[];
    const now = await db.execute(sql`
      WITH latest AS (${latestCmdCte(list(site.states), list(site.ops), site.cols)})
      SELECT * FROM latest WHERE sandbox_id IN ${ids}`) as any[];
    expect(old.length).toBeGreaterThan(0);                     // the fixture exercises this site
    expect(norm(now)).toBe(norm(old));
  });
}

dbTest('the plan probes host_commands per sandbox instead of sorting the table', async () => {
  const { latestCmdCte } = await import('./reconciler');
  const { dbControl: db } = await import('./db/client');
  const site = SITES[1];
  const plan = (await db.execute(sql`EXPLAIN SELECT * FROM (${latestCmdCte(list(site.states), list(site.ops), site.cols)}) x`) as any[])
    .map(r => r['QUERY PLAN']).join('\n');
  // Per sandbox, through an index keyed on it: host_commands_sbx_idx, or for
  // the lifecycle ops the newest-first partial index
  // (migrations/2026-11-04-host-commands-lifecycle-latest-index.sql).
  expect(plan).toMatch(/host_commands_sbx_(lifecycle_latest_)?idx/);
  expect(plan).toMatch(/Index Cond: \(sandbox_id = cs\.id\)/);
  expect(plan).not.toContain('Unique');                        // no DISTINCT over the table
});

dbTest('a column name is never interpolated unchecked', async () => {
  const { latestCmdCte } = await import('./reconciler');
  expect(() => latestCmdCte(sql`('running')`, sql`('sandbox.stop')`, ['status; DROP TABLE x'])).toThrow('bad column');
});
