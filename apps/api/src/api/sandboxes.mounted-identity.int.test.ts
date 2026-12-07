// Mounted identity-at-INSERT uses real volume rows, writer checks and terminal command.
// Repeat the key/gate/rollback adversaries on this different write topology.
import { beforeAll, beforeEach, afterAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { db } from '../db/client';
import { hosts, sandboxes, sandboxIdempotencyKeys, volumeMounts } from '../db/schema';
import { K, setConfig } from '../config';
import * as scheduler from '../scheduler';
import * as commands from '../hostCommandPolicy';
import * as wake from '../commandWake';
import * as baker from '../seedBaker';
import * as admission from '../spawnInflightGate';
import * as sandboxEvents from '../sandboxEvents';
import * as orm from 'drizzle-orm';
import { newVolumeId, newCommitId } from '../vol/paths';
import { GUEST_VOL_CAP, sandboxMounts } from '../vol/mounts';
import { publishRequestPoolMax, requestPoolMax } from '../db/poolSize';
import { flushAudit } from '../audit';
import { sandboxesRoute } from './sandboxes';

import { __resetBucketsForTest } from '../rateLimit';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();
beforeEach(() => __resetBucketsForTest());
const pg = intPg();
let org = '', host = '', tpl = '', seq = 0, role = 'org';
const actor = `mounted_identity_actor_${process.pid}`;
let volume = '';
const fp = 'b'.repeat(64);
const templateName = `mounted-identity-${process.pid}`;
const keys = [K.ORG_OVERRIDES, K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX, K.BILLING_ENFORCED];
let saved: any[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role, orgId: org, scopes: undefined, apiKeyId: actor }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
const name = () => `plain-${process.pid}-${++seq}`;
const create = (n = name(), extra: Record<string, unknown> = {}, key?: string | null, suffix = '') => app.request('/v1/sandboxes' + suffix, {
  method: 'POST', headers: { 'content-type': 'application/json', ...(key === null ? {} : { 'idempotency-key': key ?? n }) },
  // These adversaries exercise the concrete-host external gates. Plain
  // required mounts now use the terminal plan; explicit private keeps this
  // fixture on the ordinary path (required-private-plan covers the new one).
  body: JSON.stringify({ template: templateName, name: n, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false, volumes: { '/a': { volume, share: 'private' }, '/b': { volume, share: 'private' } }, ...extra }),
});
async function counts() {
  const [r] = await pg`SELECT
    (SELECT count(*)::int FROM sandboxes WHERE org_id = ${org}) AS boxes,
    (SELECT count(*)::int FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})) AS anchors,
    (SELECT count(*)::int FROM volume_mounts WHERE org_id = ${org}) AS mounts,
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
  await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 1}'::jsonb, vol_v = 3, vol_config_fingerprint = ${fp} WHERE id = ${host}`;
  await pg`UPDATE templates SET guest_caps = ${pg.json([GUEST_VOL_CAP])}, guest_caps_at = now() WHERE id = ${tpl}`;
  volume = newVolumeId(); const head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, gateway_host_id, vol_format, commit_seq, sync_mode, region)
    VALUES (${volume}, ${org}, ${volume.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${fp}, ${host}, 2, 1, 'drive', 'fr-par')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
    VALUES (${head}, ${volume}, ${org}, 1, true, 'init', 'system', ${'a'.repeat(64)}, ${'e'.repeat(64)}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${volume}`;
  saved = await pg`SELECT key, value FROM app_config WHERE key = ANY(${keys})`;
  await setConfig(K.ORG_OVERRIDES, { ...(saved.find((r) => r.key === K.ORG_OVERRIDES)?.value ?? {}), [org]: { tier: 'enterprise', inflight: 1000 } }, 'key-overlap-test');
  for (const key of keys.filter((k) => k !== K.ORG_OVERRIDES)) await setConfig(key, key !== K.BILLING_ENFORCED, 'key-overlap-test');
});
afterAll(async () => {
  if (!DB_READY) return pg.end();
  await flushAudit();
  await pg`DELETE FROM volume_mounts WHERE org_id = ${org}`;
  await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${org}`;
  await pg`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
  await pg`DELETE FROM volume_commits WHERE org_id = ${org}`;
  await pg`DELETE FROM volumes WHERE org_id = ${org}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await pg`DELETE FROM api_keys WHERE org_id = ${org}`;
  await cleanupOrg(pg, org);
  for (const key of keys) {
    const row = saved.find((r) => r.key === key);
    if (row) await setConfig(key, row.value, 'key-overlap-restore');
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
    expect((await counts()).admissions).toBe(0);
    const id = (await r.json() as any).id;
    const [cmd] = await pg`SELECT payload FROM host_commands WHERE sandbox_id = ${id}`;
    expect(cmd.payload.volMounts.map((m: any) => m.mountPath).sort()).toEqual(['/a', '/b']);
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
    expect(reads.facts()).toBe(1); expect(reads.names()).toBe(1); expect(cid).toHaveBeenCalledTimes(1);
  } finally {
    if (oldCap === undefined) delete process.env.PT_SPAWN_TX_MAX; else process.env.PT_SPAWN_TX_MAX = oldCap;
    publishRequestPoolMax(oldPool); snapshot?.mockRestore(); cid.mockRestore(); reads.spy.mockRestore();
    await setConfig(K.COLLAPSE_SPAWN_TX, true, 'overlap-test'); await setConfig(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, true, 'overlap-test');
  }
});

for (const concurrent of [false, true]) dbTest(`key/name uniqueness concurrent=${concurrent} leaves one committed box`, async () => {
  const n = name(), before = await counts();
  const rs = concurrent ? await Promise.all([create(n), create(n)]) : [await create(n), await create(n)];
  expect(rs.map(r => r.status).sort()).toEqual([200, 201]);
  const bs = await Promise.all(rs.map(r => r.json() as any)); expect(bs[0].id).toBe(bs[1].id);
  expect(await counts()).toEqual({ boxes: before.boxes + 1, anchors: before.anchors + 1, commands: before.commands + 1, mounts: before.mounts + 2, admissions: 0 });
});

for (const landed of [false, true]) dbTest(`ambiguous terminal COMMIT landed=${landed} never retries, wakes or releases capacity`, async () => {
  const original = commands.enqueueSpawnAndCommit, before = await counts();
  const [capacity] = await pg`SELECT cpu_allocated::int AS n FROM hosts WHERE id = ${host}`; let calls = 0;
  const enqueue = spyOn(commands, 'enqueueSpawnAndCommit').mockImplementation(async (args, tx, dispatch) => {
    calls++; const send = tx!.send.bind(tx);
    tx!.send = async (queries: any, opts: any) => { if (landed) await send(queries, opts); throw Object.assign(new Error('ambiguous commit'), { code: 'CONNECTION_CLOSED' }); };
    return original(args, tx, dispatch);
  });
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    const r = await create(); expect(r.status).toBe(500); expect(calls).toBe(1); expect(signal).not.toHaveBeenCalled();
    expect(await counts()).toEqual({ boxes: before.boxes + Number(landed), anchors: before.anchors + Number(landed), commands: before.commands + Number(landed), mounts: before.mounts + 2 * Number(landed), admissions: 0 });
    expect((await pg`SELECT cpu_allocated::int AS n FROM hosts WHERE id = ${host}`)[0].n).toBe(capacity.n + 1);
  } finally { enqueue.mockRestore(); signal.mockRestore(); }
});

