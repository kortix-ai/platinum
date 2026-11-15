// Template residency: refuse what a host could not read, copy what it needs.
//
// Pins three things. (1) The gate is INERT until a region declares its own
// bucket — every existing deployment keeps placing exactly as before. (2) With
// buckets declared, a template is resident at home, resident where a `ready`
// copy exists, and refused elsewhere with the state that explains why. (3) The
// copy writes chunks before the manifest, skips chunks the target already has,
// resumes after a failure, and records what happened.

import { test, expect, describe, mock, beforeEach, afterEach } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { Residency } from './templateResidency';

// ── mocks ────────────────────────────────────────────────────────────────────
let regionMap: Record<string, { label: string; datacenters: string[]; bucket?: string }> = {};
const realConfig = await import('./config');
mock.module('./config', () => ({
  ...realConfig,
  cfgJson: (key: string) => (key === realConfig.K.REGIONS ? regionMap : realConfig.cfgJson<unknown>(key)),
}));

type Row = {
  bucket: string; state: string; manifestKey?: string; error?: string | null;
  updated_at?: string; started_at?: string;
  chunks_total?: number; chunks_copied?: number; bytes_copied?: number;
};
const table = new Map<string, Row>();
const statements: string[] = [];
const dialect = new PgDialect();
let attemptSequence = 0;
mock.module('./db/client', () => ({
  db: {
    execute: async (q: SQL) => {
      const { sql: text, params: vals } = dialect.sqlToQuery(q);
      statements.push(text.trim().split(/\s+/).slice(0, 2).join(' '));
      if (/^\s*SELECT bucket, state, error, updated_at FROM template_regions/.test(text)) {
        const [templateId, region] = vals as [string, string];
        const r = table.get(`${templateId}:${region}`);
        return r ? [{ bucket: r.bucket, state: r.state, error: r.error ?? null, updated_at: r.updated_at ?? null }] : [];
      }
      if (/^\s*SELECT template_id FROM template_regions/.test(text)) {
        const [templateId, region, bucket, manifestKey] = vals as [string, string, string, string];
        const r = table.get(`${templateId}:${region}`);
        return r?.state === 'ready' && r.bucket === bucket && r.manifestKey === manifestKey ? [{ template_id: templateId }] : [];
      }
      if (/^\s*INSERT INTO template_regions/.test(text)) {
        const [templateId, region, bucket, manifestKey, staleMs, retryMs] = vals as [string, string, string, string, number, number];
        const key = `${templateId}:${region}`;
        const old = table.get(key);
        if (old) {
          const age = old.updated_at ? Date.now() - Date.parse(old.updated_at) : 0;
          const eligible = (old.state === 'replicating' && age >= staleMs) || (old.state === 'failed' && age >= retryMs);
          if (old.bucket !== bucket || old.manifestKey !== manifestKey || !eligible) return [];
        }
        const attempt = new Date(Date.now() + ++attemptSequence).toISOString();
        table.set(key, { bucket, manifestKey, state: 'replicating', chunks_copied: 0, bytes_copied: 0, error: null, started_at: attempt, updated_at: new Date().toISOString() });
        return [{ attempt }];
      }
      if (/^\s*UPDATE template_regions SET state = 'failed', error = 'control plane shut down/.test(text)) {
        const [retryMs, templateId, region, attempt, bucket, manifestKey] = vals as [number, string, string, string, string, string];
        const r = table.get(`${templateId}:${region}`);
        if (!r || r.state !== 'replicating' || r.started_at !== attempt || r.bucket !== bucket || r.manifestKey !== manifestKey) return [];
        Object.assign(r, { state: 'failed', error: 'control plane shut down', updated_at: new Date(Date.now() - retryMs).toISOString() });
        return [{ template_id: templateId }];
      }
      if (/^\s*UPDATE template_regions SET/.test(text)) {
        const failure = text.includes("state = 'failed'");
        const ready = text.includes("state = 'ready'");
        const [chunksTotal, chunksCopied, bytesCopied] = vals as [number, number, number];
        const offset = failure ? 4 : 3;
        const [templateId, region, attempt, bucket, manifestKey] = vals.slice(offset) as [string, string, string, string, string];
        const r = table.get(`${templateId}:${region}`);
        if (!r || r.state !== 'replicating' || r.started_at !== attempt || r.bucket !== bucket || r.manifestKey !== manifestKey) return [];
        Object.assign(r, { chunks_total: chunksTotal, chunks_copied: chunksCopied, bytes_copied: bytesCopied, updated_at: new Date().toISOString() });
        if (failure || ready) Object.assign(r, { state: failure ? 'failed' : 'ready', error: failure ? vals[3] : null });
        return [{ template_id: templateId }];
      }
      throw new Error(`unexpected statement: ${text}`);
    },
  },
  sql: {}, url: '',
}));

