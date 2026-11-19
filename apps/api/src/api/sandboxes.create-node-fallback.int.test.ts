// A CREATE NEVER FAILS BECAUSE A SHARE "node" MOUNT FELL BACK TO PRIVATE.
//
// A node mount takes no disk; a private one does, and a sandbox has room for
// volMaxMountsPerSandbox (8) of those. A client that asks for many node mounts
// cannot know that this org or host serves them private (flag_off,
// host_too_old, replica_elsewhere). Refusing its create would turn a host
// detail into a failed boot. So the fallbacks past the cap are created parked
// (still asking for node) and the create answers 201; mounts that ASKED to be
// private past the cap stay the caller's error (403).
import { expect, beforeAll, afterAll, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from '../test/factories';
import { K, setConfig } from '../config';
import { newCommitId, newVolumeId } from '../vol/paths';
import { GUEST_VOL_CAP } from '../vol/mounts';
import { sandboxesRoute } from './sandboxes';
import * as hostCommandPolicy from '../hostCommandPolicy';
import { sql } from 'drizzle-orm';
import * as commandWake from '../commandWake';
import * as pipeline from '../db/pipeline';
import * as createMounts from '../vol/createMounts';
import * as inflightGate from '../spawnInflightGate';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '', VOL = '', SFS = '';
const FP = 'd'.repeat(64);
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FLAGS = [K.VOL_NODE_SHARE] as const;
let flagsBefore: Array<{ key: string; value: unknown }> = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_nodefb', scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));

const create = (volumes: Record<string, unknown>, idemKey?: string) => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json', ...(idemKey ? { 'Idempotency-Key': idemKey } : {}) },
  body: JSON.stringify({ template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, volumes }),
});
const mounts = (n: number, prefix: string, extra: Record<string, unknown> = {}) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`/${prefix}${i}`, { volume: VOL, read_only: true, ...extra }]));

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  flagsBefore = await pg`SELECT key, value FROM app_config WHERE key IN ${pg(FLAGS as unknown as string[])}` as any;
  // Node share off: every share "node" request falls back (flag_off).
  await setConfig(K.VOL_NODE_SHARE, false, 'create-node-fallback.int');
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 40, ram_total_mb = 32768, disk_total_gb = 500, vol_v = 1, vol_config_fingerprint = ${FP},
                            metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true', sharedfsV: 1 })}
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: HOST });
  await pg`UPDATE templates SET org_id = ${ORG}, guest_caps = ${pg.json([GUEST_VOL_CAP])}, guest_caps_at = now() WHERE id = ${TPL}`;
  const id = newVolumeId(), head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${id}, ${ORG}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${HOST}, 1, 1, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  VOL = id.toLowerCase();
  // A shared volume: always served over node share, never a disk.
  const sfs = newVolumeId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, gateway_host_id, fs_type)
           VALUES (${sfs}, ${ORG}, ${sfs.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${HOST}, 'sharedfs')`;
  SFS = sfs.toLowerCase();
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM volume_mounts WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM volume_commits WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM volumes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg`DELETE FROM app_config WHERE key IN ${pg(FLAGS as unknown as string[])}`;
  for (const r of flagsBefore) await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${r.key}, ${pg.json(r.value as any)}, 'create-node-fallback.int')`;
  await pg.end();
});

dbTest('8 private mounts + 4 share "node" mounts that fall back: 201, the 4 are created parked and still ask for node', async () => {
  const res = await create({ ...mounts(8, 'p'), ...mounts(4, 'n', { share: 'node' }) });
  expect(res.status, await res.clone().text()).toBe(201);
  const sbx = (await res.json() as any).id as string;
  const rows = await pg!`SELECT mount_path, state, share_requested, share_effective, replica_id, error FROM volume_mounts
                         WHERE sandbox_id = ${sbx} AND unmounted_at IS NULL ORDER BY mount_path`;
  expect(rows).toHaveLength(12);
  const nodeRows = rows.filter((r: any) => r.mount_path.startsWith('/n'));
  for (const r of nodeRows) {
    expect([r.state, r.share_requested, r.share_effective, r.replica_id]).toEqual(['parked', 'node', 'node', null]);
    expect(r.error).toContain('no room');
    expect(r.error).toContain('share "node" runs private here');
  }
  expect(rows.filter((r: any) => r.mount_path.startsWith('/p')).every((r: any) => r.state === 'pending')).toBe(true);
  // The boot payload carries 8 disks, not 12.
  const [cmd] = await pg!`SELECT payload FROM host_commands WHERE sandbox_id = ${sbx} AND op = 'sandbox.create'`;
  expect((cmd.payload.volMounts ?? []).length).toBe(8);
});

