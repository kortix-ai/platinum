// A save on a quiet volume does not wait for other volumes' merges or gateway
// calls. The process-wide write slots (writeSlots.ts) keep volume writers from
// holding the whole database pool; a writer that waits for its merge (up to
// 30 s) or for the gateway (a merge there holds the volume's lock) holds no
// connection, so it must not keep a slot from another volume's writer.
//
// Platinum Dev, 2026-12-30: a one-file upload to a 1,200-file Disk committed in
// 123 ms alone and in 477 ms while four other Disks took 24 writes at a time.
// Real routes and schema, against a stand-in gateway that answers over TLS.
import { afterAll, afterEach, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();

// The gateway port, its CA and the grant signer are read at import time.
const dir = mkdtempSync(join(tmpdir(), 'pt-quiet-save-'));
const gen = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
  '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=127.0.0.1',
  '-addext', 'subjectAltName=IP:127.0.0.1']);
if (gen.exitCode !== 0) throw new Error(`openssl: ${gen.stderr.toString()}`);
const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
const port = probe.port;
probe.stop(true);
process.env.PT_VSOCK_PROXY_PORT = String(port);
process.env.PT_VSOCK_PROXY_CA = join(dir, 'cert.pem');
process.env.PT_CACHE_GRANT_ACTIVE_KID = 'quiet-save-int';
process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 43).toString('base64url');

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { loadConfig } = await import('../config');
const { newCommitId, newMergeJobId, newVolumeId } = await import('./paths');
const { volumeWriteClassState } = await import('./writeSlots');

const pg = intPg();
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const FP = 'd'.repeat(64);
const SIZE = 1073741824;
let orgId = '';
let hostId = '';

/** While set, the gateway answers no `write`: the volume's lock is held there. */
let hold: Promise<void> | null = null;
let open = () => {};
let heldWrites = 0;
const plans = new Map<string, { base: any; commitId: string }>();
const built = (base: any, commitId: string) => ({
  commit: { commitId, imageSha: sha(`i${commitId}`), indexSha: sha(`x${commitId}`), sizeBytes: SIZE }, base, logicalBytes: 1, fileCount: 1, files: 1, size: 1,
});
const gateway = Bun.serve({
  hostname: '127.0.0.1', port,
  tls: { cert: readFileSync(join(dir, 'cert.pem')), key: readFileSync(join(dir, 'key.pem')) },
  async fetch(req) {
    const u = new URL(req.url), q = u.searchParams, op = u.pathname.replace('/v1/vol-gw/', '');
    if (op === 'write') {
      await req.arrayBuffer();
      if (hold) { heldWrites++; await hold; }
      return Response.json(built({ commitId: q.get('base') }, q.get('commitId')!));
    }
    if (op === 'uploads') {
      const b = await req.json() as any;
      plans.set(`vu_${b.commitId}`, { base: b.base, commitId: b.commitId });
      return Response.json({ uploadId: `vu_${b.commitId}`, missing: b.files.flatMap((f: any) => f.blocks), removes: 0, codecs: [] });
    }
    const [, id, what] = op.split('/');
    if (what === 'blocks') { await req.arrayBuffer(); return new Response(null, { status: 204 }); }
    const p = plans.get(id!)!;
    return Response.json(built(p.base, p.commitId));
  },
});

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1', proxy_reachable = true WHERE id = ${hostId}`;
});

let writers: Promise<unknown>[] = [];
/** Let every held writer go, and land the merges they wait for. */
async function finishWriters(): Promise<unknown[]> {
  open();
  hold = null;
  const all = Promise.all(writers);
  for (let done = false; !done;) {
    await pg`UPDATE volume_merge_jobs j SET state = 'done', result_commit_id = v.head_commit_id, finished_at = now()
               FROM volumes v WHERE v.id = j.volume_id AND v.org_id = ${orgId} AND j.state IN ('pending', 'running')`;
    done = await Promise.race([all.then(() => true), Bun.sleep(100).then(() => false)]);
  }
  writers = [];
  return all;
}
afterEach(async () => { if (DB_READY) await finishWriters(); }, 40_000);   // whatever the test asserted

