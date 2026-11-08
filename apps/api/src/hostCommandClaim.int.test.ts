// An archive burst must queue in the control plane, not on the host.
//
// Prod 2026-09-22: one org called POST /v1/sandboxes/:id/archive after every
// stop and every host ended up holding ~80 archives. The host runs 2 at a time
// but each one's deadline starts on delivery, so the tail spent its whole 3180 s
// window waiting for a slot and failed with "no time left to upload", and the
// backups queued behind them failed the same way.
//
// Real Postgres, real claim, own fixtures.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { claimHostCommands, ARCHIVE_CLAIM_INFLIGHT_PER_HOST as CAP } from './hostCommandClaim';
import { DEFAULT_HOST_BUILD_SLOTS } from './buildOps';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', HOST = '';
const sbxIds: string[] = [];
let seq = 0;

async function enqueue(op: string, ageS: number): Promise<string> {
  const sbx = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  sbxIds.push(sbx);
  const id = `cmd_claimtest_${Date.now().toString(36)}_${seq++}`;
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
            VALUES (${id}, ${HOST}, ${sbx}, ${op}, ${pg!.json({ sandboxId: sbx })}, 'pending',
                    now() - (${ageS} || ' seconds')::interval)`;
  return id;
}

/** One agent poll: claim, then ack what arrived (main.go acks every batch). */
async function poll(max = 8): Promise<{ id: string; op: string }[]> {
  const rows = await claimHostCommands(HOST, max);
  const ids = rows.map((r: any) => r.id as string);
  if (ids.length) await pg!`UPDATE host_commands SET acked_at = now() WHERE id = ANY(${ids})`;
  return rows.map((r: any) => ({ id: r.id, op: r.op }));
}

const held = async () => Number((await pg!`
  SELECT count(*)::int n FROM host_commands
   WHERE host_id = ${HOST} AND op = 'sandbox.archive' AND status = 'in_progress'`)[0]!.n);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  for (const id of sbxIds) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  // Hard deletes retain history after the fixture organization is gone.
  await pg`DELETE FROM sandbox_deletions WHERE org_id = ${ORG}`;
  await pg.end();
});

dbTest('an archive burst reaches the host CAP at a time, and other work is not held behind it', async () => {
  const archives: string[] = [];
  for (let i = 0; i < 20; i++) archives.push(await enqueue('sandbox.archive', 600 - i));
  // Queued AFTER the whole burst: under oldest-first they would sit behind it.
  const backup = await enqueue('sandbox.backup', 100);
  const stop = await enqueue('sandbox.stop', 50);

  // The agent polls in a loop with max=4 (main.go). Keep polling as it would.
  const got: { id: string; op: string }[] = [];
  for (let i = 0; i < 10; i++) got.push(...await poll(4));

  // UPDATE ... RETURNING has no order; which ones matters, not how they list.
  const gotArchives = got.filter((r) => r.op === 'sandbox.archive').map((r) => r.id).sort();
  expect(gotArchives).toEqual(archives.slice(0, CAP).sort()); // oldest first, and no more
  expect(got.map((r) => r.id)).toContain(backup);
  expect(got.map((r) => r.id)).toContain(stop);
  expect(await held()).toBe(CAP);

  // The rest wait as 'pending', where no visibility clock is running.
  const [{ n: pending }] = await pg!`SELECT count(*)::int n FROM host_commands
     WHERE id = ANY(${archives}) AND status = 'pending' AND picked_at IS NULL`;
  expect(pending).toBe(20 - CAP);

  // One finishes: exactly one more is handed out, the next oldest.
  await pg!`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${archives[0]}`;
  const next = (await poll(8)).filter((r) => r.op === 'sandbox.archive').map((r) => r.id);
  expect(next).toEqual([archives[CAP]]);
  expect(await held()).toBe(CAP);

  // A delivery the host never acked is redelivered, not counted as held AND
  // re-sent alongside a fresh one.
  const lost = archives[1]!;
  await pg!`UPDATE host_commands SET acked_at = NULL, picked_at = now() - interval '10 seconds' WHERE id = ${lost}`;
  const redelivered = (await poll(8)).filter((r) => r.op === 'sandbox.archive').map((r) => r.id);
  expect(redelivered).toEqual([lost]);
  expect(await held()).toBe(CAP);
});

dbTest('an archive fenced behind a delete does not take a slot from one that can run', async () => {
  await pg!`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  // CAP sandboxes each with an unfinished delete, then an archive queued behind
  // it: the oldest archives on the host, and none of them may run.
  const fenced: string[] = [];
  for (let i = 0; i < CAP; i++) {
    const del = await enqueue('sandbox.delete', 900 - i);
    const [{ sandbox_id: sbx }] = await pg!`SELECT sandbox_id FROM host_commands WHERE id = ${del}`;
    await pg!`UPDATE host_commands SET status = 'in_progress', picked_at = now(), acked_at = now() WHERE id = ${del}`;
    const id = `cmd_claimtest_fenced_${seq++}`;
    await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
              VALUES (${id}, ${HOST}, ${sbx}, 'sandbox.archive', ${pg!.json({ sandboxId: sbx })}, 'pending',
                      now() - (${800 - i} || ' seconds')::interval)`;
    fenced.push(id);
  }
  const runnable = await enqueue('sandbox.archive', 10);

  const got = (await poll(8)).map((r) => r.id);
  expect(got).toEqual([runnable]);
  for (const id of fenced) expect(got).not.toContain(id);
});

// A user-facing boot (someone is waiting on the box) is handed out before OLDER
// background byte-movers. Pure oldest-first made a create/start queue behind a
// host's backup/fetch_snap/archive churn — the dominant cold-start tail
// (2026-10-13). This fails on the pre-fix tree: oldest-first picks the two
// oldest backups; the priority class must beat age within one agent cycle.
dbTest('a user-facing boot is handed out before older background byte-movers', async () => {
  await pg!`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  const bg: string[] = [];
  for (let i = 0; i < 6; i++) bg.push(await enqueue(i % 2 ? 'sandbox.backup' : 'sandbox.fetch_snap', 600 - i));
  const start = await enqueue('sandbox.start', 100);   // newer, but a user waits
  const create = await enqueue('sandbox.create', 50);  // newest, a user waits

  // One agent cycle, max=2. Priority beats age: the two boots win the two slots.
  const got = (await poll(2)).map((r) => r.id).sort();
  expect(got).toEqual([start, create].sort());
  for (const id of bg) expect(got).not.toContain(id);
});

