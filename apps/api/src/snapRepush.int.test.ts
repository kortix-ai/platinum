// The re-push pass (snapRepush.ts) must ask only for images the host still
// holds as the only copy, only from hosts that can answer, and only at a
// pace that never starves live stops.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { makeHost, makeHostCommand, makeOrg, makeTemplate } from './test/factories';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  planRepush, selectStaleStopSnaps, staleStopSnapsQuery, SNAP_REPUSH_OPEN_PER_HOST, SNAP_REPUSH_PER_HOST_PER_PASS, SNAP_REPUSH_PRESSURED_BOOST, SNAP_REPUSH_SELECT_PER_HOST, type StaleStopSnap,
} from './snapRepush';

let pg: ReturnType<typeof postgres> | null = null;
const PREFIX = 'sbx_repush_';
const NEW = 'host_repush_new';   // advertises snapRepushV
const OLD = 'host_repush_old';   // an agent that predates the op
const STOP_CMD = 'cmd_01M2NVK4SPPWQZ21JY76Z57HN4';
let ORG = '', TPL = '';

async function seed(id: string, host: string, o: {
  state?: string; stoppedMinAgo?: number; uploadedMinAgo?: number | null; token?: string | null; deleted?: boolean;
} = {}) {
  const stoppedAt = new Date(Date.now() - (o.stoppedMinAgo ?? 60) * 60_000);
  const uploadedAt = o.uploadedMinAgo === null ? null : new Date(Date.now() - (o.uploadedMinAgo ?? 120) * 60_000);
  await pg!`DELETE FROM sandboxes WHERE id = ${id}`;
  await pg!`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, region, created_at,
                                   stopped_at, snap_refs_uploaded_at, snap_capture_token, deleted_at)
            VALUES (${id}, ${ORG}, ${TPL}, ${host}, ${o.state ?? 'stopped'}, 1, 512, 2, 'test-dc', NOW(),
                    ${stoppedAt}, ${uploadedAt}, ${o.token === undefined ? STOP_CMD : o.token}, ${o.deleted ? new Date() : null})`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  for (const h of [NEW, OLD]) {
    await pg`DELETE FROM host_commands WHERE host_id = ${h}`;
    await pg`DELETE FROM hosts WHERE id = ${h}`;
    await makeHost(pg, { id: h, state: 'ready' });
  }
  await pg`UPDATE hosts SET metadata = '{"volChunkV":3,"snapRepushV": 1}'::jsonb WHERE id = ${NEW}`;
  await pg`UPDATE hosts SET metadata = '{"volChunkV":3}'::jsonb WHERE id = ${OLD}`;
  ORG = await makeOrg(pg, { id: 'org_repush' });
  TPL = await makeTemplate(pg, { id: 'tpl_repush' });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE id LIKE 'cmd_repush_%' OR sandbox_id LIKE ${PREFIX + '%'}`;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${PREFIX + '%'}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM bauth_organization WHERE id = ${ORG}`;
  for (const h of [NEW, OLD]) await pg`DELETE FROM hosts WHERE id = ${h}`;
  await pg.end();
});

beforeEach(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE id LIKE 'cmd_repush_%' OR sandbox_id LIKE ${PREFIX + '%'}`;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${PREFIX + '%'}`;
});

const ids = (rows: StaleStopSnap[]) => rows.map((r) => r.id).filter((i) => i.startsWith(PREFIX)).sort();

