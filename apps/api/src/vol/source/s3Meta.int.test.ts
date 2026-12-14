// An imported object answers through the volume's S3 API with the
// Content-Type it had at the source: the import records each object it writes
// into a shared volume (vol/s3Objects.ts) at the version its write made. The
// S3 front and the files-API routes, a real `sharedfs metad`, a real Postgres;
// the source bucket is the in-memory one the mover tests use.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { startMemS3Server } from '../../test/memS3Server';

process.env.PT_SECRETS_ACTIVE_KID ??= 'S3METATEST';
process.env[`PT_SECRETS_KEY_${process.env.PT_SECRETS_ACTIVE_KID}`] ??= 'cd'.repeat(32);

const staging = startMemS3Server();
const restoreStaging = staging.use();

const { Hono } = await import('hono');
const { AwsClient } = await import('aws4fetch');
const { dbTest, intPg, DB_READY } = await import('../../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../../test/factories');
const { loadConfig } = await import('../../config');
const { hasGo, startTestMetad } = await import('../../test/sharedfsMetad');
const { volumesRoute } = await import('../../api/volumes');
const { volumeS3Front, volumeS3Credential, sweepS3Lifecycle } = await import('../../api/volumeS3');
const { internalAuth, internalRequest } = await import('../../internalRequest');
const { mappedName } = await import('../s3MappedKeys');
const { recordImported, objectMeta } = await import('../s3Objects');
const svc = await import('./service');
const { MemBucket } = await import('./testDoubles');
const { sharedfsVolumeSide } = await import('./sharedfsSide');

const pg = intPg();
let org = '';
let hostId = '';
let metad: Awaited<ReturnType<typeof startTestMetad>> | null = null;
let s3: InstanceType<typeof AwsClient> | null = null;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', volumeS3Front((req) => app.fetch(req)));
app.use('/v1/*', async (c, next) => {
  const a = internalAuth(c.req.raw);
  if (!a) return c.json({ error: 'unauthorized' }, 401);
  c.set('auth', a);
  await next();
});
app.route('/v1/volumes', volumesRoute);

const S3 = 'http://s3.platinum.test';
const call = async (method: string, path: string, body?: string) => {
  const req = await s3!.sign(`${S3}${path}`, { method, body });
  if (body === undefined) return app.fetch(req);
  const h = new Headers(req.headers);
  h.set('content-length', String(Buffer.byteLength(body)));
  return app.fetch(new Request(req.url, { method, headers: h, body }));
};
const runOf = async (id: string) => (await pg`SELECT * FROM volume_source_runs WHERE id = ${id}`)[0]!;
async function settled(id: string, ms = 60_000) {
  const end = Date.now() + ms;
  while (['queued', 'running'].includes((await runOf(id)).state)) {
    if (Date.now() > end) throw new Error(`run ${id} did not settle`);
    await Bun.sleep(20);
  }
}

beforeAll(async () => {
  if (!DB_READY || !hasGo) return;
  await loadConfig();
  hostId = await makeHost(pg);
  await pg`UPDATE hosts SET metadata = jsonb_build_object('sharedfsV', 1), last_heartbeat = now() + interval '1 hour' WHERE id = ${hostId}`;
  metad = await startTestMetad();
  org = await makeOrg(pg);
  const keyId = `key_vsm${randomBytes(8).toString('hex')}`;
  const prefix = `pt_live_${randomBytes(6).toString('hex')}`;
  const token = `${prefix}_${randomBytes(16).toString('hex')}`;
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name)
           VALUES (${keyId}, ${org}, ${prefix}, ${createHash('sha256').update(token).digest('hex')}, ${pg.json(['*'])}, 'vol-source s3 meta test')`;
  const cred = (await volumeS3Credential(keyId))!;
  s3 = new AwsClient({ accessKeyId: cred.access_key_id, secretAccessKey: cred.secret_access_key, service: 's3', region: 'auto' });
  svc.__setRunCreditCheckForTests(async () => null);
}, 120_000);
afterAll(async () => {
  svc.__setRunSidesForTests(null);
  svc.__setRunCreditCheckForTests(null);
  metad?.stop();
  if (DB_READY && org) {
    await pg`DELETE FROM volume_source_objects WHERE source_id IN (SELECT id FROM volume_sources WHERE org_id = ${org})`;
    await pg`DELETE FROM volume_source_runs WHERE org_id = ${org}`;
    await pg`DELETE FROM volume_sources WHERE org_id = ${org}`;
    await pg`DELETE FROM api_keys WHERE org_id = ${org}`;
    await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
    await pg`DELETE FROM volume_s3_objects WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${org})`;
    await pg`DELETE FROM volumes WHERE org_id = ${org}`;
    await pg`DELETE FROM volume_org_usage WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  if (DB_READY && hostId) await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg.end();
  staging.stop();
  restoreStaging();
}, 60_000);