dbTest('overlapping polls skip locked archives without exceeding the cap or crossing a delete fence', async () => {
  await pg!`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  const archives: string[] = [];
  for (let i = 0; i < 8; i++) archives.push(await enqueue('sandbox.archive', 1000 - i));
  for (let i = 0; i < 6; i++) await enqueue('sandbox.backup', 500 - i);
  const backup = await enqueue('sandbox.backup', 400);
  const [{ sandbox_id: sbx }] = await pg!`SELECT sandbox_id FROM host_commands WHERE id = ${backup}`;
  const del = `cmd_claimtest_locked_delete_${seq++}`;
  const post = `cmd_claimtest_locked_post_${seq++}`;
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
            VALUES (${del}, ${HOST}, ${sbx}, 'sandbox.delete', ${pg!.json({ sandboxId: sbx })},
                    'pending', now() - interval '300 seconds'),
                   (${post}, ${HOST}, ${sbx}, 'sandbox.stop', ${pg!.json({ sandboxId: sbx })},
                    'pending', now() - interval '200 seconds')`;

  const pair = async () => {
    const batches = await Promise.all([poll(4), poll(4)]);
    const ids = batches.flat().map((row) => row.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(await held()).toBeLessThanOrEqual(CAP);
    expect(ids).not.toContain(del);
    expect(ids).not.toContain(post);
    return ids;
  };
  let lock: postgres.ReservedSql | undefined = await pg!.reserve();
  try {
    // Keep a real competing transaction's row locks throughout both polls.
    // No sleeps: neither poll may receive these two rows until COMMIT below.
    await lock`BEGIN`;
    await lock`SELECT id FROM host_commands WHERE id = ANY(${archives.slice(0, 2)}) FOR UPDATE`;
    const first = await pair();
    for (const id of archives.slice(0, 2)) expect(first).not.toContain(id);
    expect(await held()).toBe(CAP - 2);

    await lock`COMMIT`;
    lock.release();
    lock = undefined;
    const second = await pair();
    for (const id of archives.slice(0, 2)) expect(second).toContain(id);
    expect(await held()).toBe(CAP);
    const third = await pair();
    for (const id of archives) expect(third).not.toContain(id);
    const delivered = [...first, ...second, ...third];
    expect(new Set(delivered).size).toBe(delivered.length);
    expect(delivered).toContain(backup);

    await pg!`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${backup}`;
    expect((await poll(8)).map((row) => row.id)).toEqual([del]);
    await pg!`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${del}`;
    expect((await poll(8)).map((row) => row.id)).toEqual([post]);
  } finally {
    if (lock) {
      try { await lock`ROLLBACK`; }
      finally { lock.release(); }
    }
  }
});

// A build burst must queue in the control plane too.
//
// Prod 2026-10-24: a host with 2 build slots was handed every build placed on it
// and marked each one in_progress on delivery. The extra builds waited on the
// host for a slot, reporting nothing, with the 6000 s visibility clock running:
// one waited 73 min, another hit the timeout before it ever started. Pending,
// the same builds can be moved to an idle host and carry no deadline.
async function enqueueBuild(op: string, ageS: number): Promise<string> {
  const id = `cmd_claimtest_build_${Date.now().toString(36)}_${seq++}`;
  await pg!`INSERT INTO host_commands (id, host_id, op, payload, status, created_at)
            VALUES (${id}, ${HOST}, ${op}, ${pg!.json({ templateId: `tpl_claimtest_${seq}` })}, 'pending',
                    now() - (${ageS} || ' seconds')::interval)`;
  return id;
}
const buildsHeld = async () => Number((await pg!`
  SELECT count(*)::int n FROM host_commands
   WHERE host_id = ${HOST} AND op LIKE 'template.build_from_%' AND status = 'in_progress'`)[0]!.n);

dbTest('a build burst reaches the host one build slot at a time', async () => {
  await pg!`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg!`UPDATE hosts SET metadata = '{"volChunkV":3}'::jsonb WHERE id = ${HOST}`;
  const builds: string[] = [];
  for (let i = 0; i < 6; i++) builds.push(await enqueueBuild(i % 2 ? 'template.build_from_spec' : 'template.build_from_context', 600 - i));

  const got: string[] = [];
  for (let i = 0; i < 4; i++) got.push(...(await poll(4)).map((r) => r.id));
  expect(got.sort()).toEqual(builds.slice(0, DEFAULT_HOST_BUILD_SLOTS).sort());
  expect(await buildsHeld()).toBe(DEFAULT_HOST_BUILD_SLOTS);
  const [{ n: waiting }] = await pg!`SELECT count(*)::int n FROM host_commands
     WHERE id = ANY(${builds}) AND status = 'pending' AND picked_at IS NULL`;
  expect(waiting).toBe(6 - DEFAULT_HOST_BUILD_SLOTS);

  // A slot frees: exactly the next oldest goes out.
  await pg!`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${builds[0]}`;
  expect((await poll(4)).map((r) => r.id)).toEqual([builds[DEFAULT_HOST_BUILD_SLOTS]]);
});

dbTest('the slot count the host reports wins, and a malformed one falls back to the default', async () => {
  await pg!`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  for (let i = 0; i < 6; i++) await enqueueBuild('template.build_from_context', 600 - i);
  await pg!`UPDATE hosts SET metadata = '{"volChunkV":3,"buildSlots": 3}'::jsonb WHERE id = ${HOST}`;
  expect((await poll(8)).length).toBe(3);

  await pg!`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  for (let i = 0; i < 6; i++) await enqueueBuild('template.build_from_context', 600 - i);
  await pg!`UPDATE hosts SET metadata = '{"volChunkV":3,"buildSlots": "lots"}'::jsonb WHERE id = ${HOST}`;
  expect((await poll(8)).length).toBe(DEFAULT_HOST_BUILD_SLOTS);
  await pg!`UPDATE hosts SET metadata = '{"volChunkV":3}'::jsonb WHERE id = ${HOST}`;
});

dbTest('a cancel and a patch are never held behind full build slots', async () => {
  await pg!`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  for (let i = 0; i < 4; i++) await enqueueBuild('template.build_from_context', 600 - i);
  expect((await poll(8)).length).toBe(DEFAULT_HOST_BUILD_SLOTS);
  const cancel = await enqueueBuild('template.build_cancel', 10);
  const patch = await enqueueBuild('template.patch', 5);
  expect((await poll(8)).map((r) => r.id).sort()).toEqual([cancel, patch].sort());
});

// The delete barrier looks only at this host's unfinished commands. It used to
// be a subquery the planner answered from host_commands_sbx_idx: every command
// the sandbox ever had, fetched from the heap, once per candidate. Prod
// 2026-10-31: a long-lived volume sandbox (~1,600 commands) waited 0.3-2 s for
// its claim, a fresh one 10 ms.
dbTest('a sandbox with a long command history is claimed without reading that history', async () => {
  const sbx = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  sbxIds.push(sbx);
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, finished_at)
            SELECT 'cmd_claimhist_' || ${sbx} || '_' || g, ${HOST}, ${sbx}, 'volume.sync', ${pg!.json({ sandboxId: sbx })}, 'done',
                   now() - (g || ' seconds')::interval, now() - (g || ' seconds')::interval
              FROM generate_series(10, 3009) g`;
  // The rest of the table as prod has it: many sandboxes with a couple of
  // commands each, so a sandbox_id looks selective to the planner.
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, finished_at)
            SELECT 'cmd_claimfleet_' || ${sbx} || '_' || g, ${HOST}, 'sbx_claimfleet_' || (g % 15000), 'volume.sync', '{}'::jsonb, 'done',
                   now() - interval '1 hour', now() - interval '1 hour'
              FROM generate_series(1, 30000) g`;
  const start = `cmd_claimhist_start_${Date.now().toString(36)}`;
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
            VALUES (${start}, ${HOST}, ${sbx}, 'sandbox.start', ${pg!.json({ sandboxId: sbx })}, 'pending', now())`;
  await pg!.unsafe('ANALYZE host_commands');
  const { db } = await import('./db/client');
  const { sql } = await import('drizzle-orm');
  const { claimHostCommandsSql } = await import('./hostCommandClaim');
  const [row] = await db.execute(sql`EXPLAIN (FORMAT JSON) ${claimHostCommandsSql(HOST, 8)}`) as any[];
  const used: string[] = [];
  (function walk(n: any) { if (n['Index Name']) used.push(n['Index Name']); (n.Plans ?? []).forEach(walk); })(row['QUERY PLAN'][0].Plan);
  expect(used).not.toContain('host_commands_sbx_idx');
  const got = await poll(100);
  expect(got.map((r) => r.id)).toContain(start);
});

// The barrier still fences: work behind an unfinished delete waits for it,
// and a delete waits for earlier unfinished work, as before.
dbTest('the delete barrier still holds both ways', async () => {
  const sbx = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  sbxIds.push(sbx);
  const t = Date.now().toString(36);
  const backup = `cmd_barrier_backup_${t}`, del = `cmd_barrier_del_${t}`, after = `cmd_barrier_after_${t}`;
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
            VALUES (${backup}, ${HOST}, ${sbx}, 'sandbox.backup', ${pg!.json({ sandboxId: sbx })}, 'pending', now() - interval '30 seconds'),
                   (${del}, ${HOST}, ${sbx}, 'sandbox.delete', ${pg!.json({ sandboxId: sbx })}, 'pending', now() - interval '20 seconds'),
                   (${after}, ${HOST}, ${sbx}, 'sandbox.start', ${pg!.json({ sandboxId: sbx })}, 'pending', now() - interval '10 seconds')`;
  const first = (await poll(100)).map((r) => r.id);
  expect(first).toContain(backup);
  expect(first).not.toContain(del);   // waits for the backup
  expect(first).not.toContain(after); // waits for the delete
  await pg!`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${backup}`;
  const second = (await poll(100)).map((r) => r.id);
  expect(second).toContain(del);
  expect(second).not.toContain(after);
});

