import { test, expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import { z } from 'zod';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';

// THE DEPLOY API WRITES CELLD'S LAYOUT, and only inside the caller's org.
// Against a real S3 (MinIO): PT_INT_S3_* names it — the CI job provides one,
// locally the celld bindings' MinIO does. Without it the suite SKIPs by name.
const S3 = process.env.PT_INT_S3_ENDPOINT ?? '';
if (S3) {
  process.env.PT_S3_ENDPOINT = S3;
  process.env.PT_S3_BUCKET = process.env.PT_INT_S3_BUCKET ?? 'pt-int';
  process.env.PT_S3_ACCESS_KEY = process.env.PT_INT_S3_ACCESS_KEY ?? '';
  process.env.PT_S3_SECRET_KEY = process.env.PT_INT_S3_SECRET_KEY ?? '';
  process.env.PT_S3_REGION = process.env.PT_INT_S3_REGION ?? 'us-east-1';
}
const { workersRoute, forgetWorkerList, __setWorkerUploadsClient, __setWorkerStoreForTests } = await import('./api/workers');
import type { UploadsClient, WorkerUpload } from './workerUploads';
const { s3Cfg, makeClient } = await import('./s3');
const s3Test = S3 ? dbTest : ((name: string, _fn: any) => test.skip(`SKIP: PT_INT_S3_ENDPOINT not set — ${name}`, () => {}));

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', otherOrg = '', templateId = '', cellId = '';
const appFor = (org: () => string) => {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => { c.set('auth', { orgId: org(), apiKeyId: null, role: 'org' }); await next(); });
  app.route('/', workersRoute);
  return app;
};
const app = appFor(() => orgId), other = appFor(() => otherOrg);
const bundle = new TextEncoder().encode('export default { fetch() { return new Response("hi") } }\n');
const manifest = { script_name: 'ptagent', main_module: 'index.js', do_classes: ['AgentCell'], sqlite_classes: ['AgentCell'],
  raw_metadata: { bindings: [{ name: 'AGENT', type: 'durable_object_namespace', class_name: 'AgentCell' }], compatibility_date: '2025-01-01', main_module: 'index.js', migrations: [{ tag: 'v1', new_sqlite_classes: ['AgentCell'] }] } };
const upload = async (a: Hono, name: string, m: any = manifest, bytes: Uint8Array = bundle) => {
  const fd = new FormData();
  fd.append('bundle', new Blob([bytes], { type: 'application/javascript' }), 'index.js');
  fd.append('manifest', JSON.stringify(m));
  return a.request(`/${name}/versions`, { method: 'POST', body: fd });
};
const key = (name: string, rest: string) => `orgs/${orgId}/workers/${name}/${rest}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg); otherOrg = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  cellId = await makeSandbox(pg, { orgId, templateId }, { runtime: 'cell', state: 'running' });
  await pg`UPDATE sandboxes SET worker = 'pi-agent' WHERE id = ${cellId}`;
});
afterAll(async () => {
  if (!pg) return;
  if (S3) { const c = makeClient(s3Cfg()!); for (const org of [orgId, otherOrg]) { const l = await c.list({ prefix: `orgs/${org}/` }); for (const o of (l.contents ?? []) as { key: string }[]) await c.delete(o.key).catch(() => {}); } }
  await pg`DELETE FROM sandboxes WHERE org_id IN (${orgId}, ${otherOrg})`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await cleanupOrg(pg, orgId); await cleanupOrg(pg, otherOrg);
  await pg.end();
});

let version = '';
s3Test('a version upload writes the bundle and celld\'s manifest under deploy/<script>/<version>/ in the org\'s worker folder', async () => {
  const res = await upload(app, 'pi-agent');
  expect(res.status).toBe(201);
  const body = await res.json() as any;
  version = body.version;
  expect(version).toMatch(/^[0-9a-f]{16}$/);
  const digest = new Bun.CryptoHasher('sha256').update(bundle).digest('hex').slice(0, 16);
  expect(version).toBe(digest);                                   // content-addressed, celld's rule
  const c = makeClient(s3Cfg()!);
  expect(await c.file(key('pi-agent', `deploy/ptagent/${version}/index.js`)).text()).toBe(new TextDecoder().decode(bundle));
  const m = JSON.parse(await c.file(key('pi-agent', `deploy/ptagent/${version}/manifest.json`)).text());
  expect(m).toMatchObject({ schema_version: 1, version, script_name: 'ptagent', main_module: 'index.js', do_classes: ['AgentCell'], sqlite_classes: ['AgentCell'] });
  expect(m.modules).toEqual([{ name: 'index.js', bytes: bundle.byteLength, sha256: digest }]);
  expect(m.raw_metadata.bindings[0].class_name).toBe('AgentCell');
});

s3Test('a manifest\'s limits (cpu_ms, subrequests) are stored as celld deploy writes them; a bad one is refused, not run at the default', async () => {
  const withLimits = (limits: unknown) => ({ ...manifest, raw_metadata: { ...manifest.raw_metadata, limits } });
  const code = new TextEncoder().encode('export default { fetch() { return new Response("cpu") } }\n');
  const ok = await upload(app, 'cpu-limits', withLimits({ cpu_ms: 120000, subrequests: 50 }), code);
  expect(ok.status).toBe(201);
  const v = (await ok.json() as any).version;
  const m = JSON.parse(await makeClient(s3Cfg()!).file(key('cpu-limits', `deploy/ptagent/${v}/manifest.json`)).text());
  expect(m.raw_metadata.limits).toEqual({ cpu_ms: 120000, subrequests: 50 });
  for (const bad of [{ cpu_ms: 0 }, { cpu_ms: 300001 }, { cpu_ms: 1.5 }, { subrequests: 0 }, { subrequests: 10_000_001 }, { memory_mb: 128 }, 5]) {
    const r = await upload(app, 'cpu-limits', withLimits(bad), new TextEncoder().encode(`export default {} // ${JSON.stringify(bad)}\n`));
    expect(r.status).toBe(400);
    expect((await r.json() as any).error).toContain('limits takes cpu_ms');
  }
});

