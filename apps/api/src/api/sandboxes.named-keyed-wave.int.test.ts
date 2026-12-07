// Named keyed creates use the ordered reserved-host read wave as unnamed ones
// do. A name read is a precheck, never the concurrent-name uniqueness fence.
import { beforeAll, afterAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import * as orm from 'drizzle-orm';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { db } from '../db/client';
import { sandboxIdempotencyKeys, sandboxes, hosts } from '../db/schema';
import { K, setConfig } from '../config';
import * as scheduler from '../scheduler';
import { flushAudit } from '../audit';
import { newVolumeId, newCommitId } from '../vol/paths';
import { GUEST_VOL_CAP } from '../vol/mounts';
import { sandboxesRoute } from './sandboxes';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

const pg = intPg();
let org = '', host = '', tpl = '';
const templateName = `named-wave-template-${process.pid}`;
const family = `named-wave-host-${process.pid}`;
const keys = [K.ORG_OVERRIDES, K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX, K.BILLING_ENFORCED];
let saved: any[] = [], seq = 0;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
const create = (name: string, key: string, volumes?: Record<string, unknown>) => app.request('/v1/sandboxes', { method: 'POST',
  headers: { 'content-type': 'application/json', 'idempotency-key': key },
  body: JSON.stringify({ template: templateName, name, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false, volumes }) });
const next = () => `named-wave-${process.pid}-${++seq}`;
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r; }); return { promise, resolve }; };
const bounded = (p: Promise<unknown>) => Promise.race([p, Bun.sleep(2500).then(() => { throw new Error('read wave not reached'); })]);
async function counts() {
  const [h] = await pg`SELECT cpu_allocated::int AS cpu FROM hosts WHERE id = ${host}`;
  const [s] = await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${org}`;
  const [a] = await pg`SELECT count(*)::int AS n FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
  return { cpu: h.cpu, boxes: s.n, admissions: a.n };
}

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); host = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  tpl = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET org_id = ${org}, name = ${templateName}, manifest_s3_key = ${`templates/${tpl}/manifest.json`} WHERE id = ${tpl}`;
  await pg`UPDATE hosts SET family = ${family}, cpu_total = 1000, ram_total_mb = 1048576, disk_total_gb = 100000,
    proxy_reachable = true, last_heartbeat = now(), metadata = ${pg.json({ s3Configured: true, cpu_used_pct: 1, mem_used_pct: 1, load1: 0 })} WHERE id = ${host}`;
  saved = await pg`SELECT key, value FROM app_config WHERE key = ANY(${keys})`;
  const old = saved.find((r) => r.key === K.ORG_OVERRIDES)?.value ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...old, [org]: { tier: 'enterprise', inflight: 1000 } }, 'named-wave-test');
  for (const key of keys.filter((k) => k !== K.ORG_OVERRIDES)) await setConfig(key, key !== K.BILLING_ENFORCED, 'named-wave-test');
});
afterAll(async () => {
  if (!DB_READY) return pg.end();
  await flushAudit();
  await pg`DELETE FROM volume_mounts WHERE org_id = ${org}`;
  await pg`UPDATE volumes SET attached_to = NULL WHERE org_id = ${org}`;
  await pg`DELETE FROM volume_commits WHERE org_id = ${org}`;
  await pg`DELETE FROM volumes WHERE org_id = ${org}`;
  await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${org}`;
  await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
  await cleanupOrg(pg, org);
  for (const key of keys) {
    const row = saved.find((r) => r.key === key);
    if (row) await setConfig(key, row.value, 'named-wave-restore');
    else await pg`DELETE FROM app_config WHERE key = ${key}`;
  }
  await pg.end();
});

