// Real-DB coverage for server-owned plain CREATE admission and host booking.
import { beforeAll, beforeEach, afterAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { db } from '../db/client';
import { hosts, sandboxes } from '../db/schema';
import * as config from '../config';
import { K, setConfig } from '../config';
import * as scheduler from '../scheduler';
import * as commands from '../hostCommandPolicy';
import * as wake from '../commandWake';
import * as seedBaker from '../seedBaker';
import { __resetBucketsForTest } from '../rateLimit';
import { flushAudit } from '../audit';
import { sandboxesRoute } from './sandboxes';

const pg = intPg();
let org = '', host = '', tpl = '', seq = 0, role = 'org';
const templateName = `terminal-gates-${process.pid}`;
let apiKey = 'key-terminal';
const keys = [K.ORG_OVERRIDES, K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX, K.BILLING_ENFORCED];
let saved: any[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role, orgId: org, scopes: undefined, apiKeyId: apiKey }); await next(); });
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

beforeEach(() => __resetBucketsForTest());
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); host = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  tpl = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET org_id = ${org}, name = ${templateName}, manifest_s3_key = ${`templates/${tpl}/manifest.json`} WHERE id = ${tpl}`;
  await pg`UPDATE hosts SET cpu_total = 1000, ram_total_mb = 1048576, disk_total_gb = 100000,
    proxy_reachable = true, last_heartbeat = now(), metadata = ${pg.json({ s3Configured: true, cpu_used_pct: 1, mem_used_pct: 1, load1: 0, netPolicyV: 0 })} WHERE id = ${host}`;
  saved = await pg`SELECT key, value FROM app_config WHERE key = ANY(${keys})`;
  await setConfig(K.ORG_OVERRIDES, { ...(saved.find((r) => r.key === K.ORG_OVERRIDES)?.value ?? {}), [org]: { tier: 'enterprise', inflight: 1000 } }, 'plain-identity-test');
  for (const key of [K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX, K.BILLING_ENFORCED]) await setConfig(key, key !== K.BILLING_ENFORCED, 'terminal-test');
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


async function resetUsage() {
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE org_id = ${org}`;
  await pg`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
  await pg`UPDATE hosts SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0 WHERE id = ${host}`;
  await setConfig(K.ORG_OVERRIDES, { [org]: { tier: 'enterprise', inflight: 1000 } }, 'terminal-test');
}

dbTest('terminal path skips external gates and commits real host, watermark, command before wake', async () => {
  const reserve = spyOn(scheduler, 'reserveHost');
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  const reads = observeReads();
  try {
    const r = await create(); expect(r.status, await r.clone().text()).toBe(201);
    const id = (await r.json() as any).id;
    expect(reserve).not.toHaveBeenCalled(); expect(reads.facts()).toBe(0);
    const [s] = await pg`SELECT s.host_id, s.region, s.placed_pool, c.payload, c.visibility_timeout_s,
      c.max_attempts FROM sandboxes s JOIN sandbox_billing_watermark w ON w.sandbox_id = s.id
      JOIN host_commands c ON c.sandbox_id = s.id WHERE s.id = ${id}`;
    expect(s.host_id).toBe(host); expect(s.placed_pool).toBe('general'); expect(s.region).toBe('fr-par');
    expect(s.payload.sandboxId).toBe(id); expect(s.payload.orgId).toBe(org);
    expect(s.visibility_timeout_s).toBeGreaterThanOrEqual(2400); expect(s.max_attempts).toBe(1);
    expect(signal).toHaveBeenCalledTimes(1); expect(signal).toHaveBeenCalledWith(host);
    expect((await counts()).admissions).toBe(0);
  } finally { signal.mockRestore(); reserve.mockRestore(); reads.spy.mockRestore(); }
});

// 2026-11-13 12:19:04Z prod (org 9SXKPT): POST /templates/:id/derive made a
// capture=stateful template and started its warm capture in the background,
// which publishes the template's snapshot config (statefulResolved.set). The
// create sent right after admitted terminally with no config, then read the
// config again inside the spawn transaction, found it, dropped plain identity,
// committed the sandbox and answered 500 "null is not an object (evaluating
// 'inserted.hostId')". The client got an error for a box that was running.
dbTest('a snapshot config published mid-create does not split the terminal path', async () => {
  await resetUsage(); const before = await counts();
  const real = seedBaker.snapshotConfigForTemplate;
  let inTx = false;
  const realTx = db.transaction.bind(db);
  const tx = spyOn(db, 'transaction').mockImplementation(((fn: any, ...rest: any[]) => { inTx = true; return realTx(fn, ...rest); }) as any);
  const cfg = spyOn(seedBaker, 'snapshotConfigForTemplate').mockImplementation(((name: string, id?: string) =>
    inTx && id === tpl
      ? { template: templateName, cpu: 1, ramMb: 512, diskGb: 2, snapshotName: `stateful-${tpl}`, stateful: true, templateId: tpl } as any
      : real(name, id)) as any);
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    const r = await create(); expect(r.status, await r.clone().text()).toBe(201);
    const id = (await r.json() as any).id;
    const [s] = await pg`SELECT host_id FROM sandboxes WHERE id = ${id}`;
    expect(s.host_id).toBe(host);
    expect(await counts()).toEqual({ boxes: before.boxes + 1, anchors: before.anchors + 1, commands: before.commands + 1, admissions: 0 });
  } finally { signal.mockRestore(); cfg.mockRestore(); tx.mockRestore(); }
});

// Same class: any admission input re-read later can move. An operator turning
// COLLAPSE_SPAWN_TX off while a terminal create is inside its transaction must
// not move its writes onto a path that never reads the placed host back.
dbTest('a spawn flag flipped mid-create does not split the terminal path', async () => {
  await resetUsage(); const before = await counts();
  const real = config.cfgBool;
  let inTx = false;
  const realTx = db.transaction.bind(db);
  const tx = spyOn(db, 'transaction').mockImplementation(((fn: any, ...rest: any[]) => { inTx = true; return realTx(fn, ...rest); }) as any);
  const flag = spyOn(config, 'cfgBool').mockImplementation(((key: string) =>
    inTx && key === K.COLLAPSE_SPAWN_TX ? false : real(key)) as any);
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    const r = await create(); expect(r.status, await r.clone().text()).toBe(201);
    const id = (await r.json() as any).id;
    const [s] = await pg`SELECT host_id FROM sandboxes WHERE id = ${id}`;
    expect(s.host_id).toBe(host);
    expect(await counts()).toEqual({ boxes: before.boxes + 1, anchors: before.anchors + 1, commands: before.commands + 1, admissions: 0 });
  } finally { signal.mockRestore(); flag.mockRestore(); tx.mockRestore(); }
});

dbTest('same-name race rolls back allocation, watermark, command and audit loser', async () => {
  await resetUsage(); const before = await counts(); const n = name();
  const rs = await Promise.all([create(n), create(n)]);
  expect(rs.map(r => r.status).sort()).toEqual([201,409]);
  expect(await counts()).toEqual({ boxes: before.boxes+1, anchors: before.anchors+1, commands: before.commands+1, admissions: 0 });
  expect((await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`)[0].cpu_allocated).toBe(1);
});

