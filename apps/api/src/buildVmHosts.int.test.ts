// A region with a host that builds in VMs sends its builds to such hosts only: the
// first pick, a move and a retry, and they wait while none is there.

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeTemplate, makeHost } from './test/factories';
import { hostsRoute } from './api/hosts';
import { pickHealthyBuildHost, RECONCILE_LOST_BUILD } from './api/templates';
import { afterRefusal, reconcileQueuedBuilds } from './buildScheduler';
import { failBuildsWithoutHost, metadataByOperator } from './buildVmHosts';
import { reconcileWedgedTemplateBuilds } from './reconciler';
import { NO_ROOM_HOST } from './buildRetry';
import { db } from './db/client';
import { sql } from 'drizzle-orm';

const REGION = 'fr-par';
let pg: ReturnType<typeof postgres> | null = null;
const hostIds: string[] = [];
const tplIds: string[] = [];
const parked: string[] = [];

async function host(vm: number | null, silentMin = 0): Promise<string> {
  const id = await makeHost(pg!, { state: silentMin > 5 ? 'lost' : 'ready', region: REGION, lastHeartbeat: new Date(Date.now() - silentMin * 60_000) });
  hostIds.push(id);
  if (vm !== null) await pg!`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || ${pg!.json({ vmBuildV: vm })} WHERE id = ${id}`;
  return id;
}
async function build(hostId: string, ageMin: number) {
  const tpl = await makeTemplate(pg!, { state: 'building', hostId, region: REGION });
  tplIds.push(tpl);
  const cmd = `cmd_bvh_${tpl}`;
  await pg!`INSERT INTO host_commands (id, host_id, op, payload, status, created_at)
            VALUES (${cmd}, ${hostId}, 'template.build_from_context', ${pg!.json({ templateId: tpl, buildEnv: { A: 'secret' } })}, 'pending',
                    now() - (${ageMin} || ' minutes')::interval)`;
  return { cmd, tpl };
}
const command = async (cmd: string) => (await pg!`SELECT host_id, status, payload FROM host_commands WHERE id = ${cmd}`)[0]!;
const template = async (tpl: string) => (await pg!`SELECT state, build_logs FROM templates WHERE id = ${tpl}`)[0]!;

/** Each test has the region to itself. */
async function isolate(): Promise<void> {
  const rows = await pg!`UPDATE hosts SET state = 'draining' WHERE region = ${REGION} AND state = 'ready' RETURNING id`;
  for (const r of rows) if (!hostIds.includes(r.id)) parked.push(r.id);
  await pg!`UPDATE hosts SET state = 'gone' WHERE id = ANY(${hostIds})`;
}

beforeAll(() => { if (DB_READY) pg = intPg(); });
afterAll(async () => {
  if (!pg) return;
  await pg`UPDATE hosts SET state = 'ready' WHERE id = ANY(${parked})`;
  await pg`DELETE FROM host_commands WHERE host_id = ANY(${hostIds})`;
  await pg`DELETE FROM host_events WHERE host_id = ANY(${hostIds})`;
  await pg`DELETE FROM templates WHERE id = ANY(${tplIds})`;
  await pg`DELETE FROM hosts WHERE id = ANY(${hostIds})`;
  await pg.end();
});

dbTest('a region without such a host picks as ever, and has none to wait for', async () => {
  await isolate();
  const plain = await host(null);
  expect((await pickHealthyBuildHost(REGION, null, { orWait: true }))?.id).toBe(plain);
  expect(await pickHealthyBuildHost(REGION, plain, { orWait: true })).toBeNull();
});

dbTest('with one, no build goes to another host, also not as a retry or when it cannot build', async () => {
  await isolate();
  const plain = await host(null);
  const vm = await host(1);
  expect((await pickHealthyBuildHost(REGION))?.id).toBe(vm);
  expect(await pickHealthyBuildHost(REGION, vm)).toBeNull();
  const { cmd } = await build(vm, 1);
  const refused = { op: 'template.build_from_context', payload: (await command(cmd)).payload };
  expect(await afterRefusal(refused, vm, NO_ROOM_HOST)).toBeNull();
  await pg!`UPDATE hosts SET metadata = metadata || '{"vmBuildV": 0}' WHERE id = ${vm}`;
  expect(await pickHealthyBuildHost(REGION, null, { orWait: true })).toBeNull();
  expect(plain).not.toBe(vm);
});

