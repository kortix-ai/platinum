import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { AwsClient } from 'aws4fetch';
import { z } from 'zod';
import type { AuthCtx } from './auth';
import type { Server } from 'bun';
import type { Sql } from 'postgres';
import { workersRoute, forgetWorkerList, __setVersionsListMaxForTests } from './api/workers';
import { makeClient, s3Cfg } from './s3';
import { DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';

const endpoint = process.env.PT_INT_S3_ENDPOINT ?? '';
if (endpoint) {
  process.env.PT_S3_ENDPOINT = endpoint;
  process.env.PT_S3_BUCKET = process.env.PT_INT_S3_BUCKET ?? 'pt-int';
  process.env.PT_S3_ACCESS_KEY = process.env.PT_INT_S3_ACCESS_KEY ?? '';
  process.env.PT_S3_SECRET_KEY = process.env.PT_INT_S3_SECRET_KEY ?? '';
  process.env.PT_S3_REGION = process.env.PT_INT_S3_REGION ?? 'us-east-1';
}
const ready = DB_READY && !!endpoint;
const paginationTest = test.skipIf(!ready);
const workerRow = z.object({ name: z.string(), script_name: z.string().nullable(), version: z.string().nullable(), cells: z.number() }).strict();
const versionRow = z.object({ version: z.string(), script_name: z.string().nullable(), bytes: z.number().nullable(), uploaded_at: z.string().nullable(), active: z.boolean() }).strict();
const workersBody = z.object({ workers: z.array(workerRow) }).strict();
const versionsBody = z.object({ name: z.string(), active: z.string().nullable(), versions: z.array(versionRow) }).strict();

let org = '', otherOrg = '';
let pg: Sql | undefined;
let server: Server<undefined> | undefined;
let baseUrl = '';
const names = Array.from({ length: 1007 }, (_, i) => `page-worker-${String(i).padStart(4, '0')}`);
const ids = Array.from({ length: 1009 }, (_, i) => (i + 1).toString(16).padStart(16, '0'));
const target = names[names.length - 1], active = ids[ids.length - 1];
const root = (owner: string, name: string) => `orgs/${owner}/workers/${name}/`;
const uploadedAt = (i: number) => new Date(1_700_000_000_000 + Math.floor(i / 2) * 1000).toISOString();
const expectedVersions = ids.map((version, i) => ({ version, script_name: 'page-script', bytes: i + 17, uploaded_at: uploadedAt(i), active: version === active }))
  .sort((a, b) => b.uploaded_at.localeCompare(a.uploaded_at) || a.version.localeCompare(b.version));
const writes: [string, string][] = [];

beforeAll(async () => {
  if (!ready) return;
  pg = intPg();
  org = await makeOrg(pg);
  otherOrg = await makeOrg(pg);
  const client = makeClient(s3Cfg()!);
  for (const name of names) writes.push([root(org, name) + 'deploy/current.json', JSON.stringify({ script_name: 'page-script', version: active })]);
  for (const [i, id] of ids.entries()) writes.push([root(org, target) + `versions/${id}.json`, JSON.stringify({ script_name: 'page-script', bytes: i + 17, uploaded_at: uploadedAt(i) })]);
  writes.push(
    [root(org, 'ghost') + 'nodes/boot', 'not a deployment'],
    [root(org, target) + 'versions/not-a-version.json', '{}'],
    [root(otherOrg, 'foreign-worker') + 'deploy/current.json', JSON.stringify({ script_name: 'foreign', version: ids[0] })],
    [root(otherOrg, target) + `versions/${ids[0]}.json`, JSON.stringify({ script_name: 'foreign', bytes: 999, uploaded_at: uploadedAt(0) })],
  );
  for (let i = 0; i < writes.length; i += 32) await Promise.all(writes.slice(i, i + 32).map(([key, value]) => client.write(key, value)));
  const app = new Hono<{ Variables: { auth: AuthCtx } }>();
  app.use('*', async (c, next) => { c.set('auth', { orgId: org, apiKeyId: null, role: 'org' }); await next(); });
  app.route('/v1/workers', workersRoute);
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
  baseUrl = `http://127.0.0.1:${server.port}/v1/workers`;
}, 60_000);

afterAll(async () => {
  server?.stop(true);
  if (!pg) return;
  try {
    const client = makeClient(s3Cfg()!);
    // Delete independently recorded keys, not another possibly incomplete LIST.
    for (let i = 0; i < writes.length; i += 32) await Promise.all(writes.slice(i, i + 32).map(([key]) => client.delete(key)));
    for (const owner of [org, otherOrg]) {
      const remaining = await client.list({ prefix: `orgs/${owner}/` });
      expect(remaining.contents ?? []).toEqual([]);
      expect(remaining.isTruncated).not.toBe(true);
      forgetWorkerList(owner);
      await cleanupOrg(pg, owner);
    }
    expect((await pg`SELECT id FROM bauth_organization WHERE id IN (${org}, ${otherOrg})`).length).toBe(0);
  } finally { await pg.end(); }
}, 60_000);

paginationTest('HTTP Worker enumeration includes every native S3 prefix page without ghosts or foreign organization rows', async () => {
  const client = makeClient(s3Cfg()!);
  const native = await client.list({ prefix: `orgs/${org}/workers/`, delimiter: '/' });
  expect(native.commonPrefixes.length).toBe(1000);
  expect(native.isTruncated).toBe(true);
  expect(native.nextContinuationToken).toBeTruthy();
  forgetWorkerList(org);
  const response = await fetch(baseUrl);
  expect(response.status).toBe(200);
  expect(workersBody.parse(await response.json())).toEqual({ workers: names.map(name => ({ name, script_name: 'page-script', version: active, cells: 0 })) });
  const sentinel = JSON.parse(await client.file(root(otherOrg, 'foreign-worker') + 'deploy/current.json').text());
  expect(sentinel).toEqual({ script_name: 'foreign', version: ids[0] });
}, 30_000);

paginationTest('HTTP version enumeration includes every native page, preserves newest-first/tied-ID order and marks the active version beyond page one', async () => {
  const client = makeClient(s3Cfg()!);
  const native = await client.list({ prefix: root(org, target) + 'versions/' });
  expect(native.contents.length).toBe(1000);
  expect(native.isTruncated).toBe(true);
  const response = await fetch(`${baseUrl}/${target}/versions`);
  expect(response.status).toBe(200);
  const body = versionsBody.parse(await response.json());
  expect(body).toEqual({ name: target, active, versions: expectedVersions });
  expect(body.versions.filter(row => row.active).map(row => row.version)).toEqual([active]);
  expect(JSON.parse(await client.file(root(otherOrg, target) + `versions/${ids[0]}.json`).text())).toEqual({ script_name: 'foreign', bytes: 999, uploaded_at: uploadedAt(0) });
}, 30_000);

paginationTest('the version listing is bounded: past the cap it says truncated, still marks the active version, and one walk serves concurrent asks', async () => {
  // 2026-11-18 review: versions/<hex>.json is writable through /v1/worker-storage,
  // and the listing read one object per version with no cap and no sharing.
  const cfg = s3Cfg()!;
  const signer = new AwsClient({ accessKeyId: cfg.access, secretAccessKey: cfg.secret, region: cfg.region, service: 's3', retries: 0 });
  const originalEndpoint = process.env.PT_S3_ENDPOINT;
  let indexReads = 0;
  const source = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const url = new URL(request.url);
    if (/\/versions\/[0-9a-f]{16}\.json$/.test(url.pathname)) indexReads++;
    const upstream = await signer.fetch(`${endpoint}${url.pathname}${url.search}`, { method: request.method });
    const headers = new Headers(upstream.headers);
    headers.delete('content-encoding');
    headers.delete('content-length');
    return new Response(upstream.body, { status: upstream.status, headers });
  } });
  __setVersionsListMaxForTests(5);
  try {
    process.env.PT_S3_ENDPOINT = `http://127.0.0.1:${source.port}`;
    const [a, b, c] = await Promise.all([1, 2, 3].map(() => fetch(`${baseUrl}/${target}/versions`)));
    for (const r of [a, b, c]) expect(r.status).toBe(200);
    const body = await a.json() as any;
    expect(body.truncated).toBe(true);
    expect(body.versions.length).toBe(6);                       // the first 5 keys, plus the active one
    expect(body.versions.filter((v: any) => v.active).map((v: any) => v.version)).toEqual([active]);
    expect(await b.json()).toEqual(body);
    expect(await c.json()).toEqual(body);
    expect(indexReads).toBe(6);                                 // one walk for three asks, 5 + the active index
  } finally {
    __setVersionsListMaxForTests(null);
    process.env.PT_S3_ENDPOINT = originalEndpoint;
    source.stop(true);
  }
}, 30_000);

