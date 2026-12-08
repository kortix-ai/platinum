// Durable snapshots (snapshotsDurable.ts): a user snapshot that outlives its sandbox.
//
// Real Postgres, the real routes. The host is a stand-in on the command queue:
// it finishes a sandbox.snapshot the moment it is queued. What a user sees:
//   - with the org's durableSnapshots on, POST /:id/snapshot records the
//     snapshot as durable and the host that holds it (and tells the host);
//   - after the sandbox is deleted, POST /from-snapshot boots a new sandbox from
//     it on THAT host, GET and DELETE find it by its id alone, and its storage
//     bill and the org's snapshot count go on until it is deleted itself;
//   - without the setting, nothing changes: the snapshot goes with its sandbox.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, makeCreditAccount } from '../test/factories';
import { cfgJson, K, loadConfig, setConfig } from '../config';
import { sandboxesRoute } from './sandboxes';

const pg: ReturnType<typeof postgres> | null = DB_READY ? intPg() : null;
let ORG = '', OTHER = '', TPL = '', HOST = '', HOST2 = '', DOWN = '', OLDAGENT = '', GONE = '';
let cid = 0;
let asOrg = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'user', orgId: asOrg, orgRole: 'owner', apiKeyId: null, userId: null }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);

// A create from a durable snapshot: its five independent checks (sealed, credit gate, pool, root volume,
// host) are read together, not one after another (api/sandboxes.ts POST /from-snapshot).
const ROUND_TRIPS_MAX = 13;
const ROUND_TRIPS_FEWER_MAX = 6;

async function setOrgOverride(orgId: string, entry: Record<string, unknown> | null): Promise<void> {
  await loadConfig();
  const current = { ...(cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {}) };
  if (entry === null) delete current[orgId]; else current[orgId] = entry;
  await setConfig(K.ORG_OVERRIDES, current, 'sandboxes.durable-snapshots.int.test');
}

async function readyHost(id: string, state = 'ready', durableAgent = true) {
  await pg!`UPDATE hosts SET
      state = ${state}, cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
      cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${`durable-snap-${process.pid}`}, region = 'test-dc', secret_policy_v = 0,
      proxy_reachable = true, last_heartbeat = now(),
      metadata = jsonb_build_object('cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true,
        'diskUsage', jsonb_build_object('fsTotalBytes', 10000000000000, 'fsAvailBytes', 9000000000000))
        || CASE WHEN ${durableAgent} THEN jsonb_build_object('durableSnapshotsV', 1) ELSE '{}'::jsonb END
    WHERE id = ${id}`;
}

async function runningSandbox(org: string, host = HOST): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: org, templateId: TPL, hostId: host }, { state: 'running' });
  await pg!`UPDATE sandboxes SET internal_ip = ${'10.43.9.' + (10 + cid)}, vsock_cid = ${940_000 + cid++}, region = 'test-dc' WHERE id = ${id}`;
  return id;
}