// Wrap real builders, holding their replies rather than replacing SQL. This
// observes when each statement executes, including the key's wire order.
function observe(hook: (table: any, projection: any, rows: any) => Promise<any>) {
  const transaction = db.transaction.bind(db);
  return spyOn(db, 'transaction').mockImplementation(((fn: any, ...rest: any[]) => transaction(async (tx: any) => {
    const select = tx.select.bind(tx);
    tx.select = (...args: any[]) => {
      const q = select(...args), from = q.from.bind(q);
      q.from = (table: any) => {
        const result = from(table), limit = result.limit.bind(result);
        result.limit = (...ns: any[]) => {
          const limited = limit(...ns), prepare = limited._prepare.bind(limited);
          limited._prepare = (...ps: any[]) => {
            const prepared = prepare(...ps), mapper = prepared.customResultMapper;
            // inOrder dispatches synchronously; holding the mapped reply must
            // not stop later statements from executing on the connection.
            if (table === sandboxIdempotencyKeys) {
              prepared.customResultMapper = async (rows: any[]) => {
                await hook(table, args[0], null);
                return mapper ? mapper(rows) : rows.map((row: any) => (orm as any).mapResultRow(prepared.fields, row, prepared.joinsNotNullableMap));
              };
            }
            return prepared;
          };
          if (table !== sandboxIdempotencyKeys) {
            const then = limited.then.bind(limited);
            limited.then = (ok: any, bad: any) => then(async (rows: any) => hook(table, args[0], rows)).then(ok, bad);
          }
          return limited;
        };
        return result;
      };
      return q;
    };
    return fn(tx);
  }, ...rest)) as any);
}

dbTest('name and host facts execute while transaction key reply is held', async () => {
  const entered = deferred(), release = deferred();
  let nameSeen = false, hostSeen = false, keySeen = false;
  const wrap = observe(async (table, projection, rows) => {
    if (table === sandboxIdempotencyKeys) { keySeen = true; entered.resolve(); await release.promise; }
    if (table === sandboxes && projection?.id) { expect(keySeen).toBe(true); nameSeen = true; }
    if (table === hosts && projection?.secretPolicyV) { expect(keySeen).toBe(true); hostSeen = true; }
    return rows;
  });
  const name = next(); let done = false;
  const pending = Promise.resolve(create(name, name)).then((r) => { done = true; return r; });
  try {
    await bounded(entered.promise);
    // Until both facts have run, bounded: a fixed 40 ms read false on a loaded CI runner (Dev host roll
    // 42467554656). What matters holds either way: they ran while the key reply was held (the hook
    // asserts keySeen), and the create cannot finish until it is released (done stays false).
    for (const until = Date.now() + 5_000; !(nameSeen && hostSeen) && Date.now() < until;) await Bun.sleep(10);
    expect(nameSeen).toBe(true); expect(hostSeen).toBe(true); expect(done).toBe(false);
    release.resolve(); const r = await pending; expect(r.status, await r.clone().text()).toBe(201);
  } finally { release.resolve(); await pending; wrap.mockRestore(); }
});

for (const nameReply of ['ok', 'error'] as const) {
  dbTest(`named wave starts name and host facts before held CID reply; name=${nameReply}`, async () => {
    const before = await counts(), name = next();
    const entered = deferred(), release = deferred();
    let keySeen = false, nameSeen = false, hostSeen = false, calls = 0;
    const wrap = observe(async (table, projection, rows) => {
      if (table === sandboxIdempotencyKeys) keySeen = true;
      if (table === hosts && projection?.secretPolicyV) { expect(keySeen).toBe(true); hostSeen = true; }
      if (table === sandboxes && projection?.id) {
        expect(keySeen).toBe(true); nameSeen = true;
        if (nameReply === 'error') throw new Error('name-read-failed');
      }
      return rows;
    });
    const original = scheduler.placeReserved;
    const cid = spyOn(scheduler, 'placeReserved').mockImplementation(async (...args) => {
      calls++; const answer = await original(...args); entered.resolve(); await release.promise; return answer;
    });
    let done = false;
    const request = Promise.resolve(create(name, name)).then((r) => { done = true; return r; });
    try {
      await bounded(entered.promise); await Bun.sleep(35);
      expect(nameSeen).toBe(true); expect(hostSeen).toBe(true); expect(done).toBe(false);
      release.resolve(); const response = await request;
      expect(response.status, await response.clone().text()).toBe(nameReply === 'ok' ? 201 : 500);
      expect(calls).toBe(1);
      if (nameReply === 'error') expect(await counts()).toMatchObject({ boxes: before.boxes, admissions: 0 });
    } finally { release.resolve(); await request; cid.mockRestore(); wrap.mockRestore(); }
  });
}