paginationTest('activate refuses a version whose index names a script outside [a-z0-9-]', async () => {
  // The index is writable through /v1/worker-storage; its script name becomes
  // part of the keys activate reads and writes.
  const client = makeClient(s3Cfg()!);
  const evil = 'ffffffffffffff01';
  const key = root(org, target) + `versions/${evil}.json`;
  writes.push([key, '']);
  await client.write(key, JSON.stringify({ script_name: '../../../../org_x/workers/w/deploy/s', bytes: 1, uploaded_at: uploadedAt(0) }));
  const r = await fetch(`${baseUrl}/${target}/activate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: evil }) });
  expect(r.status).toBe(400);
  expect(((await r.json()) as any).code).toBe('bad_request');
  await client.delete(key);
}, 30_000);

paginationTest('a later native LIST failure makes both HTTP enumerations fail instead of certifying a partial list', async () => {
  const originalEndpoint = process.env.PT_S3_ENDPOINT;
  const cfg = s3Cfg()!;
  const signer = new AwsClient({ accessKeyId: cfg.access, secretAccessKey: cfg.secret, region: cfg.region, service: 's3', retries: 0 });
  let failedPages = 0, failContinuation = true, inFlight = 0, peakVersionReads = 0;
  const source = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const url = new URL(request.url);
    if (failContinuation && url.searchParams.has('continuation-token')) {
      failedPages++;
      return new Response('<Error><Code>AccessDenied</Code><Message>owned fixture second page unavailable</Message></Error>', { status: 403, headers: { 'content-type': 'application/xml' } });
    }
    const versionRead = /\/versions\/[0-9a-f]{16}\.json$/.test(url.pathname);
    if (versionRead) peakVersionReads = Math.max(peakVersionReads, ++inFlight);
    try {
      const upstream = await signer.fetch(`${endpoint}${url.pathname}${url.search}`, { method: request.method });
      // fetch has decompressed the body; do not advertise the upstream encoding.
      const headers = new Headers(upstream.headers);
      headers.delete('content-encoding');
      headers.delete('content-length');
      return new Response(upstream.body, { status: upstream.status, headers });
    }
    finally { if (versionRead) inFlight--; }
  } });
  try {
    process.env.PT_S3_ENDPOINT = `http://127.0.0.1:${source.port}`;
    forgetWorkerList(org);
    for (const path of ['', `/${target}/versions`]) {
      const response = await fetch(baseUrl + path);
      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain('"workers":');
    }
    expect(failedPages).toBe(2);
    failContinuation = false;
    // No partial cache entry survived: the next requests recover all rows.
    const list = await fetch(baseUrl);
    expect(workersBody.parse(await list.json()).workers.map(row => row.name)).toEqual(names);
    const versions = await fetch(`${baseUrl}/${target}/versions`);
    expect(versionsBody.parse(await versions.json()).versions).toEqual(expectedVersions);
    expect(peakVersionReads).toBeGreaterThan(1);
    expect(peakVersionReads).toBeLessThanOrEqual(32);
  } finally {
    process.env.PT_S3_ENDPOINT = originalEndpoint;
    source.stop(true);
    forgetWorkerList(org);
  }
}, 60_000);