/** A user snapshot row as the snapshot route writes it, on `host`. */
async function snapshotRow(sandboxId: string, opts: { durable: boolean; host: string | null; uniqueBytes?: number; ageMs?: number }): Promise<string> {
  const id = `snap_ds_${sandboxId.slice(-10)}_${cid++}`;
  const at = new Date(Date.now() - (opts.ageMs ?? 0)).toISOString();
  await pg!`INSERT INTO snapshots (id, sandbox_id, manifest_key, manifest_signature, size_bytes, unique_bytes, kind, durable, host_id, created_at)
            VALUES (${id}, ${sandboxId}, ${`local://${sandboxId}/${id}`}, 'unsigned-v1', ${opts.uniqueBytes ?? 1}, ${opts.uniqueBytes ?? 1},
                    'user', ${opts.durable}, ${opts.host}, ${at}::timestamptz)`;
  return id;
}

const deleteSandboxRow = (id: string, agoMs = 0) =>
  pg!`UPDATE sandboxes SET state = 'deleted', deleted_at = ${new Date(Date.now() - agoMs).toISOString()}::timestamptz WHERE id = ${id}`;

/** The host's half of POST /:id/snapshot: finish the sandbox's snapshot the moment it is queued. */
function finishSnapshots(sandboxId: string) {
  let stop = false;
  const payloads: any[] = [];
  const loop = (async () => {
    while (!stop) {
      const [cmd] = await pg!`SELECT id, payload FROM host_commands
                               WHERE sandbox_id = ${sandboxId} AND op = 'sandbox.snapshot'
                                 AND status IN ('pending', 'in_progress') LIMIT 1`;
      if (cmd) {
        payloads.push(cmd.payload);
        await pg!`UPDATE host_commands SET status = 'done', finished_at = now(),
                         result = '{"sizeBytes":2048,"uniqueBytes":2048,"path":"local://x"}'::jsonb
                   WHERE id = ${cmd.id}`;
        return;
      }
      await Bun.sleep(10);
    }
  })();
  return { payloads, done: async () => { stop = true; await loop; } };
}

const post = (path: string, body: unknown) => app.request(`/v1/sandboxes${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg!);
  OTHER = await makeOrg(pg!);
  for (const o of [ORG, OTHER]) await makeCreditAccount(pg!, o, 500_000_000);
  TPL = await makeTemplate(pg!);
  HOST = await makeHost(pg!, { state: 'ready' });
  HOST2 = await makeHost(pg!, { state: 'ready' });
  DOWN = await makeHost(pg!, { state: 'ready' });
  OLDAGENT = await makeHost(pg!, { state: 'ready' });
  GONE = await makeHost(pg!, { state: 'ready' });
  await readyHost(HOST); await readyHost(HOST2); await readyHost(DOWN, 'draining');
  await readyHost(OLDAGENT, 'ready', false); await readyHost(GONE, 'gone');
  await setOrgOverride(ORG, { durableSnapshots: true });
});

afterAll(async () => {
  if (!pg) return;
  await setOrgOverride(ORG, null).catch(() => {});
  const ids = ((await pg`SELECT id FROM sandboxes WHERE org_id IN (${ORG}, ${OTHER})`) as any[]).map((r) => r.id);
  if (ids.length) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ANY(${ids}::text[])`;
    await pg`DELETE FROM snapshots WHERE sandbox_id = ANY(${ids}::text[])`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${ids}::text[])`;
  }
});

dbTest('with the org setting on, a snapshot is recorded durable with the host that holds it, and the host is told', async () => {
  asOrg = ORG;
  const sbx = await runningSandbox(ORG);
  const host = finishSnapshots(sbx);
  const res = await post(`/${sbx}/snapshot`, {});
  await host.done();
  const body = await res.json() as any;
  expect(res.status, JSON.stringify(body)).toBe(200);
  const [row] = await pg!`SELECT durable, host_id FROM snapshots WHERE id = ${body.id}`;
  expect({ durable: row.durable, host: row.host_id }).toEqual({ durable: true, host: HOST });
  expect(host.payloads[0]?.durable).toBe(true);
});

dbTest('without the setting nothing changes: not durable, and the host is not asked to keep it', async () => {
  asOrg = OTHER;
  const sbx = await runningSandbox(OTHER);
  const host = finishSnapshots(sbx);
  const res = await post(`/${sbx}/snapshot`, {});
  await host.done();
  const body = await res.json() as any;
  expect(res.status, JSON.stringify(body)).toBe(200);
  const [row] = await pg!`SELECT durable FROM snapshots WHERE id = ${body.id}`;
  expect(row.durable).toBe(false);
  expect('durable' in (host.payloads[0] ?? {})).toBe(false);
});