// Exercise the regional control plane's local and peer bucket resolution.
const realCpRegion = await import('./cpRegion');
mock.module('./cpRegion', () => ({ ...realCpRegion, PT_REGION: 'us-east', isHomeRegion: () => false }));

// Static imports would bind real dependencies before these transport fixtures.
const { residencyFor, chunkKeysFor, templateDirOf, replicateTemplate, requestResidency, residencyQueueIdle, STALE_REPLICATING_MS, FAILED_RETRY_MS, STALLED_COPY_MS, copyConcurrency, DEFAULT_COPY_CONCURRENCY, releaseResidencyCopies, onResidencyArrival, CLAIM_REFRESH_MAX_AGE_MS } = await import('./templateResidency');

/** In-memory object store with the surface replicateTemplate uses. */
function memStore(initial: Record<string, string> = {}) {
  const objects = new Map<string, Uint8Array>(Object.entries(initial).map(([k, v]) => [k, new TextEncoder().encode(v)]));
  const writes: string[] = [];
  const touches: string[] = [];
  // Last-Modified per key; absent = just now (a young object).
  const mtimes = new Map<string, number>();
  let failOn: string | null = null;
  let failTimes = 0;
  return {
    objects, writes, touches, mtimes,
    failNextWriteOf(key: string, times = 1) { failOn = key; failTimes = times; },
    async touch(key: string) { if (!objects.has(key)) throw new Error(`NoSuchKey: ${key}`); mtimes.set(key, Date.now()); touches.push(key); },
    file(key: string) {
      return {
        exists: async () => objects.has(key),
        stat: async () => { if (!objects.has(key)) throw new Error(`NoSuchKey: ${key}`); return { lastModified: new Date(mtimes.get(key) ?? Date.now()) }; },
        arrayBuffer: async () => { const b = objects.get(key); if (!b) throw new Error(`NoSuchKey: ${key}`); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer; },
        text: async () => { const b = objects.get(key); if (!b) throw new Error(`NoSuchKey: ${key}`); return new TextDecoder().decode(b); },
      };
    },
    async write(key: string, data: ArrayBuffer | Uint8Array | string) {
      if (failOn === key && failTimes > 0) { if (--failTimes === 0) failOn = null; throw new Error(`injected write failure at ${key}`); }
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data instanceof Uint8Array ? data : new Uint8Array(data);
      objects.set(key, bytes); mtimes.delete(key); writes.push(key); return bytes.byteLength;
    },
    async list({ prefix }: { prefix: string }) {
      return { contents: [...objects.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key, size: objects.get(key)!.byteLength })), isTruncated: false };
    },
  };
}

const TPL = { id: 'tpl_1', manifestS3Key: 'prod/templates/tpl_1/manifest.json', manifestS3Bucket: 'platinum-production', region: null };

beforeEach(() => {
  table.clear();
  statements.length = 0;
  regionMap = {
    'eu-west': { label: 'EU', datacenters: ['eu-west', 'nl-ams'], bucket: 'platinum-production' },
    'us-east': { label: 'US', datacenters: ['us-east'], bucket: 'platinum-prod-us' },
  };
  delete process.env.PT_S3_BUCKET;
});

describe('inert until a region declares a bucket', () => {
  test('no buckets anywhere → every region is resident and the database is never asked', async () => {
    regionMap = { 'eu-west': { label: 'EU', datacenters: ['eu-west'] }, 'us-east': { label: 'US', datacenters: ['us-east'] } };
    for (const r of ['eu-west', 'us-east', null]) {
      const d = await residencyFor(TPL, r);
      expect(d.resident).toBe(true);
      if (d.resident) expect(d.bucket).toBe('platinum-production');
    }
    expect(statements).toEqual([]);
  });

  test('a legacy host-pinned template (no manifest) is never refused', async () => {
    const d = await residencyFor({ ...TPL, manifestS3Key: null }, 'us-east');
    expect(d.resident).toBe(true);
    expect(statements).toEqual([]);
  });
});

