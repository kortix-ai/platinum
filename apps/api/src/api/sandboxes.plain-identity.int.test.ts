// Real-DB coverage for the unkeyed cold-only identity-at-INSERT path.
import { beforeAll, afterAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { db } from '../db/client';
import { hosts, sandboxes } from '../db/schema';
import { K, setConfig } from '../config';
import * as scheduler from '../scheduler';
import * as commands from '../hostCommandPolicy';
import * as wake from '../commandWake';
import * as baker from '../seedBaker';
import { flushAudit } from '../audit';
import { sandboxesRoute } from './sandboxes';

const pg = intPg();
let org = '', host = '', tpl = '', seq = 0, role = 'org';
const templateName = `plain-identity-${process.pid}`;
const keys = [K.ORG_OVERRIDES, K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX, K.BILLING_ENFORCED];
let saved: any[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role, orgId: org, scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
const name = () => `plain-${process.pid}-${++seq}`;
const create = (n = name(), extra: Record<string, unknown> = {}, key?: string) => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) },
  body: JSON.stringify({ template: templateName, name: n, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false, ...extra }),
});
async function counts() {
  const [r] = await pg`SELECT
    (SELECT count(*)::int FROM sandboxes WHERE org_id = ${org}) AS boxes,
    (SELECT count(*)::int FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})) AS anchors,
    (SELECT count(*)::int FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})) AS commands,
    (SELECT count(*)::int FROM sandbox_spawn_admissions WHERE org_id = ${org}) AS admissions`;
  return r;
}
function observeReads() {
  let facts = 0, names = 0;
  const real = db.transaction.bind(db);
  const spy = spyOn(db, 'transaction').mockImplementation(((fn: any, ...rest: any[]) => real(async (tx: any) => {
    const select = tx.select.bind(tx);
    tx.select = (projection: any) => {
      const q = select(projection), from = q.from.bind(q);
      q.from = (table: any) => {
        if (table === hosts && projection?.secretPolicyV) facts++;
        if (table === sandboxes && projection?.id) names++;
        return from(table);
      };
      return q;
    };
    return fn(tx);
  }, ...rest)) as any);
  return { spy, facts: () => facts, names: () => names };
}

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); host = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  tpl = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET org_id = ${org}, name = ${templateName}, manifest_s3_key = ${`templates/${tpl}/manifest.json`} WHERE id = ${tpl}`;
  await pg`UPDATE hosts SET cpu_total = 1000, ram_total_mb = 1048576, disk_total_gb = 100000,
    proxy_reachable = true, last_heartbeat = now(), metadata = ${pg.json({ s3Configured: true, cpu_used_pct: 1, mem_used_pct: 1, load1: 0, netPolicyV: 0 })} WHERE id = ${host}`;
  saved = await pg`SELECT key, value FROM app_config WHERE key = ANY(${keys})`;
  await setConfig(K.ORG_OVERRIDES, { ...(saved.find((r) => r.key === K.ORG_OVERRIDES)?.value ?? {}), [org]: { tier: 'enterprise', inflight: 1000 } }, 'plain-identity-test');
  for (const key of keys.filter((k) => k !== K.ORG_OVERRIDES)) await setConfig(key, key !== K.BILLING_ENFORCED, 'plain-identity-test');
});
afterAll(async () => {
  if (!DB_READY) return pg.end();
  await flushAudit();
  await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${org}`;
  await pg`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg, org);
  for (const key of keys) {
    const row = saved.find((r) => r.key === key);
    if (row) await setConfig(key, row.value, 'plain-identity-restore');
    else await pg`DELETE FROM app_config WHERE key = ${key}`;
  }
  await pg.end();
});

dbTest('plain create positively skips all three advisory probes; wake sees committed row, anchor and command', async () => {
  const reads = observeReads(), cid = spyOn(scheduler, 'placeReserved');
  const observations: Promise<any>[] = [];
  const signal = spyOn(wake, 'wakeHost').mockImplementation((h) => {
    observations.push(pg`SELECT s.id FROM sandboxes s JOIN sandbox_billing_watermark w ON w.sandbox_id = s.id
      JOIN host_commands c ON c.sandbox_id = s.id WHERE s.org_id = ${org} AND s.host_id = ${h}`.execute());
  });
  try {
    const r = await create(); expect(r.status, await r.clone().text()).toBe(201);
    expect(reads.facts()).toBe(0); expect(reads.names()).toBe(0); expect(cid).not.toHaveBeenCalled();
    expect(observations).toHaveLength(1); expect((await observations[0]).length).toBeGreaterThan(0);
    expect((await counts()).admissions).toBe(0);
  } finally { signal.mockRestore(); cid.mockRestore(); reads.spy.mockRestore(); }
});

for (const concurrent of [false, true]) dbTest(`name unique index arbitrates concurrent=${concurrent} without orphan writes`, async () => {
  const n = name(), reads = observeReads(), before = await counts();
  const [capacity] = await pg`SELECT cpu_allocated::int AS cpu FROM hosts WHERE id = ${host}`;
  try {
    const responses = concurrent ? await Promise.all([create(n), create(n)]) : [await create(n), await create(n)];
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await responses.find((r) => r.status === 409)!.json()).toMatchObject({ code: 'name_taken', name: n });
    expect(reads.facts()).toBe(0); expect(reads.names()).toBe(0);
    expect(await counts()).toEqual({ boxes: before.boxes + 1, anchors: before.anchors + 1, commands: before.commands + 1, admissions: 0 });
    expect((await pg`SELECT cpu_allocated::int AS cpu FROM hosts WHERE id = ${host}`)[0].cpu).toBe(capacity.cpu + 1);
    const recovery = await create(); expect(recovery.status, await recovery.clone().text()).toBe(201);
  } finally { reads.spy.mockRestore(); }
});

dbTest('first CID conflict rolls back; retry uses original allocator plus fresh host and name reads', async () => {
  const winner = await makeSandbox(pg, { orgId: org, templateId: tpl, hostId: host });
  await pg`UPDATE sandboxes SET vsock_cid = 250100 WHERE id = ${winner}`;
  const before = await counts(), reads = observeReads(), cid = spyOn(scheduler, 'placeReserved');
  const reserve = scheduler.reserveHost;
  let random: ReturnType<typeof spyOn> | undefined;
  const reservation = spyOn(scheduler, 'reserveHost').mockImplementation(async (...args) => {
    const r = await reserve(...args); expect(r?.id).toBe(host);
    random = spyOn(Math, 'random').mockReturnValue(0.75).mockReturnValueOnce(0.25);
    return r;
  });
  try {
    const r = await create(); expect(r.status, await r.clone().text()).toBe(201);
    const id = (await r.json() as any).id;
    expect(cid).toHaveBeenCalledTimes(1); expect(reads.facts()).toBe(1); expect(reads.names()).toBe(1);
    expect((await pg`SELECT vsock_cid FROM sandboxes WHERE id = ${id}`)[0].vsock_cid).toBe(750100);
    expect(await counts()).toEqual({ boxes: before.boxes + 1, anchors: before.anchors + 1, commands: before.commands + 1, admissions: 0 });
  } finally { random?.mockRestore(); reservation.mockRestore(); cid.mockRestore(); reads.spy.mockRestore(); }
});

dbTest('INSERT sees host region and trigger-stamped placed_pool changed after reservation', async () => {
  const original = scheduler.reserveHost;
  const reserve = spyOn(scheduler, 'reserveHost').mockImplementation(async (...args) => {
    const r = await original(...args); expect(r?.id).toBe(host);
    await pg`UPDATE hosts SET region = 'test-fresh-region', pool = 'test-fresh-pool' WHERE id = ${host}`;
    return r;
  });
  try {
    const r = await create(); expect(r.status, await r.clone().text()).toBe(201);
    const body = await r.json() as any;
    expect((await pg`SELECT region, placed_pool FROM sandboxes WHERE id = ${body.id}`)[0])
      .toMatchObject({ region: 'test-fresh-region', placed_pool: 'test-fresh-pool' });
    expect(body.placed_pool).toBe('test-fresh-pool');
  } finally { reserve.mockRestore(); await pg`UPDATE hosts SET region = 'fr-par', pool = 'general' WHERE id = ${host}`; }
});

for (const gate of ['keyed', 'admin', 'locked', 'uncollapsed'] as const) dbTest(`excluded ${gate} keeps original fresh identity reads`, async () => {
  const reads = observeReads(), cid = spyOn(scheduler, 'placeReserved');
  if (gate === 'admin') role = 'admin';
  if (gate === 'locked') await setConfig(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, false, 'plain-identity-test');
  if (gate === 'uncollapsed') await setConfig(K.COLLAPSE_SPAWN_TX, false, 'plain-identity-test');
  try {
    const n = name(), r = await create(n, {}, gate === 'keyed' ? n : undefined);
    expect(r.status, await r.clone().text()).toBe(201);
    expect(reads.facts()).toBe(1); expect(reads.names()).toBe(1); expect(cid).toHaveBeenCalledTimes(1);
  } finally {
    role = 'org'; await setConfig(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, true, 'plain-identity-test');
    await setConfig(K.COLLAPSE_SPAWN_TX, true, 'plain-identity-test'); cid.mockRestore(); reads.spy.mockRestore();
  }
});

dbTest('policy-bearing unkeyed create reads capabilities and still fails closed', async () => {
  const reads = observeReads(), cid = spyOn(scheduler, 'placeReserved'), before = await counts();
  try {
    const r = await create(name(), { network: { allow_out: ['example.com'] }, allow_internet_access: false });
    expect(r.status, await r.clone().text()).toBe(503);
    expect(await r.json()).toMatchObject({ code: 'network_policy_unsupported' });
    expect(reads.facts()).toBe(1); expect(cid).toHaveBeenCalledTimes(1); expect(await counts()).toEqual(before);
  } finally { cid.mockRestore(); reads.spy.mockRestore(); }
});

dbTest('snapshot-configured template keeps host inventory read even for cold fallback', async () => {
  const real = baker.snapshotConfigForTemplate;
  const snapshot = spyOn(baker, 'snapshotConfigForTemplate').mockImplementation((n, id) => id === tpl
    ? { snapshotName: 'not-present', cpu: 1, ramMb: 512, diskGb: 2 } as any : real(n, id));
  const reads = observeReads(), cid = spyOn(scheduler, 'placeReserved');
  try {
    const r = await create(); expect(r.status, await r.clone().text()).toBe(201);
    expect(reads.facts()).toBe(1); expect(cid).toHaveBeenCalledTimes(1);
    const id = (await r.json() as any).id;
    expect((await pg`SELECT op FROM host_commands WHERE sandbox_id = ${id}`)[0].op).toBe('sandbox.create');
  } finally { cid.mockRestore(); reads.spy.mockRestore(); snapshot.mockRestore(); }
});

dbTest('connection loss before body completion retries original path, without double writes', async () => {
  const original = commands.enqueueHostCommand, reads = observeReads(), before = await counts();
  let calls = 0;
  const enqueue = spyOn(commands, 'enqueueHostCommand').mockImplementation(async (...args) => {
    if (++calls === 1) throw Object.assign(new Error('precommit connection ended'), { code: 'CONNECTION_CLOSED' });
    return original(...args);
  });
  try {
    const r = await create(); expect(r.status, await r.clone().text()).toBe(201);
    expect(calls).toBe(2); expect(reads.facts()).toBe(1);
    expect(await counts()).toEqual({ boxes: before.boxes + 1, anchors: before.anchors + 1, commands: before.commands + 1, admissions: 0 });
  } finally { enqueue.mockRestore(); reads.spy.mockRestore(); }
});

for (const landed of [false, true]) dbTest(`lost COMMIT acknowledgement landed=${landed} is not retried or woken`, async () => {
  const real = commands.enqueueHostCommand, before = await counts();
  let calls = 0;
  const wrapper = spyOn(commands, 'enqueueHostCommand').mockImplementation(async (args, tx, dispatch) => {
    calls++;
    const send = tx!.send.bind(tx);
    tx!.send = async (queries: any, opts: any) => {
      expect(opts?.commit).toBe(true);
      if (landed) await send(queries, opts);
      throw Object.assign(new Error('commit acknowledgement lost'), { code: 'CONNECTION_CLOSED' });
    };
    return real(args, tx, dispatch);
  });
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    const r = await create(); expect(r.status).toBe(500); expect(calls).toBe(1);
    expect(signal).not.toHaveBeenCalled();
    expect(await counts()).toEqual({ boxes: before.boxes + Number(landed), anchors: before.anchors + Number(landed), commands: before.commands + Number(landed), admissions: 0 });
  } finally { signal.mockRestore(); wrapper.mockRestore(); }
});

for (const retryable of [false, true]) dbTest(`terminal failure retryable=${retryable} drains and preserves row atomicity`, async () => {
  const original = commands.enqueueHostCommand, before = await counts(), reads = observeReads();
  let calls = 0;
  const enqueue = spyOn(commands, 'enqueueHostCommand').mockImplementation(async (args, tx, dispatched) => {
    if (++calls === 1) await tx!.execute((await import('drizzle-orm')).sql.raw(`DO $$ BEGIN RAISE EXCEPTION 'identity terminal test' USING ERRCODE = '${retryable ? '40001' : '22012'}'; END $$`));
    return original(args, tx, dispatched);
  });
  try {
    const r = await create(); expect(r.status, await r.clone().text()).toBe(retryable ? 201 : 500);
    expect(calls).toBe(retryable ? 2 : 1); expect(reads.facts()).toBe(retryable ? 1 : 0);
    expect(await counts()).toEqual({ boxes: before.boxes + Number(retryable), anchors: before.anchors + Number(retryable), commands: before.commands + Number(retryable), admissions: 0 });
    const recovery = await create(); expect(recovery.status, await recovery.clone().text()).toBe(201);
  } finally { enqueue.mockRestore(); reads.spy.mockRestore(); }
});
