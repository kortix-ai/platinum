// AN OPTIONAL MOUNT NEVER FAILS ITS CREATE.
//
// Prod 2026-11-01: one drive folder's sub_path derivation ran over the
// gateway's scratch budget, and every create that mounted that folder
// answered 503 "deriving the sub_path image failed" (108 sandboxes of one
// project). A mount marked `required: false` must not do that: the create
// answers 201 with the box booting and the mount held, pending or failed with
// a machine code; the control plane retries it and attaches it once it can.
// A required mount (the default) still fails the create exactly as before.
//
// Driven through the real create and attach handlers against a real schema
// and a stand-in gateway that answers the subdir stat over TLS like a host.
import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

// The gateway port, its CA and the grant signer are read at import time.
const dir = mkdtempSync(join(tmpdir(), 'pt-optional-mounts-'));
const gen = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
  '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=127.0.0.1',
  '-addext', 'subjectAltName=IP:127.0.0.1']);
if (gen.exitCode !== 0) throw new Error(`openssl: ${gen.stderr.toString()}`);
const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
const port = probe.port;
probe.stop(true);
process.env.PT_VSOCK_PROXY_PORT = String(port);
process.env.PT_VSOCK_PROXY_CA = join(dir, 'cert.pem');
process.env.PT_CACHE_GRANT_ACTIVE_KID = 'optional-mounts-int';
process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 44).toString('base64url');

const { Hono } = await import('hono');
const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg, makeTemplate } = await import('../test/factories');
const { newCommitId, newVolumeId } = await import('./paths');
const { GUEST_VOL_CAP } = await import('./mounts');
const { K, setConfig, cfgNumber } = await import('../config');
const { sandboxesRoute } = await import('../api/sandboxes');
const { sandboxVolumesRoute } = await import('../api/volumes');

// Every folder exists: the stat says so.
const gateway = Bun.serve({
  hostname: '127.0.0.1', port,
  tls: { cert: readFileSync(join(dir, 'cert.pem')), key: readFileSync(join(dir, 'key.pem')) },
  fetch(req) {
    const u = new URL(req.url);
    if (u.pathname.endsWith('/stat')) return Response.json({ path: u.searchParams.get('path'), type: 'dir', size: 0, mtime: 0 });
    return Response.json({ code: 'unavailable', error: 'stand-in gateway' }, { status: 503 });
  },
});

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'e'.repeat(64);
let ORG = '', HOST = '', TPL = '';
const OVER_BUDGET = 'volgw: subimage Company/media/voice.wav: volimg: scratch image over budget';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_optmounts', scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxVolumesRoute);
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));

const post = async (path: string, body: unknown): Promise<Response> => app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const create = (volumes: Record<string, unknown>) => post('/v1/sandboxes', { template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, volumes });
const sandboxCount = async () => Number((await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0]!.n);
const quiet = async <T>(f: () => Promise<T>): Promise<T> => {
  const warn = console.warn; console.warn = () => {};
  try { return await f(); } finally { console.warn = warn; }
};

/** A drive volume with head c2; `images` are sub_path images already derived, as [seq, subPath]. */
async function volume(o: { images?: Array<[number, string]>; noHead?: boolean } = {}) {
  const volId = newVolumeId();
  const c1 = newCommitId(), c2 = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${volId}, ${ORG}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 100, 107374182400, ${FP}, ${HOST}, 1, 2, 'drive')`;
  if (o.noHead) return { volId, name: volId.toLowerCase(), c1, c2 };
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at)
           VALUES (${c1}, ${volId}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true, now() - interval '2 minutes'),
                  (${c2}, ${volId}, ${ORG}, 2, true, 'merge', 'system', ${sha('2')}, ${sha('d')}, 1073741824, true, now())`;
  await pg`UPDATE volumes SET head_commit_id = ${c2} WHERE id = ${volId}`;
  for (const [seq, sub] of o.images ?? []) await subimage(volId, seq === 1 ? c1 : c2, sub);
  return { volId, name: volId.toLowerCase(), c1, c2 };
}

async function subimage(volId: string, commitId: string, sub: string) {
  await pg`INSERT INTO volume_subimages (volume_id, commit_id, sub_path, image_sha, index_sha, size_bytes)
           VALUES (${volId}, ${commitId}, ${sub}, ${sha('a')}, ${sha('c')}, 1073741824)`;
}

/** A derivation of (commit, folder) that already failed, as the gateway reports it. */
async function failedDerivation(volId: string, commitId: string, sub: string, o: { tooLarge?: number; maxBytes?: number } = {}) {
  const result = o.tooLarge ? { code: 'sub_path_too_large', bytes: o.tooLarge } : {};
  await pg`INSERT INTO host_commands (id, host_id, op, payload, status, error_message, result, created_at)
           VALUES (${`cmd_${crypto.randomUUID().replace(/-/g, '')}`}, ${HOST}, 'volume.gateway.subimage',
                   ${pg.json({ volumeId: volId, orgId: ORG, commit: { commitId }, subPath: sub, maxBytes: o.maxBytes ?? cfgNumber(K.VOL_SUBDIR_MAX_BYTES) })},
                   'failed', ${o.tooLarge ? 'sub_path_too_large: the folder is larger than a sub_path mount allows' : OVER_BUDGET},
                   ${pg.json(result)}, now())`;
}