dbTest('an object imported into a shared volume answers S3 GET and HEAD with its source Content-Type', async () => {
  if (!hasGo) return;
  const name = `vsmeta-${process.pid}`;
  expect((await call('PUT', `/${name}`)).status).toBe(200);
  const [vol] = await pg`SELECT id, fs_type FROM volumes WHERE org_id = ${org} AND name = ${name} AND deleted_at IS NULL`;
  expect(vol!.fs_type).toBe('sharedfs');

  await pg`UPDATE volumes SET s3_config = ${pg.json({ mapped_keys: ['img/'] })} WHERE id = ${vol!.id}`;
  const bucket = new MemBucket();
  bucket.set('img/', 'image-bytes').contentType = 'image/png';
  bucket.set('img/photo', 'not-really-a-png').contentType = 'image/png';
  bucket.set('reports/q3', 'a,b\n1,2\n').contentType = 'text/csv';
  bucket.set('notes.txt', 'no type at the source');
  svc.__setRunSidesForTests(() => ({ bucket, volume: sharedfsVolumeSide(vol!.id) }) as any);
  const id = `vsrc_${randomBytes(13).toString('hex').toUpperCase()}`;
  await pg`INSERT INTO volume_sources (id, org_id, volume_id, provider, endpoint, region, bucket, prefix)
           VALUES (${id}, ${org}, ${vol!.id}, 'custom', 'https://s3.example.test', 'us-east-1', 'b', '')`;
  const run = await svc.enqueueRun({ id, orgId: org, volumeId: vol!.id, prefix: '' } as any, 'import', null);
  await settled(run.id);
  const r = await runOf(run.id);
  expect([r.state, r.copied]).toEqual(['done', 4]);

  // Before: an extension-less key answered application/octet-stream whatever the source said.
  for (const m of ['GET', 'HEAD']) {
    const marker = await call(m, `/${name}/img/`);
    expect([marker.status, marker.headers.get('content-type')]).toEqual([200, 'image/png']);
    if (m === 'GET') expect(await marker.text()).toBe('image-bytes');
    const photo = await call(m, `/${name}/img/photo`);
    expect([photo.status, photo.headers.get('content-type')]).toEqual([200, 'image/png']);
    const csv = await call(m, `/${name}/reports/q3`);
    expect([csv.status, csv.headers.get('content-type')]).toEqual([200, 'text/csv']);
  }
  expect(await (await call('GET', `/${name}/img/photo`)).text()).toBe('not-really-a-png');
  // No type at the source: no record; the key's extension answers, as for any file.
  expect((await call('HEAD', `/${name}/notes.txt`)).headers.get('content-type')).toStartWith('text/plain');
  const rows = await pg`SELECT path FROM volume_s3_objects WHERE volume_id = ${vol!.id} ORDER BY path COLLATE "C"`;
  expect(rows.map((x: any) => x.path)).toEqual(['/' + mappedName('img/'), '/img/photo', '/reports/q3']);
}, 120_000);

dbTest('an import keeps a record S3 wrote after its write began, and replaces an older one', async () => {
  if (!hasGo) return;
  const [vol] = await pg`SELECT id FROM volumes WHERE org_id = ${org} AND deleted_at IS NULL LIMIT 1`;
  const since = new Date(Date.now() - 60_000);
  await pg`INSERT INTO volume_s3_objects (volume_id, path, version, content_type, updated_at)
           VALUES (${vol!.id}, '/newer', 's3v', 'text/html', now()), (${vol!.id}, '/older', 'old', 'text/html', now() - interval '1 hour')`;
  await recordImported(vol!.id, [
    { path: '/newer', version: 'imp1', contentType: 'image/png', contentDisposition: null },
    { path: '/older', version: 'imp2', contentType: 'image/png', contentDisposition: 'inline' },
  ], since);
  expect((await objectMeta(vol!.id, '/newer', 's3v'))?.contentType).toBe('text/html');
  expect(await objectMeta(vol!.id, '/older', 'imp2')).toMatchObject({ contentType: 'image/png', headers: { 'content-disposition': 'inline' } });
});

dbTest('lifecycle never expires an imported object; the same key rewritten through S3 is an S3 object again and does', async () => {
  if (!hasGo) return;
  const name = `vsmeta-${process.pid}`;
  expect((await call('HEAD', `/${name}/img/photo`)).status).toBe(200);
  expect((await call('PUT', `/${name}/s3-written`, 'through S3')).status).toBe(200);
  const lc = '<LifecycleConfiguration><Rule><ID>all</ID><Filter><Prefix></Prefix></Filter><Status>Enabled</Status><Expiration><Days>1</Days></Expiration></Rule></LifecycleConfiguration>';
  const set = await call('PUT', `/${name}?lifecycle`, lc);
  expect(set.status, await set.clone().text()).toBe(200);
  const later = Date.now() + 31 * 86_400_000;
  await sweepS3Lifecycle((req) => app.fetch(req), later);
  // Before: the import's records were S3 objects to the sweep, and every imported file expired.
  const photo = await call('HEAD', `/${name}/img/photo`);
  expect([photo.status, photo.headers.get('content-type')]).toEqual([200, 'image/png']);
  expect((await call('HEAD', `/${name}/reports/q3`)).status).toBe(200);
  expect((await call('HEAD', `/${name}/s3-written`)).status).toBe(404);
  expect((await call('PUT', `/${name}/reports/q3`, 'rewritten through S3')).status).toBe(200);
  await sweepS3Lifecycle((req) => app.fetch(req), later);
  expect((await call('HEAD', `/${name}/reports/q3`)).status).toBe(404);
  expect((await call('HEAD', `/${name}/img/photo`)).status).toBe(200);
}, 60_000);