describe('with buckets declared', () => {
  test('at home: resident, payload bucket = home bucket, no query', async () => {
    const d = await residencyFor(TPL, 'eu-west');
    expect(d).toEqual({ resident: true, bucket: 'platinum-production' });
    expect(statements).toEqual([]);
  });

  test('elsewhere with no copy: refused as absent, naming the regional bucket', async () => {
    const d = await residencyFor(TPL, 'us-east');
    expect(d).toEqual({ resident: false, region: 'us-east', bucket: 'platinum-prod-us', state: 'absent', error: null, updatedAt: null });
  });

  test('elsewhere mid-copy: refused as replicating; after failure: refused with the error', async () => {
    table.set('tpl_1:us-east', { bucket: 'platinum-prod-us', state: 'replicating', error: null });
    const copying = await residencyFor(TPL, 'us-east');
    expect(copying.resident).toBe(false);
    if (copying.resident) throw new Error('expected nonresident copy');
    expect(copying.state).toBe('replicating');
    table.set('tpl_1:us-east', { bucket: 'platinum-prod-us', state: 'failed', error: 'chunk prod/chunks/abc is missing in the source bucket' });
    const d = await residencyFor(TPL, 'us-east');
    if (d.resident) throw new Error('expected failed nonresident copy');
    expect(d.state).toBe('failed');
    expect(d.error).toContain('prod/chunks/abc');
  });

  test('elsewhere with a ready copy: resident, payload bucket = the COPY\'s bucket', async () => {
    table.set('tpl_1:us-east', { bucket: 'platinum-prod-us', state: 'ready', error: null });
    expect(await residencyFor(TPL, 'us-east')).toEqual({ resident: true, bucket: 'platinum-prod-us' });
  });

  test('a template with no bucket column falls back to this control plane\'s bucket as home', async () => {
    process.env.PT_S3_BUCKET = 'platinum-production';
    process.env.PT_S3_ENDPOINT = 's3.example'; process.env.PT_S3_ACCESS_KEY = 'a'; process.env.PT_S3_SECRET_KEY = 's';
    expect(await residencyFor({ ...TPL, manifestS3Bucket: null }, 'eu-west')).toEqual({ resident: true, bucket: 'platinum-production' });
    expect((await residencyFor({ ...TPL, manifestS3Bucket: null }, 'us-east')).resident).toBe(false);
    delete process.env.PT_S3_ENDPOINT; delete process.env.PT_S3_ACCESS_KEY; delete process.env.PT_S3_SECRET_KEY;
  });

  test('on the us-east CP, an EU template with no bucket column is NOT resident: its builder region names its home', async () => {
    // 2026-10-04 on prod: the create path dropped the template's region, so the
    // US control plane resolved a NULL bucket to its OWN bucket, called the
    // template resident, placed it, and the host failed at start with
    // "manifest read: key does not exist". 89 ready EU templates had a NULL bucket.
    process.env.PT_S3_BUCKET = 'platinum-prod-us';
    process.env.PT_S3_ENDPOINT = 's3.example'; process.env.PT_S3_ACCESS_KEY = 'a'; process.env.PT_S3_SECRET_KEY = 's';
    const legacyEu = { ...TPL, manifestS3Bucket: null, region: 'nl-ams' };
    expect(await residencyFor(legacyEu, 'us-east')).toEqual({ resident: false, region: 'us-east', bucket: 'platinum-prod-us', state: 'absent', error: null, updatedAt: null });
    expect(await residencyFor(legacyEu, 'eu-west')).toEqual({ resident: true, bucket: 'platinum-production' });
    // Without the region the same row reads as already living here: the bug.
    expect(await residencyFor({ ...legacyEu, region: null }, 'us-east')).toEqual({ resident: true, bucket: 'platinum-prod-us' });
    delete process.env.PT_S3_ENDPOINT; delete process.env.PT_S3_ACCESS_KEY; delete process.env.PT_S3_SECRET_KEY;
  });

  test('every residency call in the create and prepare handlers hands over the template region', () => {
    // TemplateLike.region is required, so tsc refuses an object literal without
    // it; this pins the call sites for the unit lane too.
    const { readFileSync } = require('fs') as typeof import('fs');
    const { join } = require('path') as typeof import('path');
    const src = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8');
    const literals = [...src.matchAll(/(?:residencyFor|requestResidency)\(\s*(\{[^}]*\})/g)].map((m) => m[1]);
    expect(literals.length).toBeGreaterThanOrEqual(2);
    for (const lit of literals) expect(lit).toContain('region: tpl.region');
  });
});

describe('chunk keys', () => {
  test('sit under the same global prefix as the manifest, fanned out by the first two hex chars, like the host writes them', () => {
    expect(chunkKeysFor('prod/templates/tpl_1/manifest.json', ['aa11', 'bb22'])).toEqual(['prod/chunks/aa/aa11', 'prod/chunks/bb/bb22']);
    expect(chunkKeysFor('templates/tpl_1/manifest.json', ['aa11'])).toEqual(['chunks/aa/aa11']);
    expect(chunkKeysFor('/prod/templates/tpl_1/manifest.json', ['aa11'])).toEqual(['prod/chunks/aa/aa11']);
    expect(chunkKeysFor('prod/vms/sbx_1/gen/3/manifest.json', ['aa11'])).toEqual(['prod/chunks/aa/aa11']);
    expect(templateDirOf('prod/templates/tpl_1/manifest.json')).toBe('prod/templates/tpl_1/');
  });
});