/** Every derivation of `sub` that appears within `ms` fails, like a gateway whose scratch is over budget. */
async function failDerivations(volId: string, sub: string, ms = 3_000): Promise<number> {
  const ids = new Set<string>();
  for (const end = Date.now() + ms; Date.now() < end;) {
    const done = await pg`UPDATE host_commands SET status = 'failed', error_message = ${OVER_BUDGET}
                          WHERE op = 'volume.gateway.subimage' AND payload->>'volumeId' = ${volId} AND payload->>'subPath' = ${sub}
                            AND status <> 'failed' RETURNING id`;
    for (const r of done) ids.add(r.id);
    await Bun.sleep(25);
  }
  return ids.size;
}

const derivations = async (volId: string) =>
  Number((await pg`SELECT count(*)::int AS n FROM host_commands WHERE op = 'volume.gateway.subimage' AND payload->>'volumeId' = ${volId}`)[0]!.n);
const row = async (sandboxId: string, path: string) =>
  (await pg`SELECT * FROM volume_mounts WHERE sandbox_id = ${sandboxId} AND mount_path = ${path} ORDER BY created_at DESC LIMIT 1`)[0] as any;
const bootMounts = async (sandboxId: string) => {
  const [cmd] = await pg`SELECT payload FROM host_commands WHERE sandbox_id = ${sandboxId} AND op = 'sandbox.create'`;
  return ((cmd?.payload as any)?.volMounts ?? []) as any[];
};
const running = (sandboxId: string) => pg`UPDATE sandboxes SET state = 'running', host_id = ${HOST} WHERE id = ${sandboxId}`;

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 40, ram_total_mb = 32768, disk_total_gb = 500, vol_v = 3, vol_config_fingerprint = ${FP},
                            internal_ip = '127.0.0.1', proxy_reachable = true,
                            metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: HOST });
  await pg`UPDATE templates SET org_id = ${ORG}, guest_caps = ${pg.json([GUEST_VOL_CAP])}, guest_caps_at = now() WHERE id = ${TPL}`;
});

