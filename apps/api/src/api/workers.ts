// WORKERS: DEPLOY WITHOUT STORAGE CREDENTIALS.
//
// A cell serves the Worker whose folder it was created for (`worker` on the
// sandbox → the host roots CELLD_BUCKET at orgs/<org>/workers/<name>). Until
// this router the only way to put a bundle there was `celld deploy` with the
// platform's own S3 credentials — which a customer can never hold. Measured on
// dev 2026-09-04: that is exactly how the first bundle got there.
//
// The layout is celld's, byte for byte, so a node reads it with no shim:
//   deploy/<script>/<version>/index.js       the bundle
//   deploy/<script>/<version>/manifest.json  celld's manifest (schema_version 1)
//   deploy/<script>/current.json             pointer, and
//   deploy/current.json                      the pointer a node boots from
// plus one index of ours, versions/<version>.json, so activate can find the
// script a version belongs to without listing.
//
// Keys are built from the authenticated org and a validated name — never from
// the request path verbatim — and live at the bucket ROOT (the host's cell
// gateway roots cells there, not under PT_S3_PREFIX).
import { configuredPublicApiUrl, HOSTED_API_URL } from '../publicUrl';
import { Hono } from 'hono';
import { z } from 'zod';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import type { AuthCtx } from '../auth';
import { s3Cfg, makeClient } from '../s3';
import { audit } from '../audit';
import { workerUploadsClient, sweepUploads, type UploadsClient } from '../workerUploads';
import { JsonBodyTooLargeError, readBytesCapped } from '../jsonBodyCap';
import { mintWorkerStorageCredential, WORKER_STORAGE_PATH, WORKER_STORAGE_REGION, CREDENTIAL_TTL_DEFAULT_S, CREDENTIAL_TTL_MAX_S } from '../workerStorage';
import { recordWorkerDeletion } from '../config';

const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const VERSION = /^[0-9a-f]{16}$/;
const QUEUE = /^[A-Za-z0-9_.:$-]{1,255}$/; // celld_logic::valid_cell_scope
const MAX_BUNDLE_BYTES = 32 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;

const RESERVED_MODULE_NAMES = new Set(['manifest.json', '.', '..']);
// `limits` in the manifest is what `celld deploy` writes for the config's
// `limits.cpu_ms` and `limits.subrequests`. Platinum's celld (fork pt.10) stops
// a request at that much CPU (30 s when absent) and refuses its subrequests past
// that count (10 000 when absent); it ignores a value outside 1 ms-5 min or
// 1-10 000 000 rather than trust it, so one is refused here instead of silently
// running at the default.
const MAX_CPU_MS = 300_000;
const MAX_SUBREQUESTS = 10_000_000;
const Limits = z.object({
  cpu_ms: z.number().int().min(1).max(MAX_CPU_MS).optional(),
  subrequests: z.number().int().min(1).max(MAX_SUBREQUESTS).optional(),
}).strict();
const Manifest = z.object({
  script_name: z.string().regex(NAME, 'script_name is 1-63 of [a-z0-9-]'),
  // The bundle's file name INSIDE the version folder. Two names in that folder
  // are not the bundle: manifest.json is written right after the bundle under
  // the same key (a manifest.json module boots its own manifest as code), and
  // '.'/'..' are not files. Refused by name (found 2026-09-05).
  main_module: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/)
    .refine((v) => !RESERVED_MODULE_NAMES.has(v), { message: 'main_module cannot be manifest.json, "." or ".." — those are not the bundle' }),
  do_classes: z.array(z.string()).default([]),
  sqlite_classes: z.array(z.string()).default([]),
  raw_metadata: z.record(z.string(), z.unknown()).default({}).superRefine((md, ctx) => {
    if (md.limits !== undefined && !Limits.safeParse(md.limits).success) {
      ctx.addIssue({ code: 'custom', path: ['limits'], message: `limits takes cpu_ms (a whole number of milliseconds from 1 to ${MAX_CPU_MS}) and subrequests (a whole number from 1 to ${MAX_SUBREQUESTS}) only` });
    }
  }),
}).strip();

const root = (orgId: string, name: string) => `orgs/${orgId}/workers/${name}/`;
const pointer = (script: string, version: string) =>
  JSON.stringify({ script_name: script, version, prefix: `deploy/${script}/${version}`, rollout: { percent: 100 } }, null, 2) + '\n';
/** A pointer's `prefix` as pointer() and `celld deploy` write it: deploy/<script>/<version>. */
const POINTER_PREFIX = /^deploy\/([a-z0-9][a-z0-9-]{0,62})\/([0-9a-f]{16})$/;