paginationTest('failed or corrupt object reads never certify a partial Worker list or an absent active version', async () => {
  const originalEndpoint = process.env.PT_S3_ENDPOINT;
  const cfg = s3Cfg()!;
  const signer = new AwsClient({ accessKeyId: cfg.access, secretAccessKey: cfg.secret, region: cfg.region, service: 's3', retries: 0 });
  let fault: 'pointer-denied' | 'pointer-corrupt' | 'index-denied' | null = null;
  let injected = 0;
  const source = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const url = new URL(request.url);
    const pointer = url.pathname.endsWith(root(org, target) + 'deploy/current.json');
    const index = url.pathname.endsWith(root(org, target) + `versions/${active}.json`);
    if (request.method === 'GET' && ((fault?.startsWith('pointer-') && pointer) || (fault === 'index-denied' && index))) {
      injected++;
      return fault === 'pointer-corrupt'
        ? new Response('{not-json', { status: 200 })
        : new Response('<Error><Code>AccessDenied</Code><Message>owned fixture read denied</Message></Error>', {
          status: 403, headers: { 'content-type': 'application/xml' },
        });
    }
    const upstream = await signer.fetch(`${endpoint}${url.pathname}${url.search}`, { method: request.method });
    const headers = new Headers(upstream.headers);
    headers.delete('content-encoding');
    headers.delete('content-length');
    return new Response(upstream.body, { status: upstream.status, headers });
  } });
  try {
    process.env.PT_S3_ENDPOINT = `http://127.0.0.1:${source.port}`;
    for (const pointerFault of ['pointer-denied', 'pointer-corrupt'] as const) {
      fault = pointerFault;
      for (const path of ['', `/${target}`, `/${target}/versions`]) {
        forgetWorkerList(org);
        const response = await fetch(baseUrl + path);
        expect(response.status).toBe(500);
      }
    }
    fault = 'index-denied';
    expect((await fetch(`${baseUrl}/${target}/versions`)).status).toBe(500);
    expect(injected).toBe(7);
    fault = null;
    // Real absence remains absence; a failed read must not poison recovery.
    expect((await fetch(`${baseUrl}/ghost`)).status).toBe(404);
    const list = await fetch(baseUrl);
    expect(list.status).toBe(200);
    expect(workersBody.parse(await list.json()).workers).toEqual(names.map(name => ({ name, script_name: 'page-script', version: active, cells: 0 })));
    const versions = await fetch(`${baseUrl}/${target}/versions`);
    expect(versions.status).toBe(200);
    expect(versionsBody.parse(await versions.json())).toEqual({ name: target, active, versions: expectedVersions });
    expect(JSON.parse(await makeClient(cfg).file(root(otherOrg, 'foreign-worker') + 'deploy/current.json').text()))
      .toEqual({ script_name: 'foreign', version: ids[0] });
  } finally {
    process.env.PT_S3_ENDPOINT = originalEndpoint;
    source.stop(true);
    forgetWorkerList(org);
  }
}, 60_000);