describe('selectStaleStopSnaps', () => {
  dbTest('a stopped row whose refs predate its stop, with a token, on a capable host — asked', async () => {
    await seed(PREFIX + 'stale', NEW, { stoppedMinAgo: 60, uploadedMinAgo: 120 });
    await seed(PREFIX + 'never', NEW, { stoppedMinAgo: 60, uploadedMinAgo: null });
    expect(ids(await selectStaleStopSnaps())).toEqual([PREFIX + 'never', PREFIX + 'stale']);
  });

  dbTest('a pushed row, a fresh stop, a running box, no token, a deleted row — not asked', async () => {
    await seed(PREFIX + 'pushed', NEW, { stoppedMinAgo: 60, uploadedMinAgo: 30 });
    await seed(PREFIX + 'fresh', NEW, { stoppedMinAgo: 5, uploadedMinAgo: null });
    await seed(PREFIX + 'running', NEW, { state: 'running', uploadedMinAgo: null });
    await seed(PREFIX + 'notoken', NEW, { uploadedMinAgo: null, token: null });
    await seed(PREFIX + 'deleted', NEW, { uploadedMinAgo: null, deleted: true });
    expect(ids(await selectStaleStopSnaps())).toEqual([]);
  });

  dbTest('refs published under the current capture token are fresh by epoch — not asked', async () => {
    await seed(PREFIX + 'epoch', NEW, { stoppedMinAgo: 60, uploadedMinAgo: 120 });
    await pg!`UPDATE sandboxes SET snap_refs_capture_token = ${STOP_CMD} WHERE id = ${PREFIX + 'epoch'}`;
    await seed(PREFIX + 'ran', NEW, { stoppedMinAgo: 60, uploadedMinAgo: 120 });
    await pg!`UPDATE sandboxes SET snap_refs_capture_token = ${'ran:' + STOP_CMD} WHERE id = ${PREFIX + 'ran'}`;
    expect(ids(await selectStaleStopSnaps())).toEqual([PREFIX + 'ran']);
  });

  dbTest('an agent that does not advertise snapRepushV is never sent the op', async () => {
    await seed(PREFIX + 'oldhost', OLD, { uploadedMinAgo: null });
    expect(ids(await selectStaleStopSnaps())).toEqual([]);
  });

  dbTest('a box asked recently (open, or finished within the window) is left alone', async () => {
    await seed(PREFIX + 'open', NEW, { uploadedMinAgo: null });
    await seed(PREFIX + 'recent', NEW, { uploadedMinAgo: null });
    await seed(PREFIX + 'longago', NEW, { uploadedMinAgo: null });
    await makeHostCommand(pg!, { hostId: NEW, sandboxId: PREFIX + 'open' }, { id: 'cmd_repush_1', op: 'sandbox.push_snap', status: 'in_progress' });
    await makeHostCommand(pg!, { hostId: NEW, sandboxId: PREFIX + 'recent' }, { id: 'cmd_repush_2', op: 'sandbox.push_snap', status: 'done', finishedAt: new Date(Date.now() - 30 * 60_000) });
    await makeHostCommand(pg!, { hostId: NEW, sandboxId: PREFIX + 'longago' }, { id: 'cmd_repush_3', op: 'sandbox.push_snap', status: 'done', finishedAt: new Date(Date.now() - 3 * 3600_000) });
    const rows = await selectStaleStopSnaps();
    expect(ids(rows)).toEqual([PREFIX + 'longago']);
    expect(rows.find((r) => r.id === PREFIX + 'longago')!.open).toBe(1); // the in_progress one counts as open on the host
  });

  dbTest('at most the per-host window per host, oldest first — one host cannot starve another', async () => {
    for (let i = 0; i < 12; i++) await seed(`${PREFIX}many${i}`, NEW, { stoppedMinAgo: 60 + i, uploadedMinAgo: null });
    const mine = (await selectStaleStopSnaps()).filter((r) => r.host_id === NEW);
    expect(mine.length).toBe(SNAP_REPUSH_SELECT_PER_HOST);
    expect(mine[0].id).toBe(`${PREFIX}many11`); // the oldest stop first
  });

  dbTest('the disk_pressure cordon of the host comes through as pressured', async () => {
    await seed(PREFIX + 'p', NEW, { uploadedMinAgo: null });
    expect((await selectStaleStopSnaps()).find((r) => r.id === PREFIX + 'p')!.pressured).toBe(false);
    await pg!`UPDATE hosts SET metadata = metadata || '{"cordoned": true, "cordonReason": "disk_pressure"}'::jsonb WHERE id = ${NEW}`;
    expect((await selectStaleStopSnaps()).find((r) => r.id === PREFIX + 'p')!.pressured).toBe(true);
    await pg!`UPDATE hosts SET metadata = metadata - 'cordoned' - 'cordonReason' WHERE id = ${NEW}`;
  });
});