dbTest('fallbacks fill the room the private mounts leave: 6 private + 4 node fallbacks → 2 run private, 2 parked', async () => {
  const res = await create({ ...mounts(6, 'p'), ...mounts(4, 'n', { share: 'node' }) });
  expect(res.status, await res.clone().text()).toBe(201);
  const sbx = (await res.json() as any).id as string;
  const states = await pg!`SELECT state, share_effective FROM volume_mounts WHERE sandbox_id = ${sbx} AND mount_path LIKE '/n%' AND unmounted_at IS NULL`;
  expect(states.filter((r: any) => r.state === 'parked')).toHaveLength(2);
  expect(states.filter((r: any) => r.state === 'pending' && r.share_effective === 'private')).toHaveLength(2);
});

dbTest('9 mounts that asked to be private stay a 403 — that is the caller\'s error, nothing is created', async () => {
  const before = (await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n;
  const res = await create(mounts(9, 'p'));
  expect(res.status).toBe(403);
  expect(await res.json()).toMatchObject({ code: 'quota_exceeded', limit: 'mounts', max: 8 });
  expect((await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n).toBe(before);
});

// A caller that would rather not boot than run a mount private says so with
// share_fallback "refuse": the create answers 409 share_unavailable and
// nothing is created, no sandbox and no mount row.
dbTest('share_fallback "refuse" on a node mount that would run private: 409 share_unavailable, nothing is created', async () => {
  const sbxBefore = (await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n;
  const rowsBefore = (await pg!`SELECT count(*)::int AS n FROM volume_mounts WHERE org_id = ${ORG}`)[0].n;
  const res = await create({ ...mounts(1, 'p'), '/n0': { volume: VOL, read_only: true, share: 'node', share_fallback: 'refuse' } });
  expect(res.status, await res.clone().text()).toBe(409);
  expect(await res.json()).toMatchObject({ code: 'share_unavailable', reason: 'flag_off', share_fallback: 'refuse' });
  expect((await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n).toBe(sbxBefore);
  expect((await pg!`SELECT count(*)::int AS n FROM volume_mounts WHERE org_id = ${ORG}`)[0].n).toBe(rowsBefore);
  // The same create asking to fall back boots, the mount private with its reason.
  const ok = await create({ '/n0': { volume: VOL, read_only: true, share: 'node', share_fallback: 'private' } });
  expect(ok.status, await ok.clone().text()).toBe(201);
  const body = await ok.json() as any;
  const m = body.volume_mounts?.[0];
  expect([m?.share_effective, m?.share_fallback_reason, m?.durability]).toEqual(['private', 'flag_off', 'commit']);
});

// The same refusal on an OPTIONAL mount holds that mount and boots the rest.
// While node share is off the refusal is decided with no statement and no
// savepoint (vol/nodeShare.ts platformOffShareColumns): the create's
// transaction must still be whole after it, and the other mount written.
dbTest('share_fallback "refuse" on an optional node mount while node share is off: 201, that mount held, the other boots', async () => {
  const res = await create({
    '/req': { volume: VOL, read_only: true },
    '/opt': { volume: VOL, read_only: true, share: 'node', share_fallback: 'refuse', required: false },
  });
  expect(res.status, await res.clone().text()).toBe(201);
  const body = await res.json() as any;
  const opt = body.volume_mounts.find((m: any) => m.mount_path === '/opt');
  const req = body.volume_mounts.find((m: any) => m.mount_path === '/req');
  expect(opt).toMatchObject({ required: false, code: 'share_unavailable' });
  expect(req).toMatchObject({ required: true, code: null });
  const rows = await pg!`SELECT mount_path, required FROM volume_mounts WHERE sandbox_id = ${body.id} AND unmounted_at IS NULL ORDER BY mount_path` as any[];
  expect(rows.map((r) => r.mount_path)).toContain('/req');
  const [cmd] = await pg!`SELECT payload FROM host_commands WHERE sandbox_id = ${body.id} AND op = 'sandbox.create'` as any[];
  expect((cmd?.payload?.volMounts ?? []).map((m: any) => m.mountPath)).toEqual(['/req']);
});


dbTest('terminal mounted enqueue: failed final batch rolls back mount, sandbox and watermark together', async () => {
  const counts = async () => (await pg!`SELECT
    (SELECT count(*)::int FROM sandboxes WHERE org_id = ${ORG}) AS s,
    (SELECT count(*)::int FROM volume_mounts WHERE org_id = ${ORG}) AS m,
    (SELECT count(*)::int FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})) AS w,
    (SELECT count(*)::int FROM host_commands WHERE host_id = ${HOST}) AS c`)[0];
  const before = await counts();
  const orig = hostCommandPolicy.enqueueSpawnAndCommit;
  let calls = 0;
  const spy = spyOn(hostCommandPolicy, 'enqueueSpawnAndCommit').mockImplementation(async (args, tx, dispatched) => {
    calls++;
    const send = tx.send.bind(tx);
    tx.send = (queries, opts) => send([sql`SELECT 1/0`, ...queries], opts);
    return orig(args, tx, dispatched);
  });
  let res: Response;
  try { res = await create(mounts(1, 'atomic')); } finally { spy.mockRestore(); }
  expect(res.status).toBeGreaterThanOrEqual(500);
  expect(calls).toBe(1);
  expect(await counts()).toEqual(before);
});

dbTest('terminal mounted enqueue: rows become visible together only after the final batch', async () => {
  const orig = hostCommandPolicy.enqueueSpawnAndCommit;
  let calls = 0;
  const wake = spyOn(commandWake, 'wakeHost').mockImplementation(() => {});
  const spy = spyOn(hostCommandPolicy, 'enqueueSpawnAndCommit').mockImplementation(async (args, tx, dispatched) => {
    calls++;
    expect(wake).not.toHaveBeenCalled();
    expect(await pg!`SELECT id FROM sandboxes WHERE id = ${args.sandboxId!}`).toHaveLength(0);
    const id = await orig(args, tx, dispatched);
    expect(await pg!`SELECT id FROM sandboxes WHERE id = ${args.sandboxId!}`).toHaveLength(1);
    expect(await pg!`SELECT sandbox_id FROM sandbox_billing_watermark WHERE sandbox_id = ${args.sandboxId!}`).toHaveLength(1);
    expect(await pg!`SELECT id FROM volume_mounts WHERE sandbox_id = ${args.sandboxId!}`).toHaveLength(1);
    expect(await pg!`SELECT id FROM host_commands WHERE id = ${id}`).toHaveLength(1);
    expect(wake).not.toHaveBeenCalled();
    return id;
  });
  let res: Response;
  try {
    res = await create(mounts(1, 'atomic'));
    expect(wake.mock.calls.filter(([host]) => host === HOST)).toHaveLength(1);
  } finally { spy.mockRestore(); wake.mockRestore(); }
  expect(res.status, await res.clone().text()).toBe(201);
  expect(calls).toBe(1);
});

// A mounted create can queue its mount work before the sandbox INSERT's
// reply, but the database must execute that INSERT before the mount FK.
dbTest('mounted row pipeline dispatches the mount pass before joining row replies', async () => {
  const order = pipeline.inOrder, write = createMounts.writeCreateMounts;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let reached!: () => void;
  const mounted = new Promise<void>((r) => { reached = r; });
  let delayed = false;
  const queued = spyOn(pipeline, 'inOrder').mockImplementation((tx, queries) => {
    const sent = order(tx, queries);
    // The first ordered batch is the sandbox row. The mount pass has its
    // own ordered batch; do not hold that one behind the same gate.
    if (delayed) return sent;
    delayed = true;
    return sent.map((p) => p.then(async (rows) => { await gate; return rows; }));
  });
  const pass = spyOn(createMounts, 'writeCreateMounts').mockImplementation(async (...args) => {
    reached();
    // This SELECT travels after the queued sandbox INSERT, and reads it on
    // the same connection, before the caller has received its delayed reply.
    const rows = await args[0].execute(sql`SELECT id FROM sandboxes WHERE id = ${args[1]}`);
    expect(rows).toHaveLength(1);
    expect(await pg!`SELECT id FROM sandboxes WHERE id = ${args[1]}`).toHaveLength(0);
    return write(...args);
  });
  const pending = create(mounts(1, 'rowpipe'));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([mounted, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('mount pass waited for the held row reply')), 3000);
    })]);
  } finally {
    clearTimeout(timer); release(); queued.mockRestore(); pass.mockRestore();
  }
  const res = await pending;
  expect(res.status, await res.clone().text()).toBe(201);
  expect(delayed).toBe(true);
});

