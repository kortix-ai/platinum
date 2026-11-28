// A region's sweep must count the templates COPIED into its bucket as roots.
//
// THE FAILURE THIS PREVENTS
// replicateTemplate() copies a template built in one region into another
// region's bucket, at the same keys, and marks its template_regions row ready.
// The live set kept only templates BUILT in the sweeping control plane's
// region, so the copy's manifest was no root of the bucket it sits in: the
// sweep there quarantined the copy's chunks, and the trash purge then deleted
// them. A create in that region later failed with "chunk fetch ... The
// specified key does not exist".
//
// And a copy that SKIPPED a chunk the target already held left that chunk as
// it was. A sweep that had judged it unreferenced before the copy existed
// (nothing in that bucket named it) still moved it: a HEAD does not change
// LastModified, which is what the sweep re-checks before it moves anything.
//
// These run the real copy (replicateTemplate, against this database's
// template_regions) and the real sweep (runCasChunkGc, dry run) over an
// in-memory bucket, scoped as the us-east control plane.

import { expect, beforeAll, afterAll, describe, mock, test } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeTemplate } from './test/factories';

const REGIONS = {
  'eu-west': { label: 'EU', datacenters: ['eu-west', 'fr-par', 'nl-ams'], bucket: 'bkt-eu' },
  'us-east': { label: 'US', datacenters: ['us-east'], bucket: 'bkt-us' },
};
const realConfig = await import('./config');
mock.module('./config', () => ({
  ...realConfig,
  cfgJson: (key: string) => (key === realConfig.K.REGIONS ? REGIONS : realConfig.cfgJson<unknown>(key)),
}));
const realRegions = await import('./regions');
mock.module('./regions', () => ({ ...realRegions, myDatacenters: () => ['us-east'] }));

const DAY = 24 * 60 * 60 * 1000;
type Obj = { body: Uint8Array; mtime: number };

/** An S3 bucket in memory: the surface both the copy and the sweep use. */
function bucket(name: string) {
  const objs = new Map<string, Obj>();
  const touched: string[] = [];
  const written: string[] = [];
  const bytesOf = (d: ArrayBuffer | Uint8Array | string) =>
    typeof d === 'string' ? new TextEncoder().encode(d) : d instanceof Uint8Array ? d : new Uint8Array(d);
  const need = (key: string) => { const o = objs.get(key); if (!o) throw new Error(`NoSuchKey: ${key}`); return o; };
  return {
    name, objs, touched, written,
    put(key: string, body: string, ageMs = 0) { objs.set(key, { body: bytesOf(body), mtime: Date.now() - ageMs }); },
    age(key: string, ms: number) { need(key).mtime = Date.now() - ms; },
    file(key: string) {
      return {
        exists: async () => objs.has(key),
        stat: async () => { const o = need(key); return { lastModified: new Date(o.mtime), size: o.body.byteLength, etag: `"${key}"` }; },
        arrayBuffer: async () => { const b = need(key).body; return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer; },
        text: async () => new TextDecoder().decode(need(key).body),
        presign: () => `http://127.0.0.1:${server.port}/${name}/${key}`,
      };
    },
    async write(key: string, data: ArrayBuffer | Uint8Array | string) {
      objs.set(key, { body: bytesOf(data), mtime: Date.now() }); written.push(key);
    },
    async delete(key: string) { objs.delete(key); },
    async touch(key: string) { need(key).mtime = Date.now(); touched.push(key); },
    async list(o: { prefix: string; startAfter?: string; maxKeys?: number; continuationToken?: string }) {
      const keys = [...objs.keys()].filter((k) => k.startsWith(o.prefix) && (o.startAfter === undefined || k > o.startAfter)).sort();
      const page = keys.slice(0, o.maxKeys ?? 1000);
      return {
        contents: page.map((key) => ({ key, size: objs.get(key)!.body.byteLength, lastModified: new Date(objs.get(key)!.mtime) })),
        isTruncated: keys.length > page.length,
      };
    },
  };
}
const eu = bucket('bkt-eu');
const us = bucket('bkt-us');