dbTest('concurrent final inflight slot counts fresh after waiting, including legacy admissions', async () => {
  await resetUsage();
  await setConfig(K.ORG_OVERRIDES, { [org]: { tier: 'enterprise', inflight: 1 } }, 'terminal-test');
  const rs = await Promise.all([create(), create(), create()]);
  expect(rs.map(r => r.status).sort()).toEqual([201,429,429]);
  await resetUsage();
  await setConfig(K.ORG_OVERRIDES, { [org]: { tier: 'enterprise', inflight: 1 } }, 'terminal-test');
  await pg`INSERT INTO sandbox_spawn_admissions (id, org_id, expires_at, cpu, ram_mb, disk_gb)
    VALUES (${`spa_test_${process.pid}`}, ${org}, now()+interval '60 seconds', 1, 512, 2)`;
  const before = await counts();
  const r = await create(); expect(r.status).toBe(429); expect((await r.json() as any).inflight).toBe(1);
  expect(await counts()).toEqual(before);
});

for (const [field, max] of [['maxTotalCpu', 1], ['maxTotalRamMb', 512], ['maxTotalDiskGb', 2]] as const) {
  dbTest(`resource boundary ${field} refuses contender with no downstream writes`, async () => {
    await resetUsage();
    await setConfig(K.ORG_OVERRIDES, { [org]: { tier: 'enterprise', inflight: 1000, [field]: max } }, 'terminal-test');
    const before = await counts();
    const rs = await Promise.all([create(), create()]);
    expect(rs.map(r => r.status).sort()).toEqual([201,429]);
    expect(await rs.find(r => r.status === 429)!.json()).toMatchObject({ code: 'pool_exceeded' });
    expect(await counts()).toEqual({ boxes: before.boxes+1, anchors: before.anchors+1, commands: before.commands+1, admissions: 0 });
  });
}

