// GET /v1/volumes/:v/health against a real schema and a stand-in gateway
// that answers over TLS like a host does (its lock and upload plans are set
// per volume by the test). The shapes of home-stuck-20261025, a stale upload
// intent, a held gateway lock and a mount stuck unmounting, each get their
// reason; a healthy volume is ok; nothing the route reads is changed by it;
// and it answers in p50 < 50 ms on a volume with 10,000 commits.
import { afterAll, beforeAll, expect } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

// The gateway port, its CA and the grant signer are read at import time.
const dir = mkdtempSync(join(tmpdir(), 'pt-vol-health-'));
const gen = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
  '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=127.0.0.1',
  '-addext', 'subjectAltName=IP:127.0.0.1']);
if (gen.exitCode !== 0) throw new Error(`openssl: ${gen.stderr.toString()}`);
const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
const port = probe.port;
probe.stop(true);
process.env.PT_VSOCK_PROXY_PORT = String(port);
process.env.PT_VSOCK_PROXY_CA = join(dir, 'cert.pem');
process.env.PT_CACHE_GRANT_ACTIVE_KID = 'vol-health-int';
process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 47).toString('base64url');

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } = await import('../test/factories');
const { newCommitId, newIntentId, newMergeJobId, newMountId, newVolumeId } = await import('./paths');
const { loadConfig } = await import('../config');

type GwState = { lock?: { held: boolean; op?: string; heldMs?: number; waiters?: number }; uploads?: string[]; status?: number };
/** A storage call that cannot connect, in a host's own words. */
const NO_STORE = 'commit_failed: upload part 3 of 9: hostword: connection refused';
const gw = new Map<string, GwState>();
let gwCalls = 0;
const gateway = Bun.serve({
  hostname: '127.0.0.1', port,
  tls: { cert: readFileSync(join(dir, 'cert.pem')), key: readFileSync(join(dir, 'key.pem')) },
  fetch(req) {
    const u = new URL(req.url);
    if (req.method !== 'GET' || u.pathname !== '/v1/vol-gw/health') return Response.json({ code: 'not_found', error: 'stand-in gateway' }, { status: 404 });
    if (!req.headers.get('x-pt-vol-grant')) return Response.json({ code: 'forbidden', error: 'no grant' }, { status: 403 });
    gwCalls++;
    const st = gw.get(u.searchParams.get('volume') ?? '') ?? {};
    if (st.status === 404) return new Response('404 page not found', { status: 404 });
    if (st.status) return Response.json({ code: 'internal', error: NO_STORE }, { status: st.status });
    const l = st.lock ?? { held: false };
    return Response.json({
      lock: { held: l.held, op: l.op ?? '', since: l.held ? new Date(Date.now() - (l.heldMs ?? 0)).toISOString() : '', heldMs: l.heldMs ?? 0, waiters: l.waiters ?? 0 },
      uploads: (st.uploads ?? []).map((id) => ({ uploadId: id, commitId: 'vc_x', expiresAt: new Date().toISOString(), usedAt: new Date().toISOString(), ended: false })),
    });
  },
});

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'c'.repeat(64);
let orgId = '';
let hostId = '';
let deadHostId = '';
const vols: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  deadHostId = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1, lastHeartbeat: new Date(Date.now() - 3_600_000) });
  await pg`UPDATE hosts SET vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1', proxy_reachable = true WHERE id IN (${hostId}, ${deadHostId})`;
});

