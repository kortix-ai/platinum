// A HOT ATTACH WAITS NINE ROUND TRIPS TO THE DATABASE (SIXTEEN BEFORE), THREE
// OF THEM ITS TRANSACTION; ITS COMMAND'S COMPLETION TWO (FOUR BEFORE); AND A
// SHARED VOLUME'S CREATE SIX (NINE BEFORE).
//
// The attach's transaction sent its ten statements one after another (lock
// the sandbox, read its mounts, the volume's locks and checks, the mount, the
// command, its id on the row, COMMIT): at ~10 ms to the database, 100 ms of a
// hot attach. Pipelined (db/pipeline.ts) the server runs them in the same
// order under the same locks, and the route waits for three batches: the
// mount row goes out behind the checks that decide it. The sandbox row the
// runtime gate reads is the one the route uses (no second read).
//
// The completion of a done attach sends the mount's mounted write with the
// command's finalize and COMMIT: the command row read, then one batch.
//
// Counted as scripts/cp-roundtrips.ts counts a route (test/roundTrips.ts):
// statements sent together share one, one awaited after another is one more.
// A stand-in host claims and completes the command outside the count.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newVolumeId } from '../vol/paths';
import { sandboxVolumesRoute } from './volumes';
import { hostsRoute } from './hosts';
import { objectStorageForFile } from '../test/objectStorage';
import { roundTrips } from '../test/roundTrips';
import { volumesRoute } from './volumes';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'c'.repeat(64);
let ORG = '', HOST = '', TPL = '', VOL = '', VNAME = '', HEAD = '';
const sbxIds: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', c.req.path.startsWith('/internal/hosts/')
    ? { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: HOST, scopes: ['host:*'] }
    : { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxVolumesRoute);
app.route('/v1/volumes', volumesRoute);
app.route('/internal/hosts', hostsRoute);
const post = (path: string, body?: unknown) => app.request(path, {
  method: 'POST', ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
});