// A lost host's backlog stays linear: the barrier is a hash anti-join on
// sandbox_id, not a scan of the unfinished set per candidate.
dbTest('a 10k-command backlog is claimed in one linear pass', async () => {
  const host = await makeHost(pg!, { state: 'ready' });
  try {
    await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
              SELECT 'cmd_backlog_' || ${host} || '_' || g, ${host}, CASE WHEN g % 10 = 0 THEN NULL ELSE 'sbx_backlog_' || (g % 4000) END,
                     CASE WHEN g % 97 = 0 THEN 'sandbox.delete' ELSE 'volume.sync' END, '{}'::jsonb, 'pending',
                     now() - (g || ' milliseconds')::interval
                FROM generate_series(1, 10000) g`;
    await pg!.unsafe('ANALYZE host_commands');
    const { db } = await import('./db/client');
    const { sql } = await import('drizzle-orm');
    const { claimHostCommandsSql } = await import('./hostCommandClaim');
    const [row] = await db.execute(sql`EXPLAIN (FORMAT JSON) ${claimHostCommandsSql(host, 8)}`) as any[];
    const types: string[] = [];
    (function walk(n: any) { types.push(n['Node Type'] + (n['Join Type'] ? ':' + n['Join Type'] : '')); (n.Plans ?? []).forEach(walk); })(row['QUERY PLAN'][0].Plan);
    expect(types.some((t) => t.endsWith(':Anti'))).toBe(true);
    const t0 = performance.now();
    const got = await claimHostCommands(host, 8);
    const ms = performance.now() - t0;
    expect(got.length).toBe(8);
    expect(ms).toBeLessThan(2000);
  } finally {
    await pg!`DELETE FROM host_commands WHERE host_id = ${host}`;
    await pg!`DELETE FROM hosts WHERE id = ${host}`;
  }
});

