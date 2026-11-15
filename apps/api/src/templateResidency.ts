// Is this template's data where a sandbox in that region could read it?
//
// A template is built in ONE region into that region's bucket
// (templates.manifest_s3_bucket). A host materializes only from its own
// region's bucket: one S3 client, one credential set, so a US host never holds
// EU keys and never crosses the Atlantic for 8-13 GB of chunks. Which means a
// template built in eu-west simply does not exist in us-east until someone has
// copied it there.
//
// Before this module, `POST /v1/sandboxes {template, region: 'us-east'}` for an
// EU-built template was accepted, placed, and then failed on the host with
// "template materialize failed". Now:
//
//   - the create path asks residencyFor() and refuses with a legible 409
//     (template_not_resident) that names the region and how to fix it;
//   - replicateTemplate() copies the manifest, the template directory and every
//     chunk it references into the target bucket and records the fact in
//     template_regions, so the next create places normally and the spawn payload
//     carries the REGIONAL bucket;
//   - the whole thing is inert on a single-bucket deployment: with no
//     RegionDef.bucket configured every region is "the same bucket" and nothing
//     here changes any decision.
//
// The CAS keyspace is content-addressed and global (sha256 chunks, ULID
// manifests), so a copy is a byte-for-byte object copy at the SAME key — no key
// rewriting, and a chunk already present in the target (shared with another
// template) is skipped, which is most of them once a few templates are over.
// A skipped chunk is still CLAIMED (claimed()): the target's sweep may already
// have judged it unreferenced, and the copy is about to reference it.
import { db } from './db/client';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { bucketForRegion, publicRegionForDatacenter, datacenterBuckets } from './regions';
import { PT_REGION } from './cpRegion';
import { regionScope } from './regionSql';
import { s3Cfg, makeClient } from './s3';
import type { S3Cfg } from './s3';

export type TemplateLike = { id: string; manifestS3Key: string | null; manifestS3Bucket: string | null
  /**
   * The datacenter/region that built it; resolves the home bucket for rows that
   * predate manifestS3Bucket. Required, null when unknown: the create path once
   * left it out, so on the us-east control plane every EU template with a NULL
   * bucket resolved to the US bucket, read as "already resident", was placed,
   * and died at start with "manifest read: key does not exist" (2026-10-04).
   */
  region: string | null;
};

export type Residency =
  | { resident: true; bucket: string | null }
  | { resident: false; region: string; bucket: string; state: 'absent' | 'replicating' | 'failed'; error: string | null;
      /** When the copy's row last moved (progress is written every PROGRESS_EVERY chunks); null when absent. */
      updatedAt: string | null };

/**
 * Where the create path decides. `bucket` on the resident answer is what the
 * spawn payload must carry as manifestS3Bucket: the template's home bucket when
 * placing at home, the regional copy's bucket otherwise.
 */
export async function residencyFor(tpl: TemplateLike, region: string | null | undefined): Promise<Residency> {
  // A template row that predates manifest_s3_bucket lives in the bucket of the
  // region that built it — resolve that before assuming our own bucket, or a
  // regional control plane concludes every home template "already lives here".
  const home = tpl.manifestS3Bucket ?? bucketForRegion(publicRegionForDatacenter(tpl.region)) ?? s3Cfg()?.bucket ?? null;
  if (!region) return { resident: true, bucket: home };
  const regional = bucketForRegion(region);
  if (!regional) return { resident: true, bucket: home };          // single-bucket world: nothing to check
  if (!tpl.manifestS3Key) return { resident: true, bucket: home }; // legacy host-pinned template: placement is pinned anyway
  if (home === regional) return { resident: true, bucket: home };  // placing at home

  const rows = await db.execute(sql`
    SELECT bucket, state, error, updated_at FROM template_regions
     WHERE template_id = ${tpl.id} AND region = ${region}
     LIMIT 1
  `) as Array<{ bucket: string; state: string; error: string | null; updated_at: string | Date | null }>;
  const row = rows[0];
  if (row?.state === 'ready') return { resident: true, bucket: row.bucket };
  return {
    resident: false, region, bucket: regional,
    state: row?.state === 'replicating' ? 'replicating' : row?.state === 'failed' ? 'failed' : 'absent',
    error: row?.error ?? null,
    updatedAt: row?.updated_at == null ? null : new Date(row.updated_at).toISOString(),
  };
}

/**
 * residencyFor(), as a predicate a catalogue SCAN can carry.
 *
 * The template catalogue is global (db/ownership.ts): a regional control
 * plane sees every template every region ever built. Any selector that walks
 * it and hands hosts work — the prewarm pass, the on-demand materializer —
 * must apply the same rule the create path applies, in SQL, or it orders
 * materializations of manifests its hosts cannot read.
 *
 * US-EAST 2026-09-17: the prewarm pass did exactly that — one
 * `template.materialize` every ~11 s, 54 failures per ten minutes, each
 * "manifest read: key does not exist" against the US bucket, for templates
 * that live in Frankfurt and were never copied.
 *
 * Same three answers as residencyFor(): inert while this region declares no
 * bucket; resident at home (the template's home bucket IS this region's
 * bucket); resident where a `ready` copy exists. `bucket` is what the
 * materialize payload must name — the copy's bucket for a replica, the
 * column otherwise — the same value the create path puts in the spawn payload.
 *
 * `t` is the templates alias in the caller's query.
 */