s3Test('the same bundle is the same version; a different bundle is a different one', async () => {
  expect((await (await upload(app, 'pi-agent')).json() as any).version).toBe(version);
  const v2 = (await (await upload(app, 'pi-agent', manifest, new TextEncoder().encode('export default {}\n'))).json() as any).version;
  expect(v2).not.toBe(version);
});

s3Test('activate writes both pointers in celld\'s shape and names the cells that will adopt it', async () => {
  const res = await app.request('/pi-agent/activate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version }) });
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  // celld 0.6 polls the pointer and adopts the version in place.
  expect(body.restart_required).toBe(false);
  expect(body.cells.map((s: any) => s.id)).toEqual([cellId]);
  const c = makeClient(s3Cfg()!);
  const want = { script_name: 'ptagent', version, prefix: `deploy/ptagent/${version}`, rollout: { percent: 100 } };
  expect(JSON.parse(await c.file(key('pi-agent', 'deploy/current.json')).text())).toEqual(want);
  expect(JSON.parse(await c.file(key('pi-agent', 'deploy/ptagent/current.json')).text())).toEqual(want);
});

s3Test('GET lists the worker with its active version and cell count; GET /:name shows the cells', async () => {
  const list = await (await app.request('/')).json() as any;
  expect(list.workers).toEqual([{ name: 'pi-agent', script_name: 'ptagent', version, cells: 1 }]);
  const one = await (await app.request('/pi-agent')).json() as any;
  expect(one.version).toBe(version);
  expect(one.cells[0].id).toBe(cellId);
});

s3Test('the same bundle with a DIFFERENT manifest is refused — a version is its bundle, and a cell pinned to it must not boot a manifest it never saw', async () => {
  const bytes = new TextEncoder().encode('export default { fetch() { return new Response("pinned") } }\n');
  const v1 = (await (await upload(app, 'pi-agent', manifest, bytes)).json() as any).version;
  const again = await upload(app, 'pi-agent', manifest, bytes);
  expect(again.status, 'the same bundle + the same manifest is an idempotent re-deploy').toBe(201);
  const changed = { ...manifest, raw_metadata: { ...manifest.raw_metadata, bindings: [...(manifest.raw_metadata.bindings ?? []), { name: 'EXTRA', text: '1', type: 'plain_text' }] } };
  const res = await upload(app, 'pi-agent', changed, bytes);
  expect(res.status).toBe(409);
  expect(((await res.json()) as any).code).toBe('version_manifest_conflict');
  const c = makeClient(s3Cfg()!);
  const stored = JSON.parse(await c.file(key('pi-agent', `deploy/${manifest.script_name}/${v1}/manifest.json`)).text());
  expect((stored.raw_metadata.bindings ?? []).some((b: any) => b.name === 'EXTRA')).toBe(false);   // the stored manifest is untouched
});

s3Test('the list answers from a per-org cache, and a write through the API drops it — the page never shows a stale version after its own deploy', async () => {
  const before = (await (await app.request('/')).json() as any).workers[0].version;
  // A new version, activated, then the list read at once: within the 30 s TTL
  // only the invalidation on activate can make it tell the truth.
  const target = (await (await upload(app, 'pi-agent', manifest, new TextEncoder().encode('export default { fetch() { return new Response("v-cache") } }\n'))).json() as any).version;
  expect(target).not.toBe(before);
  await app.request('/pi-agent/activate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: target }) });
  expect((await (await app.request('/')).json() as any).workers[0].version).toBe(target);
  await app.request('/pi-agent/activate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: before }) });
  expect((await (await app.request('/')).json() as any).workers[0].version).toBe(before);
});

s3Test("the list's cell count is never stale — a cell created through /v1/sandboxes shows up at once, inside the 30 s list TTL", async () => {
  // The list is cached per org for 30 s and only this file's routes drop it.
  // A cell is created (and deleted) through the sandboxes API, which cannot
  // invalidate anything here — so the count must not live in the cache.
  const c0 = ((await (await app.request('/')).json()) as any).workers.find((w: any) => w.name === 'pi-agent').cells;   // warms the cache
  const extra = await makeSandbox(pg!, { orgId, templateId }, { runtime: 'cell', state: 'running' });
  await pg!`UPDATE sandboxes SET worker = 'pi-agent' WHERE id = ${extra}`;
  expect(((await (await app.request('/')).json()) as any).workers.find((w: any) => w.name === 'pi-agent').cells).toBe(c0 + 1);
  await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${extra}`;
  expect(((await (await app.request('/')).json()) as any).workers.find((w: any) => w.name === 'pi-agent').cells).toBe(c0);
});

s3Test('a worker that exists only through its cells (nothing deployed yet) is in the list — no version, its cell count', async () => {
  // POST /v1/sandboxes with worker=… before any `pt worker deploy`: the bucket
  // has no folder, GET /:name answers (it counts cells), and the list must too.
  const lone = await makeSandbox(pg!, { orgId, templateId }, { runtime: 'cell', state: 'running' });
  await pg!`UPDATE sandboxes SET worker = 'cells-only' WHERE id = ${lone}`;
  // celld leaves fleet/ and nodes/ under the worker's folder from the cell's
  // first boot. Written BEFORE the list is read (and the cache dropped, so the
  // bucket is really scanned): once the cell is gone that residue must not keep
  // a deploy-less ghost in the list — it did on dev: version null, cells 0, forever.
  await makeClient(s3Cfg()!).write(key('cells-only', 'fleet/node-1.json'), '{"residue":true}');
  forgetWorkerList(orgId);
  const row = ((await (await app.request('/')).json()) as any).workers.find((w: any) => w.name === 'cells-only');
  expect(row).toMatchObject({ name: 'cells-only', version: null, script_name: null, cells: 1 });
  await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${lone}`;
  expect(((await (await app.request('/')).json()) as any).workers.some((w: any) => w.name === 'cells-only')).toBe(false);
  expect((await app.request('/cells-only')).status).toBe(404);   // by name too: no deploy, no cells
});

s3Test('HTTP Worker association counts, member identities and delete guards retain non-cell rows across states but exclude deleted and foreign rows', async () => {
  const name = 'association-contract';
  const ids: string[] = [];
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
  const base = `http://127.0.0.1:${server.port}`;
  const member = z.object({ id: z.string(), state: z.string() }).strict();
  const detail = z.object({
    name: z.literal(name), script_name: z.null(), version: z.null(), prefix: z.null(),
    cells: z.array(member),
  }).strict();
  const list = z.object({ workers: z.array(z.object({
    name: z.string(), script_name: z.string().nullable(), version: z.string().nullable(), cells: z.number(),
  }).strict()) }).strict();
  try {
    for (const [owner, runtime, state] of [
      [orgId, 'microvm', 'stopped'], [orgId, 'cell', 'failed'],
      [orgId, 'microvm', 'archived'], [otherOrg, 'microvm', 'running'],
    ] as const) {
      const id = await makeSandbox(pg!, { orgId: owner, templateId }, { runtime, state });
      ids.push(id);
      await pg!`UPDATE sandboxes SET worker = ${name} WHERE id = ${id}`;
    }
    await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${ids[2]!}`;
    const response = await fetch(`${base}/${name}`);
    expect(response.status).toBe(200);
    const body = detail.parse(await response.json());
    expect(body.cells.sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: ids[0]!, state: 'stopped' }, { id: ids[1]!, state: 'failed' },
    ].sort((a, b) => a.id.localeCompare(b.id)));
    const inventory = await fetch(base);
    expect(inventory.status).toBe(200);
    expect(list.parse(await inventory.json()).workers.find(row => row.name === name))
      .toEqual({ name, script_name: null, version: null, cells: 2 });
    const blocked = await fetch(`${base}/${name}`, { method: 'DELETE' });
    expect(blocked.status).toBe(409);
    const guard = z.object({ code: z.literal('worker_has_cells'), error: z.string(), cells: z.array(member) })
      .strict().parse(await blocked.json());
    expect(guard.cells.sort((a, b) => a.id.localeCompare(b.id))).toEqual(body.cells);
    // Leave only the non-cell association: narrowing either query to runtime
    // cell would now lose the Worker and wrongly authorize its deletion.
    await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${ids[1]!}`;
    const remaining = await fetch(`${base}/${name}`);
    expect(remaining.status).toBe(200);
    expect(detail.parse(await remaining.json()).cells).toEqual([{ id: ids[0]!, state: 'stopped' }]);
    expect(list.parse(await (await fetch(base)).json()).workers.find(row => row.name === name)?.cells).toBe(1);
    expect((await fetch(`${base}/${name}`, { method: 'DELETE' })).status).toBe(409);
  } finally {
    server.stop(true);
    for (const id of ids) await pg!`DELETE FROM sandboxes WHERE id = ${id}`;
    expect((await pg!`SELECT id FROM sandboxes WHERE worker = ${name} AND org_id IN (${orgId}, ${otherOrg})`).length).toBe(0);
  }
});

s3Test('a main_module named manifest.json (or "." / "..") is refused — the manifest is written under that key one line after the bundle', async () => {
  // Accepted, the version's "module" would be its own manifest: celld boots
  // JSON as code and the failure looks like anything but the upload.
  for (const bad of ['manifest.json', '.', '..']) {
    const r = await upload(app, 'pi-agent', { ...manifest, main_module: bad }, new TextEncoder().encode(`export default { fetch() { return new Response("${bad}") } }\n`));
    expect(r.status, bad).toBe(400);
    expect(((await r.json()) as any).error, bad).toContain('main_module');
  }
});

s3Test('GET /:name/versions lists every upload newest first with the active one marked — the page activates from this, not from typed hex', async () => {
  const r = await app.request('/pi-agent/versions');
  expect(r.status).toBe(200);
  const body = (await r.json()) as any;
  expect(body.name).toBe('pi-agent');
  expect(body.versions.length).toBeGreaterThanOrEqual(2);           // the first upload and at least one more from the tests above
  // Plain checks: bun's toMatchObject with asymmetric matchers rewrites the received object's fields (seen 2026-09-05).
  for (const v of body.versions) {
    expect(v.version).toMatch(/^[0-9a-f]{16}$/);
    expect(typeof v.script_name).toBe('string');
    expect(typeof v.bytes).toBe('number');
    expect(typeof v.uploaded_at).toBe('string');
  }
  const stamps = body.versions.map((v: any) => v.uploaded_at);
  expect([...stamps].sort().reverse()).toEqual(stamps);              // newest first
  expect(body.versions.filter((v: any) => v.active).length).toBe(1);
  expect(body.versions.find((v: any) => v.active).version).toBe(body.active);
  expect((await other.request('/pi-agent/versions')).status).toBe(404);   // another org: not found, not empty
});

s3Test("a version celld deployed straight to the bucket, with no versions/ index, is listed and active — giga workers.read_contract, dev 2026-10-23", async () => {
  // `celld deploy --bucket` is upstream's own deploy, and a version deployed
  // that way before /v1/worker-storage indexed it (c62-counter on dev,
  // 2026-10-19) has only celld's manifest: the active version was missing from
  // its own Worker's versions list.
  const c = makeClient(s3Cfg()!), v = 'abcdef0123456789';
  await c.write(key('direct', `deploy/counter/${v}/manifest.json`), JSON.stringify({ schema_version: 1, script_name: 'counter' }));
  await c.write(key('direct', `deploy/counter/${v}/index.js`), 'export default {}');
  await c.write(key('direct', 'deploy/current.json'), JSON.stringify({ script_name: 'counter', version: v, prefix: `deploy/counter/${v}` }));
  const body = await (await app.request('/direct/versions')).json() as any;
  expect(body.active).toBe(v);
  expect(body.versions).toEqual([expect.objectContaining({ version: v, script_name: 'counter', active: true })]);
  expect(body.versions[0].uploaded_at).toBeTruthy();
});

s3Test('a worker with cells but no upload answers an EMPTY versions list (200), not 404 — the drawer shows "nothing uploaded yet"', async () => {
  const lone = await makeSandbox(pg!, { orgId, templateId }, { runtime: 'cell', state: 'running' });
  await pg!`UPDATE sandboxes SET worker = 'cells-only-v' WHERE id = ${lone}`;
  const r = await app.request('/cells-only-v/versions');
  expect(r.status, await r.clone().text()).toBe(200);
  expect(await r.json()).toEqual({ name: 'cells-only-v', active: null, versions: [] });
  await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${lone}`;
  expect((await app.request('/cells-only-v/versions')).status).toBe(404);   // nothing deployed, no cells left: no such worker
});

s3Test('another org sees nothing of it — not in its list, not by name, and cannot activate it', async () => {
  expect(((await (await other.request('/')).json()) as any).workers).toEqual([]);
  expect((await other.request('/pi-agent')).status).toBe(404);
  expect((await other.request('/pi-agent/activate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version }) })).status).toBe(404);
});

s3Test('activate follows the script recorded at upload — two scripts in one worker keep their own pointers', async () => {
  const shop = { ...manifest, script_name: 'shop-api' };
  const vShop = (await (await upload(app, 'pi-agent', shop, new TextEncoder().encode('export default { fetch() { return new Response("shop") } }\n'))).json() as any).version;
  const res = await app.request('/pi-agent/activate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: vShop }) });
  expect(res.status).toBe(200);
  expect(((await res.json()) as any).script_name).toBe('shop-api');
  const c = makeClient(s3Cfg()!);
  expect(JSON.parse(await c.file(key('pi-agent', 'deploy/current.json')).text())).toMatchObject({ script_name: 'shop-api', version: vShop, prefix: `deploy/shop-api/${vShop}` });
  expect(await c.file(key('pi-agent', 'deploy/shop-api/current.json')).exists()).toBe(true);
  // back to the first script, so the list/GET claims above are not order-dependent
  await app.request('/pi-agent/activate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version }) });
});

s3Test('refusals by name: a bad worker name, a manifest that is not celld\'s, a version that does not exist', async () => {
  // A traversal survives only when encoded: the URL layer folds a literal `..` away before any handler sees it.
  expect((await upload(app, '%2e%2e%2fpi')).status).toBe(400);
  expect((await upload(app, 'Pi')).status).toBe(400);
  const bad = await upload(app, 'pi-agent', { script_name: 'ptagent' });
  expect(bad.status).toBe(400);
  expect(JSON.stringify(await bad.json())).toMatch(/main_module/);
  const missing = await app.request('/pi-agent/activate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: '0000000000000000' }) });
  expect(missing.status).toBe(404);
});

// ROLLBACK OF A WORKER WITH A QUEUE CONSUMER. `celld deploy` attaches each
// queue it consumes to the exact deployment (deploy/queues/<q>/consumer.json),
// and celld refuses to load a deployment whose queue is attached elsewhere. An
// activate that only moved the pointers made every node of such a Worker exit
// at startup — live.sh on dev, 2026-10-20: deploy v1, deploy v2, activate v1.
s3Test('activate moves queue consumers with the version, as celld deploy does — a rollback used to brick every node', async () => {
  const c = makeClient(s3Cfg()!);
  const w = 'queued', s = 'app';
  const at = (rest: string) => key(w, rest);
  const read = async (rest: string) => JSON.parse(await c.file(at(rest)).text());
  // What `celld deploy` leaves behind for one version: its manifest, our index,
  // its attachments and both pointers.
  const celldDeploy = async (v: string, queues: string[], script = s) => {
    await c.write(at(`deploy/${script}/${v}/manifest.json`), JSON.stringify({ schema_version: 2, version: v, script_name: script, queue_consumers: queues.map((queue) => ({ queue })) }));
    await c.write(at(`versions/${v}.json`), JSON.stringify({ script_name: script, via: 'celld deploy' }));
    for (const queue of queues) await c.write(at(`deploy/queues/${queue}/consumer.json`), JSON.stringify({ schema_version: 1, queue, consumer: { script_name: script, version: v, prefix: `deploy/${script}/${v}` } }));
    const p = JSON.stringify({ script_name: script, version: v, prefix: `deploy/${script}/${v}`, rollout: { percent: 100 } });
    await c.write(at(`deploy/${script}/current.json`), p);
    await c.write(at('deploy/current.json'), p);
  };
  const activate = (v: string) => app.request(`/${w}/activate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: v }) });
  const owner = async (queue: string) => (await read(`deploy/queues/${queue}/consumer.json`)).consumer;
  const v1 = '1111111111111111', v2 = '2222222222222222', v3 = '3333333333333333';
  await celldDeploy(v1, ['jobs', 'jobs-dlq']);
  await celldDeploy(v2, ['jobs', 'jobs-dlq']);

  expect((await activate(v1)).status).toBe(200);
  for (const q of ['jobs', 'jobs-dlq']) expect(await owner(q), `${q} still attached to v2: every node refuses to load v1`).toEqual({ script_name: s, version: v1, prefix: `deploy/${s}/${v1}` });
  expect((await read('deploy/current.json')).version).toBe(v1);

  // A version that stops consuming a queue detaches it, as celld deploy does.
  await celldDeploy(v3, ['jobs']);
  expect((await activate(v1)).status).toBe(200);   // back on v1, which consumes both
  expect((await activate(v3)).status).toBe(200);
  expect(await owner('jobs')).toEqual({ script_name: s, version: v3, prefix: `deploy/${s}/${v3}` });
  expect(await read('deploy/queues/jobs-dlq/consumer.json')).toEqual({ schema_version: 1, queue: 'jobs-dlq' });

  // A queue another script consumes is refused, and nothing moves.
  await c.write(at('deploy/queues/jobs/consumer.json'), JSON.stringify({ schema_version: 1, queue: 'jobs', consumer: { script_name: 'other', version: v2, prefix: `deploy/other/${v2}` } }));
  const refused = await activate(v1);
  expect(refused.status).toBe(409);
  expect(((await refused.json()) as any).code).toBe('queue_consumer_conflict');
  expect((await read('deploy/current.json')).version).toBe(v3);
});