/** Test seam: the multipart client Worker DELETE aborts uploads with. */
let uploadsOverride: UploadsClient | null = null;
export function __setWorkerUploadsClient(c: UploadsClient | null): void { uploadsOverride = c; }
function uploadsClient(): UploadsClient | null {
  if (uploadsOverride) return uploadsOverride;
  const cfg = s3Cfg();
  return cfg ? workerUploadsClient(cfg) : null;
}

/** Test seam: the object-store client the Workers reads and writes go through. */
let storeOverride: any = null;
export function __setWorkerStoreForTests(c: any): void { storeOverride = c; }
function store() {
  if (storeOverride) return storeOverride;
  const cfg = s3Cfg();
  return cfg ? makeClient(cfg) : null;
}
async function readJson(client: any, key: string): Promise<any | null> {
  // Only a missing key is absence. Other read/parse failures must not certify
  // an incomplete list, an inactive version or a missing immutable manifest.
  try { return JSON.parse(await client.file(key).text()); }
  catch (error: any) {
    if (error?.code === 'NoSuchKey') return null;
    throw error;
  }
}

// THE LIST IS CACHED PER ORG. Listing means an object-store LIST plus one
// pointer read per worker, against a bucket in another datacenter: measured
// 3-5 s on dev for a single worker, while GET /v1/sandboxes took 90 ms. A
// write through this API (a version upload, an activation) drops the org's
// entry, so the page never shows a stale version after its own deploy.
//
// The same write ends the sharing of every versions walk of the org that began
// before it (versionsInFlight, below): a read made after the write starts its
// own walk, so it sees the write. 2026-11-22, the bench light proof (#3667's
// run): workers.read_contract's GET …/versions began a walk, then
// deploy_version_and_activate activated version B and asked for versions,
// joined that walk and got active=A (GET /v1/workers/{name} already said B).
const LIST_TTL_MS = 30_000;
const listCache = new Map<string, { at: number; workers: Promise<any[]> }>();
export function forgetWorkerList(orgId: string): void {
  listCache.delete(orgId);
  for (const key of versionsInFlight.keys()) if (key.startsWith(`${orgId}/`)) versionsInFlight.delete(key);
}
export function listWorkers(client: any, orgId: string): Promise<any[]> {
  const hit = listCache.get(orgId);
  if (hit && Date.now() - hit.at < LIST_TTL_MS) return hit.workers;
  const workers = (async () => {
    // ONLY what the bucket says is cached. The cell count comes from the DB on
    // every request (one grouped query, below): a cell created or deleted through
    // /v1/sandboxes never passes through this file, so it can invalidate
    // nothing — with the count inside the cache the Workers page showed the old
    // number for up to 30 s after its own create (proved by the int test).
    // A folder is a worker only if something was DEPLOYED to it. A cell's celld
    // writes fleet/ and nodes/ under its worker's folder from the first boot, so
    // a cell created for a name nobody deployed leaves a folder behind when it
    // is deleted — and that ghost stayed in the list (version null, cells 0)
    // forever (dev, 2026-09-05: shop-e2e-cellsonly). Live cells re-add a
    // deploy-less name below, for as long as they live.
    const rows: { name: string; script_name: unknown; version: unknown }[] = [];
    let token: string | undefined;
    do {
      const page = await client.list({ prefix: `orgs/${orgId}/workers/`, delimiter: '/', maxKeys: 1000, continuationToken: token });
      const names = ((page.commonPrefixes ?? []) as { prefix: string }[])
        .map((p) => p.prefix.slice(`orgs/${orgId}/workers/`.length).replace(/\/$/, '')).filter((n) => NAME.test(n));
      // Bound pointer reads even when a native page contains 1,000 workers.
      for (let i = 0; i < names.length; i += 32) {
        const batch = await Promise.all(names.slice(i, i + 32).map(async (name) => {
          const cur = await readJson(client, root(orgId, name) + 'deploy/current.json');
          return cur ? { name, script_name: cur.script_name ?? null, version: cur.version ?? null } : null;
        }));
        for (const row of batch) if (row) rows.push(row);
      }
      token = page.isTruncated ? page.nextContinuationToken : undefined;
      if (page.isTruncated && !token) throw new Error('worker listing is truncated without a continuation token');
    } while (token);
    return rows;
  })();
  listCache.set(orgId, { at: Date.now(), workers });
  workers.catch(() => listCache.delete(orgId));   // a failed listing is not worth remembering
  return workers;
}
/** Live cells per worker for one org — one query, never cached. */
async function cellCounts(orgId: string): Promise<Map<string, number>> {
  const rows = await db.select({ worker: sandboxes.worker, n: sql<number>`count(*)::int` }).from(sandboxes)
    .where(and(eq(sandboxes.orgId, orgId), isNull(sandboxes.deletedAt), sql`${sandboxes.worker} is not null`))
    .groupBy(sandboxes.worker);
  return new Map(rows.map((r) => [r.worker as string, Number(r.n)]));
}
async function cellsOf(orgId: string, name: string) {
  const rows = await db.select({ id: sandboxes.id, state: sandboxes.state }).from(sandboxes)
    .where(and(eq(sandboxes.orgId, orgId), eq(sandboxes.worker, name), isNull(sandboxes.deletedAt)));
  return rows;
}