export function residencySql(t: SQL): { resident: SQL; bucket: SQL; home: SQL } {
  const region = publicRegionForDatacenter(PT_REGION);
  const regional = bucketForRegion(region);
  const column = sql`${t}.manifest_s3_bucket`;
  if (!region || !regional) return { resident: sql`true`, bucket: column, home: column };

  // Rows that predate manifest_s3_bucket live in the bucket of the region that
  // built them: resolve `templates.region` (a datacenter or a public region)
  // through the same map residencyFor() uses, then this control plane's own
  // bucket, so the two paths cannot disagree about where "home" is.
  const arms = datacenterBuckets().map(({ dc, bucket }) => sql`WHEN ${dc} THEN ${bucket}`);
  const own = s3Cfg()?.bucket ?? null;
  const home = sql`COALESCE(${column}, ${arms.length ? sql`CASE ${t}.region ${sql.join(arms, sql` `)} END` : sql`NULL::text`}, ${own}::text)`;
  const copy = sql`(SELECT tr.bucket FROM template_regions tr
                     WHERE tr.template_id = ${t}.id AND tr.region = ${region} AND tr.state = 'ready'
                     LIMIT 1)`;
  return {
    resident: sql`(${t}.manifest_s3_key IS NULL OR ${home} = ${regional} OR ${copy} IS NOT NULL)`,
    bucket: sql`COALESCE(${copy}, ${column})`,
    home,
  };
}

/**
 * The object keys a manifest's chunks live at, next to it.
 *
 * Mirrors chunkKeyPrefixFromManifest in hosts/host-agent/internal/cas/materialize.go:
 * chunks are written at <global-prefix>/chunks/<sha>, and the global prefix is
 * whatever precedes the `templates/` (or `vms/`) namespace in the manifest key.
 */
export function chunkKeysFor(manifestKey: string, chunks: string[]): string[] {
  const clean = manifestKey.replace(/^\/+/, '');
  let prefix = '';
  for (const ns of ['templates', 'vms']) {
    if (clean.startsWith(ns + '/')) { prefix = ''; break; }
    const i = clean.indexOf('/' + ns + '/');
    if (i >= 0) { prefix = clean.slice(0, i); break; }
  }
  const base = prefix ? `${prefix}/chunks/` : 'chunks/';
  // Fanned out by the first two hex characters, as the host writes them
  // (<prefix>/chunks/<sha[0:2]>/<sha>): a flat directory of a million objects
  // is what the fan-out exists to avoid. Verified against the production
  // bucket 2026-09-17 — the flat key 404s, the fanned key is the object.
  return chunks.map((sha) => `${base}${sha.slice(0, 2)}/${sha}`);
}

/** The directory a template's objects live under (manifest, sidecars). */
export function templateDirOf(manifestKey: string): string {
  const clean = manifestKey.replace(/^\/+/, '');
  const i = clean.lastIndexOf('/');
  return i >= 0 ? clean.slice(0, i + 1) : '';
}

/** A second bucket this control plane may read from or write to, for copies. */
export function peerS3Cfg(): S3Cfg | null {
  const bucket = process.env.PT_S3_PEER_BUCKET;
  const endpoint = process.env.PT_S3_PEER_ENDPOINT;
  const access = process.env.PT_S3_PEER_ACCESS_KEY;
  const secret = process.env.PT_S3_PEER_SECRET_KEY;
  if (!bucket || !endpoint || !access || !secret) return null;
  return {
    bucket,
    endpoint: endpoint.startsWith('http') ? endpoint : `https://${endpoint}`,
    access, secret,
    region: process.env.PT_S3_PEER_REGION ?? 'us-east-1',
    prefix: (process.env.PT_S3_PEER_PREFIX ?? '').replace(/\/+$/, ''),
  };
}

/**
 * The minimal client surface replicateTemplate needs (Bun.S3Client has it).
 *
 * `stat` and `touch` are what let the copy skip a chunk the target already
 * holds (claimed()); the stores pickStores() builds always have both. A store
 * without them still copies correctly: every chunk it holds is copied again.
 */
export interface ObjectStore {
  file(key: string): {
    exists(): Promise<boolean>;
    arrayBuffer(): Promise<ArrayBuffer>;
    text(): Promise<string>;
    stat?(): Promise<{ lastModified: Date | string | number }>;
  };
  write(key: string, data: ArrayBuffer | Uint8Array | string): Promise<number | void>;
  list(opts: { prefix: string; maxKeys?: number; continuationToken?: string }): Promise<{ contents?: Array<{ key: string; size?: number }>; isTruncated?: boolean; nextContinuationToken?: string }>;
  /** Bump `key`'s LastModified in place, bytes and ETag unchanged (see touchObject). */
  touch?(key: string): Promise<void>;
}