// The sweep reads manifests by presigned GET with strict range framing.
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
  const [, b, ...rest] = decodeURIComponent(new URL(req.url).pathname).split('/');
  const o = (b === 'bkt-us' ? us : eu).objs.get(rest.join('/'));
  // Rows other files left in this database are in scope too; they name nothing here.
  const body = o?.body ?? new TextEncoder().encode(JSON.stringify({ chunks: [] }));
  return new Response(body, { status: 206, headers: {
    'content-length': String(body.byteLength), 'content-range': `bytes 0-${body.byteLength - 1}/${body.byteLength}`,
  } });
} });

const US_CFG = { bucket: 'bkt-us', prefix: 'p', endpoint: 'http://127.0.0.1:9', access: 'a', secret: 's', region: 'r' };
const realS3 = await import('./s3');
mock.module('./s3', () => ({ ...realS3, s3Cfg: () => US_CFG, makeClient: () => us }));

const { liveTemplates, runCasChunkGc, statMtimeMs, quarantineChunk, quarantineChunkCopyOnly, __setCopyImpl, DEDUP_REFRESH_MAX_AGE_MS } = await import('./casGC');
const { replicateTemplate, CLAIM_REFRESH_MAX_AGE_MS } = await import('./templateResidency');

const sha = (c: string) => c.repeat(64);
const chunkKey = (s: string) => `p/chunks/${s.slice(0, 2)}/${s}`;
let pg: ReturnType<typeof postgres> | null = null;
const tplIds: string[] = [];

/** A template built in the EU (nl-ams) whose objects are in the EU bucket. */
async function euTemplate(chunks: string[]): Promise<{ id: string; key: string }> {
  const id = await makeTemplate(pg!, { region: 'nl-ams' });
  tplIds.push(id);
  const key = `p/templates/${id}/manifest.json`;
  await pg!`UPDATE templates SET manifest_s3_key = ${key}, manifest_s3_bucket = 'bkt-eu' WHERE id = ${id}`;
  eu.put(key, JSON.stringify({ version: 1, chunks }));
  for (const c of chunks) eu.put(chunkKey(c), `bytes of ${c.slice(0, 4)}`, 30 * DAY);
  return { id, key };
}

const copyToUs = (t: { id: string; key: string }) =>
  replicateTemplate({ id: t.id, manifestS3Key: t.key, manifestS3Bucket: 'bkt-eu', region: 'nl-ams' }, 'us-east',
    { source: eu, target: us }, { sleep: async () => {} });

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
});
afterAll(async () => {
  server.stop(true);
  __setCopyImpl(null);
  if (!pg) return;
  for (const id of tplIds) await pg`DELETE FROM templates WHERE id = ${id}`;
  await pg.end();
});

describe('a ready copy is a root of the bucket it was copied into', () => {
  dbTest('the US sweep reads the copy\'s manifest and keeps its chunks', async () => {
    const A = sha('a'), B = sha('b'), ORPHAN = sha('c');
    const t = await euTemplate([A, B]);
    us.put(chunkKey(ORPHAN), 'nothing names me', 30 * DAY);

    // Before the copy, US has nothing of it and the US live set does not name it.
    expect((await liveTemplates(pg!, ['us-east'], 'bkt-us')).map((r: any) => r.key)).not.toContain(t.key);

    expect((await copyToUs(t)).status).toBe('copied');
    expect((await pg!`SELECT state, bucket FROM template_regions WHERE template_id = ${t.id}`)[0])
      .toMatchObject({ state: 'ready', bucket: 'bkt-us' });
    // The copy is old now, as it would be days after it was made.
    us.age(chunkKey(A), 30 * DAY); us.age(chunkKey(B), 30 * DAY);

    const keys = (await liveTemplates(pg!, ['us-east'], 'bkt-us')).map((r: any) => r.key);
    expect(keys).toContain(t.key);
    // ...for the bucket that holds the copy only.
    expect((await liveTemplates(pg!, ['us-east'], 'bkt-other')).map((r: any) => r.key)).not.toContain(t.key);

    const r = await runCasChunkGc({ dryRun: true });
    expect(r.ran).toBe(true);
    // Exactly the chunk nothing names. Before: A and B as well.
    expect(r.orphans).toBe(1);
    expect(r.skippedFresh).toBe(0);
  });

  dbTest('a copy still replicating is not read (its manifest is not there yet)', async () => {
    const t = await euTemplate([sha('d')]);
    await pg!`INSERT INTO template_regions (template_id, region, bucket, manifest_key, state)
              VALUES (${t.id}, 'us-east', 'bkt-us', ${t.key}, 'replicating')`;
    expect((await liveTemplates(pg!, ['us-east'], 'bkt-us')).map((r: any) => r.key)).not.toContain(t.key);
  });
});