afterAll(async () => {
  gateway.stop(true);
  rmSync(dir, { recursive: true, force: true });
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_pending_blocks WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_pending_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commit_intents WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM host_events WHERE host_id IN (${hostId}, ${deadHostId})`;
  await pg`DELETE FROM host_commands WHERE host_id IN (${hostId}, ${deadHostId})`;
  await pg`DELETE FROM hosts WHERE id IN (${hostId}, ${deadHostId})`;
  await cleanupOrg(pg, orgId);
  await loadConfig();
  await pg.end();
}, 120_000);

async function app(scopes: string[] = ['*']) {
  const { Hono } = await import('hono');
  const { volumesRoute } = await import('../api/volumes');
  const a = new Hono();
  a.use('*', async (c: any, next: any) => { c.set('auth', { orgId, apiKeyId: 'key_health', userId: 'usr_health', role: 'org', scopes }); await next(); });
  a.route('/v1/volumes', volumesRoute);
  return a;
}

/** A volume with `n` head commits (seq 1..n), its gateway on `gateway`. */
async function volume(opts: { gateway?: string | null; commits?: number } = {}): Promise<{ id: string; head: string; seq: (i: number) => Promise<string> }> {
  const id = newVolumeId();
  vols.push(id);
  const n = opts.commits ?? 3;
  const gwHost = opts.gateway === undefined ? hostId : opts.gateway;
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, durable_seq)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${gwHost}, 1, ${n}, ${n})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at)
           SELECT 'vc_' || ${id.slice(4)} || lpad(g::text, 6, '0'), ${id}, ${orgId}, g, true,
                  CASE WHEN g = 1 THEN 'init' ELSE 'fast' END, 'system', ${sha('1')}, ${sha('e')}, 1073741824, true,
                  now() - make_interval(secs => ${n} - g + 60)
             FROM generate_series(1, ${n}) g`;
  const head = `vc_${id.slice(4)}${String(n).padStart(6, '0')}`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  return { id, head, seq: async (i: number) => `vc_${id.slice(4)}${String(i).padStart(6, '0')}` };
}

async function addMount(volumeId: string, o: { state?: string; mountedCommitId: string; updatedSecondsAgo?: number; readOnly?: boolean; sandboxId?: string; mountPath?: string }) {
  const id = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, read_only, base_commit_id, mounted_commit_id, state, updated_at, created_at)
           VALUES (${id}, ${volumeId}, ${orgId}, ${o.sandboxId ?? `sbx_${id.slice(3)}`}, ${hostId}, ${o.mountPath ?? '/home/dev'}, ${o.readOnly ?? false}, ${o.mountedCommitId}, ${o.mountedCommitId},
                   ${o.state ?? 'mounted'}, now() - make_interval(secs => ${o.updatedSecondsAgo ?? 5}), now() - interval '1 hour')`;
  return id;
}

async function health(volumeId: string, query = '', scopes?: string[]) {
  const a = await app(scopes);
  const r = await a.request(`/v1/volumes/${volumeId}/health${query}`);
  return { status: r.status, body: await r.json() as any };
}

/** Every row the route reads, as one digest: it must not change one. */
async function digest(volumeId: string): Promise<string> {
  const [r] = await pg`
    SELECT md5(concat_ws('|',
      (SELECT v::text FROM volumes v WHERE id = ${volumeId}),
      (SELECT string_agg(i::text, ',' ORDER BY id) FROM volume_commit_intents i WHERE volume_id = ${volumeId}),
      (SELECT string_agg(m::text, ',' ORDER BY id) FROM volume_mounts m WHERE volume_id = ${volumeId}),
      (SELECT string_agg(j::text, ',' ORDER BY id) FROM volume_merge_jobs j WHERE volume_id = ${volumeId}),
      (SELECT count(*)::text || max(seq)::text FROM volume_commits WHERE volume_id = ${volumeId}),
      (SELECT string_agg(c::text, ',' ORDER BY id) FROM host_commands c WHERE host_id IN (${hostId}, ${deadHostId})),
      (SELECT string_agg(h.id || h.state || h.last_heartbeat::text, ',' ORDER BY id) FROM hosts h WHERE id IN (${hostId}, ${deadHostId}))
    )) AS d` as any[];
  return r.d;
}

const beat = () => pg`UPDATE hosts SET last_heartbeat = now() WHERE id = ${hostId}`;

dbTest('a healthy volume is ok: the gateway answers an idle lock, nothing is open, every mount is current', async () => {
  await beat();
  const v = await volume();
  gw.set(v.id, { lock: { held: false } });
  await addMount(v.id, { mountedCommitId: v.head });
  const before = await digest(v.id);
  const { status, body } = await health(v.id);
  expect(status).toBe(200);
  expect(body).toMatchObject({
    volume_id: v.id, status: 'ok', reason: null, reasons: [],
    head: { commit_id: v.head, seq: 3, durable_seq: 3, sync_mode: 'drive' },
    gateway: { host_id: hostId, healthy: true, probe: 'ok', lock: { source: 'gateway', held: false, holder: null, waiters: 0 } },
    intents: { open: 0, items: [] },
    merge_queue: { depth: 0, pending: 0, running: 0, parked: 0, oldest: null },
    mounts: { live: 1 },
    pending_blocks: { count: 0, lost: 0 },
  });
  expect(body.mounts.items[0]).toMatchObject({ state: 'mounted', stale: false, commits_behind: 0 });
  // By name too, and read-only all the way: no row moved.
  expect((await health(v.id.toLowerCase())).body.status).toBe('ok');
  expect(await digest(v.id)).toBe(before);
});

dbTest('home-stuck-20261025: a stale upload intent, a held gateway lock and a mount stuck unmounting each get their reason', async () => {
  await beat();
  const v = await volume();
  // The upload that 504'd: its plan is gone from the gateway, its intent never ended.
  const intentId = newIntentId();
  await pg`INSERT INTO volume_commit_intents (id, volume_id, org_id, host_id, commit_id, base_commit_id, lease_expires_at, pending_bytes, upload_id, created_at)
           VALUES (${intentId}, ${v.id}, ${orgId}, ${hostId}, ${newCommitId()}, ${v.head}, now() - interval '1 hour', 4096, 'vu_stuck504', now() - interval '3 hours')`;
  // The gateway lock, held by a merge for 25 minutes with three calls behind it.
  gw.set(v.id, { lock: { held: true, op: 'merge', heldMs: 25 * 60_000, waiters: 3 } });
  // The detach that never finished: no host command is working on it any more.
  const mountId = await addMount(v.id, { state: 'unmounting', mountedCommitId: v.head, updatedSecondsAgo: 1800 });

  const before = await digest(v.id);
  const { status, body } = await health(v.id);
  expect(status).toBe(200);
  expect(body.status).toBe('stuck');
  const byCode = Object.fromEntries(body.reasons.map((r: any) => [r.code, r]));
  expect(Object.keys(byCode).sort()).toEqual(['gateway_lock_held', 'mount_stuck_unmounting', 'upload_intent_stale']);
  expect(byCode.upload_intent_stale).toMatchObject({ severity: 'stuck', ref: { intent_id: intentId, upload_id: 'vu_stuck504' } });
  expect(byCode.upload_intent_stale.age_seconds).toBeGreaterThanOrEqual(3 * 3600 - 5);
  expect(byCode.gateway_lock_held).toMatchObject({ severity: 'stuck', ref: { kind: 'merge', source: 'gateway', host_id: hostId } });
  expect(byCode.gateway_lock_held.message).toContain('3 calls wait behind it');
  expect(byCode.mount_stuck_unmounting).toMatchObject({ severity: 'stuck', ref: { mount_id: mountId, state: 'unmounting', command_id: null } });
  expect(body.reason).toBe('upload_intent_stale');
  expect(body.intents.items[0]).toMatchObject({ intent_id: intentId, kind: 'upload', lapsed: true, on_gateway: false, reserved_bytes: 4096 });
  expect(body.gateway.lock).toMatchObject({ source: 'gateway', held: true, waiters: 3, holder: { kind: 'merge' } });
  expect(body.mounts.items[0]).toMatchObject({ mount_id: mountId, state: 'unmounting', command: null });
  expect(await digest(v.id)).toBe(before);
});

dbTest('each shape alone gets its own reason', async () => {
  await beat();
  // A stale upload intent alone.
  const a = await volume();
  gw.set(a.id, { lock: { held: false } });
  await pg`INSERT INTO volume_commit_intents (id, volume_id, org_id, host_id, commit_id, base_commit_id, lease_expires_at, upload_id, created_at)
           VALUES (${newIntentId()}, ${a.id}, ${orgId}, ${hostId}, ${newCommitId()}, ${a.head}, now() - interval '10 minutes', 'vu_lapsed', now() - interval '40 minutes')`;
  expect((await health(a.id)).body).toMatchObject({ status: 'stuck', reason: 'upload_intent_stale' });

  // A held gateway lock alone, as the gateway reports it.
  const b = await volume();
  gw.set(b.id, { lock: { held: true, op: 'write', heldMs: 400_000, waiters: 1 } });
  expect((await health(b.id)).body).toMatchObject({ status: 'stuck', reason: 'gateway_lock_held', reasons: [{ ref: { kind: 'write', source: 'gateway' } }] });

  // A held gateway lock alone, inferred: a gateway that predates the route,
  // and a merge batch it picked up five minutes ago.
  const c = await volume();
  gw.set(c.id, { status: 404 });
  const cmd = `cmd_${newMergeJobId().slice(3)}`;
  await pg`INSERT INTO host_commands (id, host_id, op, payload, status, created_at, picked_at, visibility_timeout_s)
           VALUES (${cmd}, ${hostId}, 'volume.gateway.merge', ${pg.json({ volumeId: c.id })}, 'in_progress', now() - interval '301 seconds', now() - interval '300 seconds', 600)`;
  const side = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, base_id)
           VALUES (${side}, ${c.id}, ${orgId}, NULL, false, 'side', 'sandbox', ${sha('2')}, ${sha('f')}, 1073741824, true, ${c.head})`;
  const jobId = newMergeJobId();
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state, command_id, created_at) VALUES (${jobId}, ${c.id}, ${side}, 'running', ${cmd}, now() - interval '302 seconds')`;
  const r = (await health(c.id)).body;
  expect(r).toMatchObject({ status: 'stuck', reason: 'gateway_lock_held' });
  expect(r.gateway).toMatchObject({ probe: 'unsupported', lock: { source: 'inferred', held: true, holder: { kind: 'merge', id: jobId, host_id: hostId } } });
  expect(r.merge_queue).toMatchObject({ depth: 1, running: 1, oldest: { job_id: jobId, state: 'running' }, running_command: { command_id: cmd, status: 'in_progress' } });

  // A mount stuck unmounting alone, with its detach command still pending on the host.
  const d = await volume();
  gw.set(d.id, { lock: { held: false } });
  const sbx = `sbx_${newMountId().slice(3)}`;
  const m = await addMount(d.id, { state: 'unmounting', mountedCommitId: d.head, updatedSecondsAgo: 600, sandboxId: sbx });
  const ucmd = `cmd_${newMountId().slice(3)}`;
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, visibility_timeout_s)
           VALUES (${ucmd}, ${hostId}, ${sbx}, 'volume.unmount', ${pg.json({ sandboxId: sbx, mountId: m, commit: true })}, 'pending', now() - interval '600 seconds', 300)`;
  const dr = (await health(d.id)).body;
  expect(dr).toMatchObject({ status: 'stuck', reason: 'mount_stuck_unmounting' });
  expect(dr.reasons[0].message).toContain('its volume.unmount command is pending');
  expect(dr.mounts.items[0].command).toMatchObject({ command_id: ucmd, op: 'volume.unmount', status: 'pending' });
});