afterAll(async () => {
  gateway.stop(true);
  rmSync(dir, { recursive: true, force: true });
  if (!DB_READY) return pg.end();
  await pg`UPDATE volumes SET head_commit_id = NULL WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volume_merge_jobs WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${orgId})`;
  await pg`DELETE FROM volume_commit_intents WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volume_commits WHERE org_id = ${orgId}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volume_org_usage WHERE org_id = ${orgId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
}, 60_000);

async function volume(): Promise<{ id: string; head: string }> {
  const id = newVolumeId(), head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, gateway_host_id, vol_format, commit_seq)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, ${SIZE}, ${FP}, ${hostId}, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', ${sha(`i${head}`)}, ${sha(`x${head}`)}, ${SIZE}, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  return { id, head };
}

/** A merge already running on the volume: every write after it becomes a side commit that waits for its own merge. */
async function mergeRunning(v: { id: string; head: string }): Promise<void> {
  const side = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, base_id, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${side}, ${v.id}, ${orgId}, ${v.head}, false, 'side', 'sandbox', ${sha(`i${side}`)}, ${sha(`x${side}`)}, ${SIZE}, true)`;
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, sub_path, state) VALUES (${newMergeJobId()}, ${v.id}, ${side}, '', 'running')`;
}

async function app() {
  const { Hono } = await import('hono');
  const { volumesRoute } = await import('../api/volumes');
  const a = new Hono();
  a.use('*', async (c: any, next: any) => { c.set('auth', { orgId, apiKeyId: null, userId: `usr_${orgId}`, role: 'org', scopes: ['*'] }); await next(); });
  a.route('/v1/volumes', volumesRoute);
  return a;
}
const json = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const until = async (what: string, ok: () => Promise<boolean> | boolean) => {
  for (const t0 = Date.now(); !await ok();) { if (Date.now() - t0 > 10_000) throw new Error(`never: ${what}`); await Bun.sleep(20); }
};

/** Eight writers on two other volumes, the default process-wide cap (four of one volume run at once). */
function busyWrites(a: any, vols: Array<{ id: string }>): void {
  writers = vols.flatMap((v) => Array.from({ length: 4 }, async (_, i) =>
    a.request(`/v1/volumes/${v.id}/files/content?path=/w${i}.txt`, { method: 'PUT', body: 'x', headers: { 'content-length': '1' } })));
}

/** One file through the upload protocol, as the SDK sends it. Null when its commit has not answered in 5 s. */
async function save(a: any, vol: string): Promise<any> {
  const body = 'one file';
  const plan = await (await a.request(`/v1/volumes/${vol}/files/upload`, json({ overwrite: true, files: [{ path: '/f.txt', size: body.length, mode: 0o644, mtime: 1, blocks: [sha(body)] }] }))).json();
  expect((await a.request(`/v1/volumes/${vol}/files/upload/${plan.upload_id}/blocks/${sha(body)}`, { method: 'PUT', body })).status).toBe(204);
  const commit = a.request(`/v1/volumes/${vol}/files/upload/${plan.upload_id}/commit`, json({})).then((r: Response) => r.json());
  writers.push(commit);
  return Promise.race([commit, Bun.sleep(5_000).then(() => null)]);
}

dbTest('a save lands while eight writers of other volumes wait for their merges', async () => {
  const a = await app();
  const quiet = await volume(), busy = [await volume(), await volume()];
  for (const v of busy) await mergeRunning(v);
  busyWrites(a, busy);
  await until('eight writes queued for a merge', async () =>
    Number((await pg`SELECT count(*) AS n FROM volume_merge_jobs WHERE volume_id = ANY(${busy.map((v) => v.id)}) AND state IN ('pending', 'running')`)[0]!.n) === 10);
  expect(await save(a, quiet.id)).toMatchObject({ outcome: 'fast', files: 1 });
}, 60_000);

dbTest('a save lands while eight writers of other volumes wait for the gateway', async () => {
  const a = await app();
  const quiet = await volume(), busy = [await volume(), await volume()];
  heldWrites = 0;
  hold = new Promise<void>((r) => { open = r; });
  busyWrites(a, busy);
  await until('eight writes held at the gateway', () => heldWrites === 8);
  expect(await save(a, quiet.id)).toMatchObject({ outcome: 'fast', files: 1 });
  // Each of them takes a slot again to record its commit, and gives it back.
  for (const r of (await finishWriters()).slice(0, 8) as Response[]) expect(r.status).toBe(201);
  expect(volumeWriteClassState().api).toEqual({ held: 0, waiting: 0 });
}, 60_000);