// DELETE /:name — `wrangler delete`. A Worker's folder is everything its cells
// ever wrote (Durable Objects, KV, D1, queues, R2, node logs), not only its
// versions; without this it stayed in the bucket for good.
const keysUnder = async (prefix: string) => {
  const c = makeClient(s3Cfg()!);
  return (((await c.list({ prefix })).contents ?? []) as { key: string }[]).map((o) => o.key);
};

s3Test('delete removes the whole folder — versions, pointers and what the cells wrote — and the Worker leaves the list', async () => {
  const c = makeClient(s3Cfg()!);
  expect((await upload(app, 'gone')).status).toBe(201);
  const v = (await (await upload(app, 'gone')).json() as any).version;
  expect((await app.request('/gone/activate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: v }) })).status).toBe(200);
  await c.write(key('gone', 'r2/b/object'), 'r2 bytes');                 // a cell's R2 write
  await c.write(key('gone', 'nodes/sbx-x-0.json'), '{}');                // its lease
  await c.write(key('gone-too', 'deploy/current.json'), '{}');           // a NEIGHBOUR whose name extends this one
  const res = await app.request('/gone', { method: 'DELETE' });
  expect(res.status, await res.clone().text()).toBe(200);
  expect((await res.json() as any).deleted_objects).toBeGreaterThanOrEqual(6);
  expect(await keysUnder(key('gone', ''))).toEqual([]);
  expect(await keysUnder(key('gone-too', ''))).toEqual([key('gone-too', 'deploy/current.json')]);
  forgetWorkerList(orgId);
  const list = await (await app.request('/')).json() as any;
  expect(list.workers.map((w: any) => w.name)).not.toContain('gone');
  expect((await app.request('/gone')).status).toBe(404);
});

s3Test('delete is refused while any cell serves the Worker, running or stopped — it would boot into an empty folder', async () => {
  expect((await upload(app, 'kept')).status).toBe(201);
  const stopped = await makeSandbox(pg!, { orgId, templateId }, { runtime: 'cell', state: 'stopped' });
  await pg!`UPDATE sandboxes SET worker = 'kept' WHERE id = ${stopped}`;
  const res = await app.request('/kept', { method: 'DELETE' });
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ code: 'worker_has_cells' });
  expect((await keysUnder(key('kept', ''))).length).toBeGreaterThan(0);
});

s3Test('delete of a Worker that does not exist is a 404, and another org cannot delete this one', async () => {
  expect((await app.request('/never-was', { method: 'DELETE' })).status).toBe(404);
  expect((await upload(app, 'mine')).status).toBe(201);
  expect((await other.request('/mine', { method: 'DELETE' })).status).toBe(404);
  expect((await keysUnder(key('mine', ''))).length).toBeGreaterThan(0);
  expect((await app.request('/Bad..Name', { method: 'DELETE' })).status).toBe(400);
});

// Unfinished multipart uploads are not objects: the object loop above never
// saw them, so a deleted Worker's parts stayed in the bucket for good (2026-11-16
// abuse audit). MinIO lists uploads for an exact key only, so the store's
// prefix listing is stood in for here; the real client is workerUploads.int.test.ts.
function uploadStore(uploads: WorkerUpload[], opts: { failList?: boolean } = {}): UploadsClient & { live: WorkerUpload[]; asked: string[] } {
  const live = [...uploads];
  const asked: string[] = [];
  return {
    live, asked,
    async list(prefix) {
      asked.push(prefix);
      if (opts.failList) throw new Error('ListMultipartUploads HTTP 503');
      return { uploads: live.filter((u) => u.key.startsWith(prefix)) };
    },
    async partBytes() { return 1; },
    async abort(key, uploadId) { const i = live.findIndex((u) => u.key === key && u.uploadId === uploadId); if (i >= 0) live.splice(i, 1); },
  };
}

s3Test('delete aborts every unfinished upload in the folder, whatever its age, and none of a neighbour\'s', async () => {
  const store = uploadStore([
    { key: key('parts', 'r2/big.bin'), uploadId: 'a', initiated: Date.now() },
    { key: key('parts', 'r2/big.bin'), uploadId: 'b', initiated: Date.now() - 30 * 86_400_000 },
    { key: key('parts-too', 'r2/x'), uploadId: 'neighbour', initiated: 0 },
  ]);
  __setWorkerUploadsClient(store);
  try {
    expect((await upload(app, 'parts')).status).toBe(201);
    const res = await app.request('/parts', { method: 'DELETE' });
    const body = await res.json() as any;
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.aborted_uploads).toBe(2);
    expect(store.live.map((u) => u.uploadId)).toEqual(['neighbour']);
    expect(store.asked).toEqual([key('parts', '')]);
  } finally { __setWorkerUploadsClient(null); }
});

