// DeleteObjects on a block volume: the keys go in one commit, and what it
// answers for each key is what happened to it. The real S3 front, files API
// and schema, over a stand-in gateway that keeps the files of every commit
// and refuses a batch as the real one does (volgw Mutate): whole, naming the
// path that is not there or the folder that holds files.
import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();

// The gateway port, its CA and the grant signer are read at import time.
const dir = mkdtempSync(join(tmpdir(), 'pt-s3-delete-block-'));
const gen = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
  '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1']);
if (gen.exitCode !== 0) throw new Error(`openssl: ${gen.stderr.toString()}`);
const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
const port = probe.port;
probe.stop(true);
process.env.PT_VSOCK_PROXY_PORT = String(port);
process.env.PT_VSOCK_PROXY_CA = join(dir, 'cert.pem');
process.env.PT_CACHE_GRANT_ACTIVE_KID = 's3-delete-block';
process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 46).toString('base64url');

const { Hono } = await import('hono');
const { AwsClient } = await import('aws4fetch');
const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { newCommitId, newVolumeId } = await import('../vol/paths');
const { loadConfig } = await import('../config');
const { volumesRoute } = await import('./volumes');
const { volumeS3Front, volumeS3Credential, __setDeletePaceDeadlineForTests } = await import('./volumeS3');
const { internalAuth } = await import('../internalRequest');
const { flushAudit } = await import('../audit');
const { recordObject } = await import('../vol/s3Objects');

const hex = (s: string) => createHash('sha256').update(s).digest('hex');
const GIB = 1024 ** 3;
const trees = new Map<string, Set<string>>();   // commit id -> file paths ("/a/b") and folders ("/a/")
const mutations: string[][] = [];
/** Answers the next removals instead of the tree: a failure of the gateway. */
let refuse: null | (() => Response | null) = null;
/** Runs once as a removal arrives, before it is applied. */
let during: null | (() => Promise<void>) = null;
const kids = (t: Set<string>, p: string) => [...t].filter((k) => k.startsWith(`${p}/`) && k !== `${p}/`);
const gateway = Bun.serve({
  hostname: '127.0.0.1', port,
  tls: { cert: readFileSync(join(dir, 'cert.pem')), key: readFileSync(join(dir, 'key.pem')) },
  async fetch(req) {
    const u = new URL(req.url);
    const at = trees.get(u.searchParams.get('commit') ?? '') ?? new Set<string>();
    const path = u.searchParams.get('path') ?? '';
    const isDir = (t: Set<string>, p: string) => p === '/' || t.has(`${p}/`) || kids(t, p).length > 0;
    const missing = (p: string) => Response.json({ code: 'path_not_found', error: 'path not found', path: p }, { status: 404 });
    if (u.pathname.endsWith('/stat')) {
      if (at.has(path)) return Response.json({ path, type: 'file', size: 1, mtime: 1, version: 'v1' });
      return isDir(at, path) ? Response.json({ path, type: 'dir', size: 0, mtime: 1 }) : missing(path);
    }
    if (u.pathname.endsWith('/ls')) {
      if (!isDir(at, path)) return missing(path);
      return Response.json({ entries: kids(at, path === '/' ? '' : path).slice(0, 1000).map((p) => ({ path: p, type: 'file', size: 1, mtime: 1 })), nextCursor: null });
    }
    if (u.pathname.endsWith('/mutate')) {
      const b = await req.json() as { base: { commitId: string }; commitId: string; ops: Array<{ op: string; path: string; recursive: boolean }> };
      mutations.push(b.ops.map((o) => o.path));
      const hook = during; during = null; await hook?.();
      const refused = refuse?.();
      if (refused) return refused;
      const t = new Set(trees.get(b.base.commitId));
      for (const o of b.ops) {
        expect([o.op, o.recursive]).toEqual(['remove', false]);
        if (t.delete(o.path)) continue;
        if (!isDir(t, o.path)) return missing(o.path);
        if (kids(t, o.path).length) return Response.json({ code: 'directory_not_empty', error: 'directory not empty', path: o.path }, { status: 409 });
        t.delete(`${o.path}/`);
      }
      trees.set(b.commitId, t);
      return Response.json({ commit: { commitId: b.commitId, imageSha: hex(`i${b.commitId}`), indexSha: hex(`x${b.commitId}`), sizeBytes: 10 * GIB }, logicalBytes: t.size, fileCount: t.size, stats: {} });
    }
    return Response.json({ code: 'unavailable', error: 'stand-in gateway' }, { status: 503 });
  },
});