/** Pick which configured bucket is the source and which the target. */
export function pickStores(homeBucket: string, targetBucket: string): { source: ObjectStore; target: ObjectStore } {
  const cfgs = [s3Cfg(), peerS3Cfg()].filter((c): c is S3Cfg => !!c);
  const src = cfgs.find((c) => c.bucket === homeBucket);
  const dst = cfgs.find((c) => c.bucket === targetBucket);
  if (!src || !dst) {
    const have = cfgs.map((c) => c.bucket).join(', ') || '(none)';
    throw new Error(`cannot copy ${homeBucket} → ${targetBucket} from this control plane: configured buckets are ${have}. ` +
      `Run this on the control plane whose PT_S3_BUCKET is one of them and whose PT_S3_PEER_* names the other.`);
  }
  const client = makeClient(dst);
  const target: ObjectStore = {
    file: (key) => client.file(key),
    write: (key, data) => client.write(key, data),
    list: (opts) => client.list(opts),
    touch: (key) => touchObject(dst, key),
  };
  return { source: makeClient(src), target };
}

/**
 * How old a chunk the target already holds may be before the copy must claim
 * it. The same rule, and the same number, as a writer's dedup hit
 * (dedupRefreshMaxAge in hosts/host-agent/internal/cas/upload.go,
 * DEDUP_REFRESH_MAX_AGE_MS in casGC.ts): the sweep only classifies a chunk
 * whose LastModified is at least 48 h old, so one younger than 24 h cannot be
 * classified by any sweep that starts within the next day, and one older may
 * already have been.
 */
export const CLAIM_REFRESH_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Claim an object for a new reference: copy it onto itself with the metadata
 * REPLACE directive, which moves LastModified to now and leaves the bytes and
 * the ETag as they were. The sweep re-reads a classified chunk's LastModified
 * just before it moves it (casGC.ts quarantineChunk / quarantineChunkCopyOnly)
 * and refuses on any change, and its next listing sees the chunk as too young
 * to classify. This is the host writer's refreshChunkMTime (cas/upload.go),
 * signed the way casGC.ts signs its server-side copies.
 *
 * Throws on any failure; the caller then copies the bytes instead.
 */