dbTest('a durable snapshot of a deleted sandbox boots a new sandbox on the host that holds the snapshot', async () => {
  asOrg = ORG;
  // The sandbox moved to HOST after the snapshot: the snapshot stayed on HOST2.
  const src = await runningSandbox(ORG, HOST);
  const snap = await snapshotRow(src, { durable: true, host: HOST2 });
  await deleteSandboxRow(src);
  const res = await post('/from-snapshot', { snapshot_id: snap });
  const body = await res.json() as any;
  expect(res.status, JSON.stringify(body)).toBe(201);
  expect({ snap: body.snapshot_id, of: body.snapshot_of }).toEqual({ snap, of: src });
  const [child] = await pg!`SELECT host_id, org_id, state, metadata FROM sandboxes WHERE id = ${body.id}`;
  expect({ host: child.host_id, org: child.org_id, from: child.metadata?.fromSnapshot }).toEqual({ host: HOST2, org: ORG, from: snap });
  const [cmd] = await pg!`SELECT host_id, op, payload FROM host_commands WHERE sandbox_id = ${body.id}`;
  expect({ host: cmd.host_id, op: cmd.op, source: cmd.payload.sourceSandboxId, snap: cmd.payload.snapshotId })
    .toEqual({ host: HOST2, op: 'sandbox.clone', source: src, snap });
});

for (const fewer of [false, true]) {
  dbTest(`a create from a durable snapshot reads its checks together${fewer ? ' and writes its child in two flights (spawnFewerRoundTrips)' : ''}: at most ${fewer ? ROUND_TRIPS_FEWER_MAX : ROUND_TRIPS_MAX} sequential round trips (17 before)`, async () => {
    const { roundTrips } = await import('../test/roundTrips');
    asOrg = ORG;
    const before = cfgJson<Record<string, any>>(K.ORG_OVERRIDES)?.[ORG] ?? null;
    if (fewer) await setOrgOverride(ORG, { ...(before ?? {}), spawnFewerRoundTrips: true });
    try {
      // Warm the path once (statement preparation, config), then measure one create with every reply held back 10 ms.
      for (const measure of [false, true]) {
        const src = await runningSandbox(ORG, HOST);
        const snap = await snapshotRow(src, { durable: true, host: HOST2 });
        await deleteSandboxRow(src);
        const r = await roundTrips(async (): Promise<{ status: number; body: any }> => { const res = await post('/from-snapshot', { snapshot_id: snap }); return { status: res.status, body: await res.json() }; }, 10);
        expect(r.result.status, JSON.stringify(r.result.body)).toBe(201);
        const [child] = await pg!`SELECT host_id, state FROM sandboxes WHERE id = ${r.result.body.id}`;
        const [cmd] = await pg!`SELECT host_id, op, payload FROM host_commands WHERE sandbox_id = ${r.result.body.id}`;
        expect({ host: child.host_id, cmdHost: cmd.host_id, op: cmd.op, snap: cmd.payload.snapshotId }).toEqual({ host: HOST2, cmdHost: HOST2, op: 'sandbox.clone', snap });
        if (measure) {
          console.log(`[from-snapshot${fewer ? ' fewer' : ''}] ${r.rt} round trips\n  ${r.stmts.map((x: any) => `d${x.depth} ${x.sql.slice(0, 90)}`).join('\n  ')}`);
          expect(r.rt).toBeLessThanOrEqual(fewer ? ROUND_TRIPS_FEWER_MAX : ROUND_TRIPS_MAX);
        }
      }
    } finally {
      if (fewer) await setOrgOverride(ORG, before);
    }
  });
}