dbTest('a stuck transition names the command deciding it: an attach by the row\'s command, a boot by the sandbox\'s start', async () => {
  await beat();
  const v = await volume();
  gw.set(v.id, { lock: { held: false } });
  // An attach: volume.mount carries the mount nested in its payload (no
  // top-level mountId); the row names the command.
  const sbxA = `sbx_${newMountId().slice(3)}`;
  const attached = await addMount(v.id, { state: 'pending', mountedCommitId: v.head, updatedSecondsAgo: 400, sandboxId: sbxA });
  const mcmd = `cmd_${newMountId().slice(3)}`;
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, picked_at, visibility_timeout_s)
           VALUES (${mcmd}, ${hostId}, ${sbxA}, 'volume.mount', ${pg.json({ sandboxId: sbxA, mount: { mountId: attached } })}, 'in_progress',
                   now() - interval '400 seconds', now() - interval '399 seconds', 600)`;
  await pg`UPDATE volume_mounts SET command_id = ${mcmd} WHERE id = ${attached}`;
  // A mount pending on its sandbox's boot: sandbox.start carries every mount.
  const sbxB = `sbx_${newMountId().slice(3)}`;
  const booting = await addMount(v.id, { state: 'pending', mountedCommitId: v.head, updatedSecondsAgo: 400, sandboxId: sbxB });
  const scmd = `cmd_${newMountId().slice(3)}`;
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, visibility_timeout_s)
           VALUES (${scmd}, ${hostId}, ${sbxB}, 'sandbox.start', ${pg.json({ sandboxId: sbxB, volMounts: [{ mountId: booting }] })}, 'pending',
                   now() - interval '400 seconds', 600)`;
  // An unrelated live command on a mount's sandbox is not what decides it.
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, visibility_timeout_s)
           VALUES (${`cmd_${newMountId().slice(3)}`}, ${hostId}, ${sbxA}, 'volume.commit', ${pg.json({ sandboxId: sbxA, mountId: attached })}, 'pending', now(), 300)`;

  const body = (await health(v.id)).body;
  expect(body).toMatchObject({ status: 'stuck', reason: 'mount_stuck_pending' });
  const byMount = Object.fromEntries(body.reasons.map((r: any) => [r.ref?.mount_id, r]));
  expect(byMount[attached]).toMatchObject({ code: 'mount_stuck_pending', ref: { command_id: mcmd } });
  expect(byMount[attached].message).toContain('its volume.mount command is in_progress');
  expect(byMount[booting]).toMatchObject({ code: 'mount_stuck_pending', ref: { command_id: scmd } });
  expect(byMount[booting].message).toContain('its sandbox.start command is pending');
});

dbTest('a mount behind the head on commits it did not write is stale; its own commits and merges of them are not', async () => {
  await beat();
  const v = await volume({ commits: 5 });
  gw.set(v.id, { lock: { held: false } });
  const c2 = await v.seq(2);
  const own = await addMount(v.id, { mountedCommitId: c2 });
  const other = await addMount(v.id, { mountedCommitId: c2 });
  // Seq 3..5 were fast commits of `own`, and a merge of `own`'s side commit at seq 6.
  await pg`UPDATE volume_commits SET mount_id = ${own} WHERE volume_id = ${v.id} AND seq BETWEEN 3 AND 5`;
  const side = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, mount_id)
           VALUES (${side}, ${v.id}, ${orgId}, NULL, false, 'side', 'sandbox', ${sha('3')}, ${sha('a')}, 1073741824, true, ${own})`;
  const merge = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, merged_from)
           VALUES (${merge}, ${v.id}, ${orgId}, 6, true, 'merge', 'system', ${sha('4')}, ${sha('b')}, 1073741824, true, ${pg.json([side])})`;
  await pg`UPDATE volumes SET head_commit_id = ${merge}, commit_seq = 6, durable_seq = 6 WHERE id = ${v.id}`;
  const body = (await health(v.id)).body;
  const byId = Object.fromEntries(body.mounts.items.map((m: any) => [m.mount_id, m]));
  expect(byId[own]).toMatchObject({ stale: false, commits_behind: 0 });
  expect(byId[other]).toMatchObject({ stale: true, commits_behind: 4 });
  // Being behind is how git-mode mounts work: a notice, not a verdict.
  expect(body).toMatchObject({ status: 'ok', reason: null, reasons: [{ code: 'mount_stale', severity: 'notice', ref: { mount_id: other } }] });
});

dbTest('a mount behind says why, from its last sync since the first commit it misses', async () => {
  await beat();
  const v = await volume({ commits: 5 }); // made 64 to 60 seconds ago
  gw.set(v.id, { lock: { held: false } });
  const sbx = `sbx_${newMountId().slice(3)}`;
  const m = await addMount(v.id, { mountedCommitId: await v.seq(2), sandboxId: sbx });
  const twin = await addMount(v.id, { mountedCommitId: await v.seq(2), sandboxId: sbx, mountPath: '/twin' });
  const sync = async (secondsAgo: number, status: string, result: object | null, o: { mount?: string; error?: string } = {}) => {
    await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, result, error_message, created_at, visibility_timeout_s)
             VALUES (${`cmd_${newMountId().slice(3)}`}, ${hostId}, ${sbx}, 'volume.sync', ${pg.json({ sandboxId: sbx, mountId: o.mount ?? m })}, ${status},
                     ${result && pg.json(result as any)}, ${o.error ?? null}, now() - make_interval(secs => ${secondsAgo}), 300)`;
  };
  const why = async () => {
    const said = (await health(v.id)).body.reasons.filter((r: any) => r.code === 'mount_stale');
    return Object.fromEntries(said.map((r: any) => [r.ref.mount_id, r.message.split('did not write')[1]]));
  };
  const plain = '; pull it before it commits';
  // One from before the commits it misses says nothing about them.
  await sync(600, 'done', { behind: 1, openDatabase: 'old.db' });
  expect(await why()).toEqual({ [m]: plain, [twin]: plain });
  await sync(50, 'failed', null, { error: 'guest did not answer' });
  expect(await why()).toEqual({ [m]: ': its last sync failed: it did not complete on its host', [twin]: plain });
  await sync(45, 'failed', null, { error: 'read /srv/x: guest_stat_too_old: stat: unrecognized option' });
  expect((await why())[m]).toMatch(/^: its last sync failed: guest_stat_too_old: .*install coreutils/);
  await sync(40, 'done', { behind: 1, openDatabase: 'app/notes.db' });
  // Later ones that say nothing about it: one that joined a running sync, one not run yet, the twin's.
  await sync(30, 'done', { coalesced: true });
  await sync(20, 'pending', null);
  await sync(10, 'done', { behind: 1, openDatabase: 'twin.db' }, { mount: twin });
  const open = (p: string) => `: a program in the sandbox has the database ${p} open, and its newer version waits until the program closes it`;
  expect(await why()).toEqual({ [m]: open('/home/dev/app/notes.db'), [twin]: open('/twin/twin.db') });
  await sync(5, 'done', { behind: 1, unsureDatabase: 'app/notes.db' });
  expect((await why())[m]).toMatch(/^: it could not be told whether a program in the sandbox has the database \/home\/dev\/app\/notes\.db open/);
  // At the head, which the host reports without a command: nothing is left.
  await pg`UPDATE volume_mounts SET mounted_commit_id = ${v.head} WHERE id = ${m}`;
  expect(await why()).toEqual({ [twin]: open('/twin/twin.db') });
});