// The stand-in host. reportFirst: an older agent's order, the mounted report
// and then the completion.
let reportFirst = false;
let running = true;
let manual = false;
const hostLoop = (async () => {
  while (running) {
    if (!DB_READY || !HOST || manual) { await Bun.sleep(30); continue; }
    const cmds = (await (await post(`/internal/hosts/${HOST}/commands/poll?max=4&wait_ms=200`)).json().catch(() => [])) as any[];
    for (const c of Array.isArray(cmds) ? cmds : []) {
      if (c.op !== 'volume.mount') continue;
      const m = c.payload.mount;
      const dev = { deviceId: `vol${m.generation}`, serial: `pv-${m.mountId.slice(-6)}` };
      if (reportFirst) {
        await post(`/internal/hosts/${HOST}/vol/mounts/${m.mountId}/report`, { state: 'mounted', generation: m.generation, mountedCommitId: m.commit.commitId, baseCommitId: m.baseCommitId, ...dev });
      }
      await post(`/internal/hosts/${HOST}/commands/complete`, {
        commandId: c.id, status: 'done', errorMessage: '',
        result: { mountId: m.mountId, guestDevice: '/dev/vdb', generation: m.generation, mountedCommitId: m.commit.commitId, ...dev },
      });
    }
  }
})();

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  VOL = newVolumeId(); VNAME = VOL.toLowerCase(); HEAD = newCommitId();
  const host = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 1}'::jsonb, vol_v = 5, vol_config_fingerprint = ${FP} WHERE id = ${host}`;
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${VOL}, ${ORG}, ${VNAME}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${host}, 2, 1, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${HEAD}, ${VOL}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${HEAD} WHERE id = ${VOL}`;
  HOST = host;
});

afterAll(async () => {
  running = false; await hostLoop;
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_mounts WHERE volume_id = ${VOL}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM volume_commits WHERE volume_id = ${VOL}`;
  await pg`DELETE FROM volumes WHERE id = ${VOL} OR org_id = ${ORG}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg(sbxIds)}`;
  await pg`DELETE FROM sandboxes WHERE id IN ${pg(sbxIds)}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

async function attachOnce(): Promise<{ status: number; body: any; row: any }> {
  const sbx = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
  sbxIds.push(sbx);
  const res = await post(`/v1/sandboxes/${sbx}/volumes/${encodeURIComponent('/data')}`, { volume: VNAME });
  const body = await res.json() as any;
  const [row] = await pg`SELECT state, device_id, serial, generation, base_commit_id, mounted_commit_id, dirty_bytes::int AS dirty, error
                           FROM volume_mounts WHERE id = ${body.id}`;
  return { status: res.status, body, row };
}


dbTest('a hot attach waits six round trips to the database (eight if its command finishes mid-read), two of them its transaction', async () => {
  const sbx = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
  sbxIds.push(sbx);
  const { result: res, rt, stmts } = await roundTrips(async () => post(`/v1/sandboxes/${sbx}/volumes/${encodeURIComponent('/data')}`, { volume: VNAME }));
  expect(res.status).toBe(201);
  // The transaction's statements in two batches, its COMMIT in the second;
  // origin/main waited 16. Six, when the completion hands the attach its
  // mount row; two more when the stand-in host's completion lands while the
  // command wait's first read is in flight (it reads the command again, and
  // then the mount). The exact six is pinned below, with the host paused.
  console.log(`[round-trips] attach ${rt}`);
  if (rt > 8) console.log(stmts.map((s) => `${s.depth} ${s.sql}`).join('\n'));
  expect(rt).toBeLessThanOrEqual(8);
}, 30_000);

dbTest('a shared volume create waits six round trips to the database', async () => {
  await pg`UPDATE hosts SET metadata = jsonb_build_object('sharedfsV', 1), last_heartbeat = now() WHERE id = ${HOST}`;
  const { result: res, rt, stmts } = await roundTrips(async () => post('/v1/volumes', { name: `rt-${Date.now()}`, type: 'sharedfs' }));
  expect(res.status).toBe(201);
  // The spend gate beside the type check, the pre-checks and the quota's
  // room together, then the insert transaction; origin/main waited 9.
  console.log(`[round-trips] create ${rt}`);
  if (rt > 6) console.log(stmts.map((s) => `${s.depth} ${s.sql}`).join('\n'));
  expect(rt).toBeLessThanOrEqual(6);
}, 30_000);

dbTest('the completion of a done attach waits two round trips to the database, its mount is mounted when it answers, and the attach waits six', async () => {
  manual = true;
  await Bun.sleep(300);
  try {
    const sbx = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
    sbxIds.push(sbx);
    const attachP = roundTrips(async () => post(`/v1/sandboxes/${sbx}/volumes/${encodeURIComponent('/data')}`, { volume: VNAME }));
    let c: any;
    for (let i = 0; i < 100 && !c; i++) {
      await Bun.sleep(20);
      const got = (await (await post(`/internal/hosts/${HOST}/commands/poll?max=4`)).json()) as any[];
      c = got.find((x) => x.op === 'volume.mount' && x.payload.sandboxId === sbx);
    }
    const m = c.payload.mount;
    const { result: res, rt, stmts } = await roundTrips(async () => post(`/internal/hosts/${HOST}/commands/complete`, {
      commandId: c.id, status: 'done', errorMessage: '',
      result: { mountId: m.mountId, guestDevice: '/dev/vdb', generation: m.generation, mountedCommitId: m.commit.commitId, deviceId: 'vol1', serial: 'pv-rt' },
    }));
    expect(res.status).toBe(200);
    // The command read, then the finalize, the mount write, the detach check
    // and COMMIT together; origin/main waited 4.
    console.log(`[round-trips] complete ${rt}`);
    if (rt > 2) console.log(stmts.map((s) => `${s.depth} ${s.sql}`).join('\n'));
    expect(rt).toBeLessThanOrEqual(2);
    const [row] = await pg`SELECT state, device_id FROM volume_mounts WHERE id = ${m.mountId}`;
    expect([row.state, row.device_id]).toEqual(['mounted', 'vol1']);
    // The attach read its command once, before the completion, and answers
    // with the mount row the completion read in its own commit: no read back.
    const a = await attachP;
    console.log(`[round-trips] attach (host paused) ${a.rt}`);
    if (a.rt > 6) console.log(a.stmts.map((s) => `${s.depth} ${s.sql}`).join('\n'));
    expect(a.result.status).toBe(201);
    expect(a.rt).toBeLessThanOrEqual(6);
    const body = await a.result.json() as any;
    expect([body.id, body.state, body.volume_id]).toEqual([m.mountId, 'mounted', VOL]);
    // The same row a read gives afterwards.
    const read = await (await app.request(`/v1/sandboxes/${sbx}/volumes/${encodeURIComponent('/data')}`)).json();
    expect(body).toEqual(read);
  } finally {
    manual = false;
  }
}, 30_000);