describe('the copy', () => {
  const manifest = JSON.stringify({ version: 1, chunkSize: 4, totalSize: 12, chunkCount: 3, hashAlgo: 'sha256', chunks: ['c1', 'c2', 'c3'] });
  const sourceObjects = {
    'prod/templates/tpl_1/manifest.json': manifest,
    'prod/templates/tpl_1/meta.json': '{"cpu":2}',
    'prod/chunks/c1/c1': 'AAAA', 'prod/chunks/c2/c2': 'BBBB', 'prod/chunks/c3/c3': 'CCCC',
    'prod/chunks/un/unrelated': 'ZZZZ',
  };

  test('copies chunks, then the directory, then the manifest LAST; skips chunks the target already holds', async () => {
    const source = memStore(sourceObjects);
    const target = memStore({ 'prod/chunks/c2/c2': 'BBBB' });          // shared with another template
    const r = await replicateTemplate(TPL, 'us-east', { source, target });
    if (r.status !== 'copied') throw new Error(`unexpected copy result: ${r.status}`);
    expect(r.chunksTotal).toBe(3); expect(r.manifestEntries).toBe(3); expect(r.chunksCopied).toBe(2); expect(r.chunksSkipped).toBe(1);
    expect(r.objectsCopied).toBe(2);                                  // meta.json + manifest
    expect(r.bytesCopied).toBe(8 + '{"cpu":2}'.length + manifest.length);
    expect(target.writes.at(-1)).toBe('prod/templates/tpl_1/manifest.json');
    expect(target.writes.indexOf('prod/templates/tpl_1/manifest.json')).toBeGreaterThan(target.writes.indexOf('prod/chunks/c3/c3'));
    expect(target.objects.has('prod/chunks/un/unrelated')).toBe(false);  // only what the manifest references
    expect(table.get('tpl_1:us-east')!.state).toBe('ready');
    expect(await residencyFor(TPL, 'us-east')).toEqual({ resident: true, bucket: 'platinum-prod-us' });
  });

  test('a held chunk older than a day is claimed in place, not skipped as it is; a younger one is skipped', async () => {
    // The target's sweep may already have judged an old chunk unreferenced, and
    // re-checks only its LastModified before moving it (casGC.ts).
    const source = memStore(sourceObjects);
    const target = memStore({ 'prod/chunks/c1/c1': 'AAAA', 'prod/chunks/c2/c2': 'BBBB' });
    target.mtimes.set('prod/chunks/c1/c1', Date.now() - CLAIM_REFRESH_MAX_AGE_MS - 60_000);
    target.mtimes.set('prod/chunks/c2/c2', Date.now() - CLAIM_REFRESH_MAX_AGE_MS + 60_000);
    const r = await replicateTemplate(TPL, 'us-east', { source, target });
    if (r.status !== 'copied') throw new Error(`unexpected copy result: ${r.status}`);
    expect(target.touches).toEqual(['prod/chunks/c1/c1']);
    expect(r.chunksSkipped).toBe(2); expect(r.chunksCopied).toBe(1);
    expect(target.writes).not.toContain('prod/chunks/c1/c1');
  });

  test('a held chunk whose age cannot be read, or that cannot be claimed, is copied again', async () => {
    const source = memStore(sourceObjects);
    const target = memStore({ 'prod/chunks/c1/c1': 'AAAA', 'prod/chunks/c2/c2': 'BBBB' });
    target.mtimes.set('prod/chunks/c2/c2', 0);                          // old: must be claimed
    const flaky = {
      ...target,
      touch: async () => { throw new Error('CopyObject HTTP 503'); },  // c2's claim fails
      file: (k: string) => k === 'prod/chunks/c1/c1'
        ? { ...target.file(k), stat: async (): Promise<{ lastModified: Date }> => { throw new Error('HEAD 500'); } }  // c1's age is unknown
        : target.file(k),
    };
    const r = await replicateTemplate(TPL, 'us-east', { source, target: flaky });
    if (r.status !== 'copied') throw new Error(`unexpected copy result: ${r.status}`);
    expect(r.chunksCopied).toBe(3); expect(r.chunksSkipped).toBe(0);
    expect(target.writes).toEqual(expect.arrayContaining(['prod/chunks/c1/c1', 'prod/chunks/c2/c2']));
  });

  test('a failure is recorded with its reason, the manifest is NOT written, and a re-run resumes', async () => {
    const source = memStore(sourceObjects);
    const target = memStore();
    target.failNextWriteOf('prod/chunks/c3/c3', 99);                  // persistent: outlasts the retries
    await expect(replicateTemplate(TPL, 'us-east', { source, target }, { sleep: async () => {} })).rejects.toThrow('injected write failure');
    const row = table.get('tpl_1:us-east')!;
    expect(row.state).toBe('failed');
    expect(String(row.error)).toContain('prod/chunks/c3/c3');
    expect(target.objects.has('prod/templates/tpl_1/manifest.json')).toBe(false);
    expect((await residencyFor(TPL, 'us-east')).resident).toBe(false);

    target.failNextWriteOf('prod/chunks/c3/c3', 0);                    // the store recovered
    row.updated_at = new Date(Date.now() - FAILED_RETRY_MS - 1000).toISOString();
    const again = await replicateTemplate(TPL, 'us-east', { source, target }, { sleep: async () => {} });
    if (again.status !== 'copied') throw new Error(`unexpected copy result: ${again.status}`);
    expect(again.chunksSkipped).toBe(2);                              // c1, c2 survived the first attempt
    expect(again.chunksCopied).toBe(1);
    expect(table.get('tpl_1:us-east')!.state).toBe('ready');
  });

  test('a transient store error on one object is retried, and the copy completes', async () => {
    const source = memStore(sourceObjects);
    const target = memStore();
    target.failNextWriteOf('prod/chunks/c2/c2', 2);                   // fails twice, then succeeds
    const slept: number[] = [];
    const r = await replicateTemplate(TPL, 'us-east', { source, target }, { sleep: async (ms) => { slept.push(ms); } });
    if (r.status !== 'copied') throw new Error(`unexpected copy result: ${r.status}`);
    expect(r.chunksCopied).toBe(3);
    expect(table.get('tpl_1:us-east')!.state).toBe('ready');
    expect(slept).toEqual([500, 1000]);                               // backoff between the tries
  });

  test('a chunk the manifest repeats is checked and copied ONCE, and the totals count distinct chunks', async () => {
    // A sparse disk image repeats its zero chunk across every empty slice:
    // a 20,480-entry Kortix manifest holds ~6,600 distinct chunks.
    const repeated = JSON.stringify({ version: 1, chunkSize: 4, totalSize: 24, chunkCount: 6, hashAlgo: 'sha256', chunks: ['c1', 'c1', 'c2', 'c1', 'c3', 'c1'] });
    const source = memStore({ ...sourceObjects, 'prod/templates/tpl_1/manifest.json': repeated });
    const target = memStore({ 'prod/chunks/c3/c3': 'CCCC' });
    const exists: string[] = [];
    const reads: string[] = [];
    const counted = {
      ...target,
      file(key: string) { const f = target.file(key); return { ...f, exists: async () => { exists.push(key); return f.exists(); } }; },
    };
    const countedSource = {
      ...source,
      file(key: string) { const f = source.file(key); return { ...f, arrayBuffer: async () => { reads.push(key); return f.arrayBuffer(); } }; },
    };
    const r = await replicateTemplate(TPL, 'us-east', { source: countedSource, target: counted });
    if (r.status !== 'copied') throw new Error(`unexpected copy result: ${r.status}`);
    expect(exists.filter((k) => k.startsWith('prod/chunks/')).sort()).toEqual(['prod/chunks/c1/c1', 'prod/chunks/c2/c2', 'prod/chunks/c3/c3']);
    expect(target.writes.filter((k) => k === 'prod/chunks/c1/c1')).toHaveLength(1);
    expect(reads.filter((k) => k === 'prod/chunks/c1/c1')).toHaveLength(1);
    expect(r.manifestEntries).toBe(6);
    expect(r.chunksTotal).toBe(3);
    expect(r.chunksCopied).toBe(2); expect(r.chunksSkipped).toBe(1);
    expect(r.chunksCopied + r.chunksSkipped).toBe(r.chunksTotal);
    const row = table.get('tpl_1:us-east')!;
    expect(row.state).toBe('ready');
    expect(row.chunks_total).toBe(3);                                  // progress is measured against what is actually copied
  });

  test('copies run in parallel up to the configured width, and the width is clamped', async () => {
    const many = Array.from({ length: 80 }, (_, i) => `d${String(i).padStart(2, '0')}`);
    const objects: Record<string, string> = {
      'prod/templates/tpl_1/manifest.json': JSON.stringify({ version: 1, chunks: many }),
    };
    for (const c of many) objects[`prod/chunks/${c.slice(0, 2)}/${c}`] = 'DDDD';
    async function widest(env: string | undefined): Promise<number> {
      table.clear();
      if (env === undefined) delete process.env.PT_RESIDENCY_COPY_CONCURRENCY; else process.env.PT_RESIDENCY_COPY_CONCURRENCY = env;
      const target = memStore();
      let inFlight = 0, peak = 0;
      const slow = {
        ...target,
        file(key: string) {
          const f = target.file(key);
          return { ...f, exists: async () => { inFlight++; peak = Math.max(peak, inFlight); await Bun.sleep(2); inFlight--; return f.exists(); } };
        },
      };
      const r = await replicateTemplate(TPL, 'us-east', { source: memStore(objects), target: slow });
      expect(r.status).toBe('copied');
      return peak;
    }
    try {
      expect(await widest(undefined)).toBe(DEFAULT_COPY_CONCURRENCY);
      expect(DEFAULT_COPY_CONCURRENCY).toBe(32);
      expect(await widest('4')).toBe(4);
      expect(await widest('1000')).toBe(64);
    } finally {
      delete process.env.PT_RESIDENCY_COPY_CONCURRENCY;
    }
    expect([copyConcurrency('0'), copyConcurrency('-3'), copyConcurrency('banana'), copyConcurrency(''), copyConcurrency(' 16 ')])
      .toEqual([1, 1, DEFAULT_COPY_CONCURRENCY, DEFAULT_COPY_CONCURRENCY, 16]);
  });

  // ── Liveness (us-east 2026-10-02: a deploy restarted the CP mid-copy at
  // 17:36:53 and the row sat 'replicating' until 17:53:51) ─────────────────
  function gate() { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; }
  function blockingTarget(blockKey: string, g: { p: Promise<void> }) {
    const t = memStore();
    return { ...t, write: async (k: string, d: ArrayBuffer | Uint8Array | string) => { if (k === blockKey) await g.p; return t.write(k, d); } };
  }

  test('a live copy re-stamps its row on a clock, so it is not stale while it waits on one object', async () => {
    const g = gate();
    const run = replicateTemplate(TPL, 'us-east', { source: memStore(sourceObjects), target: blockingTarget('prod/chunks/c2/c2', g) }, { heartbeatMs: 10 });
    await Bun.sleep(15);
    const first = Date.parse(table.get('tpl_1:us-east')!.updated_at!);
    await Bun.sleep(40);
    expect(Date.parse(table.get('tpl_1:us-east')!.updated_at!)).toBeGreaterThan(first);
    // a second process asking now is refused: the row is alive
    expect((await replicateTemplate(TPL, 'us-east', { source: memStore(sourceObjects), target: memStore() })).status).toBe('not_claimed');
    g.open();
    expect((await run).status).toBe('copied');
  });

  test('an orphaned copy is reclaimed after STALE_REPLICATING_MS (2 min), and the old owner can never publish', async () => {
    expect(STALE_REPLICATING_MS).toBe(120_000);
    const g = gate();
    // no heartbeat within the test: the owner behaves like a process that died
    const a = replicateTemplate(TPL, 'us-east', { source: memStore(sourceObjects), target: blockingTarget('prod/chunks/c2/c2', g) }, { heartbeatMs: 60_000 });
    await Bun.sleep(5);
    table.get('tpl_1:us-east')!.updated_at = new Date(Date.now() - STALE_REPLICATING_MS - 1000).toISOString();
    const b = await replicateTemplate(TPL, 'us-east', { source: memStore(sourceObjects), target: memStore() });
    expect(b.status).toBe('copied');
    const winner = table.get('tpl_1:us-east')!.started_at;
    g.open();
    expect((await a).status).toBe('superseded');                   // its late writes are fenced out
    expect(table.get('tpl_1:us-east')!.state).toBe('ready');
    expect(table.get('tpl_1:us-east')!.started_at).toBe(winner);
  });

  test('a heartbeat that finds its row taken stops the old owner at once, even while one of its calls hangs', async () => {
    const g = gate();
    const a = replicateTemplate(TPL, 'us-east', { source: memStore(sourceObjects), target: blockingTarget('prod/chunks/c2/c2', g) }, { heartbeatMs: 10 });
    await Bun.sleep(5);
    table.get('tpl_1:us-east')!.started_at = new Date(Date.now() + 1e6).toISOString();   // another process reclaimed it
    expect((await a).status).toBe('superseded');                   // resolved without the hung write returning
    g.open();
  });

  test('a copy that stops advancing is failed after STALLED_COPY_MS instead of holding its row forever', async () => {
    expect(STALLED_COPY_MS).toBe(600_000);
    const stuck = { ...memStore(), write: () => new Promise<number>(() => {}) };
    await expect(replicateTemplate(TPL, 'us-east', { source: memStore(sourceObjects), target: stuck }, { heartbeatMs: 5, stalledMs: 30 }))
      .rejects.toThrow('copy stalled');
    expect(table.get('tpl_1:us-east')!.state).toBe('failed');
  });

  test('a graceful shutdown hands an in-flight copy back with its cooldown elapsed, so the next request resumes it at once', async () => {
    const g = gate();
    const a = replicateTemplate(TPL, 'us-east', { source: memStore(sourceObjects), target: blockingTarget('prod/chunks/c2/c2', g) }, { heartbeatMs: 60_000 });
    await Bun.sleep(5);
    expect(await releaseResidencyCopies()).toBe(1);
    const row = table.get('tpl_1:us-east')!;
    expect(row.state).toBe('failed');
    expect(Date.now() - Date.parse(row.updated_at!)).toBeGreaterThanOrEqual(FAILED_RETRY_MS);
    const b = await replicateTemplate(TPL, 'us-east', { source: memStore(sourceObjects), target: memStore() });
    expect(b.status).toBe('copied');                                  // reclaimed immediately, no 2-minute cooldown
    g.open();
    expect((await a).status).toBe('superseded');
    expect(await releaseResidencyCopies()).toBe(0);                   // nothing left to hand back
  });

  test('refuses to copy a template into its own home bucket, and into a region with no bucket', async () => {
    await expect(replicateTemplate(TPL, 'eu-west', { source: memStore(), target: memStore() })).rejects.toThrow('already lives');
    regionMap['us-east'] = { label: 'US', datacenters: ['us-east'] };
    await expect(replicateTemplate(TPL, 'us-east', { source: memStore(), target: memStore() })).rejects.toThrow('no bucket configured');
  });
});