dbTest('an unhealthy gateway host is reported and never reassigned by the health check', async () => {
  const v = await volume({ gateway: deadHostId });
  const before = await digest(v.id);
  const body = (await health(v.id)).body;
  expect(body).toMatchObject({ status: 'degraded', reason: 'gateway_unhealthy', gateway: { host_id: deadHostId, healthy: false, probe: 'skipped', lock: { source: 'inferred', held: false } } });
  expect(await digest(v.id)).toBe(before);
  const [row] = await pg`SELECT gateway_host_id FROM volumes WHERE id = ${v.id}` as any[];
  expect(row.gateway_host_id).toBe(deadHostId);
});

dbTest('?probe=false skips the gateway; a volumes:read key may ask, an unknown volume is 404', async () => {
  await beat();
  const v = await volume();
  gw.set(v.id, { lock: { held: true, op: 'merge', heldMs: 999_000 } });
  const calls = gwCalls;
  const r = await health(v.id, '?probe=false', ['volumes:read']);
  expect(r.status).toBe(200);
  expect(gwCalls).toBe(calls);
  expect(r.body).toMatchObject({ status: 'ok', gateway: { probe: 'skipped', healthy: true, lock: { source: 'inferred', held: false } } });
  expect((await health(newVolumeId())).status).toBe(404);
});

