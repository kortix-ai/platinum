import { afterAll, afterEach, beforeAll, beforeEach, expect, mock } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Hono } from 'hono';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { Sql } from 'postgres';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { SQL } from 'drizzle-orm';
import type { Server } from 'bun';
import type { AuthCtx } from '../auth';
import type { ObjectStore, ReplicateResult, TemplateLike } from '../templateResidency';
import { z } from 'zod';
import { DB_READY, dbTest, intPg, isDisposableTestDatabaseUrl } from '../test/integration';
import { cleanupOrg, makeOrg, makeTemplate } from '../test/factories';

// Real SQL, real HTTP forwarding, real residency/queue/copy implementation.
// Only configuration and object-store transport are fixtures. Distinct regional
// search_paths make a home-CP ready row unable to certify target-CP readiness.
// Imports below intentionally cross module-loading boundaries: Bun must install
// transport fixtures before evaluating the real residency and route modules.
const regionContext = new AsyncLocalStorage<string>();
const realClient = await import('../db/client');
const regionalPg: Record<string, Sql> = {};
const regionalDb: Record<string, PostgresJsDatabase> = {};
mock.module('../db/client', () => ({
  ...realClient,
  db: new Proxy(realClient.db, {
    get(target, property) {
      if (property === 'execute') return (query: SQL) => regionalDb[regionContext.getStore() ?? 'eu-west']!.execute(query);
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }),
}));
const realConfig = await import('../config');
let grant = true;
mock.module('../config', () => ({
  ...realConfig,
  orgMayUseRegion: (_org: string, region: string) => region === 'eu-west' || grant,
}));
const realRegions = await import('../regions');
const servers: Record<string, Server<undefined>> = {};
mock.module('../regions', () => ({
  ...realRegions,
  isPublicRegion: (region: string) => ['eu-west', 'us-east'].includes(region),
  regionKeys: () => ['eu-west', 'us-east'],
  normalizeToPublicRegion: (region: string) => ['eu-west', 'us-east'].includes(region) ? region : null,
  resolveRegionToDatacenters: (region: string) => ['eu-west', 'us-east'].includes(region) ? [region] : null,
  myDatacenters: () => [regionContext.getStore() ?? 'eu-west'],
  publicRegionForDatacenter: (region: string | null) => region,
  bucketForRegion: (region: string) => region === 'us-east' ? 'prepare-us' : region === 'eu-west' ? 'prepare-eu' : null,
  apiOriginForRegion: (region: string) => servers[region]!.url.origin,
}));

const sourceObjects = new Map<string, Uint8Array>();
const targetObjects = new Map<string, Uint8Array>();
let copyGate: Promise<void> = Promise.resolve();
let releaseCopy = () => {};
let copyAvailable = true;
let manifestReads = 0;
function store(objects: Map<string, Uint8Array>, source = false) {
  const bytes = (key: string) => {
    const value = objects.get(key);
    if (!value) throw new Error('fixture object missing');
    return value;
  };
  return {
    file(key: string) {
      return {
        exists: async () => objects.has(key),
        arrayBuffer: async () => bytes(key).slice().buffer,
        text: async () => {
          if (source) { manifestReads++; await copyGate; }
          return new TextDecoder().decode(bytes(key));
        },
      };
    },
    write: async (key: string, data: ArrayBuffer | Uint8Array | string) => {
      const value = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
      objects.set(key, value);
      return value.byteLength;
    },
    list: async ({ prefix }: { prefix: string }) => ({
      contents: [...objects.keys()].filter(key => key.startsWith(prefix)).map(key => ({ key })),
      isTruncated: false,
    }),
  };
}
const sourceStore = store(sourceObjects, true);
const targetStore = store(targetObjects);
const realS3 = await import('../s3');
mock.module('../s3', () => ({
  ...realS3,
  s3Cfg: () => copyAvailable ? { bucket: 'prepare-eu', endpoint: 'https://fixture.invalid', access: 'fixture', secret: 'fixture' } : null,
  makeClient: (cfg: { bucket: string }) => cfg.bucket === 'prepare-eu' ? sourceStore : targetStore,
}));
mock.module('../audit', () => ({
  deleteAuditTail: () => ({ token: 'delete-audit-test', query: {} as any, finish: async () => {} }), audit: async () => {} }));
const { residencyQueueIdle, replicateTemplate, requestResidency, releaseResidencyCopies, FAILED_RETRY_MS, STALE_REPLICATING_MS } = await import('../templateResidency');
const { templatesRoute } = await import('./templates');

let pg: Sql;
let org: string, otherOrg: string, id: string, hiddenId: string;
let targetRevoked = false;
let targetRequests = 0;
const schemas: string[] = [];
const manifestKey = 'templates/prepare-fixture/manifest.json';
const chunk = 'a'.repeat(64);
const peerEnv = ['PT_S3_PEER_BUCKET', 'PT_S3_PEER_ENDPOINT', 'PT_S3_PEER_ACCESS_KEY', 'PT_S3_PEER_SECRET_KEY'];
const savedEnv: Record<string, string | undefined> = Object.fromEntries(peerEnv.map(key => [key, process.env[key]]));

beforeAll(async () => {
  if (!DB_READY) return;
  if (!isDisposableTestDatabaseUrl(realClient.url)) throw new Error('prepare integration requires a disposable test database');
  pg = intPg();
  org = await makeOrg(pg);
  otherOrg = await makeOrg(pg);
  id = await makeTemplate(pg, { region: 'eu-west' });
  hiddenId = await makeTemplate(pg, { region: 'eu-west' });
  await pg`UPDATE templates SET org_id = ${org}, manifest_s3_key = ${manifestKey}, manifest_s3_bucket = 'prepare-eu' WHERE id = ${id}`;
  await pg`UPDATE templates SET org_id = ${otherOrg}, manifest_s3_key = ${manifestKey}, manifest_s3_bucket = 'prepare-eu' WHERE id = ${hiddenId}`;
  for (const [index, region] of ['eu-west', 'us-east'].entries()) {
    const schema = `prepare_${process.pid}_${Date.now()}_${index}`;
    schemas.push(schema);
    await pg`CREATE SCHEMA ${pg(schema)}`;
    await pg`CREATE TABLE ${pg(schema)}.template_regions (LIKE public.template_regions INCLUDING ALL)`;
    const client = postgres(realClient.url, { max: 2, connection: { search_path: `${schema},public` } });
    regionalPg[region] = client;
    regionalDb[region] = drizzle(client);
    const app = new Hono<{ Variables: { auth: AuthCtx } }>();
    app.use('*', async (c, next) => regionContext.run(region, async () => {
      if (region === 'us-east') targetRequests++;
      if (c.req.header('authorization') !== 'Bearer prepare-fixture' || (region === 'us-east' && targetRevoked)) {
        return c.json({ error: 'unauthorized' }, 401);
      }
      c.set('auth', { role: 'org', orgId: org, apiKeyId: 'key_prepare_fixture' });
      await next();
    }));
    app.route('/v1/templates', templatesRoute);
    servers[region] = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: app.fetch });
  }
  for (const [key, value] of [
    ['PT_S3_PEER_BUCKET', 'prepare-us'], ['PT_S3_PEER_ENDPOINT', 'https://fixture.invalid'],
    ['PT_S3_PEER_ACCESS_KEY', 'fixture'], ['PT_S3_PEER_SECRET_KEY', 'fixture'],
  ]) process.env[key!] = value;
});