dbTest('a build waits for a silent one, with its secrets, and moves to the first that can', async () => {
  await isolate();
  await host(null);
  const away = await host(1, 600);
  expect((await pickHealthyBuildHost(REGION))).toBeNull();
  expect((await pickHealthyBuildHost(REGION, null, { orWait: true }))?.id).toBe(away);
  const { cmd, tpl } = await build(away, 6);
  await reconcileWedgedTemplateBuilds();
  await reconcileQueuedBuilds();
  await failBuildsWithoutHost();
  expect(await command(cmd)).toMatchObject({ host_id: away, status: 'pending' });
  const back = await host(1);
  await reconcileQueuedBuilds();
  expect(await command(cmd)).toMatchObject({ host_id: back, status: 'pending', payload: { buildEnv: { A: 'secret' } } });
  expect((await template(tpl)).state).toBe('building');
});

dbTest('after half an hour it fails with words for the customer', async () => {
  await isolate();
  const away = await host(1, 600);
  const { cmd, tpl } = await build(away, 31);
  const there = await host(1);
  const queued = await build(there, 31); // for a slot
  await pg!`UPDATE host_commands SET host_id = ${away} WHERE id = ${cmd}`;
  await failBuildsWithoutHost();
  const ended = await command(cmd);
  expect(ended.status).toBe('failed');
  expect(ended.payload.buildEnv).toBeUndefined();
  const t = await template(tpl);
  expect(t.state).toBe('failed');
  expect(t.build_logs).toContain('no build host was free for 30 minutes, try again');
  expect(RECONCILE_LOST_BUILD.test(t.build_logs)).toBe(true);
  expect((await command(queued.cmd)).status).toBe('pending');
});

dbTest('only a person takes a dead one out of the count', async () => {
  await isolate();
  const plain = await host(null);
  const dead = await host(1, 600);
  await pg!`UPDATE hosts SET state = 'draining' WHERE id = ${dead}`; // as the reconciler does
  expect(await pickHealthyBuildHost(REGION)).toBeNull();
  await db.execute(sql`UPDATE hosts SET state = 'draining', metadata = ${metadataByOperator('draining')} WHERE id = ${dead}`);
  expect((await pickHealthyBuildHost(REGION))?.id).toBe(plain);
  await db.execute(sql`UPDATE hosts SET state = 'lost', metadata = ${metadataByOperator('ready')} WHERE id = ${dead}`);
  expect(await pickHealthyBuildHost(REGION)).toBeNull();
});

dbTest('a heartbeat moves what the host can do, and one without it leaves the region switched', async () => {
  await isolate();
  const plain = await host(null);
  const vm = await host(0);
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => { c.set('auth', { role: 'host', hostId: vm, apiKeyId: 'key_test', orgId: 'org_admin' }); await next(); });
  app.route('/h', hostsRoute);
  const beat = async (extra: Record<string, unknown>) => {
    const res = await app.request(`/h/${vm}/heartbeat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ vms: [], cpuUsedPct: 1, ...extra }) });
    expect(res.status).toBe(200);
    return (await pickHealthyBuildHost(REGION))?.id ?? null;
  };
  expect(await pickHealthyBuildHost(REGION)).toBeNull();
  expect(await beat({ vmBuildV: 1 })).toBe(vm);
  expect(await beat({ volV: 1 })).toBe(vm);
  expect(await beat({ vmBuildV: 0 })).toBeNull();
  expect(await beat({ volV: 1 })).toBeNull();

  // The last beat of an agent whose successor builds the usual way: it read the row before
  // the register, and writes after it.
  await pg!`UPDATE hosts SET metadata = metadata || '{"vmBuildV": 0}' WHERE id = ${vm}`;
  let late!: Promise<string | null>;
  await pg!.begin(async (tx) => {
    await tx`UPDATE hosts SET metadata = metadata - 'vmBuildV' WHERE id = ${vm}`;
    late = beat({ vmBuildV: 1 });
    for (let waits = 0; !waits;) {
      await Bun.sleep(10);
      waits = Number((await pg!`SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%update "hosts"%' AND datname = current_database()`)[0]!.n);
    }
  });
  await late;
  const [row] = await pg!`SELECT jsonb_exists(metadata, 'vmBuildV') AS has FROM hosts WHERE id = ${vm}`;
  expect(row!.has).toBe(false);
  expect(plain).not.toBe(vm);
});