s3Test('a Worker whose folder holds nothing but unfinished uploads is deleted, not a 404', async () => {
  const store = uploadStore([{ key: key('only-parts', 'r2/x'), uploadId: 'u', initiated: Date.now() }]);
  __setWorkerUploadsClient(store);
  try {
    const res = await app.request('/only-parts', { method: 'DELETE' });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toMatchObject({ deleted_objects: 0, aborted_uploads: 1 });
    expect(store.live).toEqual([]);
    // And with nothing at all, still a 404.
    expect((await app.request('/only-parts', { method: 'DELETE' })).status).toBe(404);
  } finally { __setWorkerUploadsClient(null); }
});

s3Test('an upload listing that fails does not fail the delete: the objects go, and the meter aborts the rest within seven days', async () => {
  __setWorkerUploadsClient(uploadStore([], { failList: true }));
  try {
    expect((await upload(app, 'flaky')).status).toBe(201);
    const res = await app.request('/flaky', { method: 'DELETE' });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toMatchObject({ aborted_uploads: 0 });
    expect(await keysUnder(key('flaky', ''))).toEqual([]);
  } finally { __setWorkerUploadsClient(null); }
});

// The endpoint a credential names. Through Cloudflare a request body is capped
// near 100 MB (a container image) and a gzip-encoded object is decoded on the
// way out (#1802), so an environment can name a hostname that reaches this API
// without it.
s3Test('storage-credentials names the API origin by default, and PT_WORKER_STORAGE_URL when it is set', async () => {
  const saved = { pub: process.env.PT_PUBLIC_API_URL, direct: process.env.PT_WORKER_STORAGE_URL, prod: process.env.PT_PRODUCTION };
  try {
    delete process.env.PT_PUBLIC_API_URL; delete process.env.PT_WORKER_STORAGE_URL; delete process.env.PT_PRODUCTION;
    const endpoint = async () => (await (await app.request('http://api.test/creds/storage-credentials', { method: 'POST' })).json() as any).endpoint;
    expect(await endpoint()).toBe('http://api.test/v1/worker-storage');
    process.env.PT_PUBLIC_API_URL = 'https://api-dev.platinum.dev';
    expect(await endpoint()).toBe('https://api-dev.platinum.dev/v1/worker-storage');
    process.env.PT_WORKER_STORAGE_URL = 'https://worker-storage-dev.platinum.dev/';
    expect(await endpoint()).toBe('https://worker-storage-dev.platinum.dev/v1/worker-storage');
  } finally {
    for (const [k, v] of [['PT_PUBLIC_API_URL', saved.pub], ['PT_WORKER_STORAGE_URL', saved.direct], ['PT_PRODUCTION', saved.prod]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

// ACTIVATE READS THE OUTGOING MANIFEST FROM A POINTER THE TENANT CAN WRITE.
// deploy/<script>/current.json is writable through /v1/worker-storage, and its
// `prefix` was joined into a key unchecked: `../../<another org>/…` named a
// manifest outside the caller's folder (an S3 client that resolves dot segments
// reads it). Only the shape this API's pointer() and `celld deploy` write is
// read now: deploy/<the same script>/<16 hex>. No S3: a bucket in memory that
// records every key read.
function memBucket(objects: Record<string, string>) {
  const reads: string[] = [];
  const writes: Record<string, string> = {};
  return {
    reads, writes,
    client: {
      file(k: string) {
        return { text: async () => {
          reads.push(k);
          if (k in writes) return writes[k]!;
          if (k in objects) return objects[k]!;
          throw Object.assign(new Error('NoSuchKey'), { code: 'NoSuchKey' });
        } };
      },
      async write(k: string, body: string | Uint8Array) { writes[k] = typeof body === 'string' ? body : new TextDecoder().decode(body); },
      async list() { return { contents: [] }; },
    },
  };
}

dbTest('activate reads the outgoing manifest only at a pointer prefix of the shape it writes; a tenant-written one that leaves the folder is not read', async () => {
  const v1 = '1a1a1a1a1a1a1a1a', v2 = '2b2b2b2b2b2b2b2b';
  const at = (rest: string) => `orgs/${orgId}/workers/w7/${rest}`;
  const consumerOf = (q: string) => at(`deploy/queues/${q}/consumer.json`);
  const objects = (pointerPrefix: string) => ({
    [at(`versions/${v2}.json`)]: JSON.stringify({ script_name: 'shop' }),
    [at(`deploy/shop/${v2}/manifest.json`)]: JSON.stringify({ script_name: 'shop', version: v2 }),
    [at(`deploy/shop/${v1}/manifest.json`)]: JSON.stringify({ script_name: 'shop', version: v1, queue_consumers: [{ queue: 'jobs' }] }),
    [consumerOf('jobs')]: JSON.stringify({ schema_version: 1, queue: 'jobs', consumer: { script_name: 'shop', version: v1, prefix: `deploy/shop/${v1}` } }),
    [at('deploy/shop/current.json')]: JSON.stringify({ script_name: 'shop', version: v1, prefix: pointerPrefix }),
  });
  try {
    // The shape it writes: the outgoing manifest is read, and the queue only it consumed is detached.
    const good = memBucket(objects(`deploy/shop/${v1}`));
    __setWorkerStoreForTests(good.client);
    const ok = await app.request('/w7/activate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: v2 }) });
    expect(ok.status, await ok.clone().text()).toBe(200);
    expect(good.reads).toContain(at(`deploy/shop/${v1}/manifest.json`));
    expect(JSON.parse(good.writes[consumerOf('jobs')]!)).toEqual({ schema_version: 1, queue: 'jobs' });

    // Every other shape: nothing outside deploy/shop/<16 hex> is read, and activation still succeeds.
    for (const bad of [`../../${otherOrg}/workers/w7/deploy/shop/${v1}`, `deploy/shop/${v1}/../../../../${otherOrg}/workers/w7/deploy/shop/${v1}`,
      `deploy/other/${v1}`, `deploy/shop/${v1}x`, '/etc', 'deploy/shop/' + v1.toUpperCase()]) {
      const b = memBucket(objects(bad));
      __setWorkerStoreForTests(b.client);
      const r = await app.request('/w7/activate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: v2 }) });
      expect(r.status, `${bad}: ${await r.clone().text()}`).toBe(200);
      expect(b.reads.filter((k) => k.endsWith('/manifest.json') && k !== at(`deploy/shop/${v2}/manifest.json`)), bad).toEqual([]);
      expect(b.reads.some((k) => k.includes('..')), bad).toBe(false);
    }
  } finally {
    __setWorkerStoreForTests(null);
  }
});