beforeEach(async () => {
  if (!DB_READY) return;
  grant = true; targetRevoked = false; targetRequests = 0; copyAvailable = true; manifestReads = 0;
  sourceObjects.clear(); targetObjects.clear();
  sourceObjects.set(manifestKey, new TextEncoder().encode(JSON.stringify({ chunks: [chunk] })));
  sourceObjects.set(`chunks/aa/${chunk}`, new Uint8Array([1, 2, 3, 4]));
  copyGate = new Promise<void>(resolve => { releaseCopy = resolve; });
  await pg`UPDATE templates SET state = 'ready', manifest_s3_key = ${manifestKey} WHERE id = ${id}`;
  await pg`UPDATE templates SET org_id = ${otherOrg}, state = 'ready' WHERE id = ${hiddenId}`;
  for (const client of Object.values(regionalPg)) await client`DELETE FROM template_regions`;
});
afterEach(async () => { releaseCopy(); await residencyQueueIdle(); });
afterAll(async () => {
  if (!DB_READY) return;
  for (const server of Object.values(servers)) server.stop(true);
  for (const client of Object.values(regionalPg)) await client.end();
  for (const schema of schemas) await pg`DROP SCHEMA ${pg(schema)} CASCADE`;
  await pg`DELETE FROM templates WHERE id IN (${id}, ${hiddenId})`;
  await cleanupOrg(pg, org); await cleanupOrg(pg, otherOrg); await pg.end();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

function prepare(templateId = id, body: unknown = { region: 'us-east' }, headers: Record<string, string> = {}) {
  return fetch(`${servers['eu-west']!.url.origin}/v1/templates/${templateId}/prepare`, {
    method: 'POST', headers: { authorization: 'Bearer prepare-fixture', 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}
async function putResidency(region: string, state: string, updatedAt = new Date(), error: string | null = null) {
  const client = regionalPg[region]!;
  await client`INSERT INTO template_regions (template_id, region, bucket, manifest_key, state, updated_at, error)
    VALUES (${id}, 'us-east', 'prepare-us', ${manifestKey}, ${state}, ${updatedAt.toISOString()}, ${error})
    ON CONFLICT (template_id, region) DO UPDATE SET state = EXCLUDED.state, updated_at = EXCLUDED.updated_at, error = EXCLUDED.error`;
}

dbTest('home readiness cannot certify US: prepare copies on target, then returns ready without a VM', async () => {
  await putResidency('eu-west', 'ready');
  const first = await prepare();
  expect(first.status).toBe(202);
  expect(await first.json()).toEqual({ template_id: id, region: 'us-east', state: 'absent', status: 'queued', retry_after_ms: 15000 });
  const second = await prepare();
  expect(second.status).toBe(202);
  expect(await second.json()).toMatchObject({ status: 'queued' });
  releaseCopy(); await residencyQueueIdle();
  expect(manifestReads).toBe(1);
  expect(targetObjects.get(`chunks/aa/${chunk}`)).toEqual(new Uint8Array([1, 2, 3, 4]));
  expect(targetObjects.get(manifestKey)).toEqual(sourceObjects.get(manifestKey));
  expect((await regionalPg['us-east']!`SELECT state FROM template_regions WHERE template_id = ${id}`)[0]!.state).toBe('ready');
  const ready = await prepare();
  expect(ready.status).toBe(200);
  expect(await ready.json()).toEqual({ template_id: id, region: 'us-east', state: 'ready', status: 'ready' });
  expect(manifestReads).toBe(1);
  expect((await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${org}`)[0]!.n).toBe(0);
});

dbTest('an existing target copy and home-region prepare are cheap ready responses', async () => {
  await putResidency('us-east', 'ready');
  expect((await prepare()).status).toBe(200);
  const home = await prepare(id, { region: 'eu-west' });
  expect(home.status).toBe(200);
  expect(await home.json()).toEqual({ template_id: id, region: 'eu-west', state: 'ready', status: 'ready' });
  expect(manifestReads).toBe(0);
});

dbTest('fresh replication and failed-copy cooldown never claim readiness or leak store errors', async () => {
  await putResidency('us-east', 'replicating');
  const copying = await prepare();
  expect(copying.status).toBe(202);
  expect(await copying.json()).toEqual({ template_id: id, region: 'us-east', state: 'replicating', status: 'copying', retry_after_ms: 15000 });
  await putResidency('us-east', 'failed', new Date(Date.now() - 30000), 'credential=fixture-secret; internal bucket path');
  const cooling = await prepare();
  expect(cooling.status).toBe(202);
  const body = z.object({
    template_id: z.string(), region: z.string(), state: z.string(), status: z.string(),
    retry_after_ms: z.number().int().positive(),
  }).strict().parse(await cooling.json());
  expect(body).toMatchObject({ template_id: id, region: 'us-east', state: 'failed', status: 'cooling_down' });
  expect(body.retry_after_ms).toBeGreaterThan(80000);
  expect(body.retry_after_ms).toBeLessThanOrEqual(90000);
  expect(JSON.stringify(body)).not.toContain('fixture-secret');
  expect(cooling.headers.get('Retry-After')).toBe(String(Math.ceil(body.retry_after_ms / 1000)));
  expect(manifestReads).toBe(0);
  await putResidency('us-east', 'failed', new Date(Date.now() - FAILED_RETRY_MS - 1000));
  const retry = await prepare();
  expect(retry.status).toBe(202);
  expect(await retry.json()).toMatchObject({ state: 'failed', status: 'queued' });
  releaseCopy(); await residencyQueueIdle();
  expect((await prepare()).status).toBe(200);
});

dbTest('unavailable copying is a meaningful 503, not queued or ready', async () => {
  copyAvailable = false;
  const response = await prepare();
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ code: 'template_prepare_unavailable', template_id: id, region: 'us-east' });
  expect((await regionalPg['us-east']!`SELECT state FROM template_regions`).length).toBe(0);
});

dbTest('foreign, global, deleted and missing IDs are indistinguishable and never reach target', async () => {
  const missing = await prepare('tpl_missing_prepare_fixture');
  const hidden = await missing.json();
  expect(missing.status).toBe(404);
  const foreign = await prepare(hiddenId);
  expect(foreign.status).toBe(404); expect(await foreign.json()).toEqual(hidden);
  await pg`UPDATE templates SET org_id = NULL WHERE id = ${hiddenId}`;
  const global = await prepare(hiddenId);
  expect(global.status).toBe(404); expect(await global.json()).toEqual(hidden);
  await pg`UPDATE templates SET state = 'deprecated' WHERE id = ${id}`;
  const deleted = await prepare();
  expect(deleted.status).toBe(404); expect(await deleted.json()).toEqual(hidden);
  expect(targetRequests).toBe(0);
  expect((await regionalPg['us-east']!`SELECT state FROM template_regions`).length).toBe(0);
});

dbTest('revoked regional grant blocks forwarding even when a copy was ready', async () => {
  await putResidency('us-east', 'ready'); grant = false;
  const response = await prepare();
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ code: 'region_not_enabled' });
  expect(targetRequests).toBe(0);
  expect(manifestReads).toBe(0);
});

dbTest('target re-authentication and proxy loop guard prevent unauthorized copy', async () => {
  targetRevoked = true;
  expect((await prepare()).status).toBe(401);
  expect((await regionalPg['us-east']!`SELECT state FROM template_regions`).length).toBe(0);
  targetRevoked = false; targetRequests = 0;
  const loop = await prepare(id, { region: 'us-east' }, { 'x-pt-proxied': '1' });
  expect(loop.status).toBe(502); expect(await loop.json()).toMatchObject({ code: 'region_loop' });
  expect(targetRequests).toBe(0);
});

dbTest('prepare accepts only exact ready CAS IDs and a valid public-region body', async () => {
  for (const body of [null, [], {}, { region: '' }, { region: 123 }, { region: 'unknown' }, { region: 'nl-ams' }, { region: 'us-east', extra: true }]) {
    expect((await prepare(id, body)).status).toBe(400);
  }
  const malformed = await fetch(`${servers['eu-west']!.url.origin}/v1/templates/${id}/prepare`, {
    method: 'POST', headers: { authorization: 'Bearer prepare-fixture', 'content-type': 'application/json' }, body: '{',
  });
  expect(malformed.status).toBe(400);
  await pg`UPDATE templates SET name = ${`${id}_name`}, state = 'building' WHERE id = ${id}`;
  expect((await prepare(`${id}_name`)).status).toBe(404);
  const building = await prepare();
  expect(building.status).toBe(409); expect(await building.json()).toMatchObject({ code: 'template_not_ready' });
  await pg`UPDATE templates SET state = 'ready', manifest_s3_key = NULL WHERE id = ${id}`;
  const legacy = await prepare();
  expect(legacy.status).toBe(409); expect(await legacy.json()).toMatchObject({ code: 'template_not_chunked' });
  expect(targetRequests).toBe(0);
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function trackedStore(base: ObjectStore, operations: string[]): ObjectStore {
  return {
    file(key) {
      const file = base.file(key);
      return {
        exists: () => { operations.push(`exists:${key}`); return file.exists(); },
        arrayBuffer: () => { operations.push(`read:${key}`); return file.arrayBuffer(); },
        text: () => { operations.push(`text:${key}`); return file.text(); },
      };
    },
    write(key, data) { operations.push(`write:${key}`); return base.write(key, data); },
    list(opts) { operations.push(`list:${opts.prefix}`); return base.list(opts); },
  };
}

function directCopy(stores: { source: ObjectStore; target: ObjectStore }) {
  return regionContext.run('us-east', () => replicateTemplate(
    { id, region: 'eu-west', manifestS3Bucket: 'prepare-eu', manifestS3Key: manifestKey },
    'us-east', stores, { sleep: async () => {} },
  ));
}

async function residencySnapshot() {
  return (await regionalPg['us-east']!`
    SELECT state, bucket, manifest_key, chunks_total, chunks_copied, bytes_copied, error,
           started_at::text AS attempt, updated_at::text AS updated
      FROM template_regions WHERE template_id = ${id} AND region = 'us-east'
  `)[0]!;
}

// us-east 2026-10-02: a deploy restarted the CP mid-copy and the row sat
// 'replicating' for 17 minutes. A graceful shutdown now hands the copy back,
// fenced by its attempt, with the cooldown already elapsed.
dbTest('a graceful shutdown hands an in-flight copy back and the next copy reclaims it at once; the old owner cannot publish', async () => {
  const entered = deferred();
  const release = deferred();
  const baseSource = store(sourceObjects), baseTarget = store(targetObjects);
  const source: ObjectStore = {
    ...baseSource,
    file(key) {
      const file = baseSource.file(key);
      return { ...file, text: async () => { entered.resolve(); await release.promise; return file.text(); } };
    },
  };
  const old = directCopy({ source, target: baseTarget });
  try {
    await entered.promise;
    expect((await residencySnapshot()).state).toBe('replicating');
    expect(await regionContext.run('us-east', () => releaseResidencyCopies())).toBe(1);
    const handed = await residencySnapshot();
    expect(handed.state).toBe('failed');
    expect(String(handed.error)).toContain('shut down');
    const fresh = await directCopy({ source: baseSource, target: baseTarget });
    expect(fresh.status).toBe('copied');                     // no FAILED_RETRY_MS wait
  } finally {
    release.resolve();
  }
  expect((await old).status).toBe('superseded');
  expect((await residencySnapshot()).state).toBe('ready');
  expect(await regionContext.run('us-east', () => releaseResidencyCopies())).toBe(0);
});

dbTest('concurrent direct copies have one SQL owner; contenders never touch stores or reset ready', async () => {
  const entered = deferred();
  const release = deferred();
  const winnerOperations: string[] = [], loserOperations: string[] = [];
  const baseSource = store(sourceObjects);
  const source: ObjectStore = {
    ...baseSource,
    file(key) {
      const file = baseSource.file(key);
      return { ...file, text: async () => { entered.resolve(); await release.promise; return file.text(); } };
    },
  };
  const winner = directCopy({
    source: trackedStore(source, winnerOperations),
    target: trackedStore(store(targetObjects), winnerOperations),
  });
  try {
    await entered.promise;
    const contenderStores = {
      source: trackedStore(store(sourceObjects), loserOperations),
      target: trackedStore(store(targetObjects), loserOperations),
    };
    expect((await directCopy(contenderStores)).status).toBe('not_claimed');
    expect(loserOperations).toEqual([]);
    expect((await residencySnapshot()).state).toBe('replicating');
    release.resolve();
    expect((await winner).status).toBe('copied');
    const ready = await residencySnapshot();
    expect(ready.state).toBe('ready');
    expect(winnerOperations).toContain(`write:${manifestKey}`);
    expect(await directCopy(contenderStores)).toEqual({
      status: 'already_ready', templateId: id, region: 'us-east', bucket: 'prepare-us', manifestKey,
    });
    expect(loserOperations).toEqual([]);
    expect(await residencySnapshot()).toEqual(ready);
  } finally {
    release.resolve(); await winner;
  }
});

// These pauses cover each old owner's SQL write boundary, not just the local
// queue. Before fencing, old progress or terminal writes changed the winner's row.
for (const phase of ['progress', 'success', 'failure'] as const) for (const winnerState of ['replicating', 'ready'] as const) {
  dbTest(`a stale SQL claim fences old ${phase} while its replacement is ${winnerState}`, async () => {
    const client = regionalPg['us-east']!;
    await putResidency('us-east', 'failed', new Date(Date.now() - FAILED_RETRY_MS - 1000));
    // A future, microsecond-precision fence makes Date truncation and
    // non-monotonic replacement claims fail deterministically.
    await client`UPDATE template_regions SET started_at = '2099-01-01 00:00:00.123456+00' WHERE template_id = ${id}`;
    const entered = deferred(), release = deferred();
    const winnerEntered = deferred(), releaseWinner = deferred();
    let winner: Promise<ReplicateResult> | undefined;
    const oldOperations: string[] = [];
    const baseSource = store(sourceObjects), baseTarget = store(targetObjects);
    const source: ObjectStore = {
      ...baseSource,
      file(key) {
        const file = baseSource.file(key);
        return {
          ...file,
          text: async () => {
            if (phase !== 'success') {
              entered.resolve(); await release.promise;
              if (phase === 'failure') throw new Error('delayed old source failure');
              return JSON.stringify({ chunks: [chunk, 'b'.repeat(64)] });
            }
            return file.text();
          },
        };
      },
    };
    const target: ObjectStore = {
      ...baseTarget,
      write: async (key, data) => {
        if (phase === 'success' && key === manifestKey) {
          entered.resolve(); await release.promise;
        }
        return baseTarget.write(key, data);
      },
    };
    const old = directCopy({
      source: trackedStore(source, oldOperations),
      target: trackedStore(target, oldOperations),
    });
    try {
      await entered.promise;
      const firstClaim = await residencySnapshot();
      expect(firstClaim.attempt).toContain('.123457');
      await client`
        UPDATE template_regions
           SET updated_at = clock_timestamp() - ${STALE_REPLICATING_MS + 1000} * interval '1 millisecond'
         WHERE template_id = ${id}
      `;
      const winningSource: ObjectStore = {
        ...baseSource,
        file(key) {
          const file = baseSource.file(key);
          return { ...file, text: async () => { winnerEntered.resolve(); await releaseWinner.promise; return file.text(); } };
        },
      };
      winner = directCopy({ source: winningSource, target: baseTarget });
      await winnerEntered.promise;
      if (winnerState === 'ready') {
        releaseWinner.resolve();
        expect((await winner).status).toBe('copied');
      }
      const owned = await residencySnapshot();
      expect(owned.state).toBe(winnerState);
      expect(owned.attempt).toContain('.123458');
      release.resolve();
      expect((await old).status).toBe('superseded');
      expect(await residencySnapshot()).toEqual(owned);
      releaseWinner.resolve();
      expect((await winner).status).toBe('copied');
      const ready = await residencySnapshot();
      expect(ready.state).toBe('ready');
      expect(ready.attempt).toBe(owned.attempt);
      expect(ready.chunks_total).toBe(1);
      if (phase !== 'success') expect(oldOperations).toEqual([`text:${manifestKey}`]);
    } finally {
      release.resolve(); releaseWinner.resolve();
      await old; if (winner) await winner;
    }
  });
}

dbTest('mismatched bucket or manifest rows are neither claimable retries nor exact ready copies', async () => {
  const client = regionalPg['us-east']!;
  const operations: string[] = [];
  const stores = {
    source: trackedStore(store(sourceObjects), operations),
    target: trackedStore(store(targetObjects), operations),
  };
  await putResidency('us-east', 'failed', new Date(Date.now() - FAILED_RETRY_MS - 1000));
  await client`UPDATE template_regions SET bucket = 'another-bucket' WHERE template_id = ${id}`;
  const wrongBucket = await residencySnapshot();
  expect((await directCopy(stores)).status).toBe('not_claimed');
  expect(await residencySnapshot()).toEqual(wrongBucket);
  await client`UPDATE template_regions SET bucket = 'prepare-us', manifest_key = 'another-manifest' WHERE template_id = ${id}`;
  const wrongManifest = await residencySnapshot();
  expect((await directCopy(stores)).status).toBe('not_claimed');
  expect(await residencySnapshot()).toEqual(wrongManifest);
  await client`UPDATE template_regions SET state = 'ready', bucket = 'another-bucket', manifest_key = ${manifestKey} WHERE template_id = ${id}`;
  const readyWrongBucket = await residencySnapshot();
  expect((await directCopy(stores)).status).toBe('not_claimed');
  expect(await residencySnapshot()).toEqual(readyWrongBucket);
  await client`UPDATE template_regions SET bucket = 'prepare-us', manifest_key = 'another-manifest' WHERE template_id = ${id}`;
  const readyWrongManifest = await residencySnapshot();
  expect((await directCopy(stores)).status).toBe('not_claimed');
  expect(await residencySnapshot()).toEqual(readyWrongManifest);
  expect(operations).toEqual([]);
});

dbTest('queued work rechecks SQL ownership when another process becomes ready before drain', async () => {
  const entered = deferred(), release = deferred();
  const operations: string[] = [];
  const baseSource = store(sourceObjects);
  const source: ObjectStore = {
    ...baseSource,
    file(key) {
      const file = baseSource.file(key);
      return { ...file, text: async () => { entered.resolve(); await release.promise; return file.text(); } };
    },
  };
  const stores = { source: trackedStore(source, operations), target: store(targetObjects) };
  const tpl = { id, region: 'eu-west', manifestS3Bucket: 'prepare-eu', manifestS3Key: manifestKey };
  const refused = {
    resident: false as const, region: 'us-east', bucket: 'prepare-us', state: 'absent' as const,
    error: null, updatedAt: null,
  };
  const opts = {
    canCopy: () => true,
    replicate: (template: TemplateLike, region: string) => replicateTemplate(template, region, stores),
  };
  try {
    expect(regionContext.run('us-east', () => requestResidency({ ...tpl, id: hiddenId }, refused, opts))).toBe('queued');
    await entered.promise;
    expect(regionContext.run('us-east', () => requestResidency(tpl, refused, opts))).toBe('queued');
    await putResidency('us-east', 'ready');
    const ready = await residencySnapshot();
    release.resolve(); await residencyQueueIdle();
    expect(await residencySnapshot()).toEqual(ready);
    expect(operations.filter(operation => operation === `text:${manifestKey}`)).toEqual([`text:${manifestKey}`]);
  } finally {
    release.resolve(); await residencyQueueIdle();
  }
});
