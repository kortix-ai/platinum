import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import postgres from 'postgres';
import { Hono } from 'hono';
import { AwsClient } from 'aws4fetch';
import { z } from 'zod';
import type { AuthCtx } from '../auth';
import { makeOrg, cleanupOrg } from './factories';
import { authenticateRequest } from '../auth';
import { workersRoute } from '../api/workers';
import { handleWorkerStorage } from '../api/workerStorage';
import { s3Cfg } from '../s3';
import { patchOrgOverride } from '../config';

// Shared by the permanent integration regression and the finite standalone smoke.
// No auth/status overrides: bearer minting, SigV4 and revocation all hit real DB.
export async function workerStorageLoadContract(receipt: (event: object) => void = () => {}) {
  const pg = postgres(process.env.DATABASE_URL!, { max: 4 });
  const orgs: string[] = [];
  const keys: string[] = [];
  const cfg = s3Cfg();
  assert(cfg, 'real S3 configuration required');
  const provider = new AwsClient({ accessKeyId: cfg.access, secretAccessKey: cfg.secret, region: cfg.region, service: 's3', retries: 0 });
  const direct = (method: string, key: string) => provider.fetch(`${cfg.endpoint}/${cfg.bucket}/${key}`, { method });
  let active = 0, peak = 0;
  const app = new Hono<{ Variables: { auth: AuthCtx } }>();
  app.all('/v1/worker-storage/*', async (c) => {
    const writing = c.req.method === 'PUT';
    if (writing) peak = Math.max(peak, ++active);
    try { return await handleWorkerStorage(c.req.raw); }
    finally { if (writing) active--; }
  });
  app.use('/v1/workers/*', async (c, next) => {
    const auth = await authenticateRequest(c.req.header('authorization'), undefined, c.req.raw);
    if (!auth) return c.json({ error: 'unauthorized' }, 401);
    c.set('auth', auth);
    await next();
  });
  app.route('/v1/workers', workersRoute);
  const server = Bun.serve({ hostname: '0.0.0.0', port: 0, fetch: app.fetch });
  const base = `http://127.0.0.1:${server.port}`;
  const worker = 'load-a';
  const objectNames = Array.from({ length: 16 }, (_, i) => `load/object-${String(i).padStart(2, '0')}`);
  const allNames = [...objectNames, 'load/cas', 'sentinel'];
  async function key(org: string) {
    const id = `key_${randomBytes(12).toString('hex')}`;
    const prefix = `pt_live_${randomBytes(12).toString('hex')}`;
    const token = `${prefix}_${randomBytes(24).toString('hex')}`;
    await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name) VALUES
      (${id}, ${org}, ${prefix}, ${createHash('sha256').update(token).digest('hex')}, ${pg.json(['*'])}, 'owned storage load')`;
    keys.push(id);
    return { id, token };
  }
  async function mint(token: string, name = worker, ttl = 600) {
    const response = await fetch(`${base}/v1/workers/${name}/storage-credentials`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ ttl_seconds: ttl }),
    });
    assert.equal(response.status, 201);
    const body = z.object({ worker: z.string(), bucket: z.string(), access_key_id: z.string(), secret_access_key: z.string(), region: z.string(), expires_at: z.string() }).parse(await response.json());
    assert.equal(body.worker, name);
    assert.equal(body.bucket, `s3://${name}`);
    return { aws: new AwsClient({ accessKeyId: body.access_key_id, secretAccessKey: body.secret_access_key, region: body.region, service: 's3', retries: 0 }), expires: Date.parse(body.expires_at) };
  }
  const url = (name: string, w = worker) => `${base}/v1/worker-storage/${w}/${name}`;
  async function denied(response: Response) {
    assert.equal(response.status, 403);
    assert.match(await response.text(), /<Code>AccessDenied<\/Code>/);
  }
  try {
    orgs.push(await makeOrg(pg), await makeOrg(pg));
    for (const o of orgs) await patchOrgOverride(o, { set: { cell: true } }, 'workerStorageLoad');
    const owner = await key(orgs[0]!);
    const janitor = await key(orgs[0]!);
    const outsider = await key(orgs[1]!);
    const { aws } = await mint(owner.token);
    const cleanup = (await mint(janitor.token)).aws;
    const foreign = (await mint(outsider.token)).aws;
    const expiring = await mint(janitor.token, worker, 60);
    const sentinel = Uint8Array.of(0, 255, 7, 91, 13);
    const put = async (client: AwsClient, name: string, bytes: Uint8Array, headers = {}) => {
      const response = await client.fetch(url(name), { method: 'PUT', body: bytes, headers: { 'content-length': String(bytes.length), ...headers } });
      await response.arrayBuffer();
      return response;
    };
    assert.equal((await put(cleanup, 'sentinel', sentinel)).status, 200);
    let expected: Uint8Array[] = [];
    for (let round = 0; round < 2; round++) {
      expected = objectNames.map((_, object) => Uint8Array.from({ length: 256 * 1024 }, (_, i) => (i * 37 + object * 17 + round * 53) % 251));
      await Promise.all(objectNames.map(async (name, i) => assert.equal((await put(aws, name, expected[i]!)).status, 200)));
      await Promise.all(objectNames.map(async (name, i) => {
        const bytes = expected[i]!;
        const head = await aws.fetch(url(name), { method: 'HEAD' });
        assert.equal(head.status, 200);
        assert.equal(head.headers.get('content-length'), String(bytes.length));
        assert(head.headers.get('etag'));
        assert.equal((await head.arrayBuffer()).byteLength, 0);
        const get = await aws.fetch(url(name));
        assert.equal(get.status, 200);
        assert.equal(get.headers.get('content-length'), String(bytes.length));
        assert.deepEqual(new Uint8Array(await get.arrayBuffer()), bytes);
        const range = await aws.fetch(url(name), { headers: { range: 'bytes=31-8193' } });
        assert.equal(range.status, 206);
        assert.equal(range.headers.get('content-range'), `bytes 31-8193/${bytes.length}`);
        assert.equal(range.headers.get('content-length'), '8163');
        assert.deepEqual(new Uint8Array(await range.arrayBuffer()), bytes.subarray(31, 8194));
      }));
      receipt({ phase: 'exact-bytes', round, objects: objectNames.length, bytesPerObject: expected[0]!.length, peak });
    }
    assert(peak >= 2, 'writes must overlap at the real HTTP handler');
    const candidates = Array.from({ length: 8 }, (_, i) => Uint8Array.of(i, 0, 255));
    const outcomes = await Promise.all(candidates.map((bytes) => put(aws, 'load/cas', bytes, { 'if-none-match': '*' })));
    assert.equal(outcomes.filter((r) => r.status === 200).length, 1);
    assert.equal(outcomes.filter((r) => r.status === 412).length, 7);
    const winner = outcomes.findIndex((r) => r.status === 200);
    const stored = await aws.fetch(url('load/cas'));
    assert.equal(stored.status, 200);
    assert.deepEqual(new Uint8Array(await stored.arrayBuffer()), candidates[winner]);
    const listing = await aws.fetch(url('?list-type=2&prefix=load%2F'), { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(listing.status, 200);
    assert.equal(listing.headers.get('content-encoding'), null);
    const xml = await listing.text();
    assert.deepEqual([...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => m[1]).sort(), [...objectNames, 'load/cas'].sort());
    assert(!xml.includes('orgs/'));
    assert(!xml.includes('sentinel'));
    // Fault-injection transport fixtures complement, never replace, the real
    // MinIO oracle above. Force each representation regardless of S3 settings.
    const protocolXml = `<ListBucketResult><Contents><Key>orgs/${orgs[0]}/workers/${worker}/load/object-00</Key></Contents></ListBucketResult>`;
    const translatedXml = '<ListBucketResult><Contents><Key>load/object-00</Key></Contents></ListBucketResult>';
    const gzipXml = Bun.gzipSync(new TextEncoder().encode(protocolXml));
    const oversizedXml = Bun.gzipSync(new Uint8Array((8 << 20) + 1).fill(120));
    const upstreamFixture = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
      // x-id: a parameter the gateway forwards verbatim (an unknown one is refused).
      const mode = new URL(request.url).searchParams.get('x-id');
      const body = mode === 'gzip' ? gzipXml : mode === 'oversized' ? oversizedXml : mode === 'malformed' ? Uint8Array.of(1, 2, 3) : protocolXml;
      const encoding = mode === 'identity' ? 'identity' : mode === 'unsupported' ? 'unknown' : 'gzip';
      return new Response(body, { headers: { 'content-type': 'application/xml', 'content-encoding': encoding } });
    } });
    const savedEndpoint = process.env.PT_S3_ENDPOINT;
    try {
      process.env.PT_S3_ENDPOINT = `http://127.0.0.1:${upstreamFixture.port}`;
      for (const cloudflare of [false, true]) for (const mode of ['identity', 'gzip', 'unsupported', 'malformed', 'oversized']) {
        const response = await aws.fetch(url(`?list-type=2&x-id=${mode}`), {
          headers: cloudflare ? { 'cf-ray': 'owned-encoding-fixture' } : {},
        });
        if (mode === 'identity' || mode === 'gzip') {
          assert.equal(response.status, 200, `${mode}, CF=${cloudflare}`);
          assert.equal(response.headers.get('content-encoding'), null);
          assert.equal(response.headers.get('content-length'), String(Buffer.byteLength(translatedXml)));
          assert.equal(await response.text(), translatedXml);
        } else {
          assert.equal(response.status, 502, `${mode}, CF=${cloudflare}`);
          assert.match(await response.text(), /<Code>InternalError<\/Code>/);
        }
      }
      receipt({ phase: 'protocol-encoding-fixtures', identityAndGzip: 200, unsupportedMalformedOversized: 502, cloudflareAndDirect: true });
    } finally {
      if (savedEndpoint === undefined) delete process.env.PT_S3_ENDPOINT;
      else process.env.PT_S3_ENDPOINT = savedEndpoint;
      upstreamFixture.stop(true);
    }
    await denied(await aws.fetch(url(objectNames[0]!, 'load-b')));
    const crossOrg = await foreign.fetch(url(objectNames[0]!));
    assert.equal(crossOrg.status, 404);
    assert.match(await crossOrg.text(), /NoSuchKey/);
    await pg`UPDATE api_keys SET revoked_at = now() WHERE id = ${owner.id}`;
    // The documented key-status cache is 30s. Wait once; never retry a denial.
    await Bun.sleep(30_100);
    for (const method of ['GET', 'PUT', 'DELETE']) await denied(await aws.fetch(url(objectNames[0]!), { method, ...(method === 'PUT' ? { body: 'bad', headers: { 'content-length': '3' } } : {}) }));
    await Bun.sleep(Math.max(0, expiring.expires - Date.now() + 100));
    await denied(await expiring.aws.fetch(url('sentinel')));
    const deleted = await cleanup.fetch(url('?delete'), { method: 'POST', body: `<Delete>${[...objectNames, 'load/cas'].map((name) => `<Object><Key>${name}</Key></Object>`).join('')}</Delete>`, headers: { 'content-type': 'application/xml' } });
    assert.equal(deleted.status, 200);
    const deletionXml = await deleted.text();
    assert(!deletionXml.includes('<Error>'));
    for (const name of [...objectNames, 'load/cas']) {
      const missing = await cleanup.fetch(url(name), { method: 'HEAD' });
      assert.equal(missing.status, 404);
      assert.equal((await direct('HEAD', `orgs/${orgs[0]}/workers/${worker}/${name}`)).status, 404);
    }
    const preserved = await cleanup.fetch(url('sentinel'));
    assert.equal(preserved.status, 200);
    assert.deepEqual(new Uint8Array(await preserved.arrayBuffer()), sentinel);
    receipt({ phase: 'contracts', casWinners: 1, casRejected: 7, crossWorker: 403, crossOrg: 404, revoked: 403, expired: 403, scopedCleanup: 17, sentinelPreserved: true });
  } finally {
    server.stop(true);
    try {
      for (const org of orgs) for (const name of allNames) {
        const key = `orgs/${org}/workers/${worker}/${name}`;
        const deleted = await direct('DELETE', key);
        assert.equal(deleted.status, 204);
        await deleted.arrayBuffer();
        assert.equal((await direct('HEAD', key)).status, 404);
      }
      await pg`DELETE FROM api_keys WHERE id IN ${pg(keys)}`;
      for (const org of orgs) {
        await cleanupOrg(pg, org);
        assert.equal((await pg`SELECT id FROM bauth_organization WHERE id = ${org}`).length, 0);
      }
      receipt({ phase: 'cleanup', objectHeadsAbsent: orgs.length * allNames.length, orgsAbsent: orgs.length, keysAbsent: (await pg`SELECT id FROM api_keys WHERE id IN ${pg(keys)}`).length === 0 });
    } finally { await pg.end(); }
  }
}