dbTest('p50 < 50 ms and p95 < 200 ms on a volume with 10,000 commits, mounts far behind, and a history of intents and merges', async () => {
  await beat();
  const N = 10_000;
  const v = await volume({ commits: N });
  gw.set(v.id, { lock: { held: false }, uploads: ['vu_live'] });
  // History the route must not wade through: an intent per commit (all done),
  // a merge job per 10 commits (done), and fast-ack rows long flushed.
  await pg`INSERT INTO volume_commit_intents (id, volume_id, org_id, host_id, commit_id, lease_expires_at, state, created_at, finished_at)
           SELECT 'vi_' || ${v.id.slice(4)} || lpad(g::text, 6, '0'), ${v.id}, ${orgId}, ${hostId}, 'vc_' || ${v.id.slice(4)} || lpad(g::text, 6, '0'),
                  now(), 'done', now() - make_interval(secs => ${N} - g + 60), now() - make_interval(secs => ${N} - g + 59)
             FROM generate_series(1, ${N}) g`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, mount_id)
           SELECT 'vc_s' || ${v.id.slice(5)} || lpad(g::text, 6, '0'), ${v.id}, ${orgId}, NULL, false, 'side', 'sandbox', ${sha('5')}, ${sha('6')}, 1073741824, true, 'vm_other'
             FROM generate_series(1, ${N / 10}) g`;
  await pg`UPDATE volume_commits SET kind = 'merge', merged_from = jsonb_build_array('vc_s' || ${v.id.slice(5)}::text || lpad((seq / 10)::text, 6, '0'))
            WHERE volume_id = ${v.id} AND seq % 10 = 0`;
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state, created_at, finished_at)
           SELECT 'vj_' || ${v.id.slice(4)} || lpad(g::text, 6, '0'), ${v.id}, 'vc_s' || ${v.id.slice(5)} || lpad(g::text, 6, '0'), 'done', now(), now()
             FROM generate_series(1, ${N / 10}) g`;
  // Live state: one open upload, two pending merge jobs, three mounts (one at
  // the head, one 9,000 commits behind, one read-only far behind).
  await pg`INSERT INTO volume_commit_intents (id, volume_id, org_id, host_id, commit_id, lease_expires_at, upload_id)
           VALUES (${newIntentId()}, ${v.id}, ${orgId}, ${hostId}, ${newCommitId()}, now() + interval '10 minutes', 'vu_live')`;
  for (const i of [1, 2]) {
    const side = newCommitId();
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
             VALUES (${side}, ${v.id}, ${orgId}, NULL, false, 'side', 'sandbox', ${sha(String(i))}, ${sha('7')}, 1073741824, true)`;
    await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state) VALUES (${newMergeJobId()}, ${v.id}, ${side}, 'pending')`;
  }
  await addMount(v.id, { mountedCommitId: v.head });
  await addMount(v.id, { mountedCommitId: await v.seq(1000) });
  await addMount(v.id, { mountedCommitId: await v.seq(10), readOnly: true });
  await pg`ANALYZE volume_commits, volume_commit_intents, volume_merge_jobs, volume_mounts`;

  await beat(); // the fixture took a while: keep the gateway host inside its 60 s heartbeat window
  const a = await app();
  const url = `/v1/volumes/${v.id}/health`;
  for (let i = 0; i < 10; i++) await (await a.request(url)).json(); // warm
  const ms: number[] = [];
  let last: any = null;
  for (let i = 0; i < 200; i++) {
    const t0 = performance.now();
    const r = await a.request(url);
    last = await r.json();
    ms.push(performance.now() - t0);
    expect(r.status).toBe(200);
  }
  ms.sort((x, y) => x - y);
  const p50 = ms[Math.floor(ms.length * 0.5)]!, p95 = ms[Math.floor(ms.length * 0.95)]!;
  console.log(`[health] 10k-commit volume: p50 ${p50.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms, max ${ms[ms.length - 1]!.toFixed(1)} ms (gateway probe on)`);
  // A bad plan on 10,000 commits costs hundreds of ms on every request, so the
  // median catches it. The tail is the runner's: p95 read 51.4 ms on a loaded one
  // (Dev 5db154845, 2026-11-06), with this code unchanged since October.
  expect(p50).toBeLessThan(50);
  expect(p95).toBeLessThan(200);
  // Named first, so a failure says which finding it was.
  expect(last.reasons.filter((r: any) => r.severity !== 'notice')).toEqual([]);
  expect(last).toMatchObject({ status: 'ok', head: { seq: N }, intents: { open: 1 }, merge_queue: { pending: 2, depth: 2 }, mounts: { live: 3 } });
  expect(last.intents.items[0]).toMatchObject({ upload_id: 'vu_live', on_gateway: true });
  const behind = last.mounts.items.map((m: any) => m.commits_behind).sort((x: number, y: number) => x - y);
  // At most 1,000 commits are counted per mount; every 10th is a merge of another mount's side commit.
  expect(behind).toEqual([0, 1000, 1000]);
}, 120_000);