for (const failure of [false, true]) {
  dbTest(`named transactional replay drains unused name reply without replacing replay; failure=${failure}`, async () => {
    const name = next();
    const first = await create(name, name); expect(first.status, await first.clone().text()).toBe(201);
    const id = (await first.json() as any).id;
    await flushAudit(); await Bun.sleep(30);
    const [savedKey] = await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${org} AND key = ${name} RETURNING *`;
    const realReserve = scheduler.reserveHost;
    const reserve = spyOn(scheduler, 'reserveHost').mockImplementation(async (...args) => {
      const result = await realReserve(...args);
      await pg`INSERT INTO sandbox_idempotency_keys ${pg(savedKey)}`;
      return result;
    });
    const entered = deferred(), release = deferred();
    const wrap = observe(async (table, projection, rows) => {
      if (table === sandboxes && projection?.id) {
        entered.resolve(); await release.promise;
        if (failure) throw new Error('unused-name-read-failed');
      }
      return rows;
    });
    const before = await counts(); let done = false;
    const pending = Promise.resolve(create(name, name)).then((r) => { done = true; return r; });
    try {
      await bounded(entered.promise); await Bun.sleep(30); expect(done).toBe(false);
      release.resolve(); const r = await pending; expect(r.status, await r.clone().text()).toBe(200);
      expect((await r.json() as any).id).toBe(id); expect(await counts()).toEqual(before);
    } finally { release.resolve(); await pending; wrap.mockRestore(); reserve.mockRestore(); }
  });
}

dbTest('existing name returns409 without inserting a key or command', async () => {
  const name = next();
  const existing = await makeSandbox(pg, { orgId: org, templateId: tpl });
  await pg`UPDATE sandboxes SET name = ${name} WHERE id = ${existing}`;
  const before = await counts();
  const response = await create(name, `key-${name}`);
  expect(response.status, await response.clone().text()).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'name_taken', name });
  expect(await counts()).toEqual(before);
  expect(await pg`SELECT key FROM sandbox_idempotency_keys WHERE org_id = ${org} AND key = ${`key-${name}`}`).toHaveLength(0);
  expect(await pg`SELECT id FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org} AND name = ${name})`).toHaveLength(0);
});

dbTest('name committed after the early read still loses at the unique index', async () => {
  const name = next(), entered = deferred(), release = deferred();
  const wrap = observe(async (table, projection, rows) => {
    if (table === sandboxes && projection?.id) { expect(rows).toHaveLength(0); entered.resolve(); await release.promise; }
    return rows;
  });
  const pending = create(name, name);
  try {
    await bounded(entered.promise);
    const winner = await makeSandbox(pg, { orgId: org, templateId: tpl });
    await pg`UPDATE sandboxes SET name = ${name} WHERE id = ${winner}`;
    release.resolve(); const r = await pending;
    expect(r.status, await r.clone().text()).toBe(409);
    expect(await r.json()).toMatchObject({ code: 'name_taken', name });
    expect(Array.from(await pg`SELECT id FROM sandboxes WHERE org_id = ${org} AND name = ${name}`)).toEqual([{ id: winner }]);
    expect(await pg`SELECT key FROM sandbox_idempotency_keys WHERE org_id = ${org} AND key = ${name}`).toHaveLength(0);
    expect(await pg`SELECT id FROM sandbox_spawn_admissions WHERE org_id = ${org}`).toHaveLength(0);
    expect(await pg`SELECT id FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org} AND name = ${name})`).toHaveLength(0);
  } finally { release.resolve(); await pending; wrap.mockRestore(); }
});

dbTest('name failure must drain its held host-facts sibling before transaction completion', async () => {
  const entered = deferred(), release = deferred();
  const wrap = observe(async (table, projection, rows) => {
    if (table === hosts && projection?.secretPolicyV) { entered.resolve(); await release.promise; }
    if (table === sandboxes && projection?.id) throw new Error('name sibling rejected');
    return rows;
  });
  const name = next(); let done = false;
  const pending = Promise.resolve(create(name, name)).then((r) => { done = true; return r; });
  try {
    await bounded(entered.promise); await Bun.sleep(40); expect(done).toBe(false);
    release.resolve(); const r = await pending;
    expect(r.status, await r.clone().text()).toBe(500);
    expect(await r.text()).toContain('name sibling rejected');
  } finally { release.resolve(); await pending; wrap.mockRestore(); }
});

for (const failName of [false, true]) {
  dbTest(`transactional key mismatch drains name and wins over duplicate/failure=${failName}`, async () => {
    const name = next();
    const first = await create(name, name); expect(first.status, await first.clone().text()).toBe(201);
    await Bun.sleep(30);
    const [savedKey] = await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${org} AND key = ${name} RETURNING *`;
    const reserveReal = scheduler.reserveHost;
    const reserve = spyOn(scheduler, 'reserveHost').mockImplementation(async (...args) => {
      const result = await reserveReal(...args);
      await pg`INSERT INTO sandbox_idempotency_keys ${pg({ ...savedKey, request_hash: 'different' })}`;
      return result;
    });
    const entered = deferred(), release = deferred();
    const wrap = observe(async (table, projection, rows) => {
      if (table === sandboxes && projection?.id) {
        expect(rows).toHaveLength(1); entered.resolve(); await release.promise;
        if (failName) throw new Error('unused mismatch name failure');
      }
      return rows;
    });
    const before = await counts(); let done = false;
    const pending = Promise.resolve(create(name, name)).then((r) => { done = true; return r; });
    try {
      await bounded(entered.promise); await Bun.sleep(35); expect(done).toBe(false);
      release.resolve(); const r = await pending;
      expect(r.status, await r.clone().text()).toBe(422);
      expect(await r.json()).toMatchObject({ code: 'idempotency_key_reused' });
      expect(await counts()).toEqual(before);
    } finally { release.resolve(); await pending; wrap.mockRestore(); reserve.mockRestore(); }
  });
}