const pg = intPg();
const FP = 'd'.repeat(64);
let orgId = '', hostId = '', s3: InstanceType<typeof AwsClient>, token = '';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', volumeS3Front((req) => app.fetch(req)));
app.use('/v1/*', async (c, next) => {
  const a = internalAuth(c.req.raw);
  if (!a) return c.json({ error: 'unauthorized' }, 401);
  c.set('auth', a);
  await next();
});
app.route('/v1/volumes', volumesRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  await pg`UPDATE hosts SET vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1', proxy_reachable = true, last_heartbeat = now() + interval '1 hour',
             metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 1}'::jsonb WHERE id = ${hostId}`;
  const keyId = `key_s3del${randomBytes(8).toString('hex')}`;
  const prefix = `pt_live_${randomBytes(6).toString('hex')}`;
  token = `${prefix}_${randomBytes(16).toString('hex')}`;
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name) VALUES (${keyId}, ${orgId}, ${prefix}, ${hex(token)}, ${pg.json(['*'])}, 's3 test')`;
  const cred = (await volumeS3Credential(keyId))!;
  s3 = new AwsClient({ accessKeyId: cred.access_key_id, secretAccessKey: cred.secret_access_key, service: 's3', region: 'auto' });
}, 60_000);

beforeEach(() => { mutations.length = 0; refuse = null; during = null; });

afterAll(async () => {
  gateway.stop(true);
  rmSync(dir, { recursive: true, force: true });
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_s3_objects WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${orgId})`;
  await pg`DELETE FROM volume_merge_jobs WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${orgId})`;
  await pg`DELETE FROM volume_commit_intents WHERE org_id = ${orgId}`;
  await pg`UPDATE volumes SET head_commit_id = NULL WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volume_commits WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volume_org_usage WHERE org_id = ${orgId}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg`DELETE FROM api_keys WHERE org_id = ${orgId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
}, 60_000);

/** A block volume holding these paths at its head. */
async function volume(paths: string[]): Promise<{ id: string; name: string }> {
  const id = newVolumeId(), c = newCommitId(), name = id.toLowerCase().replaceAll('_', '-');
  trees.set(c, new Set(paths));
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, gateway_host_id, vol_format, commit_seq)
           VALUES (${id}, ${orgId}, ${name}, 'vol', 'vold', 'volume', 'available', 10, ${10 * GIB}, ${FP}, ${hostId}, 2, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${c}, ${id}, ${orgId}, 1, true, 'init', 'system', ${hex(`i${c}`)}, ${hex(`x${c}`)}, ${10 * GIB}, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${c} WHERE id = ${id}`;
  return { id, name };
}
const left = async (v: { id: string }) => [...trees.get((await pg`SELECT head_commit_id AS h FROM volumes WHERE id = ${v.id}`)[0]!.h)!].sort();
const commits = async (v: { id: string }) => Number((await pg`SELECT count(*)::int AS n FROM volume_commits WHERE volume_id = ${v.id}`)[0]!.n) - 1;

async function del(v: { name: string }, keys: string[], c = s3): Promise<{ deleted: string[]; errors: Record<string, string> }> {
  const body = `<Delete>${keys.map((k) => `<Object><Key>${k}</Key></Object>`).join('')}</Delete>`;
  const signed = await c.sign(`http://s3.platinum.test/${v.name}?delete`, { method: 'POST', body });
  const h = new Headers(signed.headers);
  h.set('content-length', String(Buffer.byteLength(body)));
  const r = await app.fetch(new Request(signed.url, { method: 'POST', headers: h, body }));
  const x = await r.text();
  expect(r.status, x).toBe(200);
  return {
    deleted: [...x.matchAll(/<Deleted><Key>([^<]*)<\/Key>/g)].map((m) => m[1]!),
    errors: Object.fromEntries([...x.matchAll(/<Error><Key>([^<]*)<\/Key><Code>([^<]*)<\/Code>/g)].map((m) => [m[1]!, m[2]!])),
  };
}