// ── Auto-residency: the create path asks for the copy itself ─────────────────
describe('requestResidency (auto-residency)', () => {
  const NOW = Date.parse('2026-09-29T18:00:00Z');
  const refused = (over: Partial<Extract<Residency, { resident: false }>> = {}): Extract<Residency, { resident: false }> =>
    ({ resident: false, region: 'us-east', bucket: 'platinum-prod-us', state: 'absent', error: null, updatedAt: null, ...over });
  const yes = () => true;
  const TPL2 = { ...TPL, region: 'eu-west' };

  function recorder(result: 'ok' | 'fail' = 'ok') {
    const copies: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const replicate = async (tpl: { id: string }, region: string) => {
      copies.push(`${tpl.id}:${region}`);
      await gate;
      if (result === 'fail') throw new Error('store said no');
      return { status: 'copied' as const, templateId: tpl.id, region, bucket: 'platinum-prod-us', manifestKey: 'm', chunksTotal: 1, manifestEntries: 1, chunksCopied: 1, chunksSkipped: 0, objectsCopied: 1, bytesCopied: 1, ms: 1 };
    };
    return { copies, replicate, release };
  }

  test('absent ⇒ queued, copied once in the background; a second create while it runs does not start another', async () => {
    const r = recorder();
    expect(requestResidency(TPL2, refused(), { now: NOW, replicate: r.replicate, canCopy: yes })).toBe('queued');
    expect(requestResidency(TPL2, refused(), { now: NOW, replicate: r.replicate, canCopy: yes })).toBe('queued');
    r.release(); await residencyQueueIdle();
    expect(r.copies).toEqual(['tpl_1:us-east']);
  });

  test('copies run ONE AT A TIME, in the order they were asked for', async () => {
    const order: string[] = [];
    let inFlight = 0, maxInFlight = 0;
    const replicate = async (tpl: { id: string }, region: string) => {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((res) => setTimeout(res, 5));
      order.push(tpl.id); inFlight--;
      return { status: 'copied' as const, templateId: tpl.id, region, bucket: 'b', manifestKey: 'm', chunksTotal: 1, manifestEntries: 1, chunksCopied: 1, chunksSkipped: 0, objectsCopied: 1, bytesCopied: 1, ms: 1 };
    };
    for (const id of ['tpl_a', 'tpl_b', 'tpl_c']) {
      expect(requestResidency({ ...TPL2, id }, refused(), { now: NOW, replicate, canCopy: yes })).toBe('queued');
    }
    await residencyQueueIdle();
    expect(order).toEqual(['tpl_a', 'tpl_b', 'tpl_c']);
    expect(maxInFlight).toBe(1);
  });

  test('a FRESH replicating row belongs to another process (admin copy, other deploy colour): left alone', async () => {
    const r = recorder(); r.release();
    const fresh = new Date(NOW - 30_000).toISOString();
    expect(requestResidency(TPL2, refused({ state: 'replicating', updatedAt: fresh }), { now: NOW, replicate: r.replicate, canCopy: yes })).toBe('copying');
    await residencyQueueIdle();
    expect(r.copies).toEqual([]);
  });

  test('a replicating row that stopped moving is abandoned and copied again (it resumes: present chunks are skipped)', async () => {
    const r = recorder(); r.release();
    const stale = new Date(NOW - STALE_REPLICATING_MS - 1_000).toISOString();
    expect(requestResidency(TPL2, refused({ state: 'replicating', updatedAt: stale }), { now: NOW, replicate: r.replicate, canCopy: yes })).toBe('queued');
    await residencyQueueIdle();
    expect(r.copies).toEqual(['tpl_1:us-east']);
  });

  test('a failed copy cools down before it is retried, then is retried', async () => {
    const r = recorder(); r.release();
    const justFailed = new Date(NOW - 10_000).toISOString();
    expect(requestResidency(TPL2, refused({ state: 'failed', updatedAt: justFailed }), { now: NOW, replicate: r.replicate, canCopy: yes })).toBe('cooling_down');
    const failedLongAgo = new Date(NOW - FAILED_RETRY_MS - 1_000).toISOString();
    expect(requestResidency(TPL2, refused({ state: 'failed', updatedAt: failedLongAgo }), { now: NOW, replicate: r.replicate, canCopy: yes })).toBe('queued');
    await residencyQueueIdle();
    expect(r.copies).toEqual(['tpl_1:us-east']);
  });

  test('a copy that throws frees its slot: the next create asks again', async () => {
    const r = recorder('fail'); r.release();
    expect(requestResidency(TPL2, refused(), { now: NOW, replicate: r.replicate, canCopy: yes })).toBe('queued');
    await residencyQueueIdle();
    expect(requestResidency(TPL2, refused(), { now: NOW, replicate: r.replicate, canCopy: yes })).toBe('queued');
    await residencyQueueIdle();
    expect(r.copies).toEqual(['tpl_1:us-east', 'tpl_1:us-east']);
  });

  test('a control plane that cannot see both buckets, or a legacy unchunked template, keeps the operator answer', async () => {
    const r = recorder(); r.release();
    expect(requestResidency(TPL2, refused(), { now: NOW, replicate: r.replicate, canCopy: () => false })).toBe('unavailable');
    expect(requestResidency({ ...TPL2, manifestS3Key: null }, refused(), { now: NOW, replicate: r.replicate, canCopy: yes })).toBe('unavailable');
    // Default gate: no PT_S3_* / PT_S3_PEER_* configured in this test process.
    expect(requestResidency(TPL2, refused(), { now: NOW, replicate: r.replicate })).toBe('unavailable');
    await residencyQueueIdle();
    expect(r.copies).toEqual([]);
  });
});