dbTest('a fenced generation\'s report of what it dropped is kept once, only from its host, and named by the health of its volume', async () => {
  await beat();
  const { hostReportMount } = await import('./hostApi');
  const { fencedDrops } = await import('./fencedDrops');
  const v = await volume();
  gw.set(v.id, { lock: { held: false } });
  // The sandbox was started on another host (generation 3); this host held 2.
  const tpl = await makeTemplate(pg);
  const sbx = await makeSandbox(pg, { orgId, templateId: tpl, hostId: deadHostId });
  await pg`UPDATE sandboxes SET prev_host_id = ${hostId} WHERE id = ${sbx}`;
  const mountId = await addMount(v.id, { mountedCommitId: v.head, sandboxId: sbx });
  await pg`UPDATE volume_mounts SET generation = 3, host_id = ${deadHostId} WHERE id = ${mountId}`;
  const before = await digest(v.id);
  const report = (gen: number, host = hostId) => hostReportMount(host, mountId, {
    state: 'lost', code: 'mount_fenced', generation: gen, dirtyBytes: 6 * 4096, droppedBlocks: 3, lastCommitId: v.head, error: 'generation 2 was fenced',
  });
  const n0 = fencedDrops.reports;
  // A generation newer than the row's was never fenced.
  expect((await report(4)).status).toBe(403);
  // Taken, and a resent report changes nothing.
  expect((await report(2)).status).toBe(200);
  expect((await report(2)).status).toBe(200);
  expect(fencedDrops.reports - n0).toBe(1);
  const rows = await pg`SELECT host_id, context FROM host_events WHERE kind = 'vol_mount_fenced' AND context->>'mountId' = ${mountId}` as any[];
  expect(rows.length).toBe(1);
  expect(rows[0].host_id).toBe(hostId);
  expect(rows[0].context).toMatchObject({ volumeId: v.id, generation: 2, currentGeneration: 3, droppedBytes: 24_576, droppedBlocks: 3, sinceCommitId: v.head });
  // The mount's row is the new generation's: untouched.
  expect(await digest(v.id)).toBe(before);
  const { status, body } = await health(v.id);
  expect(status).toBe(200);
  expect(body.status).toBe('ok');
  expect(body.reasons).toEqual([expect.objectContaining({
    code: 'mount_fenced_writes_dropped', severity: 'notice',
    message: `the writer of mount ${mountId} (on ${sbx}) was fenced at generation 2; 24576 bytes in 3 blocks unsaved since commit ${v.head} were dropped`,
    ref: expect.objectContaining({ mount_id: mountId, sandbox_id: sbx, host_id: hostId, generation: 2, dropped_bytes: 24_576, dropped_blocks: 3, since_commit_id: v.head }),
  })]);
  await pg`DELETE FROM volume_mounts WHERE id = ${mountId}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sbx}`;
  await pg`DELETE FROM sandboxes WHERE id = ${sbx}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
});

dbTest('a fenced report from a host that never held the mount is refused and recorded nowhere', async () => {
  const { hostReportMount } = await import('./hostApi');
  const v = await volume();
  const mountId = await addMount(v.id, { mountedCommitId: v.head });
  await pg`UPDATE volume_mounts SET generation = 3, host_id = ${hostId} WHERE id = ${mountId}`;
  const r = await hostReportMount(deadHostId, mountId, { state: 'lost', code: 'mount_fenced', generation: 2, dirtyBytes: 4096, droppedBlocks: 1 });
  expect(r.status).toBe(403);
  expect((await pg`SELECT count(*)::int AS n FROM host_events WHERE kind = 'vol_mount_fenced' AND context->>'mountId' = ${mountId}` as any[])[0].n).toBe(0);
});

dbTest("a lost host's unsaved writes are recorded when its mounts are marked lost, and named by the volume's health after the takeover", async () => {
  await beat();
  const { markHostMountsLost } = await import('./mounts');
  const { publicSandboxEvent } = await import('../sandboxTimeline');
  const v = await volume();
  gw.set(v.id, { lock: { held: false } });
  const lastBeat = new Date(Date.now() - 20 * 60_000);
  const lost = await makeHost(pg, { state: 'lost', unarchiveRefsV: 1, lastHeartbeat: lastBeat });
  try {
    // Its last report: 24 KiB unsaved since 40 s before it went silent, at the
    // default durability (fsyncs acknowledged before a commit holds them).
    const since = new Date(lastBeat.getTime() - 40_000);
    const dirty = await addMount(v.id, { mountedCommitId: v.head });
    const clean = await addMount(v.id, { mountedCommitId: v.head });
    await pg`UPDATE volume_mounts SET host_id = ${lost}, last_commit_id = ${v.head}, last_commit_at = ${new Date(since.getTime() - 5_000)} WHERE id IN (${dirty}, ${clean})`;
    await pg`UPDATE volume_mounts SET dirty_bytes = 24576, unsaved_since = ${since} WHERE id = ${dirty}`;
    expect(await markHostMountsLost(lost)).toBe(2);
    // A pass that finds them lost already records nothing again.
    expect(await markHostMountsLost(lost)).toBe(0);
    const evs = await pg`SELECT sandbox_id, severity, context FROM host_events WHERE host_id = ${lost} AND kind = 'vol_mount_host_lost'` as any[];
    expect(evs.length).toBe(1);
    expect(evs[0].context).toMatchObject({ volumeId: v.id, mountId: dirty, generation: 1, durability: 'commit', dirtyBytes: 24_576,
      unsavedSince: since.toISOString(), lastReportAt: lastBeat.toISOString(), lastCommitId: v.head });
    // The sandbox's own timeline says it too, with no host in it.
    const pub = publicSandboxEvent({ id: 'evt_x', ts: new Date(), host_id: lost, sandbox_id: evs[0].sandbox_id, kind: 'vol_mount_host_lost', severity: 'warn', message: '', context: evs[0].context });
    expect(pub).toMatchObject({ type: 'unsaved_writes_lost', severity: 'warn', detail: { lost_bytes: 24_576, unsaved_since_s: Math.floor(since.getTime() / 1000) } });
    expect(JSON.stringify(pub)).not.toContain(lost);
    // The sandbox starts elsewhere: the next generation takes the row and the
    // next beat its figures. The loss is still named.
    await pg`UPDATE volume_mounts SET generation = 2, host_id = ${hostId}, state = 'mounted', error = NULL, dirty_bytes = 0, unsaved_since = NULL WHERE id IN (${dirty}, ${clean})`;
    const { status, body } = await health(v.id);
    expect(status).toBe(200);
    expect(body.status).toBe('ok');
    expect(body.reasons).toEqual([expect.objectContaining({
      code: 'mount_host_lost_writes_dropped', severity: 'notice',
      ref: expect.objectContaining({ mount_id: dirty, host_id: lost, generation: 1, lost_bytes: 24_576, unsaved_since: since.toISOString(), last_report_at: lastBeat.toISOString(), last_commit_id: v.head }),
    })]);
    expect(body.reasons[0].message).toContain(`24576 bytes written since ${since.toISOString()} were not saved at its last report (${lastBeat.toISOString()}) and are gone`);
  } finally {
    await pg`DELETE FROM host_events WHERE host_id = ${lost}`;
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v.id}`;
    await pg`DELETE FROM hosts WHERE id = ${lost}`;
  }
});