dbTest('1000 keys of a block volume go in one commit, with one audit row, and no merge is left behind', async () => {
  const keys = Array.from({ length: 1000 }, (_, i) => `d${i % 20}/f${i}`);
  const v = await volume([...keys.map((k) => `/${k}`), '/keep']);
  const r = await del(v, keys);
  expect([r.deleted.length, r.errors]).toEqual([1000, {}]);
  expect(await left(v)).toEqual(['/keep']);
  // Before: a gateway call and a commit a key, and a merge for every delete that lost the race to the head.
  expect(mutations.length).toBe(1);
  expect(await commits(v)).toBe(1);
  expect((await pg`SELECT count(*)::int AS n FROM volume_merge_jobs WHERE volume_id = ${v.id}`)[0]!.n).toBe(0);
  await flushAudit();
  const rows = await pg`SELECT metadata FROM audit_events WHERE org_id = ${orgId} AND resource_id = ${v.id} AND action = 'volume.file.remove'`;
  expect(rows.map((x: any) => [x.metadata.s3, x.metadata.keys, x.metadata.deleted, x.metadata.failed])).toEqual([['DeleteObjects', 1000, 1000, 0]]);
}, 60_000);

dbTest('absent, repeated and reserved keys, a folder with files and an empty one: each key is answered for itself, and only what was asked for goes', async () => {
  const v = await volume(['/a', '/b/c', '/b/d', '/empty/', '/keep']);
  const r = await del(v, ['a', 'a', 'nope', 'nope/deeper', 'b/', 'b/c', 'empty/', 'keep/', 'lost+found/x', 'bad//key']);
  expect(r.deleted).toEqual(['a', 'a', 'nope', 'nope/deeper', 'b/', 'b/c', 'empty/', 'keep/']);   // S3: what is not there, and a folder that holds files, delete as done
  expect(r.errors).toEqual({ 'lost+found/x': 'InvalidArgument', 'bad//key': 'InvalidArgument' });
  // "keep/" names a folder, not the file keep: the file stays.
  expect(await left(v)).toEqual(['/b/d', '/keep']);
  // The batch, and the empty folder's own removal (a folder key goes alone, as a single delete takes it).
  expect(await commits(v)).toBe(2);
  // Nothing of it there: no commit at all.
  expect((await del(v, ['x1', 'x2', 'x3'])).deleted.length).toBe(3);
  expect(await commits(v)).toBe(2);
});

dbTest('a key the files API cannot take as a path fails alone: the other 998 keys still go, in one commit', async () => {
  const keys = Array.from({ length: 998 }, (_, i) => `d${i % 20}/f${i}`);
  // 4096 bytes is a key S3 allows, and one byte past the longest path a volume takes once it has its "/".
  const long = 'x/'.repeat(1000) + 'y'.repeat(4096 - 2000);
  expect(Buffer.byteLength(long)).toBe(4096);
  const v = await volume([...keys.map((k) => `/${k}`), '/keep']);
  const r = await del(v, [...keys.slice(0, 500), long, 'bad/../../key', ...keys.slice(500)]);
  expect(r.errors).toEqual({ [long]: 'InvalidArgument', 'bad/../../key': 'InvalidArgument' });
  expect(r.deleted.length).toBe(998);
  expect(await left(v)).toEqual(['/keep']);
  expect(await commits(v)).toBe(1);
  // A refusal the gateway gives about one path (400) is answered key by key, not for the whole call.
  const w = await volume(['/p', '/q']);
  refuse = () => (mutations.at(-1)!.length > 1 ? Response.json({ code: 'bad_request', error: 'that path', path: '/p' }, { status: 400 }) : null);
  const r2 = await del(w, ['p', 'q']);
  expect([r2.deleted, r2.errors]).toEqual([['p', 'q'], {}]);
  expect(await left(w)).toEqual([]);
}, 60_000);