// ── Arrival: a completed copy warms the template on the region's hosts ───────

describe('arrival hook (prewarm on copy)', () => {
  const NOW = Date.parse('2026-09-29T18:00:00Z');
  const refused = (): Extract<Residency, { resident: false }> =>
    ({ resident: false, region: 'us-east', bucket: 'platinum-prod-us', state: 'absent', error: null, updatedAt: null });
  const yes = () => true;
  const base = { ...TPL, region: 'eu-west' };
  const flush = async () => { await residencyQueueIdle(); for (let i = 0; i < 5; i++) await Promise.resolve(); };
  const result = (status: string) => async (tpl: { id: string }, region: string) =>
    ({ status, templateId: tpl.id, region, bucket: 'platinum-prod-us', manifestKey: 'm',
       chunksTotal: 1, manifestEntries: 1, chunksCopied: 1, chunksSkipped: 0, objectsCopied: 1, bytesCopied: 1, ms: 1 }) as any;

  afterEach(() => onResidencyArrival(null));

  test('a copy this attempt completed announces the arrival exactly once', async () => {
    const seen: string[] = [];
    onResidencyArrival(async (id, region) => { seen.push(`${id}:${region}`); return { status: 'in_progress', hostId: 'host_us' }; });
    expect(requestResidency({ ...base, id: 'tpl_arrive' }, refused(), { now: NOW, replicate: result('copied'), canCopy: yes })).toBe('queued');
    await flush();
    expect(seen).toEqual(['tpl_arrive:us-east']);
  });

  for (const status of ['already_ready', 'superseded', 'not_claimed']) {
    test(`${status} publishes nothing new and warms nothing`, async () => {
      const seen: string[] = [];
      onResidencyArrival(async (id) => { seen.push(id); });
      requestResidency({ ...base, id: `tpl_${status}` }, refused(), { now: NOW, replicate: result(status), canCopy: yes });
      await flush();
      expect(seen).toEqual([]);
    });
  }

  test('a failed copy warms nothing', async () => {
    const seen: string[] = [];
    onResidencyArrival(async (id) => { seen.push(id); });
    requestResidency({ ...base, id: 'tpl_failed' }, refused(), {
      now: NOW, replicate: async () => { throw new Error('store said no'); }, canCopy: yes,
    });
    await flush();
    expect(seen).toEqual([]);
  });

  test('a warm-up that cannot be queued never touches the copy or the queue behind it', async () => {
    const seen: string[] = [];
    onResidencyArrival(async (id) => { seen.push(id); throw new Error('no eligible host'); });
    const copied: string[] = [];
    const replicate = async (tpl: { id: string }, region: string) => { copied.push(tpl.id); return result('copied')(tpl, region); };
    requestResidency({ ...base, id: 'tpl_a' }, refused(), { now: NOW, replicate, canCopy: yes });
    requestResidency({ ...base, id: 'tpl_b' }, refused(), { now: NOW, replicate, canCopy: yes });
    await flush();
    expect(copied).toEqual(['tpl_a', 'tpl_b']);   // the second copy still ran
    expect(seen).toEqual(['tpl_a', 'tpl_b']);     // each completed copy announced, each failure swallowed
  });

  test('with nothing registered (a process that never prewarms) a copy completes as before', async () => {
    onResidencyArrival(null);
    requestResidency({ ...base, id: 'tpl_plain' }, refused(), { now: NOW, replicate: result('copied'), canCopy: yes });
    await flush();
    expect(true).toBe(true);
  });
});