dbTest('a host that comes back still serving the mount lost nothing: the record is withdrawn', async () => {
  await beat();
  const { markHostMountsLost } = await import('./mounts');
  const { hostVolSave } = await import('./hostApi');
  const v = await volume();
  gw.set(v.id, { lock: { held: false } });
  const back = await makeHost(pg, { state: 'lost', unarchiveRefsV: 1, lastHeartbeat: new Date(Date.now() - 20 * 60_000) });
  const tpl = await makeTemplate(pg);
  const sbx = await makeSandbox(pg, { orgId, templateId: tpl, hostId: back }, { state: 'running' });
  try {
    const m = await addMount(v.id, { mountedCommitId: v.head, sandboxId: sbx });
    await pg`UPDATE volume_mounts SET host_id = ${back}, dirty_bytes = 8192, unsaved_since = now() - interval '21 minutes' WHERE id = ${m}`;
    expect(await markHostMountsLost(back)).toBe(1);
    expect((await pg`SELECT count(*)::int AS n FROM host_events WHERE host_id = ${back} AND kind = 'vol_mount_host_lost'` as any[])[0].n).toBe(1);
    await hostVolSave(back, [{ mountId: m, generation: 1, dirtyBytes: 8192, unsavedSince: new Date(Date.now() - 60_000).toISOString() }]);
    expect((await pg`SELECT state FROM volume_mounts WHERE id = ${m}` as any[])[0].state).toBe('mounted');
    expect((await pg`SELECT count(*)::int AS n FROM host_events WHERE host_id = ${back} AND kind = 'vol_mount_host_lost'` as any[])[0].n).toBe(0);
    expect((await health(v.id)).body.reasons.map((r: any) => r.code)).not.toContain('mount_host_lost_writes_dropped');
  } finally {
    await pg`DELETE FROM host_events WHERE host_id = ${back}`;
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v.id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sbx}`;
    await pg`DELETE FROM sandboxes WHERE id = ${sbx}`;
    await pg`DELETE FROM templates WHERE id = ${tpl}`;
    await pg`DELETE FROM hosts WHERE id = ${back}`;
  }
});

dbTest('writers reporting ext4 features the host does not handle: health names the union, a repeat writes nothing, another host is refused, one writer off clears only its own', async () => {
  await beat();
  const { recordExt4Features } = await import('./ext4Features');
  const v = await volume();
  gw.set(v.id, { lock: { held: false } });
  const a = await addMount(v.id, { mountedCommitId: v.head });
  const b = await addMount(v.id, { mountedCommitId: v.head });
  const rows = async () => (await pg`SELECT mount_id, features, updated_at FROM volume_ext4_features WHERE volume_id = ${v.id} ORDER BY mount_id`) as any[];
  const reasons = async () => (await health(v.id)).body.reasons.map((r: any) => [r.code, r.ref?.mounts, r.ref?.features]);
  try {
    expect(await recordExt4Features(hostId, a, { features: ['bogus'] })).toBe('bad');
    expect(await recordExt4Features(deadHostId, a, { features: ['encrypt'] })).toBe('denied');
    // Every writer's first report of none keeps nothing.
    expect(await recordExt4Features(hostId, a, { features: [] })).toBe('ok');
    expect(await recordExt4Features(hostId, b, { features: [] })).toBe('ok');
    expect(await rows()).toEqual([]);

    expect(await recordExt4Features(hostId, a, { features: ['casefold', 'encrypt'] })).toBe('ok');
    const [first] = await rows();
    expect(await recordExt4Features(hostId, a, { features: ['encrypt', 'casefold'] })).toBe('ok'); // the same set: not written
    expect((await rows()).map((r) => [r.mount_id, r.features, r.updated_at.getTime()])).toEqual([[a, ['encrypt', 'casefold'], first.updated_at.getTime()]]);
    const h = (await health(v.id)).body;
    expect(h.status).toBe('degraded');
    expect(await reasons()).toEqual([['ext4_files_api_refused', a, 'encrypt,casefold']]);

    // A second writer's own set joins it; its none later clears only its own.
    expect(await recordExt4Features(hostId, b, { features: ['fast_commit'] })).toBe('ok');
    expect((await reasons()).sort()).toEqual([['ext4_fast_commit_on', b, 'fast_commit'], ['ext4_files_api_refused', a, 'encrypt,casefold']]);
    expect(await recordExt4Features(hostId, b, { features: [] })).toBe('ok');
    expect(await reasons()).toEqual([['ext4_files_api_refused', a, 'encrypt,casefold']]);

    // A live writer's row stands however old; an ended one's goes after a week.
    await pg`UPDATE volume_ext4_features SET updated_at = now() - interval '30 days' WHERE volume_id = ${v.id}`;
    expect((await reasons())[0]?.[2]).toBe('encrypt,casefold');
    await pg`UPDATE volume_mounts SET unmounted_at = now() WHERE id = ${a}`;
    expect(await reasons()).toEqual([]);
  } finally {
    await pg`DELETE FROM volume_ext4_features WHERE volume_id = ${v.id}`;
  }
});

dbTest('ext4 reports and health work on a control plane that runs before its migration', async () => {
  await beat();
  const { readExt4Features, recordExt4Features } = await import('./ext4Features');
  const v = await volume();
  gw.set(v.id, { lock: { held: false } });
  const m = await addMount(v.id, { mountedCommitId: v.head });
  await pg`ALTER TABLE volume_ext4_features RENAME TO volume_ext4_features_hidden`;
  try {
    expect(await recordExt4Features(hostId, m, { features: ['encrypt'] })).toBe('not_stored');
    expect(await readExt4Features(v.id, 60)).toEqual([]);
    expect((await health(v.id)).body.status).toBe('ok');
  } finally {
    await pg`ALTER TABLE volume_ext4_features_hidden RENAME TO volume_ext4_features`;
  }
});

dbTest('a storage call that could not connect: its owner reads what failed, the rows keep what the hosts said', async () => {
  await beat();
  const v = await volume();
  gw.set(v.id, { status: 500 });
  const failed = await addMount(v.id, { mountedCommitId: v.head, state: 'failed' });
  const held = await addMount(v.id, { mountedCommitId: v.head, state: 'pending' });
  const unnamed = await addMount(v.id, { mountedCommitId: v.head, state: 'pending' });
  await pg`UPDATE volume_mounts SET error = ${NO_STORE} WHERE volume_id = ${v.id}`;
  await pg`UPDATE volume_mounts SET required = false, retry_at = now() + interval '1 hour', error_code = 'attach_failed' WHERE id = ${held}`;
  await pg`UPDATE volume_mounts SET required = false, retry_at = now() + interval '1 hour', error_code = 'ref_not_found', error = 'v9 is not a tag or commit of volume work' WHERE id = ${unnamed}`;
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state, error, failures)
           VALUES (${newMergeJobId()}, ${v.id}, ${newCommitId()}, 'failed', ${NO_STORE}, 9)`;
  const before = await digest(v.id);

  const { body } = await health(v.id);
  const told = (code: string) => (body.reasons as any[]).find((r) => r.code === code)?.message as string;
  expect(told('gateway_probe_failed')).toContain('(status 500)');
  expect(told('merge_job_parked')).toContain('commit_failed: the merge did not complete on its host');
  expect(told('mount_failed')).toContain('commit_failed: the last operation on this mount did not complete on its host');
  expect(body.reasons.filter((r: any) => r.code === 'mount_held').map((r: any) => r.message.split('control plane: ')[1]).sort()).toEqual([
    'attach_failed: commit_failed: the host could not attach the mount', 'ref_not_found: v9 is not a tag or commit of volume work',
  ]);
  const list = await (await (await app()).request(`/v1/volumes/${v.id}/mounts`)).json() as any;
  const error = Object.fromEntries(list.mounts.map((m: any) => [m.id ?? m.mount_id, m.error]));
  expect(error).toEqual({
    [failed]: 'commit_failed: the last operation on this mount did not complete on its host',
    [held]: 'commit_failed: the host could not attach the mount',
    [unnamed]: 'v9 is not a tag or commit of volume work',
  });
  for (const out of [body, list]) expect(JSON.stringify(out)).not.toMatch(/hostword|part 3 of 9/);
  expect(await digest(v.id)).toBe(before);
});
