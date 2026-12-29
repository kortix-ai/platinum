// GET /v1/volumes/:v/diff: the route resolves both refs (a tag, head, the
// parent of `to` when `from` is left out), hands the two commits' index refs
// to the volume's gateway, maps its answer onto the public shape, and pins
// both commits in the cursor so a moving head never mixes two diffs. Driven
// against a real schema and a stand-in gateway that answers over TLS like a
// host does; the comparison itself is volgw's (diff_test.go).
import { afterAll, beforeAll, expect } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

// The gateway port, its CA and the grant signer are read at import time.
const dir = mkdtempSync(join(tmpdir(), 'pt-vol-diff-'));
const gen = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
  '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=127.0.0.1',
  '-addext', 'subjectAltName=IP:127.0.0.1']);
if (gen.exitCode !== 0) throw new Error(`openssl: ${gen.stderr.toString()}`);
const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
const port = probe.port;
probe.stop(true);
process.env.PT_VSOCK_PROXY_PORT = String(port);
process.env.PT_VSOCK_PROXY_CA = join(dir, 'cert.pem');
process.env.PT_CACHE_GRANT_ACTIVE_KID = 'vol-diff-int';
process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 43).toString('base64url');

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { newCommitId, newVolumeId } = await import('./paths');
const { loadConfig } = await import('../config');