dbTest('a scoped credential deletes only under its prefix, whatever else the call names', async () => {
  const v = await volume(['/in/a', '/in/b', '/out/a']);
  const { internalRequest } = await import('../internalRequest');
  const made = await app.fetch(internalRequest('/v1/volumes/s3-credentials', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ volume: v.name, prefix: 'in/', access: 'read-write' }) },
    { orgId, apiKeyId: (await pg`SELECT id FROM api_keys WHERE org_id = ${orgId}`)[0]!.id, role: 'org', scopes: ['*'] } as any));
  const cred = await made.json() as any;
  expect(made.status, JSON.stringify(cred)).toBeLessThan(300);
  const scoped = new AwsClient({ accessKeyId: cred.access_key_id, secretAccessKey: cred.secret_access_key, service: 's3', region: 'auto' });
  const r = await del(v, ['in/a', 'out/a', 'in/b'], scoped);
  expect([r.deleted, r.errors]).toEqual([['in/a', 'in/b'], { 'out/a': 'AccessDenied' }]);
  expect(await left(v)).toEqual(['/out/a']);
});

dbTest('a gateway that fails deletes nothing, and no key is answered as deleted', async () => {
  const v = await volume(['/a', '/b']);
  refuse = () => Response.json({ code: 'unavailable', error: 'restarting' }, { status: 503 });
  const r = await del(v, ['a', 'b']);
  expect([r.deleted, r.errors]).toEqual([[], { a: 'ServiceUnavailable', b: 'ServiceUnavailable' }]);
  expect(await left(v)).toEqual(['/a', '/b']);
  // A path that keeps vanishing between the look and the removal: key by key, each with its own answer.
  refuse = () => (mutations.at(-1)!.length > 1 ? Response.json({ code: 'path_not_found', error: 'path not found', path: '/a' }, { status: 404 }) : Response.json({ code: 'unavailable', error: 'x' }, { status: 503 }));
  expect((await del(v, ['a', 'b'])).errors).toEqual({ a: 'ServiceUnavailable', b: 'ServiceUnavailable' });
  expect(await left(v)).toEqual(['/a', '/b']);
});

dbTest('past the S3 write budget the keys go in as many commits as it lets through, and what it never covers stays', async () => {
  const keys = Array.from({ length: 30 }, (_, i) => `k${String(i).padStart(2, '0')}`);
  const v = await volume(keys.map((k) => `/${k}`));
  const was = [process.env.PT_ORG_S3_WRITE_RATE, process.env.PT_ORG_S3_WRITE_BURST];
  const { __resetBucketsForTest } = await import('../rateLimit');
  __resetBucketsForTest();
  process.env.PT_ORG_S3_WRITE_RATE = '1'; process.env.PT_ORG_S3_WRITE_BURST = '1';
  __setDeletePaceDeadlineForTests(600);
  try {
    const r = await del(v, keys);
    expect(r.deleted).toEqual(keys.slice(0, 10));
    expect(r.errors).toEqual(Object.fromEntries(keys.slice(10).map((k) => [k, 'SlowDown'])));
    expect(await left(v)).toEqual(keys.slice(10).map((k) => `/${k}`));
  } finally {
    __setDeletePaceDeadlineForTests(300_000);
    for (const [i, k] of ['PT_ORG_S3_WRITE_RATE', 'PT_ORG_S3_WRITE_BURST'].entries()) { if (was[i] === undefined) delete process.env[k]; else process.env[k] = was[i]; }
    __resetBucketsForTest();
  }
});

dbTest('a record written while the batch is on its way is a later object\'s, and is kept', async () => {
  const v = await volume(['/a', '/b']);
  for (const p of ['/a', '/b']) await recordObject(v.id, p, 'v1', { contentType: 'image/png', headers: {}, checksum: null });
  during = async () => { await Bun.sleep(5); await recordObject(v.id, '/a', 'v2', { contentType: 'text/csv', headers: {}, checksum: null }); };
  expect((await del(v, ['a', 'b'])).deleted).toEqual(['a', 'b']);
  expect((await pg`SELECT path, version FROM volume_s3_objects WHERE volume_id = ${v.id}`).map((x: any) => [x.path, x.version])).toEqual([['/a', 'v2']]);
});

dbTest('a batch removal is nothing a caller outside the process can ask for', async () => {
  const v = await volume(['/a']);
  const { internalRequest } = await import('../internalRequest');
  const auth = { orgId, apiKeyId: null, role: 'org', scopes: ['*'] } as any;
  // The same route with no path, and a body naming paths: refused, as before.
  const r = await app.fetch(internalRequest(`/v1/volumes/${v.name}/files`, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ remove: ['/a'] }) }, auth));
  expect(r.status).toBe(400);
  expect(await left(v)).toEqual(['/a']);
});