// It runs every 60 s outside any request: on a request connection it held up
// the user queries pipelined behind it (prod 2026-11-05, 1-6.6 s all night).
// Lock the table so the pass cannot finish, and ask Postgres which client the
// waiting statement came from.
dbTest('the re-push select waits on the control pool, not on a request connection', async () => {
  let run: Promise<unknown> | null = null;
  await pg!.begin(async (tx) => {
    await tx.unsafe('LOCK TABLE host_commands IN ACCESS EXCLUSIVE MODE');
    run = selectStaleStopSnaps().catch(() => null);
    let hit: { application_name: string } | undefined;
    for (const until = Date.now() + 10_000; !hit && Date.now() < until; await Bun.sleep(25)) {
      [hit] = await pg!`SELECT application_name FROM pg_stat_activity
                         WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid()
                           AND query LIKE '%sandbox.push_snap%'
                           AND application_name LIKE ${`%-${process.pid}`}` as any[];
    }
    expect(hit, 'the re-push select never reached the lock').toBeDefined();
    expect(hit!.application_name).toBe(`platinum-cp-ctl-${process.pid}`);
  });
  await run;
}, 30_000);

// "Asked within the last two hours" is looked up per candidate. As a plain NOT
// EXISTS, prod materialized every host command of the last two hours (2,430
// pages) to check two candidates.
dbTest('the asked-recently check is a per-candidate lookup through host_commands_sbx_idx', async () => {
  const q = new PgDialect().sqlToQuery(staleStopSnapsQuery());
  const args = q.params.map((p) => (typeof p === 'number' ? String(p) : `'${String(p)}'`));
  let text = q.sql;
  for (let i = args.length; i >= 1; i--) text = text.split(`$${i}`).join(args[i - 1]!);
  const plan = await pg!.begin(async (tx) => {
    await tx.unsafe('SET LOCAL enable_seqscan = off');
    const rows = await tx.unsafe(`EXPLAIN ${text}`) as any[];
    throw Object.assign(new Error('rollback'), { plan: rows.map((r) => r['QUERY PLAN']).join('\n') });
  }).catch((e) => e.plan as string);
  expect(plan).toMatch(/SubPlan[\s\S]*Limit[\s\S]*host_commands_sbx_idx/);
  expect(plan).not.toContain('host_commands_finished_idx');
}, 60_000);

describe('planRepush', () => {
  const c = (id: string, host: string, open: number, pressured = false): StaleStopSnap => ({ id, host_id: host, snap_capture_token: STOP_CMD, open, pressured });

  test('takes the per-pass number per host when the host has room', () => {
    const cands = Array.from({ length: 10 }, (_, i) => c(`s${i}`, 'h1', 0));
    expect(planRepush(cands).map((x) => x.id)).toEqual(['s0', 's1', 's2', 's3']);
    expect(SNAP_REPUSH_PER_HOST_PER_PASS).toBe(4);
  });

  test('only fills the room left under the open cap', () => {
    const cands = Array.from({ length: 10 }, (_, i) => c(`s${i}`, 'h1', SNAP_REPUSH_OPEN_PER_HOST - 1));
    expect(planRepush(cands).map((x) => x.id)).toEqual(['s0']);
  });

  test('a host cordoned for disk_pressure gets twice the pace — its stranded images are the pressure', () => {
    const cands = Array.from({ length: 20 }, (_, i) => c(`s${i}`, 'h1', 0, true));
    expect(planRepush(cands).length).toBe(SNAP_REPUSH_PER_HOST_PER_PASS * SNAP_REPUSH_PRESSURED_BOOST);
    const nearCap = Array.from({ length: 20 }, (_, i) => c(`s${i}`, 'h1', SNAP_REPUSH_OPEN_PER_HOST * SNAP_REPUSH_PRESSURED_BOOST - 1, true));
    expect(planRepush(nearCap).length).toBe(1);
  });

  test('a host at the cap gets nothing; another host is unaffected', () => {
    const cands = [c('a', 'full', SNAP_REPUSH_OPEN_PER_HOST), c('b', 'full', SNAP_REPUSH_OPEN_PER_HOST), c('c', 'free', 0)];
    expect(planRepush(cands).map((x) => x.id)).toEqual(['c']);
  });
});