for (const verdict of ['replay', 'mismatch', 'corpse'] as const) dbTest(`authoritative transaction key ${verdict} after optimistic miss`, async () => {
  const n = name(), first = await create(n); expect(first.status).toBe(201);
  const id = (await first.json() as any).id;
  const [savedKey] = await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${org} AND key = ${n} RETURNING *`;
  if (verdict === 'corpse') {
    // A fully retired corpse, not a still-flushing deleted sandbox (which
    // correctly refuses reattachment before it reaches identity admission).
    await pg`UPDATE volume_mounts SET unmounted_at = now() WHERE sandbox_id = ${id}`;
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${id}`;
  }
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
    expect(await counts()).toEqual({ boxes: before.boxes + Number(verdict === 'corpse'), anchors: before.anchors + Number(verdict === 'corpse'), commands: before.commands + Number(verdict === 'corpse'), mounts: before.mounts + 2 * Number(verdict === 'corpse'), admissions: 0 });
  } finally { wrap.mockRestore(); }
});

dbTest('different keys racing one name return name_taken and release losing reservation', async () => {
  const n = name(), before = await counts(), [capacity] = await pg`SELECT cpu_allocated::int AS n FROM hosts WHERE id = ${host}`;
  const rs = await Promise.all([create(n, {}, n + '-a'), create(n, {}, n + '-b')]);
  expect(rs.map(r => r.status).sort()).toEqual([201, 409]);
  expect(await rs.find(r => r.status === 409)!.json()).toMatchObject({ code: 'name_taken', name: n });
  expect(await counts()).toEqual({ boxes: before.boxes + 1, anchors: before.anchors + 1, commands: before.commands + 1, mounts: before.mounts + 2, admissions: 0 });
  expect((await pg`SELECT cpu_allocated::int AS n FROM hosts WHERE id = ${host}`)[0].n).toBe(capacity.n + 1);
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
    expect(reads.facts()).toBe(1); expect(reads.names()).toBe(1);
  } finally { random?.mockRestore(); reads.spy.mockRestore(); admit.mockRestore(); cid.mockRestore(); reserve.mockRestore(); }
});