/**
 * BOUNDED. A listing reads one index object per version and walks every object
 * under deploy/, and both are files the tenant can write through
 * /v1/worker-storage: a million tiny versions/<hex>.json made one GET a million
 * object reads and a million-entry array on the shared control plane, as often
 * as anyone asked (2026-11-18 review). Past these the answer says truncated,
 * and concurrent asks for one Worker share one walk.
 */
let VERSIONS_LIST_MAX = 5000;
const DEPLOY_LIST_PAGES_MAX = 50;
/** Test seam: the version cap, so a test can cross it without writing 5,000 objects. */
export function __setVersionsListMaxForTests(n: number | null): void { VERSIONS_LIST_MAX = n ?? 5000; }
type WorkerVersionList = {
  active: string | null;
  versions: { version: string; script_name: string | null; bytes: number | null; uploaded_at: string | null; active: boolean }[];
  truncated?: true;
};
const versionsInFlight = new Map<string, Promise<WorkerVersionList | null>>();

/**
 * Every uploaded version of a Worker (up to VERSIONS_LIST_MAX), newest first,
 * the active one marked; null without object storage. The Workers API and the
 * admin Workers view both read it.
 */
export function workerVersions(orgId: string, name: string): Promise<WorkerVersionList | null> {
  const key = `${orgId}/${name}`;
  const hit = versionsInFlight.get(key);
  if (hit) return hit;
  // Only this walk's own entry: after a write (forgetWorkerList) a newer walk may hold the key.
  const walk: Promise<WorkerVersionList | null> = readWorkerVersions(orgId, name)
    .finally(() => { if (versionsInFlight.get(key) === walk) versionsInFlight.delete(key); });
  versionsInFlight.set(key, walk);
  return walk;
}

async function readWorkerVersions(orgId: string, name: string): Promise<WorkerVersionList | null> {
  const client = store();
  if (!client) return null;
  let truncated = false;
  const [cur, firstPage] = await Promise.all([
    readJson(client, root(orgId, name) + 'deploy/current.json'),
    client.list({ prefix: root(orgId, name) + 'versions/', maxKeys: 1000 }),
  ]);
  const versions: WorkerVersionList['versions'] = [];
  let page = firstPage;
  while (true) {
    let keys = ((page.contents ?? []) as { key: string }[]).map((o) => o.key).filter((k) => /\/versions\/[0-9a-f]{16}\.json$/.test(k));
    if (versions.length + keys.length > VERSIONS_LIST_MAX) {
      keys = keys.slice(0, VERSIONS_LIST_MAX - versions.length);
      truncated = true;
    }
    for (let i = 0; i < keys.length; i += 32) {
      versions.push(...await Promise.all(keys.slice(i, i + 32).map(async (k) => {
        const version = k.slice(-21, -5);
        const idx = await readJson(client, k);
        return { version, script_name: idx?.script_name ?? null, bytes: idx?.bytes ?? null, uploaded_at: idx?.uploaded_at ?? null, active: cur?.version === version };
      })));
    }
    const token = page.isTruncated ? page.nextContinuationToken : undefined;
    if (page.isTruncated && !token) throw new Error('worker version listing is truncated without a continuation token');
    if (!token) break;
    if (versions.length >= VERSIONS_LIST_MAX) { truncated = true; break; }
    page = await client.list({ prefix: root(orgId, name) + 'versions/', maxKeys: 1000, continuationToken: token });
  }
  // The active version is listed whatever the cap: the page activates from here.
  if (truncated && cur?.version && VERSION.test(String(cur.version)) && !versions.some((v) => v.version === cur.version)) {
    const idx = await readJson(client, root(orgId, name) + `versions/${cur.version}.json`);
    if (idx) versions.push({ version: cur.version, script_name: idx.script_name ?? null, bytes: idx.bytes ?? null, uploaded_at: idx.uploaded_at ?? null, active: true });
  }
  // A version celld deployed straight to the bucket (`celld deploy --bucket`,
  // upstream's own deploy, or one from before /v1/worker-storage indexed them)
  // has only celld's manifest, deploy/<script>/<version>/manifest.json. Without
  // it the ACTIVE version could be missing from the list (c62-counter on dev).
  const indexed = new Set(versions.map((v) => v.version));
  let token: string | undefined;
  let pages = 0;
  do {
    if (pages++ >= DEPLOY_LIST_PAGES_MAX) { truncated = true; break; }
    const p: any = await client.list({ prefix: root(orgId, name) + 'deploy/', maxKeys: 1000, continuationToken: token });
    for (const o of (p.contents ?? []) as { key: string; lastModified?: string | Date }[]) {
      const m = /\/deploy\/([a-z0-9-]+)\/([0-9a-f]{16})\/manifest\.json$/.exec(o.key);
      if (!m || indexed.has(m[2])) continue;
      if (versions.length >= VERSIONS_LIST_MAX && cur?.version !== m[2]) { truncated = true; continue; }
      indexed.add(m[2]);
      versions.push({ version: m[2], script_name: m[1], bytes: null, uploaded_at: o.lastModified ? new Date(o.lastModified).toISOString() : null, active: cur?.version === m[2] });
    }
    token = p.isTruncated ? p.nextContinuationToken : undefined;
  } while (token);
  versions.sort((a, b) => (b.uploaded_at ?? '').localeCompare(a.uploaded_at ?? '') || a.version.localeCompare(b.version));
  return { active: (cur?.version as string | undefined) ?? null, versions, ...(truncated ? { truncated: true as const } : {}) };
}

