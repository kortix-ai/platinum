// Ghost host_commands are found through the deletion ledger, not by scanning
// every command of the last week on every pass (ghostCommands.ts).
//
// Prod 2026-11-05: the 5-minute pass was a parallel seq scan of host_commands,
// 77,126 blocks, 4.2 s, 0 rows. Here: the first pass of a process is the full
// scan; later passes read only the ledger rows after it, delete exactly the
// commands of hard-deleted sandboxes, leave a tombstoned (soft-deleted)
// sandbox's commands and a live one's alone, and move the cursor past both
// kinds of ledger row.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, makeHostCommand, cleanupOrg } from './test/factories';
import { reapGhostCommands, resetGhostCommandsForTests, ghostIncrementalQuery } from './ghostCommands';
import { PgDialect } from 'drizzle-orm/pg-core';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', hostId = '', tplId = '';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  orgId = await makeOrg(pg);
  tplId = await makeTemplate(pg);
  hostId = await makeHost(pg);
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${orgId})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await cleanupOrg(pg, orgId);
  await pg`DELETE FROM templates WHERE id = ${tplId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg.end();
});

const exists = async (id: string) => (await pg!`SELECT 1 FROM host_commands WHERE id = ${id}`).length === 1;

dbTest('after the first full pass, a pass deletes the commands of sandboxes hard-deleted since, and nothing else', async () => {
  resetGhostCommandsForTests(0);
  const live = await makeSandbox(pg!, { orgId, templateId: tplId, hostId });
  const tomb = await makeSandbox(pg!, { orgId, templateId: tplId, hostId });
  const gone = await makeSandbox(pg!, { orgId, templateId: tplId, hostId });
  const cLive = await makeHostCommand(pg!, { hostId, sandboxId: live }, { op: 'sandbox.create', status: 'done' });
  const cTomb = await makeHostCommand(pg!, { hostId, sandboxId: tomb }, { op: 'sandbox.create', status: 'done' });
  const cGone = await makeHostCommand(pg!, { hostId, sandboxId: gone }, { op: 'sandbox.create', status: 'failed' });

  // A process's first pass is the full scan, and sets the cursor.
  const first = await reapGhostCommands();
  expect(first.full).toBe(true);

  // A tombstone and a hard delete, both in the ledger after the cursor.
  await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${tomb}`;
  await pg!`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${gone}`;
  await pg!`DELETE FROM sandboxes WHERE id = ${gone}`;
  const [led] = await pg!`SELECT count(*)::int AS n FROM sandbox_deletions WHERE sandbox_id = ${gone} AND hard_deleted` as any[];
  expect(led.n, 'the ledger trigger records a hard delete').toBe(1);

  const next = await reapGhostCommands();
  expect(next.full).toBe(false);
  expect(next.deleted).toBeGreaterThanOrEqual(1);
  expect(await exists(cGone), 'the hard-deleted sandbox\'s command').toBe(false);
  expect(await exists(cTomb), 'a tombstoned sandbox keeps its commands').toBe(true);
  expect(await exists(cLive)).toBe(true);

  // The cursor moved past both ledger rows: the next pass finds nothing of ours.
  const again = await reapGhostCommands();
  expect(again.full).toBe(false);
  expect(await exists(cTomb)).toBe(true);
}, 60_000);

dbTest('a ledger row younger than the settle window waits for a later pass', async () => {
  resetGhostCommandsForTests(3600);
  await reapGhostCommands(); // full pass, cursor at the ledger head
  const gone = await makeSandbox(pg!, { orgId, templateId: tplId, hostId });
  const cGone = await makeHostCommand(pg!, { hostId, sandboxId: gone }, { op: 'sandbox.create', status: 'failed' });
  await pg!`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${gone}`;
  await pg!`DELETE FROM sandboxes WHERE id = ${gone}`;
  await reapGhostCommands();
  expect(await exists(cGone), 'not read before it settled').toBe(true);
  resetGhostCommandsForTests(0);
  await reapGhostCommands(); // a new process: full pass
  expect(await exists(cGone), 'the full pass finds it either way').toBe(false);
}, 60_000);

dbTest('the incremental pass reaches host_commands through host_commands_sbx_idx when a scan is not allowed', async () => {
  const q = new PgDialect().sqlToQuery(ghostIncrementalQuery(0, 5000, 60));
  const args = q.params.map((p) => (typeof p === 'number' ? String(p) : `'${String(p)}'`));
  let text = q.sql;
  for (let i = args.length; i >= 1; i--) text = text.split(`$${i}`).join(args[i - 1]!);
  const plan = await pg!.begin(async (tx) => {
    await tx.unsafe('SET LOCAL enable_seqscan = off');
    const rows = await tx.unsafe(`EXPLAIN ${text}`) as any[];
    throw Object.assign(new Error('rollback'), { plan: rows.map((r) => r['QUERY PLAN']).join('\n') });
  }).catch((e) => e.plan as string);
  expect(plan).toContain('host_commands_sbx_idx');
  expect(plan).not.toMatch(/Seq Scan on host_commands/);
}, 60_000);

// The full sweep is a multi-second scan on prod; it must wait on the control
// pool, never on a request connection (prod 2026-11-05 02:27: 6.4 s in IO on
// the request pool, user reads hedged behind it). Lock the table so the pass
// cannot finish, and ask Postgres which client the waiting DELETE came from.
dbTest('the ghost pass waits on the control pool, not on a request connection', async () => {
  resetGhostCommandsForTests();
  let run: Promise<unknown> | null = null;
  await pg!.begin(async (tx) => {
    await tx.unsafe('LOCK TABLE host_commands IN ACCESS EXCLUSIVE MODE');
    run = reapGhostCommands().catch(() => null);
    let hit: { application_name: string } | undefined;
    for (const until = Date.now() + 10_000; !hit && Date.now() < until; await Bun.sleep(25)) {
      [hit] = await pg!`SELECT application_name FROM pg_stat_activity
                         WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid()
                           AND query LIKE '%DELETE FROM host_commands c%'
                           AND application_name LIKE ${`%-${process.pid}`}` as any[];
    }
    expect(hit, 'the ghost pass never reached the lock').toBeDefined();
    expect(hit!.application_name).toBe(`platinum-cp-ctl-vms-crons-${process.pid}`);
  });
  await run;
}, 30_000);