describe('a chunk the copy skips is claimed, not just observed', () => {
  test('the copy claims by the same age rule as a writer\'s dedup hit', () => {
    // Both rest on the sweep classifying only chunks >= 48 h old (casGC.ts).
    expect(CLAIM_REFRESH_MAX_AGE_MS).toBe(DEDUP_REFRESH_MAX_AGE_MS);
  });

  dbTest('a chunk the sweep classified before the copy existed is not moved after it', async () => {
    const X = sha('e'), Y = sha('f');
    // X is already in the US bucket (another template once used it), old, and
    // nothing there references it: an orphan by every rule the sweep has.
    us.put(chunkKey(X), `bytes of ${X.slice(0, 4)}`, 30 * DAY);
    const t = await euTemplate([X, Y]);

    // The sweep lists and classifies X...
    const before = await runCasChunkGc({ dryRun: true });
    expect(before.orphans).toBeGreaterThanOrEqual(1);
    const classifiedAt = await statMtimeMs(us, chunkKey(X));
    expect(classifiedAt).not.toBeNull();

    // ...then the copy runs. X is present, so it is skipped, but claimed in place.
    const r = await copyToUs(t);
    if (r.status !== 'copied') throw new Error(`copy: ${r.status}`);
    expect(r.chunksSkipped).toBe(1);
    expect(us.touched).toEqual([chunkKey(X)]);
    expect(us.written).not.toContain(chunkKey(X));

    // ...and the move the sweep already decided on is refused, on both paths.
    __setCopyImpl(async (_b, src, dst) => { await us.write(dst, await us.file(src).arrayBuffer()); return { etag: null }; });
    expect(await quarantineChunkCopyOnly(us, chunkKey(X), 'p/chunks-trash/', US_CFG, classifiedAt)).toBe(false);
    expect(await quarantineChunk(us, chunkKey(X), us.objs.get(chunkKey(X))!.body.byteLength, 'p/chunks-trash/', US_CFG, classifiedAt))
      .toBe(false);
    expect(us.objs.has(chunkKey(X))).toBe(true);
  });

  dbTest('a skipped chunk younger than a day is left alone; one that cannot be claimed is copied', async () => {
    const YOUNG = sha('1'), STUCK = sha('2');
    us.put(chunkKey(YOUNG), 'young', 60 * 60 * 1000);
    us.put(chunkKey(STUCK), 'stuck', 30 * DAY);
    const t = await euTemplate([YOUNG, STUCK]);
    us.touched.length = 0; us.written.length = 0;
    const touch = us.touch;
    us.touch = async (key: string) => { if (key === chunkKey(STUCK)) throw new Error('CopyObject HTTP 503'); return touch(key); };
    try {
      const r = await copyToUs(t);
      if (r.status !== 'copied') throw new Error(`copy: ${r.status}`);
      expect(us.touched).toEqual([]);                      // YOUNG: within the sweep's blind margin
      expect(us.written).toContain(chunkKey(STUCK));       // STUCK: the bytes, fresh
      expect(us.written).not.toContain(chunkKey(YOUNG));
      expect(r.chunksSkipped).toBe(1);
      expect(r.chunksCopied).toBe(1);
    } finally {
      us.touch = touch;
    }
  });
});