for (const table of ['host_commands', 'sandbox_billing_watermark']) dbTest(`${table} failure rolls back booking and all writes`, async () => {
  await resetUsage(); const before = await counts();
  await pg.unsafe(`CREATE FUNCTION terminal_test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected terminal write'; END $$`);
  await pg.unsafe(`CREATE TRIGGER terminal_test_refuse BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION terminal_test_refuse()`);
  try {
    const r = await create(); expect(r.status).toBe(500);
    expect(await counts()).toEqual(before);
    expect((await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`)[0].cpu_allocated).toBe(0);
  } finally {
    await pg.unsafe(`DROP TRIGGER terminal_test_refuse ON ${table}`);
    await pg.unsafe('DROP FUNCTION terminal_test_refuse()');
  }
});

dbTest('no capacity recompute is outside transaction and retries once with fresh admission', async () => {
  await resetUsage();
  await pg`UPDATE hosts SET cpu_allocated=cpu_total*10 WHERE id=${host}`;
  const reconcile = spyOn(scheduler, 'reconcileHostCapacity');
  try {
    const r = await create(); expect(r.status, await r.clone().text()).toBe(201);
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect((await counts()).admissions).toBe(0);
  } finally { reconcile.mockRestore(); }
});

dbTest('terminal checker leaves synchronous_commit on; legacy admission still counts mixed terminal rows', async () => {
  await resetUsage();
  const checker = await pg.begin(async t => {
    await t`SET LOCAL synchronous_commit=on`;
    await t`SELECT sandbox_spawn_terminal_check(${org}, 100, 1, 512, 2, 9999, 9999999, 99999)`;
    return (await t`SHOW synchronous_commit`)[0].synchronous_commit;
  });
  expect(checker).toBe('on');
  const r = await create(); expect(r.status).toBe(201);
  const [admission] = await pg`SELECT * FROM sandbox_spawn_admit_pool(${`spa_test_${process.pid}`}, ${org}, 1, 60, 1, 512, 2, 9999, 9999999, 99999)`;
  expect(admission.admitted).toBe(false); expect(admission.resource).toBe('inflight');
});

dbTest('non API-key retains external reservation; plain keyed miss books terminally', async () => {
  await resetUsage(); const reserve = spyOn(scheduler, 'reserveHost');
  try {
    apiKey = '';
    let r = await create(); expect(r.status).toBe(201); expect(reserve).toHaveBeenCalledTimes(1);
    apiKey = 'key-terminal';
    r = await create(name(), {}, `terminal-key-${process.pid}`); expect(r.status).toBe(201);
    expect(reserve).toHaveBeenCalledTimes(1);
  } finally { apiKey = 'key-terminal'; reserve.mockRestore(); }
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
    expect(calls).toBe(2); expect(reads.facts()).toBe(0);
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
    expect(calls).toBe(retryable ? 2 : 1); expect(reads.facts()).toBe(0);
    expect(await counts()).toEqual({ boxes: before.boxes + Number(retryable), anchors: before.anchors + Number(retryable), commands: before.commands + Number(retryable), admissions: 0 });
    const recovery = await create(); expect(recovery.status, await recovery.clone().text()).toBe(201);
  } finally { enqueue.mockRestore(); reads.spy.mockRestore(); }
});

dbTest('CID conflict rolls back terminal booking and retries with newly drawn identity', async () => {
  await resetUsage();
  const winner = await makeSandbox(pg, { orgId: org, templateId: tpl, hostId: host });
  await pg`UPDATE sandboxes SET state='stopped', vsock_cid=250100 WHERE id=${winner}`;
  const before = await counts();
  const random = spyOn(Math, 'random').mockReturnValue(0.75).mockReturnValueOnce(0.25);
  try {
    const r = await create(); expect(r.status, await r.clone().text()).toBe(201);
    const id = (await r.json() as any).id;
    expect((await pg`SELECT vsock_cid FROM sandboxes WHERE id=${id}`)[0].vsock_cid).toBe(750100);
    expect((await pg`SELECT cpu_allocated FROM hosts WHERE id=${host}`)[0].cpu_allocated).toBe(1);
    expect(await counts()).toEqual({ boxes: before.boxes+1, anchors: before.anchors+1, commands: before.commands+1, admissions: 0 });
  } finally { random.mockRestore(); }
});

dbTest('classified checker error falls back after rollback, command failure never does', async () => {
  await resetUsage();
  const before = await counts(), reserve = spyOn(scheduler, 'reserveHost');
  const [{ source }] = await pg`SELECT pg_get_functiondef('sandbox_spawn_check_pool(text,integer,integer,integer,integer,bigint,bigint,bigint)'::regprocedure) AS source`;
  await pg.unsafe(`CREATE OR REPLACE FUNCTION sandbox_spawn_check_pool(p_org text,p_cap integer,p_cpu integer,p_ram_mb integer,p_disk_gb integer,p_max_cpu bigint,p_max_ram_mb bigint,p_max_disk_gb bigint)
    RETURNS TABLE (admitted boolean, inflight integer, resource text, used bigint, cap bigint)
    LANGUAGE plpgsql VOLATILE AS $$ BEGIN RAISE EXCEPTION 'injected checker failure'; END $$`);
  try {
    const r = await create(); expect(r.status, await r.clone().text()).toBe(201);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(await counts()).toEqual({ boxes: before.boxes+1, anchors: before.anchors+1, commands: before.commands+1, admissions: 0 });
  } finally { await pg.unsafe(source); reserve.mockRestore(); }
});

dbTest('denial priority is inflight before CPU before RAM before disk, even with no capacity and duplicate name', async () => {
  await resetUsage(); const n = name(); expect((await create(n)).status).toBe(201);
  await pg`UPDATE hosts SET cpu_allocated=cpu_total*10 WHERE id=${host}`;
  await setConfig(K.ORG_OVERRIDES, { [org]: { tier:'enterprise', inflight:1, maxTotalCpu:1, maxTotalRamMb:512, maxTotalDiskGb:2 } }, 'terminal-test');
  const before = await counts(); let r = await create(n); expect(r.status).toBe(429);
  expect(await r.json()).toMatchObject({ inflight:1 });
  await setConfig(K.ORG_OVERRIDES, { [org]: { tier:'enterprise', inflight:100, maxTotalCpu:1, maxTotalRamMb:512, maxTotalDiskGb:2 } }, 'terminal-test');
  r=await create(n); expect(r.status).toBe(429); expect(await r.json()).toMatchObject({ resource:'cpu' });
  expect(await counts()).toEqual(before);
});


dbTest('mixed terminal and legacy keyed contenders never exceed one shared pool', async () => {
  await resetUsage();
  await setConfig(K.ORG_OVERRIDES, { [org]: { tier: 'enterprise', inflight: 1000, maxTotalCpu: 3 } }, 'terminal-test');
  const before = await counts();
  const rs = await Promise.all(Array.from({ length: 10 }, (_, i) =>
    // Unnamed keyed requests deliberately retain legacy admission/reservation.
    create(name(), i % 2 ? { name: undefined } : {}, i % 2 ? `terminal-mixed-${process.pid}-${i}` : undefined)));
  expect(rs.filter(r => r.status === 201)).toHaveLength(3);
  expect(rs.filter(r => r.status === 429)).toHaveLength(7);
  expect(await counts()).toEqual({ boxes: before.boxes + 3, anchors: before.anchors + 3, commands: before.commands + 3, admissions: 0 });
  expect((await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`)[0].cpu_allocated).toBe(3);
});

dbTest('checker snapshot after a blocked org lock sees the just-committed sandbox', async () => {
  await resetUsage();
  let release!: () => void, locked!: () => void;
  const held = new Promise<void>(r => { locked = r; });
  const until = new Promise<void>(r => { release = r; });
  const owner = pg.begin(async t => {
    await t`SELECT pg_advisory_xact_lock(hashtext(${`sbx-admit:${org}`}))`;
    locked();
    await until;
    // Commit a legacy admission -> sandbox transition while the contender's
    // outer SELECT already has a snapshot. The VOLATILE checker must refresh it.
    await t`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb)
      VALUES (${`sbx_terminal_lock_${process.pid}`}, ${org}, ${tpl}, ${host}, 'provisioning', 1, 512, 2)`;
  });
  await held;
  let checked: Promise<any> | undefined;
  try {
    checked = pg`SELECT * FROM sandbox_spawn_check_pool(${org}, 1, 1, 512, 2, 9999, 9999999, 99999)`.execute();
    checked.catch(() => {});
    let waiting = false;
    const deadline = Date.now() + 2000;
    while (!waiting && Date.now() < deadline) {
      const [r] = await pg`SELECT EXISTS (SELECT 1 FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted
          AND objid = (hashtext(${`sbx-admit:${org}`})::bigint & 4294967295)::oid) AS waiting`;
      waiting = r.waiting;
    }
    expect(waiting).toBe(true);
    release(); await owner;
    const [r] = await checked;
    expect(r.admitted).toBe(false); expect(r.inflight).toBe(1); expect(r.resource).toBe('inflight');
  } finally { release(); await owner; await checked; }
});

// Missing name is a supported CREATE shape, not a different admission policy.
const createUnnamed = (key?: string) => create(name(), { name: undefined }, key);
dbTest('unnamed terminal create persists NULL name and real host before one wake', async () => {
  await resetUsage(); const before = await counts();
  const reserve = spyOn(scheduler, 'reserveHost'), reads = observeReads();
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    const r = await createUnnamed(); expect(r.status, await r.clone().text()).toBe(201);
    const id = (await r.json() as any).id;
    expect(reserve).not.toHaveBeenCalled(); expect(reads.facts()).toBe(0);
    const [row] = await pg`SELECT s.name, s.host_id, s.region, c.payload FROM sandboxes s
      JOIN sandbox_billing_watermark w ON w.sandbox_id=s.id JOIN host_commands c ON c.sandbox_id=s.id WHERE s.id=${id}`;
    expect(row.name).toBeNull(); expect(row.host_id).toBe(host); expect(row.region).toBe('fr-par');
    expect(row.payload.sandboxId).toBe(id); expect(signal).toHaveBeenCalledTimes(1); expect(signal).toHaveBeenCalledWith(host);
    expect(await counts()).toEqual({ boxes: before.boxes+1, anchors: before.anchors+1, commands: before.commands+1, admissions: 0 });
  } finally { reserve.mockRestore(); reads.spy.mockRestore(); signal.mockRestore(); }
});
for (const table of ['host_commands', 'sandbox_billing_watermark']) dbTest(`unnamed ${table} failure rolls back booking and all writes`, async () => {
  await resetUsage(); const before = await counts();
  await pg.unsafe(`CREATE FUNCTION terminal_test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected terminal write'; END $$`);
  await pg.unsafe(`CREATE TRIGGER terminal_test_refuse BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION terminal_test_refuse()`);
  try {
    const r = await createUnnamed(); expect(r.status).toBe(500); expect(await counts()).toEqual(before);
    expect((await pg`SELECT cpu_allocated FROM hosts WHERE id=${host}`)[0].cpu_allocated).toBe(0);
  } finally { await pg.unsafe(`DROP TRIGGER terminal_test_refuse ON ${table}`); await pg.unsafe('DROP FUNCTION terminal_test_refuse()'); }
});
dbTest('unnamed CID collision retries fresh identity without leaking terminal allocation', async () => {
  await resetUsage(); const winner = await makeSandbox(pg, { orgId: org, templateId: tpl, hostId: host });
  await pg`UPDATE sandboxes SET state='stopped', vsock_cid=350100 WHERE id=${winner}`;
  const before = await counts(), random = spyOn(Math, 'random').mockReturnValue(0.85).mockReturnValueOnce(0.35);
  try {
    const r = await createUnnamed(); expect(r.status, await r.clone().text()).toBe(201);
    const id = (await r.json() as any).id;
    expect((await pg`SELECT vsock_cid FROM sandboxes WHERE id=${id}`)[0].vsock_cid).toBe(850100);
    expect((await pg`SELECT cpu_allocated FROM hosts WHERE id=${host}`)[0].cpu_allocated).toBe(1);
    expect(await counts()).toEqual({ boxes: before.boxes+1, anchors: before.anchors+1, commands: before.commands+1, admissions: 0 });
  } finally { random.mockRestore(); }
});
for (const boundary of ['inflight', 'maxTotalCpu', 'maxTotalRamMb', 'maxTotalDiskGb']) dbTest(`unnamed terminal and legacy keyed share ${boundary} boundary`, async () => {
  await resetUsage();
  const limit = boundary === 'maxTotalRamMb' ? 512 : boundary === 'maxTotalDiskGb' ? 2 : 1;
  await setConfig(K.ORG_OVERRIDES, { [org]: { tier: 'enterprise', inflight: 1000, [boundary]: limit } }, 'terminal-test');
  const before = await counts();
  const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => createUnnamed(i % 2 ? `unnamed-mixed-${boundary}-${process.pid}-${i}` : undefined)));
  expect(rs.filter(r => r.status === 201)).toHaveLength(1); expect(rs.filter(r => r.status === 429)).toHaveLength(5);
  expect(await counts()).toEqual({ boxes: before.boxes+1, anchors: before.anchors+1, commands: before.commands+1, admissions: 0 });
  expect((await pg`SELECT cpu_allocated FROM hosts WHERE id=${host}`)[0].cpu_allocated).toBe(1);
});
dbTest('unnamed keyed replay retains external reservation and one set of writes', async () => {
  await resetUsage(); const before = await counts(), reserve = spyOn(scheduler, 'reserveHost');
  try {
    const key = `unnamed-replay-${process.pid}`;
    const r = await createUnnamed(key); expect(r.status, await r.clone().text()).toBe(201);
    expect(reserve).toHaveBeenCalledTimes(1);
    const first = await r.json() as any, replay = await createUnnamed(key);
    expect(replay.status).toBe(200); expect((await replay.json() as any).id).toBe(first.id);
    expect(await counts()).toEqual({ boxes: before.boxes+1, anchors: before.anchors+1, commands: before.commands+1, admissions: 0 });
  } finally { reserve.mockRestore(); }
});
for (const landed of [false, true]) dbTest(`unnamed lost COMMIT acknowledgement landed=${landed} never retries or wakes`, async () => {
  await resetUsage(); const before = await counts(), real = commands.enqueueHostCommand; let calls = 0;
  const enqueue = spyOn(commands, 'enqueueHostCommand').mockImplementation(async (args, tx, dispatch) => {
    calls++; const send = tx!.send.bind(tx);
    tx!.send = async (queries: any, opts: any) => {
      expect(opts?.commit).toBe(true); if (landed) await send(queries, opts);
      throw Object.assign(new Error('commit acknowledgement lost'), { code: 'CONNECTION_CLOSED' });
    };
    return real(args, tx, dispatch);
  });
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    const r = await createUnnamed(); expect(r.status).toBe(500); expect(calls).toBe(1); expect(signal).not.toHaveBeenCalled();
    expect(await counts()).toEqual({ boxes: before.boxes+Number(landed), anchors: before.anchors+Number(landed), commands: before.commands+Number(landed), admissions: 0 });
  } finally { enqueue.mockRestore(); signal.mockRestore(); }
});