async function touchObject(cfg: S3Cfg, key: string): Promise<void> {
  const aws = await signerFor(cfg);
  const enc = (k: string) => k.split('/').map(encodeURIComponent).join('/');
  const res = await aws.fetch(`${cfg.endpoint}/${cfg.bucket}/${enc(key)}`, {
    method: 'PUT',
    headers: {
      'x-amz-copy-source': `/${cfg.bucket}/${enc(key)}`,
      'x-amz-metadata-directive': 'REPLACE',
      'content-type': 'application/octet-stream',
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`refresh ${key}: CopyObject HTTP ${res.status}: ${body.slice(0, 200)}`);
  // A copy can fail after its 200 status line, inside the body.
  if (!body.includes('<CopyObjectResult')) throw new Error(`refresh ${key}: CopyObject 200 with no CopyObjectResult: ${body.slice(0, 200)}`);
}

const signers = new Map<string, Promise<any>>();
/** One SigV4 signer per credential set: the copy can target the peer bucket. */
function signerFor(cfg: S3Cfg): Promise<any> {
  const id = `${cfg.endpoint}|${cfg.region}|${cfg.access}`;
  let p = signers.get(id);
  if (!p) {
    p = import('aws4fetch').then(({ AwsClient }) => new AwsClient({
      accessKeyId: cfg.access, secretAccessKey: cfg.secret, region: cfg.region, service: 's3',
    }));
    signers.set(id, p);
  }
  return p;
}

type ReplicateIdentity = { templateId: string; region: string; bucket: string; manifestKey: string };
export type ReplicateResult =
  | (ReplicateIdentity & { status: 'copied';
      /** Distinct chunks the manifest references — what the copy checks and moves. */
      chunksTotal: number;
      /** Entries in the manifest, duplicates included (a sparse disk repeats its zero chunk). */
      manifestEntries: number;
      chunksCopied: number; chunksSkipped: number; objectsCopied: number; bytesCopied: number; ms: number })
  | (ReplicateIdentity & { status: 'already_ready' | 'not_claimed' | 'superseded' });

/**
 * Chunks copied in parallel. The copy is latency-bound, not bandwidth-bound:
 * measured from the US control plane on 2026-10-02, a GET of an EU chunk takes
 * ~250 ms and a HEAD on the US bucket ~13 ms, so 8 workers spent most of a
 * Kortix image's 150-255 s waiting. 32 workers took the target HEAD rate from
 * 592 to ~2,000 req/s. PT_RESIDENCY_COPY_CONCURRENCY tunes it, clamped to 1..64.
 */
export const DEFAULT_COPY_CONCURRENCY = 32;
const MAX_COPY_CONCURRENCY = 64;
export function copyConcurrency(raw: string | undefined = process.env.PT_RESIDENCY_COPY_CONCURRENCY): number {
  const n = Number.parseInt((raw ?? '').trim(), 10);
  if (!Number.isFinite(n)) return DEFAULT_COPY_CONCURRENCY;
  return Math.min(MAX_COPY_CONCURRENCY, Math.max(1, n));
}
const PROGRESS_EVERY = 64;
/**
 * Tries per object before the copy gives up. One transient store error used to
 * abort the whole copy: prod 2026-09-29, a Kortix template died at chunk 6579
 * of 20480 (4.9 GB, 455 s in) on Bun's S3 client "an unexpected error has
 * occurred". A re-run resumes, but a 15 GB image should not need an operator
 * (or a 2-minute cooldown) per blip.
 */
export const OBJECT_TRIES = 4;
const RETRY_BASE_MS = 500;

async function withRetries<T>(what: string, fn: () => Promise<T>, sleep: (ms: number) => Promise<void>): Promise<T> {
  let last: unknown;
  for (let attempt = 1; attempt <= OBJECT_TRIES; attempt++) {
    try { return await fn(); } catch (e) {
      last = e;
      if (attempt < OBJECT_TRIES) await sleep(RETRY_BASE_MS * 2 ** (attempt - 1));
    }
  }
  throw new Error(`${what} failed ${OBJECT_TRIES} times: ${last instanceof Error ? last.message : String(last)}`);
}

/**
 * May the copy skip a chunk the target already holds?
 *
 * Holding it is not enough. The target region's sweep may have classified that
 * chunk as unreferenced before this copy existed (nothing in that bucket named
 * it), and a HEAD does not move LastModified, so a skip would leave the copy's
 * manifest naming a chunk the sweep is about to move. So, as a writer's dedup
 * hit does: a chunk younger than CLAIM_REFRESH_MAX_AGE_MS is safe as it is; an
 * older one is claimed with touchObject(). If its age cannot be read or the
 * claim fails, answer no and let the caller copy the bytes, which lands a fresh
 * object: always safe, and the source is right there.
 */
async function claimed(target: ObjectStore, key: string, now: number = Date.now()): Promise<boolean> {
  const file = target.file(key);
  if (!file.stat || !target.touch) return false;
  let mtime: number;
  try {
    mtime = new Date((await file.stat()).lastModified).getTime();
  } catch {
    return false;
  }
  if (Number.isFinite(mtime) && now - mtime < CLAIM_REFRESH_MAX_AGE_MS) return true;
  try {
    await target.touch(key);
    return true;
  } catch (e: unknown) {
    console.warn(`[residency] could not claim ${key} in place (${(e instanceof Error ? e.message : String(e)).slice(0, 200)}); copying it instead`);
    return false;
  }
}

/**
 * Copy one template into `region`'s bucket after atomically claiming its row.
 * Existing chunks are skipped once claimed (see claimed()); stale copies and
 * cooled-down failures can resume. Only the exact started_at owner may publish
 * progress, ready, or failed.
 */
export async function replicateTemplate(
  tpl: TemplateLike, region: string,
  stores?: { source: ObjectStore; target: ObjectStore },
  opts: { sleep?: (ms: number) => Promise<void>; heartbeatMs?: number; stalledMs?: number } = {},
): Promise<ReplicateResult> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const t0 = Date.now();
  if (!tpl.manifestS3Key) throw new Error(`template ${tpl.id} has no manifest (legacy host-pinned template) — chunkify it first`);
  const targetBucket = bucketForRegion(region);
  if (!targetBucket) throw new Error(`region '${region}' has no bucket configured (RegionDef.bucket in placement.regions)`);
  // A template row that predates manifest_s3_bucket lives in the bucket of the
  // region that built it — resolve that before assuming our own bucket, or a
  // regional control plane concludes every home template "already lives here".
  const home = tpl.manifestS3Bucket ?? bucketForRegion(publicRegionForDatacenter(tpl.region)) ?? s3Cfg()?.bucket ?? null;
  if (!home) throw new Error(`template ${tpl.id} has no home bucket and PT_S3_BUCKET is unset`);
  if (home === targetBucket) throw new Error(`template ${tpl.id} already lives in ${targetBucket}; nothing to copy`);
  const manifestKey = tpl.manifestS3Key;
  const identity = { templateId: tpl.id, region, bucket: targetBucket, manifestKey };
  // Recheck at execution, not when the request entered the local queue. One
  // statement arbitrates across CP processes without holding a copy transaction
  // or relying on session locks (the DB may use a transaction pooler).
  const claims = await db.execute(sql`
    INSERT INTO template_regions (template_id, region, bucket, manifest_key, state, chunks_total, chunks_copied, bytes_copied, error, started_at, updated_at)
    VALUES (${tpl.id}, ${region}, ${targetBucket}, ${manifestKey}, 'replicating', NULL, 0, 0, NULL, clock_timestamp(), clock_timestamp())
    ON CONFLICT (template_id, region) DO UPDATE
      SET state = 'replicating', chunks_total = NULL,
          chunks_copied = 0, bytes_copied = 0, error = NULL,
          started_at = GREATEST(EXCLUDED.started_at, template_regions.started_at + interval '1 microsecond'),
          updated_at = clock_timestamp()
      WHERE template_regions.bucket = EXCLUDED.bucket
        AND template_regions.manifest_key = EXCLUDED.manifest_key
        AND (
          (template_regions.state = 'replicating' AND template_regions.updated_at <= clock_timestamp() - ${STALE_REPLICATING_MS} * interval '1 millisecond')
          OR (template_regions.state = 'failed' AND template_regions.updated_at <= clock_timestamp() - ${FAILED_RETRY_MS} * interval '1 millisecond')
        )
    RETURNING started_at::text AS attempt
  `) as Array<{ attempt: string }>;
  if (!claims[0]) {
    // A rejected claim may be an idempotent request, but only this exact copy
    // can certify readiness. Contention and identity mismatches remain distinct
    // from completion; the winning path needs no extra query.
    const ready = await db.execute(sql`
      SELECT template_id FROM template_regions
       WHERE template_id = ${tpl.id} AND region = ${region}
         AND state = 'ready' AND bucket = ${targetBucket} AND manifest_key = ${manifestKey}
       LIMIT 1
    `) as Array<{ template_id: string }>;
    return { ...identity, status: ready.length ? 'already_ready' : 'not_claimed' };
  }
  // Keep Postgres microsecond precision; converting to Date would lose the fence.
  const attempt = claims[0].attempt;
  const superseded = (): ReplicateResult => ({ ...identity, status: 'superseded' });
  const ownershipLost = new Error('replication attempt superseded');

  let chunksCopied = 0, chunksSkipped = 0, objectsCopied = 0, bytesCopied = 0, chunksTotal = 0, manifestEntries = 0;
  const progress = async () => {
    const rows = await db.execute(sql`
      UPDATE template_regions SET chunks_total = ${chunksTotal}, chunks_copied = ${chunksCopied}, bytes_copied = ${bytesCopied}, updated_at = clock_timestamp()
       WHERE template_id = ${tpl.id} AND region = ${region}
         AND state = 'replicating' AND started_at = ${attempt}::timestamptz
         AND bucket = ${targetBucket} AND manifest_key = ${manifestKey}
       RETURNING template_id
    `) as Array<{ template_id: string }>;
    if (!rows.length) throw ownershipLost;
  };

  // LIVENESS IS STAMPED ON A CLOCK, NOT ON THE CHUNK CADENCE. `updated_at` is
  // what tells another process this copy is alive (STALE_REPLICATING_MS). It
  // used to move only every PROGRESS_EVERY copied chunks, never during a run
  // of skipped chunks or the sidecar/manifest phase, so "stale" had to be a
  // generous 10 minutes, and a copy orphaned by a deploy blocked its region for
  // that long: us-east 2026-10-02, the CP restarted at 17:36:53 mid-copy and the
  // row sat 'replicating' until 17:53:51 while Kortix's release gate polled
  // prepare. Now a fenced heartbeat re-stamps the row every HEARTBEAT_MS while
  // the copy is alive, so a much shorter stale window cannot steal a live copy.
  // A live copy that stops ADVANCING (a store call hung) is failed after
  // STALLED_COPY_MS instead of heart-beating forever: the bound a stuck copy had
  // before, now explicit, and the queue moves on.
  const inflight = { templateId: tpl.id, region, bucket: targetBucket, manifestKey, attempt };
  inFlightCopies.add(inflight);
  let lastAdvance = Date.now();
  const advanced = () => { lastAdvance = Date.now(); };
  let stop = false;
  let abort: (e: unknown) => void = () => {};
  const aborted = new Promise<never>((_, reject) => { abort = (e) => { stop = true; reject(e); }; });
  aborted.catch(() => {});
  const stalledMs = opts.stalledMs ?? STALLED_COPY_MS;
  const beat = setInterval(() => {
    if (Date.now() - lastAdvance > stalledMs) {
      abort(new Error(`copy stalled: no chunk or object completed in ${Math.round(stalledMs / 1000)}s`));
      return;
    }
    progress().catch((e) => { if (e === ownershipLost) abort(ownershipLost); });
  }, opts.heartbeatMs ?? HEARTBEAT_MS);
  (beat as { unref?: () => void }).unref?.();

  const copy = async (): Promise<ReplicateResult> => {
    const { source, target } = stores ?? pickStores(home, targetBucket);
    const manifestText = await source.file(manifestKey).text();
    const manifest = JSON.parse(manifestText) as { chunks?: unknown };
    const chunks = Array.isArray(manifest.chunks) ? manifest.chunks.filter((c): c is string => typeof c === 'string') : [];
    if (!chunks.length) throw new Error(`manifest ${manifestKey} lists no chunks`);
    // A manifest lists one entry per chunk-sized slice of the disk, so a chunk
    // shared by many slices (every zeroed region of a sparse image) repeats.
    // A 20 GiB Kortix image is 20,480 entries but ~6,600 distinct chunks: walk
    // the distinct keys, or the copy HEADs the same object thousands of times
    // and two workers can race to copy one missing chunk twice.
    manifestEntries = chunks.length;
    const keys = [...new Set(chunkKeysFor(manifestKey, chunks))];
    chunksTotal = keys.length;
    await progress();

    // 1. Chunks first, manifest last: a manifest that names chunks the target
    //    does not yet hold must never be visible there.
    let next = 0;
    const worker = async () => {
      for (;;) {
        if (stop) return;
        const i = next++;
        if (i >= keys.length) return;
        const key = keys[i];
        if (await withRetries(`exists ${key}`, () => target.file(key).exists(), sleep) && await claimed(target, key)) {
          chunksSkipped++; advanced(); continue;
        }
        const body = await withRetries(`read ${key}`, () => source.file(key).arrayBuffer(), sleep);
        await withRetries(`write ${key}`, () => target.write(key, body), sleep);
        chunksCopied++; bytesCopied += body.byteLength; advanced();
        if ((chunksCopied + chunksSkipped) % PROGRESS_EVERY === 0) await progress();
      }
    };
    await Promise.all(Array.from({ length: Math.min(copyConcurrency(), keys.length) }, worker));

    // 2. Everything else in the template directory (sidecars, metadata), then
    //    the manifest itself as the last object written.
    const dir = templateDirOf(manifestKey);
    const others: string[] = [];
    let token: string | undefined;
    do {
      const page = await source.list({ prefix: dir, maxKeys: 1000, continuationToken: token });
      for (const o of page.contents ?? []) if (o.key !== manifestKey) others.push(o.key);
      token = page.isTruncated ? page.nextContinuationToken : undefined;
    } while (token);
    for (const key of others) {
      if (stop) throw ownershipLost;
      const body = await withRetries(`read ${key}`, () => source.file(key).arrayBuffer(), sleep);
      await withRetries(`write ${key}`, () => target.write(key, body), sleep);
      objectsCopied++; bytesCopied += body.byteLength; advanced();
    }
    if (stop) throw ownershipLost;
    await withRetries(`write ${manifestKey}`, () => target.write(manifestKey, manifestText), sleep);
    objectsCopied++; bytesCopied += manifestText.length;

    const completed = await db.execute(sql`
      UPDATE template_regions SET state = 'ready', chunks_total = ${chunksTotal}, chunks_copied = ${chunksCopied}, bytes_copied = ${bytesCopied}, error = NULL, updated_at = clock_timestamp()
       WHERE template_id = ${tpl.id} AND region = ${region}
         AND state = 'replicating' AND started_at = ${attempt}::timestamptz
         AND bucket = ${targetBucket} AND manifest_key = ${manifestKey}
       RETURNING template_id
    `) as Array<{ template_id: string }>;
    if (!completed.length) return superseded();
    return { ...identity, status: 'copied', chunksTotal, manifestEntries, chunksCopied, chunksSkipped, objectsCopied, bytesCopied, ms: Date.now() - t0 };
  };

  try {
    // The copy keeps no promise of its own unobserved: once the race settles on
    // a stall or a lost fence, its later rejection must not surface as unhandled.
    const running = copy();
    running.catch(() => {});
    return await Promise.race([running, aborted]);
  } catch (e: unknown) {
    if (e === ownershipLost) return superseded();
    const msg = (e instanceof Error ? e.message : String(e)).slice(0, 2000);
    const failed = await db.execute(sql`
      UPDATE template_regions SET state = 'failed', chunks_total = ${chunksTotal}, chunks_copied = ${chunksCopied}, bytes_copied = ${bytesCopied}, error = ${msg}, updated_at = clock_timestamp()
       WHERE template_id = ${tpl.id} AND region = ${region}
         AND state = 'replicating' AND started_at = ${attempt}::timestamptz
         AND bucket = ${targetBucket} AND manifest_key = ${manifestKey}
       RETURNING template_id
    `).catch(() => null) as Array<{ template_id: string }> | null;
    if (failed !== null && !failed.length) return superseded();
    throw e;
  } finally {
    clearInterval(beat);
    inFlightCopies.delete(inflight);
  }
}

/** Copies this process owns right now, by their fenced attempt. */
const inFlightCopies = new Set<{ templateId: string; region: string; bucket: string; manifestKey: string; attempt: string }>();

/**
 * Hand this process's in-flight copies back on a graceful shutdown (the CP's
 * SIGTERM drain): each row it still owns, fenced by its exact attempt, becomes
 * `failed` with its cooldown already elapsed, so the next prepare or create
 * after the deploy reclaims it at once instead of waiting out the stale window.
 * A copy another process already took is untouched (the fence does not match).
 * Chunks already copied stay in the target and are skipped on the retry.
 */
export async function releaseResidencyCopies(): Promise<number> {
  let released = 0;
  for (const c of [...inFlightCopies]) {
    const rows = await db.execute(sql`
      UPDATE template_regions SET state = 'failed', error = 'control plane shut down mid-copy; the next request resumes it',
             updated_at = clock_timestamp() - ${FAILED_RETRY_MS} * interval '1 millisecond'
       WHERE template_id = ${c.templateId} AND region = ${c.region}
         AND state = 'replicating' AND started_at = ${c.attempt}::timestamptz
         AND bucket = ${c.bucket} AND manifest_key = ${c.manifestKey}
       RETURNING template_id
    `).catch(() => []) as Array<{ template_id: string }>;
    released += rows.length;
  }
  if (released) console.log(`[residency] released ${released} in-flight cop${released === 1 ? 'y' : 'ies'} for immediate reclaim`);
  return released;
}

// ── Auto-residency ──────────────────────────────────────────────────────────
//
// A create in a region that does not hold its template used to stop at a 409
// telling an operator to run the admin copy. A client that places by region —
// Kortix's `us_region` flag — would then need that operator for every template
// it ever builds, and Kortix builds one per commit. So the create path now asks
// for the copy itself (requestResidency) and answers 409 `replicating` with a
// retry hint; the copy runs here, in the background.
//
// One copy at a time per control plane, on purpose: two copies into the US
// bucket at once were seen failing on 2026-09-29 ("an unexpected error has
// occurred" from the store while another template's copy ran). A fresh
// `replicating` row means another process is already on it — the admin
// endpoint, or the other deploy colour — and is left alone. A row that stopped
// moving (the process died mid-copy) or failed is retried; the copy resumes,
// because chunks already in the target are skipped.

/** How often a live copy re-stamps its row's updated_at, whatever its chunk cadence. */
export const HEARTBEAT_MS = 20_000;
/** A `replicating` row not re-stamped for this long belongs to a dead process
 *  and is reclaimed: six missed heartbeats. Was 10 minutes while liveness rode
 *  on the chunk cadence alone. */
export const STALE_REPLICATING_MS = 2 * 60_000;
/** A live copy that completes no chunk or object for this long is failed (a
 *  hung store call), so it neither heart-beats forever nor blocks the queue. */
export const STALLED_COPY_MS = 10 * 60_000;
/** A failed copy is retried by the next create after this long, not sooner. */
export const FAILED_RETRY_MS = 2 * 60_000;

export type AutoResidency =
  | 'queued'        // this control plane copies it (queued, or copying right now)
  | 'copying'       // another process is copying it, and making progress
  | 'cooling_down'  // it failed a moment ago; the next create after FAILED_RETRY_MS retries
  | 'unavailable';  // this control plane cannot copy it (legacy template, or it lacks one of the buckets)

type Replicate = (tpl: TemplateLike, region: string) => Promise<ReplicateResult>;

/**
 * Called once a copy into `region` has published `ready`, to warm the template
 * on that region's hosts before the first create asks for it. Registered by
 * templatePrewarm.ts when it loads (the control plane loads it at startup), so
 * this module neither imports the prewarm path nor triggers it in a process or
 * test that never prewarms.
 */
export type ResidencyArrival = (templateId: string, region: string) => Promise<unknown>;
let onArrival: ResidencyArrival | null = null;
export function onResidencyArrival(fn: ResidencyArrival | null): void { onArrival = fn; }

/** Never awaited by the queue and never able to fail the copy that succeeded. */
function announceArrival(templateId: string, region: string): void {
  const fn = onArrival;
  if (!fn) return;
  Promise.resolve()
    .then(() => fn(templateId, region))
    .then((r: any) => {
      if (r && typeof r === 'object' && 'status' in r) {
        console.log(`[residency] ${templateId} → ${region}: prewarm ${r.status}${r.hostId ? ` on ${r.hostId}` : ''}`);
      }
    })
    .catch((e: unknown) => {
      console.warn(`[residency] ${templateId} → ${region}: prewarm not queued: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`);
    });
}
const pending: Array<{ tpl: TemplateLike; region: string }> = [];
const pendingKeys = new Set<string>();
let draining: Promise<void> | null = null;

/**
 * The home buckets this control plane can copy a template out of into
 * `target`: every bucket it holds credentials for (its own and the peer),
 * other than the target, and none when it cannot write the target.
 */
export function copyableHomes(target: string): string[] {
  const buckets = [s3Cfg(), peerS3Cfg()].filter((c): c is S3Cfg => !!c).map((c) => c.bucket);
  if (!buckets.includes(target)) return [];
  return [...new Set(buckets.filter((b) => b !== target))];
}

/** Can this control plane copy from `home` into `target`? Both must be configured here. */
function canCopy(home: string | null, target: string): boolean {
  return !!home && copyableHomes(target).includes(home);
}

/**
 * Called by the create path with the residency it was refused on. Never awaits
 * the copy. Returns what the caller should tell the client.
 */
export function requestResidency(
  tpl: TemplateLike,
  residency: Extract<Residency, { resident: false }>,
  opts: { now?: number; replicate?: Replicate; canCopy?: (home: string | null, target: string) => boolean } = {},
): AutoResidency {
  if (!tpl.manifestS3Key) return 'unavailable';
  const home = tpl.manifestS3Bucket ?? bucketForRegion(publicRegionForDatacenter(tpl.region)) ?? s3Cfg()?.bucket ?? null;
  if (!(opts.canCopy ?? canCopy)(home, residency.bucket)) return 'unavailable';

  const key = `${tpl.id}:${residency.region}`;
  if (pendingKeys.has(key)) return 'queued';
  const now = opts.now ?? Date.now();
  const age = residency.updatedAt ? now - Date.parse(residency.updatedAt) : Infinity;
  if (residency.state === 'replicating' && age < STALE_REPLICATING_MS) return 'copying';
  if (residency.state === 'failed' && age < FAILED_RETRY_MS) return 'cooling_down';

  pendingKeys.add(key);
  pending.push({ tpl, region: residency.region });
  drain(opts.replicate ?? replicateTemplate);
  return 'queued';
}

function drain(replicate: Replicate): void {
  if (draining) return;
  draining = (async () => {
    while (pending.length) {
      const { tpl, region } = pending.shift()!;
      try {
        const r = await replicate(tpl, region);
        if (r.status === 'copied') {
          console.log(`[residency] ${tpl.id} → ${region}: ready in ${r.ms}ms (${r.chunksCopied} chunks copied, ${r.chunksSkipped} already there, of ${r.chunksTotal} distinct in ${r.manifestEntries} manifest entries; ${r.bytesCopied} bytes)`);
          // Only a copy THIS attempt completed: already_ready, superseded and
          // not_claimed published nothing new, and a failure threw above.
          announceArrival(tpl.id, region);
        } else {
          console.log(`[residency] ${tpl.id} → ${region}: ${r.status}`);
        }
      } catch (e: unknown) {
        // replicateTemplate recorded `failed` with the reason; the next create
        // after FAILED_RETRY_MS asks again and the copy resumes.
        console.warn(`[residency] ${tpl.id} → ${region}: copy failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`);
      } finally {
        pendingKeys.delete(`${tpl.id}:${region}`);
      }
    }
  })().finally(() => { draining = null; });
}

// ── Follow the org ──────────────────────────────────────────────────────────
//
// requestResidency starts a copy only when a create or prepare asks for it, so
// the first create of every new template in a region paid the whole copy. A
// self-host 2026-10-17: its template rebuilt at 19:00:33, the first us-east
// create came 4 s later and was refused `replicating` 7 times (79.6 s).
//
// An org that boots sandboxes in this region will boot its next template here
// too. So each cycle queues the copy of every template that org built in the
// last day, the moment it is ready, before any create asks.

/** An org counts as booting here if it created a sandbox here within this window. */
export const FOLLOW_ORG_WINDOW = '7 days';
/** Templates younger than this are followed; older ones wait for a create, as before. */
export const FOLLOW_TEMPLATE_WINDOW = '24 hours';

/**
 * Queue the copy into this control plane's region of each recent, ready
 * template whose org created a sandbox here recently. Inert without a regional
 * bucket. The queue copies one template at a time and skips chunks the target
 * already has. Returns how many copies it queued.
 */
export async function followOrgsIntoRegion(
  opts: { request?: typeof requestResidency } = {},
): Promise<number> {
  const region = publicRegionForDatacenter(PT_REGION);
  const regional = region ? bucketForRegion(region) : null;
  if (!region || !regional) return 0;
  // Only a template this control plane can copy is worth reading. EU prod
  // holds no peer bucket, so it can copy nothing in: every pass found the
  // same five us-east templates, requestResidency answered 'unavailable' for
  // each, and the scan behind them (EXISTS over each org's sandboxes, 8.7k
  // buffers) ran every reconciler tick on the request pool for nothing:
  // [db.background.slow] timed it over 1 s 72 times in a day, up to 7.9 s,
  // send to answer (2026-11-05). Uncopyable templates also filled the LIMIT
  // ahead of any copyable one.
  const homes = copyableHomes(regional);
  if (!homes.length) return 0;
  const { resident, home } = residencySql(sql`t`);
  const rows = await db.execute(sql`
    SELECT t.id, t.manifest_s3_key, t.manifest_s3_bucket, t.region
      FROM templates t
     WHERE t.state = 'ready'
       AND t.manifest_s3_key IS NOT NULL
       AND t.org_id IS NOT NULL
       AND t.created_at > NOW() - ${sql.raw(`INTERVAL '${FOLLOW_TEMPLATE_WINDOW}'`)}
       AND NOT ${resident}
       AND ${home} IN (${sql.join(homes.map((h) => sql`${h}`), sql`, `)})
       AND EXISTS (
         SELECT 1 FROM sandboxes s
          WHERE s.org_id = t.org_id
            AND s.created_at > NOW() - ${sql.raw(`INTERVAL '${FOLLOW_ORG_WINDOW}'`)}
            AND ${regionScope(sql`s.region`)}
       )
     ORDER BY t.created_at DESC
     LIMIT 20
  `) as Array<{ id: string; manifest_s3_key: string; manifest_s3_bucket: string | null; region: string | null }>;
  let queued = 0;
  for (const r of rows) {
    const tpl: TemplateLike = { id: r.id, manifestS3Key: r.manifest_s3_key, manifestS3Bucket: r.manifest_s3_bucket, region: r.region };
    const residency = await residencyFor(tpl, region);
    if (residency.resident) continue;
    if ((opts.request ?? requestResidency)(tpl, residency) === 'queued') queued++;
  }
  if (queued) console.log(`[residency] following orgs into ${region}: queued ${queued} template cop${queued === 1 ? 'y' : 'ies'}`);
  return queued;
}

/** Resolves when the background queue is empty. Tests only. */
export function residencyQueueIdle(): Promise<void> {
  return draining ?? Promise.resolve();
}
