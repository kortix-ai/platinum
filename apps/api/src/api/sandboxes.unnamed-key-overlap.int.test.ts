// Real-DB regression coverage: unnamed keyed requests use bounded key/gate overlap.
// Keys stay stable across retries without manufacturing a sandbox name.
import { beforeAll, beforeEach, afterAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { db } from '../db/client';
import { hosts, sandboxes, sandboxIdempotencyKeys } from '../db/schema';
import { K, setConfig } from '../config';
import * as scheduler from '../scheduler';
import * as commands from '../hostCommandPolicy';
import * as wake from '../commandWake';
import * as baker from '../seedBaker';
import * as admission from '../spawnInflightGate';
import * as orm from 'drizzle-orm';
import { publishRequestPoolMax, requestPoolMax } from '../db/poolSize';
import { flushAudit } from '../audit';
import { sandboxesRoute } from './sandboxes';

import { __resetBucketsForTest } from '../rateLimit';
beforeEach(() => __resetBucketsForTest());
const pg = intPg();
let org = '', host = '', tpl = '', seq = 0, role = 'org';
const actor = `unnamed_overlap_actor_${process.pid}`;
const templateName = `unnamed-overlap-${process.pid}`;
const keys = [K.ORG_OVERRIDES, K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX, K.BILLING_ENFORCED];
let saved: any[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role, orgId: org, scopes: undefined, apiKeyId: actor }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
const name = () => `plain-${process.pid}-${++seq}`;
const create = (n = name(), extra: Record<string, unknown> = {}, key?: string) => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key ?? n },
  body: JSON.stringify({ template: templateName, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false, ...extra }),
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
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name) VALUES (${actor}, ${org}, ${actor + process.pid}, ${actor + process.pid}, '["*"]'::jsonb, 'overlap')`;
  saved = await pg`SELECT key, value FROM app_config WHERE key = ANY(${keys})`;
  await setConfig(K.ORG_OVERRIDES, { ...(saved.find((r) => r.key === K.ORG_OVERRIDES)?.value ?? {}), [org]: { tier: 'enterprise', inflight: 1000 } }, 'unnamed-overlap-test');
  for (const key of keys.filter((k) => k !== K.ORG_OVERRIDES)) await setConfig(key, key !== K.BILLING_ENFORCED, 'unnamed-overlap-test');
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
  await pg`DELETE FROM api_keys WHERE org_id = ${org}`;
  await cleanupOrg(pg, org);
  for (const key of keys) {
    const row = saved.find((r) => r.key === key);
    if (row) await setConfig(key, row.value, 'unnamed-overlap-restore');
    else await pg`DELETE FROM app_config WHERE key = ${key}`;
  }
  await pg.end();
});

const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; };
const bounded = (p: Promise<unknown>) => Promise.race([p, Bun.sleep(2500).then(() => { throw new Error('overlap barrier not reached'); })]);
function keyReplies(hook: (rows: any[]) => Promise<void>) {
  const real = db.transaction.bind(db);
  return spyOn(db, 'transaction').mockImplementation(((fn: any, ...rest: any[]) => real(async (tx: any) => {
    const select = tx.select.bind(tx);
    tx.select = (...args: any[]) => {
      const q = select(...args), from = q.from.bind(q);
      q.from = (table: any) => {
        const b = from(table);
        if (table === sandboxIdempotencyKeys) {
          const limit = b.limit.bind(b);
          b.limit = (...ns: any[]) => {
            const l = limit(...ns), prepare = l._prepare.bind(l);
            l._prepare = (...ps: any[]) => {
              const p = prepare(...ps), mapper = p.customResultMapper;
              p.customResultMapper = async (rows: any[]) => {
                const mapped = mapper ? mapper(rows) : rows.map(r => (orm as any).mapResultRow(p.fields, r, p.joinsNotNullableMap));
                await hook(mapped); return mapped;
              }; return p;
            }; return l;
          };
        }
        return b;
      }; return q;
    }; return fn(tx);
  }, ...rest)) as any);
}

for (const gate of ['admission', 'reservation'] as const) dbTest(`key reply executes while ${gate} held, no writes until both join`, async () => {
  const entered = deferred(), release = deferred(), keySeen = deferred(), before = await counts();
  const original = gate === 'admission' ? admission.admitInflight : scheduler.reserveHost;
  const hold = spyOn((gate === 'admission' ? admission : scheduler) as any, gate === 'admission' ? 'admitInflight' : 'reserveHost').mockImplementation((async (...args: any[]) => {
    const r = await (original as any)(...args); entered.resolve(); await release.promise; return r;
  }) as any);
  const cid = spyOn(scheduler, 'placeReserved');
  const keys = keyReplies(async () => { keySeen.resolve(); });
  const pending = Promise.resolve(create()).then(async r => { if (r.status !== 201) console.error("OVERLAP_RESPONSE", r.status, await r.clone().text()); return r; });
  try {
    await bounded(entered.promise); await bounded(keySeen.promise);
    expect((await counts()).boxes).toBe(before.boxes); expect((await counts()).commands).toBe(before.commands);
    release.resolve(); const r = await pending; expect(r.status, await r.clone().text()).toBe(201);
    expect(cid).not.toHaveBeenCalled();
    const id = (await r.clone().json() as any).id;
    expect((await pg`SELECT name FROM sandboxes WHERE id = ${id}`)[0].name).toBeNull();
    expect((await counts()).admissions).toBe(0);
  } finally { release.resolve(); await pending; keys.mockRestore(); hold.mockRestore(); cid.mockRestore(); }
});

for (const mode of ['deny', 'error', 'allow'] as const) dbTest(`key error drains, external admission ${mode} keeps precedence and returns capacity`, async () => {
  const before = await counts(), [capacity] = await pg`SELECT cpu_allocated::int AS n FROM hosts WHERE id = ${host}`;
  const keys = keyReplies(async () => { throw new Error('speculative-key-failure'); });
  const real = admission.admitInflight;
  const admit = spyOn(admission, 'admitInflight').mockImplementation(async (...args) => {
    if (mode === 'deny') return { admitted: false, kind: 'inflight', inflight: 1000, cap: 1000 } as any;
    if (mode === 'error') throw new Error('external-admission-failure');
    return real(...args);
  });
  try {
    const r = await create(); expect(r.status).toBe(mode === 'deny' ? 429 : 500);
    const text = await r.text(); expect(text).toContain(mode === 'deny' ? 'inflight' : mode === 'error' ? 'external-admission-failure' : 'speculative-key-failure');
    expect(await counts()).toEqual(before);
    expect((await pg`SELECT cpu_allocated::int AS n FROM hosts WHERE id = ${host}`)[0].n).toBe(capacity.n);
  } finally { admit.mockRestore(); keys.mockRestore(); }
  const recovery = await create(); expect(recovery.status, await recovery.clone().text()).toBe(201);
});

for (const error of ['40001', 'CONNECTION_CLOSED'] as const) dbTest(`key-only ${error} retry reuses external gates`, async () => {
  const real = scheduler.reserveHost, reserve = spyOn(scheduler, 'reserveHost').mockImplementation((...a) => real(...a));
  const admit = spyOn(admission, 'admitInflight'); let calls = 0;
  const keys = keyReplies(async () => { if (++calls === 1) throw Object.assign(new Error('retry key read'), { code: error }); });
  try {
    const r = await create(); expect(r.status, await r.clone().text()).toBe(201);
    expect(calls).toBe(2); expect(reserve).toHaveBeenCalledTimes(1); expect(admit).toHaveBeenCalledTimes(1);
    expect((await counts()).admissions).toBe(0);
  } finally { keys.mockRestore(); admit.mockRestore(); reserve.mockRestore(); }
});

for (const exclusion of ['disabled-cap', 'small-pool', 'uncollapsed', 'locked', 'snapshot'] as const) dbTest(`${exclusion} retains original key and identity wave`, async () => {
  const oldCap = process.env.PT_SPAWN_TX_MAX, oldPool = requestPoolMax();
  let snapshot: ReturnType<typeof spyOn> | undefined;
  if (exclusion === 'disabled-cap') process.env.PT_SPAWN_TX_MAX = '0';
  if (exclusion === 'small-pool') publishRequestPoolMax(2);
  if (exclusion === 'uncollapsed') await setConfig(K.COLLAPSE_SPAWN_TX, false, 'overlap-test');
  if (exclusion === 'locked') await setConfig(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, false, 'overlap-test');
  if (exclusion === 'snapshot') { const real = baker.snapshotConfigForTemplate; snapshot = spyOn(baker, 'snapshotConfigForTemplate').mockImplementation((n, id) => id === tpl ? { snapshotName: 'absent', cpu: 1, ramMb: 512, diskGb: 2 } as any : real(n, id)); }
  const reads = observeReads(), cid = spyOn(scheduler, 'placeReserved');
  try {
    const r = await create(); expect(r.status, await r.clone().text()).toBe(201);
    expect(reads.facts()).toBe(1); expect(reads.names()).toBe(0); expect(cid).toHaveBeenCalledTimes(1);
  } finally {
    if (oldCap === undefined) delete process.env.PT_SPAWN_TX_MAX; else process.env.PT_SPAWN_TX_MAX = oldCap;
    publishRequestPoolMax(oldPool); snapshot?.mockRestore(); cid.mockRestore(); reads.spy.mockRestore();
    await setConfig(K.COLLAPSE_SPAWN_TX, true, 'overlap-test'); await setConfig(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, true, 'overlap-test');
  }
});

for (const concurrent of [false, true]) dbTest(`unnamed key uniqueness concurrent=${concurrent} leaves one committed box`, async () => {
  const n = name(), before = await counts();
  const rs = concurrent ? await Promise.all([create(n), create(n)]) : [await create(n), await create(n)];
  expect(rs.map(r => r.status).sort()).toEqual([200, 201]);
  const bs = await Promise.all(rs.map(r => r.json() as any)); expect(bs[0].id).toBe(bs[1].id);
  expect(await counts()).toEqual({ boxes: before.boxes + 1, anchors: before.anchors + 1, commands: before.commands + 1, admissions: 0 });
});

for (const landed of [false, true]) dbTest(`ambiguous terminal COMMIT landed=${landed} never retries, wakes or releases capacity`, async () => {
  const original = commands.enqueueHostCommand, before = await counts();
  const [capacity] = await pg`SELECT cpu_allocated::int AS n FROM hosts WHERE id = ${host}`; let calls = 0;
  const enqueue = spyOn(commands, 'enqueueHostCommand').mockImplementation(async (args, tx, dispatch) => {
    calls++; const send = tx!.send.bind(tx);
    tx!.send = async (queries: any, opts: any) => { if (landed) await send(queries, opts); throw Object.assign(new Error('ambiguous commit'), { code: 'CONNECTION_CLOSED' }); };
    return original(args, tx, dispatch);
  });
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    const r = await create(); expect(r.status).toBe(500); expect(calls).toBe(1); expect(signal).not.toHaveBeenCalled();
    expect(await counts()).toEqual({ boxes: before.boxes + Number(landed), anchors: before.anchors + Number(landed), commands: before.commands + Number(landed), admissions: 0 });
    expect((await pg`SELECT cpu_allocated::int AS n FROM hosts WHERE id = ${host}`)[0].n).toBe(capacity.n + 1);
  } finally { enqueue.mockRestore(); signal.mockRestore(); }
});

for (const verdict of ['replay', 'mismatch', 'corpse'] as const) dbTest(`authoritative transaction key ${verdict} after optimistic miss`, async () => {
  const n = name(), first = await create(n); expect(first.status).toBe(201);
  const id = (await first.json() as any).id;
  const [savedKey] = await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${org} AND key = ${n} RETURNING *`;
  if (verdict === 'corpse') await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${id}`;
  const real = db.transaction.bind(db); let injected = false;
  const wrap = spyOn(db, 'transaction').mockImplementation((async (...args: any[]) => {
    if (!injected) {
      injected = true;
      await pg`INSERT INTO sandbox_idempotency_keys (org_id, actor_key, key, sandbox_id, request_hash, response)
        VALUES (${org}, ${actor}, ${n}, ${id}, ${verdict === 'mismatch' ? 'wrong-hash' : savedKey.request_hash}, ${savedKey.response ? pg.json(savedKey.response) : null})`;
    }
    return (real as any)(...args);
  }) as any);
  const before = await counts();
  try {
    const r = await create(n); expect(r.status, await r.clone().text()).toBe(verdict === 'mismatch' ? 422 : verdict === 'replay' ? 200 : 201);
    const b = await r.json() as any;
    if (verdict === 'replay') expect(b.id).toBe(id);
    if (verdict === 'corpse') expect(b.id).not.toBe(id);
    expect(await counts()).toEqual({ boxes: before.boxes + Number(verdict === 'corpse'), anchors: before.anchors + Number(verdict === 'corpse'), commands: before.commands + Number(verdict === 'corpse'), admissions: 0 });
  } finally { wrap.mockRestore(); }
});

dbTest('first CID collision retries fresh allocator without reacquiring external gates', async () => {
  const winner = await makeSandbox(pg, { orgId: org, templateId: tpl, hostId: host });
  await pg`UPDATE sandboxes SET vsock_cid = 250100 WHERE id = ${winner}`;
  const original = scheduler.reserveHost; let random: ReturnType<typeof spyOn> | undefined;
  const reserve = spyOn(scheduler, 'reserveHost').mockImplementation(async (...args) => {
    const r = await original(...args); random = spyOn(Math, 'random').mockReturnValue(0.75).mockReturnValueOnce(0.25); return r;
  });
  const cid = spyOn(scheduler, 'placeReserved'), admit = spyOn(admission, 'admitInflight'), reads = observeReads();
  try {
    const r = await create(); expect(r.status, await r.clone().text()).toBe(201);
    const id = (await r.json() as any).id;
    expect((await pg`SELECT vsock_cid FROM sandboxes WHERE id = ${id}`)[0].vsock_cid).toBe(750100);
    expect(cid).toHaveBeenCalledTimes(1); expect(reserve).toHaveBeenCalledTimes(1); expect(admit).toHaveBeenCalledTimes(1);
    expect(reads.facts()).toBe(1); expect(reads.names()).toBe(0);
  } finally { random?.mockRestore(); reads.spy.mockRestore(); admit.mockRestore(); cid.mockRestore(); reserve.mockRestore(); }
});

dbTest('bounded concurrent keyed creates complete with spare pool connections', async () => {
  const before = await counts();
  const rs = await Promise.race([
    Promise.all(Array.from({ length: 8 }, () => create())),
    Bun.sleep(5000).then((): never => { throw new Error('bounded create pool stalled'); }),
  ]);
  for (const r of rs) expect(r.status, await r.clone().text()).toBe(201);
  expect(await counts()).toEqual({ boxes: before.boxes + 8, anchors: before.anchors + 8, commands: before.commands + 8, admissions: 0 });
});

for (const denial of [false, true]) dbTest(`actual SQL key failure with gate denial=${denial} preserves external precedence`, async () => {
  const real = db.transaction.bind(db), before = await counts();
  const transaction = spyOn(db, 'transaction').mockImplementation(((fn: any, ...rest: any[]) => real(async (tx: any) => {
    const select = tx.select.bind(tx);
    tx.select = (projection: any) => select(projection?.requestHash && projection?.response
      ? { ...projection, sandboxId: orm.sql`(1/0)::text` } : projection);
    return fn(tx);
  }, ...rest)) as any);
  const admit = denial ? spyOn(admission, 'admitInflight').mockResolvedValue({ admitted: false, kind: 'inflight', inflight: 1000, cap: 1000 } as any) : undefined;
  try {
    const r = await create(); expect(r.status, await r.clone().text()).toBe(denial ? 429 : 500);
    expect(await counts()).toEqual(before);
  } finally { admit?.mockRestore(); transaction.mockRestore(); }
});

dbTest('unnamed replay rejects a changed request body', async () => {
  const key = name();
  const first = await create(key); expect(first.status).toBe(201);
  const before = await counts();
  const changed = await create(key, { ram_mb: 1024 });
  expect(changed.status).toBe(422);
  expect(await counts()).toEqual(before);
});

dbTest('unnamed idempotency key ownership remains actor scoped', async () => {
  const key = name(), other = `${actor}_other`;
  const first = await create(key); expect(first.status).toBe(201);
  const before = await counts();
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name)
    VALUES (${other}, ${org}, ${other}, ${other}, '["*"]'::jsonb, 'other actor')`;
  const otherApp = new Hono<{ Variables: { auth: any } }>();
  otherApp.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, scopes: undefined, apiKeyId: other }); await next(); });
  otherApp.route('/v1/sandboxes', sandboxesRoute);
  const second = await otherApp.request('/v1/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key },
    body: JSON.stringify({ template: templateName, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false }),
  });
  expect(second.status, await second.clone().text()).toBe(201);
  expect((await first.json() as any).id).not.toBe((await second.json() as any).id);
  expect(await counts()).toEqual({ boxes: before.boxes + 1, anchors: before.anchors + 1, commands: before.commands + 1, admissions: 0 });
});