for (const verdict of ['replay', 'mismatch', 'corpse'] as const) dbTest(`terminal keyed ${verdict} after optimistic miss rolls back then resolves authoritatively`, async () => {
  await resetUsage();
  const n = name(), key = `terminal-hit-${n}`;
  const first = await create(n, {}, key); expect(first.status).toBe(201);
  const id = (await first.json() as any).id;
  const [savedKey] = await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id=${org} AND key=${key} RETURNING *`;
  if (verdict === 'corpse') await pg`UPDATE sandboxes SET state='deleted', deleted_at=now() WHERE id=${id}`;
  const real = db.transaction.bind(db); let injected = false, attempts = 0;
  const wrapper = spyOn(db, 'transaction').mockImplementation((async (...args: any[]) => {
    attempts++;
    if (!injected) {
      injected = true;
      await pg`INSERT INTO sandbox_idempotency_keys (org_id, actor_key, key, sandbox_id, request_hash, response)
        VALUES (${org}, ${savedKey.actor_key}, ${key}, ${id}, ${verdict === 'mismatch' ? 'wrong-hash' : savedKey.request_hash}, ${pg.json(savedKey.response)})`;
    }
    return (real as any)(...args);
  }) as any);
  const before = await counts(), [capacity] = await pg`SELECT cpu_allocated FROM hosts WHERE id=${host}`;
  try {
    const r = await create(n, {}, key);
    expect(r.status, await r.clone().text()).toBe(verdict === 'mismatch' ? 422 : verdict === 'replay' ? 200 : 201);
    const b = await r.json() as any;
    if (verdict === 'replay') expect(b.id).toBe(id);
    if (verdict === 'corpse') expect(b.id).not.toBe(id);
    // 3: the optimistic terminal attempt, the authoritative one, and the latter's host
    // reservation, which is its own one-round-trip transaction (scheduler.ts Reservation).
    expect(attempts).toBe(3);
    expect(await counts()).toEqual({ boxes:before.boxes+Number(verdict==='corpse'), anchors:before.anchors+Number(verdict==='corpse'), commands:before.commands+Number(verdict==='corpse'), admissions:0 });
    expect((await pg`SELECT cpu_allocated FROM hosts WHERE id=${host}`)[0].cpu_allocated).toBe(capacity.cpu_allocated+Number(verdict==='corpse'));
  } finally { wrapper.mockRestore(); }
});

dbTest('concurrent terminal keyed duplicate leaves one booking, command, watermark and key', async () => {
  await resetUsage(); const n=name(), before=await counts();
  const rs=await Promise.all(Array.from({length:8},()=>create(n,{},n)));
  expect(rs.filter(r=>r.status===201)).toHaveLength(1); expect(rs.filter(r=>r.status===200)).toHaveLength(7);
  const bodies=await Promise.all(rs.map(r=>r.json() as any)); expect(new Set(bodies.map(b=>b.id)).size).toBe(1);
  expect(await counts()).toEqual({boxes:before.boxes+1,anchors:before.anchors+1,commands:before.commands+1,admissions:0});
  expect((await pg`SELECT count(*)::int AS n FROM sandbox_idempotency_keys WHERE org_id=${org} AND key=${n}`)[0].n).toBe(1);
  expect((await pg`SELECT cpu_allocated FROM hosts WHERE id=${host}`)[0].cpu_allocated).toBe(1);
});

for (const landed of [false,true]) dbTest(`terminal keyed ambiguous COMMIT landed=${landed} is never retried or released`,async()=>{
  await resetUsage(); const before=await counts(), n=name(); let calls=0;
  const original=commands.enqueueHostCommand;
  const wrapper=spyOn(commands,'enqueueHostCommand').mockImplementation(async(args,tx,dispatch)=>{
    calls++; const send=tx!.send.bind(tx);
    tx!.send=async(queries:any,opts:any)=>{ if(landed) await send(queries,opts); throw Object.assign(new Error('keyed commit acknowledgement lost'),{code:'CONNECTION_CLOSED'}); };
    return original(args,tx,dispatch);
  });
  const signal=spyOn(wake,'wakeHost').mockImplementation(()=>{});
  try{
    const r=await create(n,{},n); expect(r.status).toBe(500); expect(calls).toBe(1); expect(signal).not.toHaveBeenCalled();
    expect(await counts()).toEqual({boxes:before.boxes+Number(landed),anchors:before.anchors+Number(landed),commands:before.commands+Number(landed),admissions:0});
    expect((await pg`SELECT count(*)::int AS n FROM sandbox_idempotency_keys WHERE org_id=${org} AND key=${n}`)[0].n).toBe(Number(landed));
    expect((await pg`SELECT cpu_allocated FROM hosts WHERE id=${host}`)[0].cpu_allocated).toBe(Number(landed));
  }finally{signal.mockRestore();wrapper.mockRestore();}
});

dbTest('terminal miss assertion is actor-scoped, not a global key guard',async()=>{
  await resetUsage(); const key=name();
  expect((await create(name(),{},key)).status).toBe(201);
  try { apiKey='key-terminal-other'; expect((await create(name(),{},key)).status).toBe(201); }
  finally { apiKey='key-terminal'; }
  expect((await pg`SELECT count(*)::int AS n FROM sandbox_idempotency_keys WHERE org_id=${org} AND key=${key}`)[0].n).toBe(2);
});

for (const retryable of [false,true]) dbTest(`terminal keyed downstream SQL failure retryable=${retryable} remains atomic`,async()=>{
  await resetUsage(); const before=await counts(), n=name(); let calls=0;
  const original=commands.enqueueHostCommand;
  const wrapper=spyOn(commands,'enqueueHostCommand').mockImplementation(async(args,tx,dispatch)=>{
    if(++calls===1) await tx!.execute((await import('drizzle-orm')).sql.raw(`DO $$ BEGIN RAISE EXCEPTION 'keyed terminal failure' USING ERRCODE='${retryable?'40001':'22012'}'; END $$`));
    return original(args,tx,dispatch);
  });
  try{
    const r=await create(n,{},n); expect(r.status,await r.clone().text()).toBe(retryable?201:500); expect(calls).toBe(retryable?2:1);
    expect(await counts()).toEqual({boxes:before.boxes+Number(retryable),anchors:before.anchors+Number(retryable),commands:before.commands+Number(retryable),admissions:0});
    expect((await pg`SELECT count(*)::int AS n FROM sandbox_idempotency_keys WHERE org_id=${org} AND key=${n}`)[0].n).toBe(Number(retryable));
    expect((await pg`SELECT cpu_allocated FROM hosts WHERE id=${host}`)[0].cpu_allocated).toBe(Number(retryable));
  }finally{wrapper.mockRestore();}
});

dbTest('terminal keyed CID collision rolls back key and booking before a fresh terminal attempt',async()=>{
  await resetUsage();
  const winner=await makeSandbox(pg,{orgId:org,templateId:tpl,hostId:host});
  await pg`UPDATE sandboxes SET state='stopped',vsock_cid=260100 WHERE id=${winner}`;
  const before=await counts(), n=name();
  const random=spyOn(Math,'random').mockReturnValue(0.76).mockReturnValueOnce(0.26), reserve=spyOn(scheduler,'reserveHost');
  try{
    const r=await create(n,{},n); expect(r.status,await r.clone().text()).toBe(201); const id=(await r.json() as any).id;
    expect(reserve).not.toHaveBeenCalled();
    expect((await pg`SELECT vsock_cid FROM sandboxes WHERE id=${id}`)[0].vsock_cid).toBe(760100);
    expect((await pg`SELECT cpu_allocated FROM hosts WHERE id=${host}`)[0].cpu_allocated).toBe(1);
    expect((await pg`SELECT count(*)::int AS n FROM sandbox_idempotency_keys WHERE org_id=${org} AND key=${n}`)[0].n).toBe(1);
    expect(await counts()).toEqual({boxes:before.boxes+1,anchors:before.anchors+1,commands:before.commands+1,admissions:0});
  }finally{random.mockRestore();reserve.mockRestore();}
});