afterAll(async () => {
  gateway.stop(true);
  rmSync(dir, { recursive: true, force: true });
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_mounts WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM volume_subimages WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM volume_commits WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM volumes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

// ── create ────────────────────────────────────────────────────────────────

dbTest('the incident: an optional node mount whose derivation failed → 201 at once, the mount held pending with its code, the box boots without it', async () => {
  const drive = await volume();
  const data = await volume();
  await failedDerivation(drive.volId, drive.c2, 'Company');
  const t0 = performance.now();
  const res = await quiet(() => create({
    '/drives/company': { volume: drive.name, subdir: '/Company', share: 'node', required: false },
    '/data': { volume: data.name },
  }));
  const elapsed = performance.now() - t0;
  expect(res.status, await res.clone().text()).toBe(201);
  // No 20 s wait for the folder: the optional mount took its failure as it was.
  expect(elapsed).toBeLessThan(5_000);
  const body = await res.json() as any;
  const company = body.volume_mounts.find((m: any) => m.mount_path === '/drives/company');
  expect(company).toMatchObject({ state: 'pending', required: false, code: 'sub_path_derive_failed', share: 'node', attempts: 0, bytes: null, max_bytes: null });
  expect(company.error).toContain('scratch image over budget');
  expect(typeof company.retry_at).toBe('string');
  expect(body.volume_mounts.find((m: any) => m.mount_path === '/data')).toMatchObject({ state: 'pending', required: true, code: null, retry_at: null });
  // The boot carries the required mount only: a held one has no device.
  expect((await bootMounts(body.id)).map((m) => m.mountPath)).toEqual(['/data']);
  // The failed derivation was not started again by the create.
  expect(await derivations(drive.volId)).toBe(1);
  // GET shows the same state.
  const get = await app.request(`/v1/sandboxes/${body.id}/volumes`);
  const listed = (await get.json() as any).mounts.find((m: any) => m.mount_path === '/drives/company');
  expect(listed).toMatchObject({ state: 'pending', required: false, code: 'sub_path_derive_failed' });
});

dbTest('the same mount, required (the default): the create fails with today\'s 503 and creates nothing', async () => {
  const drive = await volume();
  const before = await sandboxCount();
  const failing = failDerivations(drive.volId, 'Company');
  const res = await quiet(() => create({ '/drives/company': { volume: drive.name, subdir: '/Company', share: 'node' } }));
  expect(await failing).toBeGreaterThan(0);
  expect(res.status, await res.clone().text()).toBe(503);
  expect(await res.json()).toMatchObject({ code: 'unavailable' });
  expect(await sandboxCount()).toBe(before);
});

dbTest('a required node mount of a drive folder whose head is not derived opens on the earlier image instead of waiting 20 s', async () => {
  const drive = await volume({ images: [[1, 'Company']] });
  const t0 = performance.now();
  const res = await quiet(() => create({ '/drives/company': { volume: drive.name, subdir: '/Company', share: 'node' } }));
  expect(res.status, await res.clone().text()).toBe(201);
  expect(performance.now() - t0).toBeLessThan(5_000);
  const r = await row((await res.json() as any).id, '/drives/company');
  // Behind its head on the earlier image; volume.sync catches it up once running.
  expect([r.mounted_commit_id, r.base_commit_id, r.state]).toEqual([drive.c1, drive.c1, 'pending']);
});

dbTest('a derivation a host refused at the volume\'s own size answers at once: an optional mount is held pending, a required one is 503', async () => {
  const drive = await volume();
  await failedDerivation(drive.volId, drive.c2, 'Company', { tooLarge: 20 * 1024 ** 3, maxBytes: 100 * 1024 ** 3 });
  const res = await create({ '/drives/company': { volume: drive.name, subdir: '/Company', required: false } });
  expect(res.status, await res.clone().text()).toBe(201);
  const m = (await res.json() as any).volume_mounts[0];
  expect(m).toMatchObject({ state: 'pending', code: 'sub_path_derive_failed' });
  const required = await quiet(() => create({ '/drives/company': { volume: drive.name, subdir: '/Company' } }));
  expect(required.status).toBe(503);
});

dbTest('an optional mount of a volume that does not exist → 201, listed in volume_mount_failures; required → 404', async () => {
  const data = await volume();
  const res = await create({ '/gone': { volume: 'no-such-volume', required: false }, '/data': { volume: data.name } });
  expect(res.status, await res.clone().text()).toBe(201);
  const body = await res.json() as any;
  expect(body.volume_mounts.map((m: any) => m.mount_path)).toEqual(['/data']);
  expect(body.volume_mount_failures).toEqual([{ mount_path: '/gone', volume: 'no-such-volume', subdir: '/', read_only: false, required: false,
    state: 'failed', code: 'volume_not_found', error: 'volume no-such-volume not found' }]);
  const required = await create({ '/gone': { volume: 'no-such-volume' } });
  expect(required.status).toBe(404);
  expect(await required.json()).toMatchObject({ code: 'volume_not_found' });
});

dbTest('a create whose every mount is optional and fails still boots: 201, every mount held', async () => {
  const empty = await volume({ noHead: true });
  const res = await quiet(() => create({ '/a': { volume: empty.name, required: false }, '/b': { volume: 'missing-too', required: false } }));
  expect(res.status, await res.clone().text()).toBe(201);
  const body = await res.json() as any;
  expect(body.volume_mounts.map((m: any) => [m.mount_path, m.state, m.code])).toEqual([['/a', 'pending', 'volume_head_missing']]);
  expect(body.volume_mount_failures.map((m: any) => [m.mount_path, m.state, m.code])).toEqual([['/b', 'failed', 'volume_not_found']]);
  expect(await bootMounts(body.id)).toEqual([]);
});

dbTest('required must be a boolean, and an exclusive mount cannot be optional', async () => {
  const data = await volume();
  const bad = await create({ '/data': { volume: data.name, required: 'no' } });
  expect(bad.status).toBe(400);
  expect((await bad.json() as any).error).toContain('required must be a boolean');
});

dbTest('mounted create dispatches its parent billing anchor before the optional child scope', async () => {
  const { dirname } = await import('node:path');
  const { Query } = await import(join(dirname(Bun.resolveSync('postgres', import.meta.dir)), 'query.js'));
  const handle = Query.prototype.handle;
  const sent: string[] = [];
  Query.prototype.handle = function(this: any) {
    if (!this.executed) sent.push(String(this.strings?.[0] ?? ''));
    return handle.call(this);
  };
  try {
    const data = await volume();
    const res = await create({ '/data': { volume: data.name, required: false } });
    expect(res.status, await res.clone().text()).toBe(201);
    const sbx = (await res.json() as any).id;
    const anchor = sent.findIndex(q => /INSERT INTO sandbox_billing_watermark/i.test(q));
    const child = sent.findIndex(q => /^SAVEPOINT/i.test(q));
    const mount = sent.findIndex(q => /insert into "volume_mounts"/i.test(q));
    expect(anchor).toBeGreaterThanOrEqual(0);
    expect(child).toBeGreaterThan(anchor);
    expect(mount).toBeGreaterThan(child);
    expect(sent.filter(q => /INSERT INTO sandbox_billing_watermark/i.test(q))).toHaveLength(1);
    expect(Number((await pg`SELECT count(*)::int AS n FROM sandbox_billing_watermark WHERE sandbox_id = ${sbx}`)[0]!.n)).toBe(1);
    await running(sbx);
  } finally { Query.prototype.handle = handle; }
});

// ── the retry loop ────────────────────────────────────────────────────────

dbTest('a pending mount is attached by the retry loop once its image is derived, and mounted when its host says so', async () => {
  const { retryHeldMounts } = await import('./optionalMounts');
  const { onVolCommandComplete } = await import('./hostApi');
  const drive = await volume();
  await failedDerivation(drive.volId, drive.c2, 'Company');
  const res = await quiet(() => create({ '/drives/company': { volume: drive.name, subdir: '/Company', share: 'node', required: false } }));
  expect(res.status).toBe(201);
  const sbx = (await res.json() as any).id as string;
  // Not running yet: the loop leaves it alone.
  await pg`UPDATE volume_mounts SET retry_at = now() - interval '1 second' WHERE sandbox_id = ${sbx}`;
  expect((await quiet(() => retryHeldMounts())).claimed).toBe(0);
  // Running, and the derivation finished meanwhile.
  await running(sbx);
  await subimage(drive.volId, drive.c2, 'Company');
  const out = await quiet(() => retryHeldMounts());
  expect(out).toMatchObject({ claimed: 1, attached: 1 });
  const r = await row(sbx, '/drives/company');
  expect([r.state, r.retry_at, r.error_code, r.generation, r.mounted_commit_id, r.required]).toEqual(['pending', null, null, 2, drive.c2, false]);
  const [cmd] = await pg`SELECT id, op, host_id, sandbox_id, payload FROM host_commands WHERE id = ${r.command_id}`;
  // Node share is off here: the node request runs private, as a disk.
  expect(cmd!.op).toBe('volume.mount');
  expect((cmd!.payload as any).mount).toMatchObject({ mountId: r.id, generation: 2, optional: true, subPath: 'Company' });
  await onVolCommandComplete({ id: cmd!.id, op: cmd!.op, hostId: HOST, sandboxId: sbx, payload: cmd!.payload }, { status: 'done', result: { generation: 2, mountedCommitId: drive.c2 } }, null);
  const get = await app.request(`/v1/sandboxes/${sbx}/volumes`);
  expect((await get.json() as any).mounts[0]).toMatchObject({ state: 'mounted', required: false, code: null, retry_at: null, attempts: 1 });
});

dbTest('a pending mount pinned to a version is attached beside the sandbox that boots from the volume', async () => {
  const { retryHeldMounts } = await import('./optionalMounts');
  const drive = await volume();
  await failedDerivation(drive.volId, drive.c1, 'Company');
  const sbx = (await (await create({})).json() as any).id as string;
  await running(sbx);
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${`vm_root_${drive.volId}`}, ${drive.volId}, ${ORG}, ${`sbx_root_${drive.volId}`}, ${HOST}, '/', 1, ${drive.c2}, ${drive.c2}, 'mounted')`;
  const res = await quiet(() => post(`/v1/sandboxes/${sbx}/volumes/${encodeURIComponent('/old')}`, { volume: drive.name, subdir: '/Company', ref: drive.c1, read_only: true, required: false }));
  expect(res.status, await res.clone().text()).toBe(202);
  await subimage(drive.volId, drive.c1, 'Company');
  await pg`UPDATE volume_mounts SET retry_at = now() - interval '1 second' WHERE sandbox_id = ${sbx}`;
  expect(await quiet(() => retryHeldMounts())).toMatchObject({ claimed: 1, attached: 1 });
  expect((await row(sbx, '/old')).retry_at).toBeNull();
});

dbTest('a retry that fails again backs off: attempts grow and retry_at moves out', async () => {
  const { retryHeldMounts } = await import('./optionalMounts');
  const empty = await volume({ noHead: true });
  const res = await quiet(() => create({ '/a': { volume: empty.name, required: false } }));
  const sbx = (await res.json() as any).id as string;
  await running(sbx);
  for (const expected of [1, 2]) {
    await pg`UPDATE volume_mounts SET retry_at = now() - interval '1 second' WHERE sandbox_id = ${sbx}`;
    await quiet(() => retryHeldMounts());
    const r = await row(sbx, '/a');
    expect([r.state, r.error_code, r.attempts]).toEqual(['pending', 'volume_head_missing', expected]);
    const waitS = (new Date(r.retry_at).getTime() - Date.now()) / 1000;
    expect(waitS).toBeGreaterThan(2 ** expected * 2 - 2);
    expect(waitS).toBeLessThanOrEqual(2 ** expected * 2 + 1);
  }
});

dbTest('a mount held as sub_path_too_large before the upgrade is retried at once, and attaches', async () => {
  const { retryHeldMounts } = await import('./optionalMounts');
  const drive = await volume();
  await subimage(drive.volId, drive.c2, 'Company');
  const res = await create({ '/drives/company': { volume: drive.name, subdir: '/Company', required: false } });
  const sbx = (await res.json() as any).id as string;
  await running(sbx);
  // As a CP before this change left it: failed, due, judged under this cap, head unchanged.
  await pg`UPDATE volume_mounts SET state = 'failed', device_id = NULL, retry_at = now() - interval '1 minute', error_code = 'sub_path_too_large',
             error_detail = ${pg.json({ max_bytes: cfgNumber(K.VOL_SUBDIR_MAX_BYTES), bytes: 20 * 1024 ** 3, head_commit_id: drive.c2 })}
           WHERE sandbox_id = ${sbx}`;
  expect(await quiet(() => retryHeldMounts())).toMatchObject({ claimed: 1, attached: 1 });
  expect((await row(sbx, '/drives/company')).retry_at).toBeNull();
});

// ── the host ──────────────────────────────────────────────────────────────

dbTest('a host that could not attach an optional mount holds it pending; a required one ends failed as before', async () => {
  const { reportMount } = await import('./mounts');
  const data = await volume();
  const res = await create({ '/opt': { volume: data.name, required: false }, '/req': { volume: data.name } });
  expect(res.status, await res.clone().text()).toBe(201);
  const sbx = (await res.json() as any).id as string;
  // The boot names which entry may go without (an older host ignores it).
  expect((await bootMounts(sbx)).map((m) => [m.mountPath, m.optional ?? false])).toEqual([['/opt', true], ['/req', false]]);
  const opt = await row(sbx, '/opt'), req = await row(sbx, '/req');
  await quiet(() => reportMount(HOST, opt.id, { state: 'failed', code: 'device_open_failed', error: 'vold: open: no such device' }));
  await reportMount(HOST, req.id, { state: 'failed', code: 'device_open_failed', error: 'vold: open: no such device' });
  const o = await row(sbx, '/opt'), q = await row(sbx, '/req');
  expect([o.state, o.unmounted_at, o.error_code, o.attempts, o.retry_at !== null]).toEqual(['pending', null, 'device_open_failed', 1, true]);
  expect([q.state, q.unmounted_at !== null]).toEqual(['failed', true]);
});

dbTest('template_lacks_volume_support on an optional mount fails once with the fix in it and is never retried', async () => {
  const { reportMount } = await import('./mounts');
  const { retryHeldMounts } = await import('./optionalMounts');
  const data = await volume();
  const res = await create({ '/opt': { volume: data.name, required: false } });
  expect(res.status, await res.clone().text()).toBe(201);
  const sbx = (await res.json() as any).id as string;
  await running(sbx);
  const opt = await row(sbx, '/opt');
  await quiet(() => reportMount(HOST, opt.id, { state: 'failed', code: 'template_lacks_volume_support', error: 'guest agent lacks vol1' }));
  const o = await row(sbx, '/opt');
  expect([o.state, o.unmounted_at, o.error_code, o.retry_at]).toEqual(['failed', null, 'template_lacks_volume_support', null]);
  expect(o.error).toContain('built before volumes');
  // Not even a new head makes it due.
  await pg`UPDATE volumes SET head_commit_id = ${data.c1} WHERE id = ${data.volId}`;
  expect((await quiet(() => retryHeldMounts())).claimed).toBe(0);
  expect((await row(sbx, '/opt')).attempts).toBe(1);
});

dbTest('a stop parks a held mount; the next boot leaves it out and makes it due', async () => {
  const { onSandboxState, volMountsForCommand } = await import('./mounts');
  const { db } = await import('../db/client');
  const empty = await volume({ noHead: true });
  const data = await volume();
  const res = await quiet(() => create({ '/a': { volume: empty.name, required: false }, '/data': { volume: data.name } }));
  const sbx = (await res.json() as any).id as string;
  await onSandboxState(sbx, 'stopped');
  expect((await row(sbx, '/a')).state).toBe('parked');
  const boot = await db.transaction((tx: any) => volMountsForCommand(tx, sbx, HOST, 'sandbox.start', true));
  expect((boot.volMounts ?? []).map((m: any) => m.mountPath)).toEqual(['/data']);
  const r = await row(sbx, '/a');
  expect([r.state, r.error_code]).toEqual(['pending', 'volume_head_missing']);
  expect(new Date(r.retry_at).getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
});

dbTest('a mount that failed for good is not opened by the next boot: it is tried once the sandbox runs, and waits while another one has the volume', async () => {
  const { onSandboxState, reportMount, volMountsForCommand } = await import('./mounts');
  const { retryHeldMounts } = await import('./optionalMounts');
  const { db } = await import('../db/client');
  const data = await volume();
  const res = await create({ '/opt': { volume: data.name, required: false } });
  expect(res.status, await res.clone().text()).toBe(201);
  const sbx = (await res.json() as any).id as string;
  await running(sbx);
  await quiet(async () => reportMount(HOST, (await row(sbx, '/opt')).id, { state: 'failed', code: 'template_lacks_volume_support', error: 'guest agent lacks vol1' }));
  await onSandboxState(sbx, 'stopped');
  expect([(await row(sbx, '/opt')).state, (await row(sbx, '/opt')).retry_at]).toEqual(['failed', null]);

  // Meanwhile a sandbox boots from the volume and is its one writer.
  const root = `vm_root_${data.volId}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${root}, ${data.volId}, ${ORG}, ${`sbx_root_${data.volId}`}, ${HOST}, '/', 1, ${data.c2}, ${data.c2}, 'mounted')`;
  const boot = await db.transaction((tx: any) => volMountsForCommand(tx, sbx, HOST, 'sandbox.start', true));
  expect(boot.volMounts ?? []).toEqual([]);
  let r = await row(sbx, '/opt');
  expect([r.state, r.generation, r.retry_at !== null, r.unmounted_at]).toEqual(['pending', 1, true, null]);
  await running(sbx);
  await quiet(() => retryHeldMounts());
  r = await row(sbx, '/opt');
  expect([r.state, r.error_code, r.generation]).toEqual(['pending', 'root_volume_in_use', 1]);
  await pg`DELETE FROM volume_mounts WHERE id = ${root}`;
  await pg`UPDATE volume_mounts SET retry_at = now() WHERE id = ${r.id}`;
  await quiet(() => retryHeldMounts());
  r = await row(sbx, '/opt');
  expect([r.state, r.retry_at, r.generation]).toEqual(['pending', null, 2]);
});

// ── attach ────────────────────────────────────────────────────────────────

dbTest('an optional hot attach that cannot be prepared answers 202 with the mount held; a detach ends it', async () => {
  const drive = await volume();
  const res = await create({});
  const sbx = (await res.json() as any).id as string;
  await running(sbx);
  await failedDerivation(drive.volId, drive.c2, 'Company');
  const t0 = performance.now();
  const att = await quiet(() => post(`/v1/sandboxes/${sbx}/volumes/${encodeURIComponent('/drives/company')}`, { volume: drive.name, subdir: '/Company', required: false }));
  expect(att.status, await att.clone().text()).toBe(202);
  expect(performance.now() - t0).toBeLessThan(5_000);
  expect(await att.json()).toMatchObject({ state: 'pending', required: false, code: 'sub_path_derive_failed' });
  // The same attach again replays the held mount.
  const again = await quiet(() => post(`/v1/sandboxes/${sbx}/volumes/${encodeURIComponent('/drives/company')}`, { volume: drive.name, subdir: '/Company', required: false }));
  expect(again.status).toBe(202);
  expect((await pg`SELECT count(*)::int AS n FROM volume_mounts WHERE sandbox_id = ${sbx} AND unmounted_at IS NULL`)[0]!.n).toBe(1);
  const det = await app.request(`/v1/sandboxes/${sbx}/volumes/${encodeURIComponent('/drives/company')}`, { method: 'DELETE' });
  expect(det.status, await det.clone().text()).toBe(200);
  expect(await det.json()).toEqual({ commit: null });
  expect((await row(sbx, '/drives/company')).unmounted_at).not.toBeNull();
  // Nothing was sent to the host for it.
  expect(Number((await pg`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${sbx} AND op LIKE 'volume.%'`)[0]!.n)).toBe(0);
});

dbTest('a required hot attach of the same folder still answers 503 as before', async () => {
  const drive = await volume();
  const res = await create({});
  const sbx = (await res.json() as any).id as string;
  await running(sbx);
  const failing = failDerivations(drive.volId, 'Company');
  const att = await quiet(() => post(`/v1/sandboxes/${sbx}/volumes/${encodeURIComponent('/drives/company')}`, { volume: drive.name, subdir: '/Company' }));
  expect(await failing).toBeGreaterThan(0);
  expect(att.status).toBe(503);
});

// ── a stuck volume cannot hold a create ───────────────────────────────────

/** Another transaction holds the volume's rootvol advisory lock, as a stuck create or delete would. */
async function holdingLock<T>(volId: string, f: () => Promise<T>, kind: 'rootvol' | 'row' | 'commit' = 'rootvol'): Promise<T> {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let locked!: () => void;
  const ready = new Promise<void>((r) => { locked = r; });
  const holder = pg.begin(async (t) => {
    if (kind === 'row') await t`SELECT 1 FROM volumes WHERE id = ${volId} FOR UPDATE`;
    else if (kind === 'commit') await t`SELECT 1 FROM volumes WHERE id = ${volId} FOR NO KEY UPDATE`;
    else await t`SELECT pg_advisory_xact_lock(hashtext(${`rootvol:${volId}`}))`;
    locked();
    await gate;
  });
  await ready;
  try { return await f(); } finally { release(); await holder; }
}

dbTest('a locked volume: an optional mount is held within seconds, the create is 201', async () => {
  const stuck = await volume();
  const data = await volume();
  const t0 = performance.now();
  const res = await holdingLock(stuck.volId, () => quiet(() => create({
    '/stuck': { volume: stuck.name, required: false },
    '/data': { volume: data.name },
  })));
  expect(res.status, await res.clone().text()).toBe(201);
  expect(performance.now() - t0).toBeLessThan(5_000);
  const body = await res.json() as any;
  expect(body.volume_mounts.find((m: any) => m.mount_path === '/stuck')).toMatchObject({ required: false, state: 'pending', code: 'volume_locked' });
  expect(body.volume_mounts.find((m: any) => m.mount_path === '/data')).toBeTruthy();
  expect((await bootMounts(body.id)).map((m) => m.mountPath)).toEqual(['/data']);
});

dbTest('a locked volume: a required mount fails fast with 503 volume_locked and creates nothing', async () => {
  const stuck = await volume();
  const before = await sandboxCount();
  const t0 = performance.now();
  const res = await holdingLock(stuck.volId, () => quiet(() => create({ '/stuck': { volume: stuck.name } })));
  expect(performance.now() - t0).toBeLessThan(5_000);
  expect(res.status, await res.clone().text()).toBe(503);
  const lockedBody = await res.json() as any;
  expect(lockedBody.code).toBe('volume_locked');
  expect(res.headers.get('retry-after')).toBe('2');
  expect(JSON.stringify(lockedBody)).not.toMatch(/pid|canceling statement/);
  expect(await sandboxCount()).toBe(before);
});

dbTest('a failed volume read after the create commits is not a 500', async () => {
  const data = await volume();
  const mounts = await import('./mounts');
  // Both the ordinary pool read and the owned post-COMMIT projection share
  // this completion step. Fail the response lookup, not just one transport.
  const spy = spyOn(mounts, 'serializeNamedMountRows').mockRejectedValue(new Error('connection terminated'));
  try {
    const res = await quiet(() => create({ '/data': { volume: data.name } }));
    expect(res.status, await res.clone().text()).toBe(201);
    expect((await res.json() as any).mounts_unavailable).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
  } finally { spy.mockRestore(); }
});

dbTest('three optional mounts of one locked volume cost one timeout, not three', async () => {
  const stuck = await volume();
  const t0 = performance.now();
  const res = await holdingLock(stuck.volId, () => quiet(() => create({
    '/a': { volume: stuck.name, required: false }, '/b': { volume: stuck.name, required: false }, '/c': { volume: stuck.name, required: false },
  })));
  expect(res.status, await res.clone().text()).toBe(201);
  expect(performance.now() - t0).toBeLessThan(3_500);
  const body = await res.json() as any;
  expect(body.volume_mounts.map((m: any) => m.code)).toEqual(['volume_locked', 'volume_locked', 'volume_locked']);
});

dbTest('the private-mount cap is decided over the whole set: a node request that falls back is parked, never a required mount', async () => {
  await pg`UPDATE sandboxes SET state = 'running', host_id = ${HOST} WHERE org_id = ${ORG} AND state IN ('provisioning', 'starting')`;
  const vols = [] as Array<{ name: string }>;
  for (let i = 0; i < 9; i++) vols.push(await volume());
  const spec: Record<string, unknown> = { '/opt': { volume: vols[0]!.name, share: 'node', required: false } };
  for (let i = 0; i < 8; i++) spec[`/r${i}`] = { volume: vols[i + 1]!.name };
  const res = await create(spec);
  expect(res.status, await res.clone().text()).toBe(201);
  const body = await res.json() as any;
  const by = (p: string) => body.volume_mounts.find((m: any) => m.mount_path === p);
  expect(by('/opt').state).toBe('parked');
  for (let i = 0; i < 8; i++) expect(by(`/r${i}`).state).not.toBe('parked');
});

dbTest('two creates taking the same volumes in opposite order do not deadlock', async () => {
  await pg`UPDATE sandboxes SET state = 'running', host_id = ${HOST} WHERE org_id = ${ORG} AND state IN ('provisioning', 'starting')`;
  const a = await volume(), b = await volume();
  const rs = await Promise.all([
    create({ '/a': { volume: a.name }, '/b': { volume: b.name, required: false } }),
    create({ '/b': { volume: b.name }, '/a': { volume: a.name, required: false } }),
  ].map((p) => quiet(() => p)));
  for (const r of rs) expect([201, 409]).toContain(r.status);
  for (const r of rs) expect((await r.clone().json() as any).code).not.toBe('volume_locked');
});

dbTest('a volume row held FOR UPDATE: the optional mount cannot be held, so the create is the retryable 503 volume_locked and nothing is left', async () => {
  const stuck = await volume();
  const data = await volume();
  const before = await sandboxCount();
  const t0 = performance.now();
  const res = await holdingLock(stuck.volId, () => quiet(() => create({
    '/stuck': { volume: stuck.name, required: false },
    '/data': { volume: data.name },
  })), 'row');
  expect(performance.now() - t0).toBeLessThan(5_000);
  expect(res.status, await res.clone().text()).toBe(503);
  expect((await res.json() as any).code).toBe('volume_locked');
  expect(res.headers.get('retry-after')).toBe('2');
  expect(await sandboxCount()).toBe(before);
  expect(Number((await pg`SELECT count(*)::int AS n FROM volume_mounts WHERE volume_id IN (${stuck.volId}, ${data.volId})`)[0]!.n)).toBe(0);
});

dbTest('a commit in flight on a required or healthy volume does not make the probe drop or fail anything', async () => {
  const req = await volume(), ok = await volume(), stuck = await volume();
  const res = await holdingLock(req.volId, () => holdingLock(ok.volId, () => holdingLock(stuck.volId, () => quiet(() => create({
    '/req': { volume: req.name },
    '/ok': { volume: ok.name, required: false },
    '/stuck': { volume: stuck.name, required: false },
  })), 'rootvol'), 'commit'), 'commit');
  expect(res.status, await res.clone().text()).toBe(201);
  const body = await res.json() as any;
  const by = (p: string) => body.volume_mounts.find((m: any) => m.mount_path === p);
  expect(by('/stuck')).toMatchObject({ code: 'volume_locked' });
  expect(by('/ok')).toMatchObject({ code: null });
  expect(by('/req')).toMatchObject({ code: null, required: true });
  expect((await bootMounts(body.id)).map((m) => m.mountPath).sort()).toEqual(['/ok', '/req']);
});

dbTest('the mount pass times its two parts in [create-timing]: wm_insert and wm_writer, carved out of w_mount_rows', async () => {
  // Prod 2026-11-03: one tenant's creates spent 116-160 ms in w_mount_rows where
  // its round trips account for ~60 ms; the parts say which statement holds the rest.
  const data = await volume();
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
  let res: Response;
  try {
    res = await quiet(() => create({ '/data': { volume: data.name } }));
  } finally {
    log.mockRestore();
  }
  expect(res.status, await res.clone().text()).toBe(201);
  const line = lines.find((l) => l.startsWith('[create-timing]'));
  expect(line).toBeTruthy();
  expect(line!).toMatch(/ wm_insert=\d+ wm_writer=\d+ w_mount_rows=\d+/);
  // [create-wm]: the INSERTs' replies alone, which come in before (or with) the checks behind them.
  const wm = lines.find((l) => l.startsWith('[create-wm]'));
  // spawn=: when each spawn write ahead of the mount INSERTs answered, and when the mount pass
  // began, ms from their dispatch (prod 2026-11-08: Kortix rows p50 107 ms included them).
  expect(wm, lines.join('\n')).toMatch(/^\[create-wm\] sbx_\w+ rows=\d+ insert=\d+ writer=\d+ spawn=(\w+:\d+,)*pass:\d+$/);
  const n = (k: string) => Number(wm!.match(new RegExp(` ${k}=(\\d+)`))![1]);
  expect(n('rows')).toBeLessThanOrEqual(n('insert'));
  const at = Object.fromEntries(wm!.split(' spawn=')[1]!.split(',').map((kv) => kv.split(':')).map(([k, v]) => [k, Number(v)]));
  expect(Object.keys(at)).toEqual(expect.arrayContaining(['sbx', 'wmark', 'pass']));
  // One connection answers in order: the sandbox row's reply is in no later than the mount
  // INSERTs' that rode behind it. Each number is a whole ms taken when its callback ran, so a loaded
  // runner's event loop shifts them by a few ms: 1 ms of slack failed #3108's api-int (sbx 5 > 4).
  expect(at.sbx!).toBeLessThanOrEqual(at.pass! + n('rows') + 5);
});

dbTest('the create times its enqueue in [create-timing]: enq_replay, enq_vol and enq_insert, carved out of writes', async () => {
  // Prod 2026-11-04: a create with drive mounts spent p50 241 ms in the enqueue
  // ('writes' after every w_* mark) and the line could not say which read it was.
  const data = await volume();
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
  let res: Response;
  try {
    res = await quiet(() => create({ '/data': { volume: data.name } }));
  } finally {
    log.mockRestore();
  }
  expect(res.status, await res.clone().text()).toBe(201);
  const line = lines.find((l) => l.startsWith('[create-timing]'));
  expect(line).toBeTruthy();
  for (const p of ['enq_replay', 'enq_vol', 'enq_insert']) expect(line!).toMatch(new RegExp(` ${p}=\\d+`));
  // Carved out of the enqueue's wait, so they come before 'writes'.
  expect(line!.indexOf(' enq_insert=')).toBeLessThan(line!.indexOf(' writes='));
});

dbTest('a required sub_path mount with no image is held at a boot, never left out silently; a start asks for its image first', async () => {
  const { onSandboxState, volMountsForCommand, settleBootImages } = await import('./mounts');
  const { db } = await import('../db/client');
  // The file's earlier sandboxes hold the org's pool; this one needs room.
  await pg`UPDATE sandboxes SET deleted_at = now() WHERE org_id = ${ORG} AND deleted_at IS NULL`;
  const drive = await volume();
  await subimage(drive.volId, drive.c2, 'Company');
  const res = await create({ '/drives/company': { volume: drive.name, subdir: '/Company' } });
  const sbx = (await res.json() as any).id as string;
  await onSandboxState(sbx, 'stopped');
  await pg`DELETE FROM volume_subimages WHERE volume_id = ${drive.volId}`;
  await settleBootImages(sbx, 0);
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE op = 'volume.gateway.subimage' AND payload->>'volumeId' = ${drive.volId} AND status = 'pending'` as any;
  expect(n).toBeGreaterThan(0);
  const boot = await db.transaction((tx: any) => volMountsForCommand(tx, sbx, HOST, 'sandbox.start', true));
  expect(boot.volMounts ?? []).toEqual([]);
  const r = await row(sbx, '/drives/company');
  expect([r.state, r.error_code, r.required]).toEqual(['pending', 'sub_path_deriving', true]);
});