dbTest('pipelined row and mount SQL failures keep their original error, drain and roll back', async () => {
  const counts = async () => (await pg!`SELECT
    (SELECT count(*)::int FROM sandboxes WHERE org_id = ${ORG}) AS s,
    (SELECT count(*)::int FROM volume_mounts WHERE org_id = ${ORG}) AS m,
    (SELECT count(*)::int FROM host_commands WHERE host_id = ${HOST}) AS c,
    (SELECT count(*)::int FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})) AS w`)[0];
  for (const table of ['sandboxes', 'sandbox_billing_watermark', 'sandbox_idempotency_keys', 'volume_mounts']) {
    const before = await counts();
    // Only this suite's org: no ambient fixtures can be broken by the probe.
    const predicate = table !== 'sandbox_billing_watermark'
      ? `NEW.org_id = '${ORG}'`
      : `EXISTS (SELECT 1 FROM sandboxes WHERE id = NEW.sandbox_id AND org_id = '${ORG}')`;
    await pg!.unsafe(`CREATE OR REPLACE FUNCTION x14_row_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF ${predicate} THEN RAISE EXCEPTION 'x14 original row failure' USING ERRCODE = '23514'; END IF; RETURN NEW; END $$`);
    await pg!.unsafe(`CREATE TRIGGER x14_row_failure BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION x14_row_failure()`);
    try {
      const res = await create(mounts(1, 'rowfail', { required: false }), `rowfail-${table}`);
      expect(res.status).toBe(500);
      expect(await res.text()).toContain('x14 original row failure');
      expect(await counts()).toEqual(before);
    } finally {
      await pg!.unsafe(`DROP TRIGGER x14_row_failure ON ${table}`);
      await pg!.unsafe('DROP FUNCTION x14_row_failure()');
    }
    // A later create succeeds on the same request pool; no failed transaction
    // or outstanding row reply escaped the callback.
    const next = await create(mounts(1, 'rowrecover'));
    expect(next.status, await next.clone().text()).toBe(201);
  }
});