const seen: URLSearchParams[] = [];
let failure: (() => Response) | null = null; // what the gateway answers instead
const gateway = Bun.serve({
  hostname: '127.0.0.1', port,
  tls: { cert: readFileSync(join(dir, 'cert.pem')), key: readFileSync(join(dir, 'key.pem')) },
  fetch(req) {
    if (failure) return failure();
    const u = new URL(req.url);
    if (u.pathname !== '/v1/vol-gw/diff') return Response.json({ code: 'unavailable', error: 'stand-in gateway' }, { status: 503 });
    seen.push(u.searchParams);
    const q = u.searchParams;
    if (q.get('cursor')) {
      return Response.json({
        from: q.get('from'), to: q.get('to'), nextCursor: null,
        changes: [{ status: 'deleted', path: '/z.txt', oldPath: null, type: 'file', before: { type: 'file', size: 9, mode: 420, mtime: 3 }, after: null }],
      });
    }
    return Response.json({
      from: q.get('from'), to: q.get('to'), nextCursor: '/b.txt',
      changes: [
        { status: 'added', path: '/a.txt', oldPath: null, type: 'file', before: null, after: { type: 'file', size: 5, mode: 420, mtime: 1 } },
        { status: 'renamed', path: '/b.txt', oldPath: '/old/b.txt', type: 'file', before: { type: 'file', size: 2, mode: 420, mtime: 1 }, after: { type: 'file', size: 2, mode: 384, mtime: 2 } },
      ],
    });
  },
});

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'd'.repeat(64);
let orgId = '';
let hostId = '';
let volId = '';
let c1 = '', c2 = '', c3 = '', side = '';

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  await pg`UPDATE hosts SET vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1', proxy_reachable = true WHERE id = ${hostId}`;
  volId = newVolumeId();
  [c1, c2, c3, side] = [newCommitId(), newCommitId(), newCommitId(), newCommitId()];
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 4)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, parent_id, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, sub_path)
           VALUES (${c1}, ${volId}, ${orgId}, 1, NULL,   true,  'init',   'system', ${sha('1')}, ${sha('a')}, 1073741824, true, ''),
                  (${c2}, ${volId}, ${orgId}, 2, ${c1}, true,  'fast', 'system', ${sha('2')}, ${sha('b')}, 1073741824, true, ''),
                  (${c3}, ${volId}, ${orgId}, 3, ${c2}, true,  'fast', 'system', ${sha('3')}, ${sha('c')}, 1073741824, true, ''),
                  (${side}, ${volId}, ${orgId}, 4, ${c2}, false, 'side', 'system', ${sha('4')}, ${sha('e')}, 1073741824, true, 'sub')`;
  await pg`INSERT INTO volume_tags (volume_id, name, commit_id) VALUES (${volId}, 'v1', ${c1})`;
  await pg`UPDATE volumes SET head_commit_id = ${c2} WHERE id = ${volId}`;
});

afterAll(async () => {
  gateway.stop(true);
  rmSync(dir, { recursive: true, force: true });
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_tags WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volume_commits WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volumes WHERE id = ${volId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await loadConfig();
  await pg.end();
}, 60_000);

async function app() {
  const { Hono } = await import('hono');
  const { volumesRoute } = await import('../api/volumes');
  const a = new Hono();
  a.use('*', async (c: any, next: any) => { c.set('auth', { orgId, apiKeyId: null, userId: 'usr_diff', role: 'org', scopes: ['*'] }); await next(); });
  a.route('/v1/volumes', volumesRoute);
  return a;
}

dbTest('a diff resolves both refs, sends the gateway both index refs, and pages on a cursor that pins both commits', async () => {
  const a = await app();
  seen.length = 0;
  const r = await a.request(`/v1/volumes/${volId}/diff?from=v1&to=head&path=/docs&limit=2`);
  expect(r.status).toBe(200);
  expect(r.headers.get('x-pt-commit')).toBe(c2);
  const body = await r.json() as any;
  expect(body.from_commit_id).toBe(c1);
  expect(body.to_commit_id).toBe(c2);
  expect(body.changes).toEqual([
    { status: 'added', path: '/a.txt', old_path: null, type: 'file', before: null, after: { type: 'file', size: 5, mode: 420, mtime: 1 } },
    { status: 'renamed', path: '/b.txt', old_path: '/old/b.txt', type: 'file', before: { type: 'file', size: 2, mode: 420, mtime: 1 }, after: { type: 'file', size: 2, mode: 384, mtime: 2 } },
  ]);
  expect(body.next_cursor).toBe(`${c1}..${c2}:/b.txt`);
  const q = seen[0]!;
  expect(q.get('from')).toBe(c1);
  expect(q.get('fromIndex')).toBe(sha('a'));
  expect(q.get('fromImage')).toBe(sha('1'));
  expect(q.get('to')).toBe(c2);
  expect(q.get('toIndex')).toBe(sha('b'));
  expect(q.get('path')).toBe('/docs');
  expect(q.get('limit')).toBe('2');
  expect(q.get('cursor')).toBeNull();

  // The head moves on; the next page still compares c1..c2.
  await pg`UPDATE volumes SET head_commit_id = ${c3} WHERE id = ${volId}`;
  const r2 = await a.request(`/v1/volumes/${volId}/diff?cursor=${encodeURIComponent(body.next_cursor)}&path=/docs`);
  expect(r2.status).toBe(200);
  const b2 = await r2.json() as any;
  expect(b2.from_commit_id).toBe(c1);
  expect(b2.to_commit_id).toBe(c2);
  expect(b2.next_cursor).toBeNull();
  expect(b2.changes[0]).toEqual({ status: 'deleted', path: '/z.txt', old_path: null, type: 'file', before: { type: 'file', size: 9, mode: 420, mtime: 3 }, after: null });
  expect(seen[1]!.get('cursor')).toBe('/b.txt');
  expect(seen[1]!.get('to')).toBe(c2);

  // A cursor with a different commit named beside it is refused.
  const r3 = await a.request(`/v1/volumes/${volId}/diff?cursor=${encodeURIComponent(body.next_cursor)}&to=${c3}`);
  expect(r3.status).toBe(400);
});

dbTest('without from, a diff shows what `to` changed against its parent', async () => {
  const a = await app();
  seen.length = 0;
  const r = await a.request(`/v1/volumes/${volId}/diff?to=${c3}`);
  expect(r.status).toBe(200);
  const body = await r.json() as any;
  expect(body.from_commit_id).toBe(c2);
  expect(body.to_commit_id).toBe(c3);
  expect(seen[0]!.get('path')).toBe('/');

  // The first commit has no parent to compare with.
  const none = await a.request(`/v1/volumes/${volId}/diff?to=${c1}`);
  expect(none.status).toBe(400);
});

dbTest('refs that do not name a whole-volume commit are refused before the gateway is asked', async () => {
  const a = await app();
  seen.length = 0;
  const missing = await a.request(`/v1/volumes/${volId}/diff?from=no-such-tag&to=head`);
  expect(missing.status).toBe(404);
  expect(((await missing.json()) as any).code).toBe('commit_not_found');
  const sub = await a.request(`/v1/volumes/${volId}/diff?from=${c2}&to=${side}`);
  expect(sub.status).toBe(400);
  const badCursor = await a.request(`/v1/volumes/${volId}/diff?cursor=garbage`);
  expect(badCursor.status).toBe(400);
  const lf = await a.request(`/v1/volumes/${volId}/diff?from=v1&path=${encodeURIComponent("/lost+found")}`);
  expect(lf.status).toBe(404);
  expect(seen.length).toBe(0);
});

dbTest("a gateway's failure is told in our words, and its own answers as they are", async () => {
  const a = await app();
  const ask = async (f: () => Response) => {
    failure = f;
    try {
      const r = await a.request(`/v1/volumes/${volId}/diff?from=v1&to=${c2}`);
      return { status: r.status, body: await r.json() as any };
    } finally { failure = null; }
  };
  const envelope = (status: number, code: string, error: string, extra = {}) => () => Response.json({ code, error, ...extra }, { status });
  const RAW = 'load index: hostword: connection refused';
  expect(await ask(envelope(503, 'unavailable', RAW))).toEqual({ status: 503, body: { code: 'unavailable', error: "the volume's host could not do it; retry shortly" } });
  expect(await ask(envelope(500, 'internal', RAW))).toEqual({ status: 500, body: { code: 'internal', error: "the volume's host could not do it" } });
  expect(await ask(envelope(500, 'internal', `scratch image over budget: ${RAW}`))).toMatchObject({ status: 500, body: { error: expect.stringMatching(/^the change needs more scratch space/) } });
  // Not from the gateway itself, but from what stands before it, or one that does not know the route.
  expect(await ask(() => new Response(RAW, { status: 502 }))).toEqual({ status: 503, body: { code: 'unavailable', error: "the volume's host could not do it; retry shortly" } });
  expect(await ask(() => new Response(RAW, { status: 404 }))).toEqual({ status: 404, body: { code: 'bad_request', error: "the volume's host does not take this request (status 404)" } });
  // What the gateway says to the caller stays, with its fields.
  const busy = "the volume is busy merging other writers' commits; retry shortly";
  expect(await ask(envelope(503, 'unavailable', busy, { retryable: true }))).toEqual({ status: 503, body: { code: 'unavailable', error: busy, retryable: true } });
  expect(await ask(envelope(404, 'path_not_found', 'no such path: /docs'))).toEqual({ status: 404, body: { code: 'path_not_found', error: 'no such path: /docs' } });
});

// The last one here: it takes the stand-in down.
dbTest('a gateway that hangs up: the caller reads that it did not answer', async () => {
  const a = await app();
  gateway.stop(true);
  const deaf = Bun.listen({ hostname: '127.0.0.1', port, socket: { open(s) { s.end(); }, data() {} } });
  try {
    const r = await a.request(`/v1/volumes/${volId}/diff?from=v1&to=${c2}`);
    expect({ status: r.status, body: await r.json() as any }).toEqual({ status: 503, body: { code: 'unavailable', error: 'the storage of the volume did not answer; retry shortly' } });
  } finally { deaf.stop(true); }
});