dbTest('template NAME plus sandbox name plus key and optional node mounts commit one associated command', async () => {
  const fp = '9'.repeat(64), vol = newVolumeId(), head = newCommitId();
  await pg`UPDATE templates SET guest_caps = ${pg.json([GUEST_VOL_CAP])}, guest_caps_at = now() WHERE id = ${tpl}`;
  await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 1}'::jsonb, vol_v = 1, vol_config_fingerprint = ${fp} WHERE id = ${host}`;
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
    gateway_host_id, vol_format, commit_seq, sync_mode)
    VALUES (${vol}, ${org}, ${vol.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${fp}, ${host}, 2, 1, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
    VALUES (${head}, ${vol}, ${org}, 1, true, 'init', 'system', ${'1'.repeat(64)}, ${'2'.repeat(64)}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${vol}`;
  const name = next(); let keySeen = false, nameSeen = false;
  const wrap = observe(async (table, projection, rows) => {
    if (table === sandboxIdempotencyKeys) keySeen = true;
    if (table === sandboxes && projection?.id) { expect(keySeen).toBe(true); nameSeen = true; }
    return rows;
  });
  try {
    const r = await create(name, name, { '/drive': { volume: vol, share: 'node', required: false, read_only: true } });
    expect(r.status, await r.clone().text()).toBe(201);
    const id = (await r.json() as any).id;
    expect(nameSeen).toBe(true);
    const rows = await pg`SELECT volume_id, host_id, required, share_requested, share_effective FROM volume_mounts WHERE sandbox_id = ${id}`;
    expect(Array.from(rows)).toEqual([{ volume_id: vol, host_id: host, required: false, share_requested: 'node', share_effective: 'private' }]);
    const commands = await pg`SELECT op, host_id, payload FROM host_commands WHERE sandbox_id = ${id}`;
    expect(commands).toHaveLength(1); expect(commands[0].op).toBe('sandbox.create'); expect(commands[0].host_id).toBe(host);
    expect(commands[0].payload.volMounts).toHaveLength(1);
    expect(commands[0].payload.volMounts[0].volumeId).toBe(vol);
    expect(await pg`SELECT key FROM sandbox_idempotency_keys WHERE org_id = ${org} AND sandbox_id = ${id} AND key = ${name}`).toHaveLength(1);
  } finally { wrap.mockRestore(); }
});