dbTest('a mounted idempotency key is atomic with its mounts and a replay makes no second box', async () => {
  // Prior cases have no fake host; finish their provisioning for this org's
  // admission count, without changing a limit or any ambient sandbox.
  await pg!`UPDATE sandboxes SET state = 'running' WHERE org_id = ${ORG} AND state = 'provisioning'`;
  const spec = mounts(1, 'idemrow', { required: false });
  const key = `mounted-row-${Date.now()}`;
  const first = await create(spec, key);
  expect(first.status, await first.clone().text()).toBe(201);
  const id = (await first.json() as any).id;
  const [record] = await pg!`SELECT sandbox_id FROM sandbox_idempotency_keys WHERE org_id = ${ORG} AND key = ${key}`;
  expect(record.sandbox_id).toBe(id);
  const replay = await create(spec, key);
  expect(replay.status, await replay.clone().text()).toBe(200);
  expect((await replay.json() as any).id).toBe(id);
  expect(await pg!`SELECT id FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.create'`).toHaveLength(1);
  expect(await pg!`SELECT id FROM volume_mounts WHERE sandbox_id = ${id}`).toHaveLength(1);
});


// Count DELETE statements, not affected rows: a repeated lazy DELETE matches
// zero rows and is otherwise invisible to assertions on the final state.
dbTest('a mounted create consumes its in-flight admission with exactly one DELETE', async () => {
  await pg!`UPDATE sandboxes SET state = 'running' WHERE org_id = ${ORG} AND state = 'provisioning'`;
  const key = K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS;
  const before = await pg!`SELECT value FROM app_config WHERE key = ${key}`;
  await setConfig(key, true, 'mounted-admission-once.int');
  await pg!`CREATE TABLE mounted_admission_delete_probe (n int)`;
  await pg!`CREATE FUNCTION mounted_admission_delete_probe() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO mounted_admission_delete_probe VALUES (1); RETURN NULL; END $$`;
  await pg!`CREATE TRIGGER mounted_admission_delete_probe AFTER DELETE ON sandbox_spawn_admissions
    FOR EACH STATEMENT EXECUTE FUNCTION mounted_admission_delete_probe()`;
  const admit = inflightGate.admitInflight;
  let admissionId: string | null = null;
  const spy = spyOn(inflightGate, 'admitInflight').mockImplementation(async (...args) => {
    const result = await admit(...args);
    expect(result.admitted).toBe(true);
    if (result.admitted) {
      expect(result.gated).toBe(true);
      admissionId = result.id;
      // Admission also prunes expired rows; count only the create transaction.
      await pg!`TRUNCATE mounted_admission_delete_probe`;
      expect(await pg!`SELECT id FROM sandbox_spawn_admissions WHERE id = ${result.id}`).toHaveLength(1);
    }
    return result;
  });
  try {
    const res = await create(mounts(1, 'admission-once'), `admission-once-${Date.now()}`);
    expect(res.status, await res.clone().text()).toBe(201);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(admissionId).not.toBeNull();
    const id = (await res.json() as any).id;
    expect(await pg!`SELECT id FROM sandbox_spawn_admissions WHERE id = ${admissionId}`).toHaveLength(0);
    expect(await pg!`SELECT n FROM mounted_admission_delete_probe`).toHaveLength(1);
    expect(await pg!`SELECT id FROM volume_mounts WHERE sandbox_id = ${id}`).toHaveLength(1);
    expect(await pg!`SELECT id FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.create'`).toHaveLength(1);
  } finally {
    spy.mockRestore();
    await pg!`DROP TRIGGER mounted_admission_delete_probe ON sandbox_spawn_admissions`;
    await pg!`DROP FUNCTION mounted_admission_delete_probe()`;
    await pg!`DROP TABLE mounted_admission_delete_probe`;
    if (before.length) await setConfig(key, before[0]!.value, 'mounted-admission-once.int');
    else { await pg!`DELETE FROM app_config WHERE key = ${key}`; }
  }
});

// A shared volume is never a disk, so its mounts do not count against the
// private cap even when the request leaves share out (sharedfs.ts).
dbTest('shared-volume mounts sent without share do not count as private: 8 private + 12 shared → 201', async () => {
  const res = await create({ ...mounts(8, 'p'), ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`/s${i}`, { volume: SFS, read_only: true }])) });
  expect(res.status, await res.clone().text()).toBe(201);
  const sbx = (await res.json() as any).id as string;
  const rows = await pg!`SELECT share_effective FROM volume_mounts WHERE sandbox_id = ${sbx} AND mount_path LIKE '/s%' AND unmounted_at IS NULL`;
  expect(rows).toHaveLength(12);
  expect(rows.every((r: any) => r.share_effective === 'node')).toBe(true);
});