dbTest('with spawnFewerRoundTrips, a snapshot deleted before its child is written answers 404 and writes nothing', async () => {
  asOrg = ORG;
  const before = cfgJson<Record<string, any>>(K.ORG_OVERRIDES)?.[ORG] ?? null;
  await setOrgOverride(ORG, { ...(before ?? {}), spawnFewerRoundTrips: true });
  try {
    const src = await runningSandbox(ORG, HOST);
    const snap = await snapshotRow(src, { durable: true, host: HOST2 });
    await deleteSandboxRow(src);
    // Gone between the route's read and the child's write: the second flight's FOR SHARE check refuses it.
    const { restoreSnapshotHook } = await import('./sandboxes');
    restoreSnapshotHook.beforeWrite = async () => { await pg!`DELETE FROM snapshots WHERE id = ${snap}`; };
    try {
      const res = await post('/from-snapshot', { snapshot_id: snap });
      expect(res.status).toBe(404);
    } finally { restoreSnapshotHook.beforeWrite = null; }
    expect(Number((await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE metadata->>'fromSnapshot' = ${snap}`)[0].n)).toBe(0);
  } finally {
    await setOrgOverride(ORG, before);
  }
});

dbTest('a snapshot that went with its sandbox (not durable) answers 410, and nothing is created', async () => {
  asOrg = ORG;
  const src = await runningSandbox(ORG);
  const snap = await snapshotRow(src, { durable: false, host: HOST });
  await deleteSandboxRow(src);
  const before = Number((await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n);
  const res = await post('/from-snapshot', { snapshot_id: snap });
  expect([res.status, (await res.json() as any).code]).toEqual([410, 'snapshot_gone']);
  expect(Number((await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n)).toBe(before);
});

dbTest("another org's snapshot is not found", async () => {
  asOrg = OTHER;
  const src = await runningSandbox(ORG);
  const snap = await snapshotRow(src, { durable: true, host: HOST });
  const res = await post('/from-snapshot', { snapshot_id: snap });
  expect([res.status, (await res.json() as any).code]).toEqual([404, 'snapshot_not_found']);
  const get = await app.request(`/v1/sandboxes/snapshots/${snap}`);
  expect(get.status).toBe(404);
  const del = await app.request(`/v1/sandboxes/snapshots/${snap}`, { method: 'DELETE' });
  expect(del.status).toBe(404);
  expect((await pg!`SELECT 1 FROM snapshots WHERE id = ${snap}`).length).toBe(1);
});

dbTest('a snapshot whose host is not ready answers 503 retryable, and nothing is created', async () => {
  asOrg = ORG;
  const src = await runningSandbox(ORG);
  const snap = await snapshotRow(src, { durable: true, host: DOWN });
  await deleteSandboxRow(src);
  const before = Number((await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n);
  const res = await post('/from-snapshot', { snapshot_id: snap });
  const body = await res.json() as any;
  expect([res.status, body.code, body.retryable]).toEqual([503, 'snapshot_host_unavailable', true]);
  expect(Number((await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n)).toBe(before);
});

dbTest('GET and DELETE find a durable snapshot by its id after its sandbox is gone; DELETE tells the host that holds it', async () => {
  asOrg = ORG;
  const src = await runningSandbox(ORG, HOST);
  const snap = await snapshotRow(src, { durable: true, host: HOST2 });
  const gone = await snapshotRow(src, { durable: false, host: HOST2 });
  await deleteSandboxRow(src);
  const get = await app.request(`/v1/sandboxes/snapshots/${snap}`);
  const body = await get.json() as any;
  expect(get.status).toBe(200);
  expect({ id: body.id, durable: body.durable, deleted: body.sandbox_deleted, hostHidden: !('hostId' in body) })
    .toEqual({ id: snap, durable: true, deleted: true, hostHidden: true });
  expect((await app.request(`/v1/sandboxes/snapshots/${gone}`)).status).toBe(404);
  const del = await app.request(`/v1/sandboxes/snapshots/${snap}`, { method: 'DELETE' });
  expect([del.status, (await del.json() as any).deleted]).toEqual([200, true]);
  expect((await pg!`SELECT 1 FROM snapshots WHERE id = ${snap}`).length).toBe(0);
  const [cmd] = await pg!`SELECT host_id, payload FROM host_commands WHERE op = 'snapshot.delete' AND payload->>'snapshotId' = ${snap}`;
  expect({ host: cmd?.host_id, sbx: cmd?.payload?.sandboxId }).toEqual({ host: HOST2, sbx: src });
});

dbTest('a durable snapshot is billed past its sandbox\'s delete; one that is not stops with it', async () => {
  const { snapshotSettleCtx, settleSnapshotTx } = await import('../snapshotMetering');
  const src = await runningSandbox(ORG);
  const durable = await snapshotRow(src, { durable: true, host: HOST, uniqueBytes: 1 << 30, ageMs: 3_600_000 });
  const plain = await snapshotRow(src, { durable: false, host: HOST, uniqueBytes: 1 << 30, ageMs: 3_600_000 });
  await deleteSandboxRow(src, 1_800_000); // deleted 30 min ago, both snapshots taken an hour ago
  const ctx = await snapshotSettleCtx([ORG]);
  expect(ctx).not.toBeNull();
  const now = Date.now();
  const { db } = await import('../db/client');
  await db.transaction(async (tx) => { await settleSnapshotTx(tx, durable, now, ctx!); await settleSnapshotTx(tx, plain, now, ctx!); });
  const rows = await pg!`SELECT id, (EXTRACT(EPOCH FROM billed_through) * 1000)::bigint AS through FROM snapshots WHERE id IN (${durable}, ${plain})`;
  const through = Object.fromEntries((rows as any[]).map((r) => [r.id, Number(r.through)]));
  expect(Math.abs(through[durable] - now)).toBeLessThan(2_000);                  // up to now
  expect(Math.abs(through[plain] - (now - 1_800_000))).toBeLessThan(2_000);      // up to the sandbox's delete
});

dbTest("the org's snapshot count keeps a durable snapshot of a deleted sandbox, not one that went with it", async () => {
  const { countUserSnapshots } = await import('../snapshotLimits');
  const src = await runningSandbox(ORG);
  await snapshotRow(src, { durable: true, host: HOST });
  await snapshotRow(src, { durable: false, host: HOST });
  const live = await runningSandbox(ORG);
  const { db } = await import('../db/client');
  const before = await countUserSnapshots(db, live, ORG);
  await deleteSandboxRow(src);
  const after = await countUserSnapshots(db, live, ORG);
  expect(before.org - after.org).toBe(1);   // only the plain one stopped counting
});

dbTest('on a host whose agent predates durable snapshots, a snapshot is taken as before: not durable', async () => {
  asOrg = ORG;
  const sbx = await runningSandbox(ORG, OLDAGENT);
  const host = finishSnapshots(sbx);
  const res = await post(`/${sbx}/snapshot`, {});
  await host.done();
  const body = await res.json() as any;
  expect(res.status, JSON.stringify(body)).toBe(200);
  const [row] = await pg!`SELECT durable FROM snapshots WHERE id = ${body.id}`;
  expect(row.durable).toBe(false);
  expect('durable' in (host.payloads[0] ?? {})).toBe(false);
});

dbTest('a snapshot whose host is gone answers 410 snapshot_gone, not a retry forever', async () => {
  asOrg = ORG;
  const src = await runningSandbox(ORG);
  const snap = await snapshotRow(src, { durable: true, host: GONE });
  await deleteSandboxRow(src);
  const res = await post('/from-snapshot', { snapshot_id: snap });
  expect([res.status, (await res.json() as any).code]).toEqual([410, 'snapshot_gone']);
});

dbTest('DELETE by id of a snapshot that went with its sandbox is not found, as GET is, and tells no host', async () => {
  asOrg = ORG;
  const src = await runningSandbox(ORG);
  const snap = await snapshotRow(src, { durable: false, host: HOST });
  await deleteSandboxRow(src);
  const del = await app.request(`/v1/sandboxes/snapshots/${snap}`, { method: 'DELETE' });
  expect([del.status, (await del.json() as any).code]).toEqual([404, 'snapshot_not_found']);
  expect((await pg!`SELECT 1 FROM host_commands WHERE op = 'snapshot.delete' AND payload->>'snapshotId' = ${snap}`).length).toBe(0);
});

dbTest('the soft-delete purge keeps a sandbox row past retention while it anchors a durable snapshot', async () => {
  const { purgeSoftDeletedSandboxes } = await import('../reconciler');
  const anchor = await runningSandbox(ORG);
  const durable = await snapshotRow(anchor, { durable: true, host: HOST });
  const plain = await runningSandbox(ORG);
  await snapshotRow(plain, { durable: false, host: HOST });
  for (const id of [anchor, plain]) await deleteSandboxRow(id, 40 * 86_400_000);   // 40 days ago: past the 30-day retention
  await purgeSoftDeletedSandboxes({ batch: 500 });
  expect((await pg!`SELECT 1 FROM sandboxes WHERE id = ${anchor}`).length).toBe(1);
  expect((await pg!`SELECT 1 FROM snapshots WHERE id = ${durable}`).length).toBe(1);
  expect((await pg!`SELECT 1 FROM sandboxes WHERE id = ${plain}`).length).toBe(0);    // the rest is purged as before
});