export const workersRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .get('/', async (c) => {
    const auth = c.get('auth');
    const client = store();
    if (!client) return c.json({ error: 'object storage is not configured', code: 'storage_unconfigured' }, 503);
    const [base, counts] = await Promise.all([listWorkers(client, auth.orgId), cellCounts(auth.orgId)]);
    // A worker the bucket has never heard of — a cell created before any
    // version was deployed — is still a worker: it shows with no version and
    // its cell count, the way GET /:name already answers for it. Without this
    // the list was empty while the cell ran (found 2026-09-05).
    const known = new Set(base.map((w) => w.name));
    const cellsOnly = [...counts.keys()].filter((n) => !known.has(n) && NAME.test(n)).sort()
      .map((name) => ({ name, script_name: null, version: null }));
    return c.json({ workers: [...base, ...cellsOnly].map((w) => ({ ...w, cells: counts.get(w.name) ?? 0 })) });
  })
  .get('/:name', async (c) => {
    const auth = c.get('auth');
    const name = c.req.param('name');
    if (!NAME.test(name)) return c.json({ error: 'a worker name is 1-63 of [a-z0-9-], not starting with -', code: 'bad_request' }, 400);
    const client = store();
    if (!client) return c.json({ error: 'object storage is not configured', code: 'storage_unconfigured' }, 503);
    const [cur, cells] = await Promise.all([readJson(client, root(auth.orgId, name) + 'deploy/current.json'), cellsOf(auth.orgId, name)]);
    if (!cur && cells.length === 0) return c.json({ error: 'no such worker', code: 'not_found' }, 404);
    return c.json({ name, script_name: cur?.script_name ?? null, version: cur?.version ?? null, prefix: cur?.prefix ?? null, cells });
  })
  // DELETE /:name — `wrangler delete`: the whole folder, which is every version
  // and pointer plus everything its cells wrote (Durable Objects, KV, D1,
  // queues, R2, node logs — celld keeps all of it under the fleet root), and
  // every unfinished multipart upload in it: their parts are stored and billed
  // to Platinum but are not objects, so the object loop never saw them
  // (workerUploads.ts).
  // Refused while any cell, running or stopped, still serves it: it would boot
  // into an empty folder, or write a new one behind the delete.
  .delete('/:name', async (c) => {
    const auth = c.get('auth');
    const name = c.req.param('name');
    if (!NAME.test(name)) return c.json({ error: 'a worker name is 1-63 of [a-z0-9-], not starting with -', code: 'bad_request' }, 400);
    const client = store();
    if (!client) return c.json({ error: 'object storage is not configured', code: 'storage_unconfigured' }, 503);
    const cells = await cellsOf(auth.orgId, name);
    if (cells.length) return c.json({ error: `worker ${name} still has ${cells.length} cell(s); delete them first`, code: 'worker_has_cells', cells }, 409);
    const prefix = root(auth.orgId, name);
    let deleted = 0;
    let token: string | undefined;
    let recorded = false;
    // Stateless storage credentials minted for this Worker die with it
    // (api/workerStorage.ts grantIsLive). Recorded BEFORE the first object
    // goes, so one still in use cannot write behind the erase, and only once
    // there is something to delete, so a 404 records nothing. Unrecorded,
    // nothing is deleted: a delete those credentials could undo is not one.
    const markDeleted = async () => {
      if (recorded) return;
      await recordWorkerDeletion(auth.orgId, name, { keepMs: CREDENTIAL_TTL_MAX_S * 1000 });
      recorded = true;
    };
    do {
      const page: any = await client.list({ prefix, maxKeys: 1000, continuationToken: token });
      const keys = ((page?.contents ?? []) as { key: string }[]).map((o) => o.key).filter((k) => k.startsWith(prefix));
      if (keys.length) {
        try { await markDeleted(); }
        catch (e: any) {
          console.warn(`[workers] delete ${auth.orgId}/${name}: recording the deletion failed, deleted ${deleted} object(s) so far: ${e?.message ?? e}`);
          return c.json({ error: 'could not record the deletion; retry the delete', code: 'delete_not_recorded', deleted_objects: deleted }, 503);
        }
      }
      for (let i = 0; i < keys.length; i += 32) await Promise.all(keys.slice(i, i + 32).map((k) => client.delete(k)));
      deleted += keys.length;
      token = page?.isTruncated ? page?.nextContinuationToken : undefined;
    } while (token);
    // Every upload goes, whatever its age. A failed abort is left to the
    // meter's pass, which aborts what is older than seven days.
    const up = uploadsClient();
    // A folder that holds only unfinished uploads: the deletion revokes the
    // credential that started them, so it is recorded before the first abort,
    // as it is before the first object. A failed record used to be logged and
    // answered 200, with the uploads gone and that credential still live.
    const notRecorded = (e: any, aborted: number) => {
      console.warn(`[workers] delete ${auth.orgId}/${name}: recording the deletion failed, aborted ${aborted} upload(s): ${e?.message ?? e}`);
      return c.json({ error: 'could not record the deletion; retry the delete', code: 'delete_not_recorded', deleted_objects: deleted, aborted_uploads: aborted }, 503);
    };
    if (up && !recorded) {
      const first = await up.list(prefix).catch(() => null);   // a listing that fails is the sweep's to report
      if (first?.uploads.some((u) => u.key.startsWith(prefix))) {
        try { await markDeleted(); } catch (e: any) { return notRecorded(e, 0); }
      }
    }
    const sw = up ? await sweepUploads(up, prefix, Infinity, (k) => k.startsWith(prefix) ? name : null).catch((e: any) => {
      console.warn(`[workers] delete ${auth.orgId}/${name}: listing unfinished uploads failed, left to the meter: ${e?.message ?? e}`);
      return null;
    }) : null;
    const aborted = sw?.aborted ?? 0;
    // Uploads started after the look above: record now; failing that, the delete is not done.
    if (aborted > 0 && !recorded) {
      try { await markDeleted(); } catch (e: any) { return notRecorded(e, aborted); }
    }
    if (sw?.failed) console.warn(`[workers] delete ${auth.orgId}/${name}: ${sw.failed} unfinished upload(s) not aborted`);
    if (deleted === 0 && aborted === 0) return c.json({ error: 'no such worker', code: 'not_found' }, 404);
    forgetWorkerList(auth.orgId);
    await audit(c, 'worker.delete', { resourceType: 'worker', resourceId: name, metadata: { objects: deleted, aborted_uploads: aborted } });
    return c.json({ name, deleted_objects: deleted, aborted_uploads: aborted });
  })
  // GET /:name/versions — every uploaded version, newest first, with the active
  // one marked. The Workers page activates from this list; until it existed the
  // page asked for 16 hex characters typed by hand.
  .get('/:name/versions', async (c) => {
    const auth = c.get('auth');
    const name = c.req.param('name');
    if (!NAME.test(name)) return c.json({ error: 'a worker name is 1-63 of [a-z0-9-], not starting with -', code: 'bad_request' }, 400);
    const [v, cells] = await Promise.all([workerVersions(auth.orgId, name), cellsOf(auth.orgId, name)]);
    if (!v) return c.json({ error: 'object storage is not configured', code: 'storage_unconfigured' }, 503);
    if (v.versions.length === 0 && !v.active && cells.length === 0) return c.json({ error: 'no such worker', code: 'not_found' }, 404);
    return c.json({ name, active: v.active, versions: v.versions, ...(v.truncated ? { truncated: true } : {}) });
  })
  .post('/:name/versions', async (c) => {
    const auth = c.get('auth');
    const name = c.req.param('name');
    if (!NAME.test(name)) return c.json({ error: 'a worker name is 1-63 of [a-z0-9-], not starting with -', code: 'bad_request' }, 400);
    const client = store();
    if (!client) return c.json({ error: 'object storage is not configured', code: 'storage_unconfigured' }, 503);
    const declared = Number(c.req.header('content-length') ?? '');
    if (Number.isFinite(declared) && declared > MAX_BUNDLE_BYTES + MAX_MANIFEST_BYTES) {
      return c.json({ error: 'bundle too large', code: 'payload_too_large', max_bytes: MAX_BUNDLE_BYTES }, 413);
    }
    // Read no further than the caps allow: the Content-Length check above
    // does not see a chunked body, which parseBody buffered to Bun's 128 MiB.
    let raw: Uint8Array;
    try {
      raw = await readBytesCapped(c.req.raw, MAX_BUNDLE_BYTES + MAX_MANIFEST_BYTES);
    } catch (e) {
      if (e instanceof JsonBodyTooLargeError) return c.json({ error: 'bundle too large', code: 'payload_too_large', max_bytes: MAX_BUNDLE_BYTES }, 413);
      throw e;
    }
    const form = await new Response(raw, { headers: { 'content-type': c.req.header('content-type') ?? '' } }).formData().catch(() => null);
    const bundle = form?.get('bundle');
    const manifestRaw = form?.get('manifest');
    if (!(bundle instanceof Blob)) return c.json({ error: 'multipart field "bundle" (the built module) is required', code: 'bad_request' }, 400);
    if (bundle.size > MAX_BUNDLE_BYTES) return c.json({ error: 'bundle too large', code: 'payload_too_large', max_bytes: MAX_BUNDLE_BYTES }, 413);
    const manifestText = manifestRaw instanceof Blob ? await manifestRaw.text() : typeof manifestRaw === 'string' ? manifestRaw : '';
    if (manifestText.length > MAX_MANIFEST_BYTES) return c.json({ error: 'manifest too large', code: 'payload_too_large' }, 413);
    let manifestIn: unknown;
    try { manifestIn = JSON.parse(manifestText); } catch { return c.json({ error: 'multipart field "manifest" must be JSON', code: 'bad_request' }, 400); }
    const parsed = Manifest.safeParse(manifestIn);
    if (!parsed.success) return c.json({ error: 'manifest: ' + parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '), code: 'bad_request' }, 400);
    const m = parsed.data;
    const bytes = new Uint8Array(await bundle.arrayBuffer());
    // celld's version and module digest: the first 16 hex of sha256 (measured
    // against a manifest celld itself wrote). Content-addressed, so the same
    // bundle is the same version.
    const digest = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
    const version = digest.slice(0, 16);
    const manifest = {
      schema_version: 1,
      version,
      script_name: m.script_name,
      main_module: m.main_module,
      do_classes: m.do_classes,
      sqlite_classes: m.sqlite_classes,
      modules: [{ name: m.main_module, bytes: bytes.byteLength, sha256: digest.slice(0, 16) }],
      raw_metadata: m.raw_metadata,
    };
    const base = root(auth.orgId, name) + `deploy/${m.script_name}/${version}/`;
    // A VERSION IS CONTENT-ADDRESSED BY ITS BUNDLE, and celld caches by version.
    // Re-uploading the same bundle with a DIFFERENT manifest (a binding added,
    // a var changed) used to overwrite manifest.json under the same version id:
    // a cell already pinned to it would boot with the old one, and nothing
    // said so (this happened on dev 2026-09-05 while adding the queue's service
    // binding). The same bundle with the same manifest is an idempotent
    // re-deploy and stays 201; a different manifest must be a different bundle.
    const existing = await readJson(client, base + 'manifest.json');
    if (existing) {
      const pick = (x: any) => JSON.stringify({ script_name: x.script_name, main_module: x.main_module, do_classes: x.do_classes, sqlite_classes: x.sqlite_classes, raw_metadata: x.raw_metadata });
      if (pick(existing) !== pick(manifest)) {
        return c.json({ error: `version ${version} already exists with a different manifest — a version is its bundle; change the bundle (a comment will do) to deploy a new manifest`, code: 'version_manifest_conflict', version }, 409);
      }
    }
    await client.write(base + m.main_module, bytes);
    await client.write(base + 'manifest.json', JSON.stringify(manifest, null, 2) + '\n');
    await client.write(root(auth.orgId, name) + `versions/${version}.json`,
      JSON.stringify({ script_name: m.script_name, bytes: bytes.byteLength, uploaded_at: new Date().toISOString() }));
    await audit(c, 'worker.version_upload', { resourceType: 'worker', resourceId: name,
      metadata: { version, script_name: m.script_name, bytes: bytes.byteLength } });
    forgetWorkerList(auth.orgId);
    return c.json({ name, script_name: m.script_name, version, prefix: `deploy/${m.script_name}/${version}`, bytes: bytes.byteLength }, 201);
  })
  .post('/:name/activate', async (c) => {
    const auth = c.get('auth');
    const name = c.req.param('name');
    if (!NAME.test(name)) return c.json({ error: 'a worker name is 1-63 of [a-z0-9-], not starting with -', code: 'bad_request' }, 400);
    const client = store();
    if (!client) return c.json({ error: 'object storage is not configured', code: 'storage_unconfigured' }, 503);
    const body = z.object({ version: z.string().regex(VERSION) }).safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: 'version: 16 hex characters, from POST …/versions', code: 'bad_request' }, 400);
    const { version } = body.data;
    const idx = await readJson(client, root(auth.orgId, name) + `versions/${version}.json`);
    if (!idx?.script_name) return c.json({ error: `no such version ${version} for worker ${name}`, code: 'not_found' }, 404);
    const script = String(idx.script_name);
    // The index is a file the tenant can write through /v1/worker-storage, and the
    // name becomes part of three keys below (one written): hold it to the rule an
    // upload is held to, so it can never carry `/` or `..`. 2026-11-18 review.
    if (!NAME.test(script)) return c.json({ error: `version ${version} names script ${JSON.stringify(script.slice(0, 80))}, which is not 1-63 of [a-z0-9-]`, code: 'bad_request' }, 400);
    const target = await readJson(client, root(auth.orgId, name) + `deploy/${script}/${version}/manifest.json`);
    if (!target) return c.json({ error: `version ${version} has no manifest`, code: 'not_found' }, 404);
    // QUEUE CONSUMERS MOVE WITH THE VERSION. celld refuses to load a deployment
    // whose queue is attached to another one ("queue … is attached to deployment
    // … re-run `celld deploy`"), so moving only the pointers left every node of
    // a Worker with a consumer exiting at startup (live.sh on dev, 2026-10-20).
    // This is `celld deploy`'s own step (deploy.rs, prepare/publish_queue_
    // attachments): attach what the target consumes, detach what only the
    // outgoing deployment of this script consumed, refuse a queue another
    // script consumes; the pointers move last.
    const consumes = (m: any): string[] => (m?.queue_consumers ?? []).map((q: any) => String(q?.queue));
    const current = await readJson(client, root(auth.orgId, name) + `deploy/${script}/current.json`);
    // The pointer is a file the tenant can write through /v1/worker-storage, and
    // its prefix becomes part of a key: one that is not deploy/<this script>/<16
    // hex> (a `../` out of the folder, another script's) is not read. Activation
    // then goes on as if nothing were active, which only skips detaching the
    // queues an unreadable outgoing version consumed. 2026-11-24 review.
    const outgoingPrefix = typeof current?.prefix === 'string' && POINTER_PREFIX.exec(current.prefix)?.[1] === script ? current.prefix as string : null;
    if (current?.prefix && !outgoingPrefix) console.warn(`[workers] activate ${auth.orgId}/${name}: deploy/${script}/current.json names prefix ${JSON.stringify(String(current.prefix).slice(0, 120))}, not deploy/${script}/<version>; not read`);
    const outgoing = outgoingPrefix ? await readJson(client, root(auth.orgId, name) + `${outgoingPrefix}/manifest.json`) : null;
    const wanted = new Set(consumes(target));
    const attachments: [string, object][] = [];
    for (const queue of new Set([...wanted, ...consumes(outgoing)])) {
      if (!QUEUE.test(queue) || queue === '.' || queue === '..') return c.json({ error: `queue name ${JSON.stringify(queue)} is not one celld accepts`, code: 'bad_request' }, 400);
      const k = root(auth.orgId, name) + `deploy/queues/${queue}/consumer.json`;
      const owner = (await readJson(client, k))?.consumer;
      if (wanted.has(queue) && owner && owner.script_name !== script) {
        return c.json({ error: `queue ${queue} is consumed by script ${owner.script_name}; remove that consumer before activating ${script}`, code: 'queue_consumer_conflict' }, 409);
      }
      if (wanted.has(queue)) attachments.push([k, { schema_version: 1, queue, consumer: { script_name: script, version, prefix: `deploy/${script}/${version}` } }]);
      else if (owner?.script_name === script) attachments.push([k, { schema_version: 1, queue }]);
    }
    for (const [k, body] of attachments) await client.write(k, JSON.stringify(body, null, 2));
    await client.write(root(auth.orgId, name) + `deploy/${script}/current.json`, pointer(script, version));
    await client.write(root(auth.orgId, name) + 'deploy/current.json', pointer(script, version));
    forgetWorkerList(auth.orgId);
    const cells = await cellsOf(auth.orgId, name);
    await audit(c, 'worker.activate', { resourceType: 'worker', resourceId: name,
      metadata: { version, script_name: script, cells: cells.map((s) => s.id) } });
    // celld 0.6 polls the pointer (CELLD_DEPLOY_POLL_S, 30 s) and adopts the
    // version in place: requests in flight finish on the old one, new requests
    // use the new one, Durable Objects move at safe points. No restart.
    return c.json({ name, script_name: script, version, cells, restart_required: false });
  })
  // POST /:name/storage-credentials — an S3 credential for THIS worker's folder,
  // so stock celld tooling deploys to Platinum:
  //
  //   celld deploy . --bucket s3://<name> --endpoint <endpoint> --region platinum
  //
  // Short-lived and stateless (src/workerStorage.ts): it names its worker and
  // expiry, and dies with the API key that minted it.
  .post('/:name/storage-credentials', async (c) => {
    const auth = c.get('auth');
    const name = c.req.param('name');
    if (!NAME.test(name)) return c.json({ error: 'a worker name is 1-63 of [a-z0-9-], not starting with -', code: 'bad_request' }, 400);
    // Not through an OAuth grant. Such a credential carried apiKeyId
    // `oauth:<client>`, which the worker-storage gateway looks up as an API key,
    // never finds, and refuses: it was dead on arrival (2026-11-15 abuse audit).
    // Making it live would open a worse hole: revoking the app could not reach
    // a credential that only names the client, and it lives up to 12 h. Refused
    // here, by name, so the app is told instead of handed something that fails.
    if (auth.oauth || (auth.apiKeyId ?? '').startsWith('oauth:')) {
      return c.json({
        error: 'Worker storage credentials cannot be minted through an OAuth grant: revoking the app could not reach them. Use an API key or the dashboard.',
        code: 'oauth_storage_credential',
      }, 403);
    }
    if (!s3Cfg()) return c.json({ error: 'object storage is not configured', code: 'storage_unconfigured' }, 503);
    const body = z.object({ ttl_seconds: z.number().int().min(60).max(CREDENTIAL_TTL_MAX_S).optional() })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: `ttl_seconds: 60-${CREDENTIAL_TTL_MAX_S}`, code: 'bad_request' }, 400);
    const ttl = body.data.ttl_seconds ?? CREDENTIAL_TTL_DEFAULT_S;
    const expiresAt = Math.floor(Date.now() / 1000) + ttl;
    const cred = mintWorkerStorageCredential({ orgId: auth.orgId, worker: name, expiresAt, apiKeyId: auth.apiKeyId ?? null, userId: auth.userId ?? null });
    // PT_WORKER_STORAGE_URL names a hostname that reaches this API without
    // Cloudflare (DNS-only, no compression): through it a body is capped near
    // 100 MB — a container image — and a gzip-encoded object is decoded on the
    // way out (#1802). Unset, the API origin serves the endpoint as before.
    const origin = (process.env.PT_WORKER_STORAGE_URL?.trim() || configuredPublicApiUrl()?.trim())?.replace(/\/+$/, '')
      ?? (process.env.PT_PRODUCTION === '1' ? HOSTED_API_URL : new URL(c.req.url).origin);
    const endpoint = `${origin}${WORKER_STORAGE_PATH}`;
    await audit(c, 'worker.storage_credentials', { resourceType: 'worker', resourceId: name, metadata: { ttl_seconds: ttl } });
    return c.json({
      worker: name,
      access_key_id: cred.accessKeyId,
      secret_access_key: cred.secretAccessKey,
      region: WORKER_STORAGE_REGION,
      endpoint,
      bucket: `s3://${name}`,
      expires_at: new Date(expiresAt * 1000).toISOString(),
    }, 201);
  });
