// A mount of a subdir that does not exist yet: preparing it creates the
// directory with a commit, which is a write to the volume. A caller that may
// only read the volume must get a 404 and leave the volume exactly as it was;
// one that may write it still gets the directory made. Driven against a real
// schema and a stand-in gateway that answers over TLS like a host does.
import { afterAll, beforeAll, expect } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The gateway port, its CA and the grant signer are read at import time.
const dir = mkdtempSync(join(tmpdir(), 'pt-mount-subdir-'));
const gen = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
  '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=127.0.0.1',
  '-addext', 'subjectAltName=IP:127.0.0.1']);
if (gen.exitCode !== 0) throw new Error(`openssl: ${gen.stderr.toString()}`);
const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
const port = probe.port;
probe.stop(true);
process.env.PT_VSOCK_PROXY_PORT = String(port);
process.env.PT_VSOCK_PROXY_CA = join(dir, 'cert.pem');
process.env.PT_CACHE_GRANT_ACTIVE_KID = 'mount-subdir-int';
process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 41).toString('base64url');

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { newCommitId, newVolumeId } = await import('./paths');

const calls: string[] = [];
const gateway = Bun.serve({
  hostname: '127.0.0.1', port,
  tls: { cert: readFileSync(join(dir, 'cert.pem')), key: readFileSync(join(dir, 'key.pem')) },
  fetch(req) {
    const path = new URL(req.url).pathname;
    calls.push(`${req.method} ${path}`);
    if (path.endsWith('/stat')) return Response.json({ code: 'path_not_found', error: 'no such path' }, { status: 404 });
    return Response.json({ code: 'unavailable', error: 'stand-in gateway' }, { status: 503 });
  },
});

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'c'.repeat(64);
let orgId = '';
let hostId = '';
let volId = '';
let headId = '';

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 1}'::jsonb, vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1', proxy_reachable = true WHERE id = ${hostId}`;
  volId = newVolumeId();
  headId = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 2, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${headId}, ${volId}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${headId} WHERE id = ${volId}`;
});

afterAll(async () => {
  gateway.stop(true);
  rmSync(dir, { recursive: true, force: true });
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volume_commit_intents WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volume_commits WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volumes WHERE id = ${volId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

const spec = (readOnly: boolean) => ({ mountPath: '/data', volume: volId, readOnly, subdir: 'missing/dir' });

dbTest('a read-only caller mounting a missing subdir gets a 404 and the volume is untouched', async () => {
  const { prepareMounts, mayWriteVolumes } = await import('./mounts');
  const readOnlyKey = { role: 'member', scopes: ['sandboxes:write', 'volumes:read'] };
  expect(mayWriteVolumes(readOnlyKey)).toBe(false);
  calls.length = 0;
  const err = await prepareMounts(orgId, [spec(true)], { subimageWaitMs: 0, mayCreateSubdirs: mayWriteVolumes(readOnlyKey) })
    .then(() => null, (e) => e);
  expect(err?.status).toBe(404);
  expect(err?.code).toBe('sub_path_not_found');
  expect(calls.some((c) => c.endsWith('/stat'))).toBe(true);
  expect(calls.some((c) => c.startsWith('POST'))).toBe(false);
  const [v] = await pg`SELECT head_commit_id, commit_seq FROM volumes WHERE id = ${volId}`;
  expect(v!.head_commit_id).toBe(headId);
  expect(Number(v!.commit_seq)).toBe(1);
  const [n] = await pg`SELECT count(*)::int AS n FROM volume_commit_intents WHERE volume_id = ${volId}`;
  expect(n!.n).toBe(0);
});

dbTest('a caller that may write the volume still has the missing subdir created', async () => {
  const { prepareMounts, mayWriteVolumes } = await import('./mounts');
  const writer = { role: 'member', scopes: ['sandboxes:write', 'volumes:write'] };
  expect(mayWriteVolumes(writer)).toBe(true);
  calls.length = 0;
  // The stand-in gateway refuses the mkdirs; what matters is that it was asked.
  await prepareMounts(orgId, [spec(true)], { subimageWaitMs: 0, mayCreateSubdirs: mayWriteVolumes(writer) }).catch(() => {});
  expect(calls).toContain('POST /v1/vol-gw/mutate');
});