dbTest('bounded concurrent keyed creates complete with spare pool connections', async () => {
  const before = await counts();
  const rs = await Promise.race([
    Promise.all(Array.from({ length: 8 }, () => create())),
    Bun.sleep(5000).then((): never => { throw new Error('bounded create pool stalled'); }),
  ]);
  for (const r of rs) expect(r.status, await r.clone().text()).toBe(201);
  expect(await counts()).toEqual({ boxes: before.boxes + 8, anchors: before.anchors + 8, commands: before.commands + 8, mounts: before.mounts + 16, admissions: 0 });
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

for (const keyed of [false, true]) dbTest(`mounted identity keyed=${keyed} returns INSERT-time region and pool without advisory wave`, async () => {
  const reads = observeReads(), cid = spyOn(scheduler, 'placeReserved');
  const original = scheduler.reserveHost;
  const reserve = spyOn(scheduler, 'reserveHost').mockImplementation(async (...args) => {
    const r = await original(...args);
    if (r) await pg`UPDATE hosts SET region = 'us-test', pool = 'changed-after-reserve' WHERE id = ${r.id}`;
    return r;
  });
  try {
    const n = name(), r = await create(n, {}, keyed ? n : null);
    expect(r.status, await r.clone().text()).toBe(201);
    const b = await r.json() as any;
    const [row] = await pg`SELECT region, placed_pool FROM sandboxes WHERE id = ${b.id}`;
    expect(row).toMatchObject({ region: 'us-test', placed_pool: 'changed-after-reserve' });
    expect(b.placed_pool).toBe('changed-after-reserve');
    expect(reads.facts()).toBe(0); expect(reads.names()).toBe(0); expect(cid).not.toHaveBeenCalled();
  } finally {
    reserve.mockRestore(); cid.mockRestore(); reads.spy.mockRestore();
    await pg`UPDATE hosts SET region = 'fr-par', pool = 'general' WHERE id = ${host}`;
  }
});

dbTest('terminal mounted SQL failure rolls back all rows and preserves conservative reservation accounting', async () => {
  const before = await counts(), [capacity] = await pg`SELECT cpu_allocated::int AS n FROM hosts WHERE id = ${host}`;
  const original = commands.enqueueSpawnAndCommit;
  const enqueue = spyOn(commands, 'enqueueSpawnAndCommit').mockImplementation(async (args, tx, dispatch) => {
    await tx!.execute(orm.sql`SELECT 1/0`);
    return original(args, tx, dispatch);
  });
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    const r = await create(); expect(r.status).toBe(500);
    expect(await counts()).toEqual(before); expect(signal).not.toHaveBeenCalled();
    // Existing route policy: once the body began, an escaping transaction
    // error conservatively keeps capacity for reconciliation, never risks
    // releasing a possibly committed sandbox's reservation.
    expect((await pg`SELECT cpu_allocated::int AS n FROM hosts WHERE id = ${host}`)[0].n).toBe(capacity.n + 1);
  } finally { enqueue.mockRestore(); signal.mockRestore(); }
});

// The tail uses the actual live joined read, not the mount inputs or boot snapshot.
dbTest('nonwaiting mounted response maps committed live rows identically to GET projection', async () => {
  const r = await create(); expect(r.status, await r.clone().text()).toBe(201);
  const body = await r.json() as any;
  expect(body.mounts_unavailable).toBeUndefined();
  expect(body.volume_mounts).toHaveLength(2);
  expect(body.volume_mounts).toEqual(await sandboxMounts(body.id));
  expect(body.volume_mounts[0].created_at).toMatch(/T/);
  expect((await pg`SELECT count(*)::int AS n FROM audit_events WHERE resource_id = ${body.id} AND action = 'sandbox.create'`)[0].n).toBe(1);
});

for (const failure of ['decoder', 'sql'] as const) dbTest(`mounted tail ${failure} failure preserves create and durable audit`, async () => {
  const real = db.transaction.bind(db);
  let projections = 0;
  const hook = spyOn(db, 'transaction').mockImplementation(((fn: any, ...rest: any[]) => real(async (tx: any) => {
    const select = tx.select.bind(tx);
    tx.select = (projection: any) => {
      const q = select(projection);
      if (projection?.m === volumeMounts && projection?.headCommitId) {
        const from = q.from.bind(q);
        q.from = (...tables: any[]) => {
          const built = from(...tables), prepare = built._prepare.bind(built);
          built._prepare = (...args: any[]) => {
            projections++;
            const p = prepare(...args);
            if (failure === 'sql') p.queryString = p.queryString.replace('where ', 'where 1/0 = 0 AND ');
            else p.customResultMapper = () => { throw new Error('mount response decoder failed'); };
            return p;
          };
          return built;
        };
      }
      return q;
    };
    return fn(tx);
  }, ...rest)) as any);
  try {
    const r = await create(); expect(r.status, await r.clone().text()).toBe(201);
    const body = await r.json() as any;
    expect(projections).toBe(1);
    expect(body.mounts_unavailable).toBe(true); expect(body.volume_mounts).toBeUndefined();
    expect((await pg`SELECT count(*)::int AS n FROM audit_events WHERE resource_id = ${body.id} AND action = 'sandbox.create'`)[0].n).toBe(1);
    expect((await pg`SELECT count(*)::int AS n FROM volume_mounts WHERE sandbox_id = ${body.id}`)[0].n).toBe(2);
  } finally { hook.mockRestore(); }
});

for (const queryWait of [false, true]) dbTest(`waiting mounted create reads host report after wait query=${queryWait}`, async () => {
  let waits = 0;
  const originalName = volume.toLowerCase(), reportedName = `reported-${++seq}`;
  const wait = spyOn(sandboxEvents, 'waitForSandboxState').mockImplementation(async (id: string) => {
    waits++;
    // This is a real postcommit host-side write: it cannot see uncommitted mounts.
    const rows = await pg`UPDATE volume_mounts SET state = 'mounted', dirty_bytes = 123 WHERE sandbox_id = ${id} RETURNING id`;
    expect(rows).toHaveLength(2);
    await pg`UPDATE volumes SET name = ${reportedName} WHERE id = ${volume}`;
    await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${id}`;
    return { woken: true, payload: { state: 'running' } };
  });
  try {
    const r = await create(name(), { wait: !queryWait }, undefined, queryWait ? '?wait_for_state=running' : '');
    expect(r.status, await r.clone().text()).toBe(201);
    const body = await r.json() as any;
    expect(waits).toBe(1); expect(body.state).toBe('running');
    expect(body.volume_mounts).toHaveLength(2);
    expect(body.volume_mounts.every((m: any) => m.state === 'mounted' && m.dirty_bytes === 123 && m.volume_name === reportedName)).toBe(true);
    expect(body.volume_mounts).toEqual(await sandboxMounts(body.id));
  } finally { wait.mockRestore(); await pg`UPDATE volumes SET name = ${originalName} WHERE id = ${volume}`; }
});

for (const queryWait of [false, true]) dbTest(`completion hands waited CREATE the live mount snapshot query=${queryWait}`, async () => {
  const { hostsRoute } = await import('./hosts');
  const hostApp = new Hono<{ Variables: { auth: any } }>();
  hostApp.use('*', async (c, next) => { c.set('auth', { role: 'host', hostId: host }); await next(); });
  hostApp.route('/h', hostsRoute);
  hostApp.onError((e, c) => c.json({ error: String(e) }, 500));
  const originalWait = sandboxEvents.waitForSandboxState;
  const originalName = volume.toLowerCase(), reportedName = `event-report-${++seq}`;
  const wait = spyOn(sandboxEvents, 'waitForSandboxState').mockImplementation(async (id: string, timeout: number) => {
    // A host report landed after CREATE committed, not a copy of its boot rows.
    await pg`UPDATE volume_mounts SET state = 'mounted', dirty_bytes = 987 WHERE sandbox_id = ${id}`;
    await pg`UPDATE volumes SET name = ${reportedName} WHERE id = ${volume}`;
    const [cmd] = await pg`SELECT id FROM host_commands WHERE sandbox_id = ${id}`;
    const pending = originalWait(id, timeout);
    const res = await hostApp.request(`/h/${host}/commands/complete`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commandId: cmd.id, status: 'done', result: { ok: true },
        sandboxStateUpdate: { sandboxId: id, state: 'running', internalIp: '10.77.250.1' } }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const event = await pending;
    expect(event.payload).toHaveProperty('createMounts');
    return event;
  });
  try {
    const res = await create(name(), { wait: !queryWait }, undefined, queryWait ? '?wait_for_state=running' : '');
    expect(res.status, await res.clone().text()).toBe(201);
    const body = await res.json() as any;
    expect(body.state).toBe('running');
    expect(body.volume_mounts).toHaveLength(2);
    expect(body.volume_mounts.every((m: any) => m.state === 'mounted' && m.dirty_bytes === 987 && m.volume_name === reportedName)).toBe(true);
    expect(body.volume_mounts).toEqual(await sandboxMounts(body.id));
  } finally { wait.mockRestore(); await pg`UPDATE volumes SET name = ${originalName} WHERE id = ${volume}`; }
});

dbTest('intermediate mount event never survives a later payloadless/backstop state read', async () => {
  let wakes = 0;
  const wait = spyOn(sandboxEvents, 'waitForSandboxState').mockImplementation(async (id: string) => {
    if (++wakes === 1) return { woken: true, payload: { state: 'starting', createMounts: [] } };
    await pg`UPDATE volume_mounts SET dirty_bytes = 246 WHERE sandbox_id = ${id}`;
    await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${id}`;
    return { woken: false };
  });
  try {
    const r = await create(name(), { wait: true });
    expect(r.status, await r.clone().text()).toBe(201);
    const body = await r.json() as any;
    expect(body.state).toBe('running'); expect(body.volume_mounts).toHaveLength(2);
    expect(body.volume_mounts.every((m: any) => m.dirty_bytes === 246)).toBe(true);
    expect(body.volume_mounts).toEqual(await sandboxMounts(body.id));
  } finally { wait.mockRestore(); }
});

dbTest('bad event mount decoder remains best effort and never retries committed create', async () => {
  const wait = spyOn(sandboxEvents, 'waitForSandboxState').mockImplementation(async () => ({
    woken: true, payload: { state: 'running', createMounts: [{ m: null }] },
  }));
  try {
    const r = await create(name(), { wait: true });
    expect(r.status, await r.clone().text()).toBe(201);
    const body = await r.json() as any;
    expect(body.mounts_unavailable).toBe(true); expect(body.volume_mounts).toBeUndefined();
    expect((await pg`SELECT count(*)::int AS n FROM audit_events WHERE resource_id = ${body.id} AND action = 'sandbox.create'`)[0].n).toBe(1);
    expect((await pg`SELECT count(*)::int AS n FROM volume_mounts WHERE sandbox_id = ${body.id}`)[0].n).toBe(2);
  } finally { wait.mockRestore(); }
});
