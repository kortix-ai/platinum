// Template residency: refuse what a host could not read, copy what it needs.
//
// Pins three things. (1) The gate is INERT until a region declares its own
// bucket — every existing deployment keeps placing exactly as before. (2) With
// buckets declared, a template is resident at home, resident where a `ready`
// copy exists, and refused elsewhere with the state that explains why. (3) The
// copy writes chunks before the manifest, skips chunks the target already has,
// resumes after a failure, and records what happened.

import { test, expect, describe, mock, beforeEach } from 'bun:test';

// ── mocks ────────────────────────────────────────────────────────────────────
let regionMap: Record<string, { label: string; datacenters: string[]; bucket?: string }> = {};
const realConfig = await import('./config');
mock.module('./config', () => ({
  ...realConfig,
  cfgJson: (key: string) => (key === realConfig.K.REGIONS ? regionMap : (realConfig.cfgJson as any)(key)),
}));

type Row = Record<string, unknown>;
const table = new Map<string, Row>();           // template_regions keyed by `${templateId}:${region}`
const statements: string[] = [];
mock.module('./db/client', () => ({
  db: {
    execute: async (q: any) => {
      const text: string = (q?.queryChunks ?? []).map((c: any) => (typeof c === 'string' ? '?' : (c?.value?.join?.('') ?? ''))).join('');
      const params: unknown[] = (q?.queryChunks ?? []).filter((c: any) => typeof c !== 'object' || Array.isArray(c) === false && !('value' in (c ?? {})));
      statements.push(text.trim().split(/\s+/).slice(0, 2).join(' '));
      const vals = (q?.queryChunks ?? []).filter((c: any) => typeof c === 'string' || typeof c === 'number' || c === null);
      if (/^\s*SELECT bucket, state, error, updated_at FROM template_regions/.test(text)) {
        const [templateId, region] = vals as string[];
        const r = table.get(`${templateId}:${region}`);
        return r ? [{ bucket: r.bucket, state: r.state, error: r.error ?? null, updated_at: r.updated_at ?? null }] : [];
      }
      if (/^\s*INSERT INTO template_regions/.test(text)) {
        const [templateId, region, bucket, manifestKey] = vals as string[];
        table.set(`${templateId}:${region}`, { templateId, region, bucket, manifestKey, state: 'replicating', chunks_copied: 0, bytes_copied: 0, error: null });
        return [];
      }
      if (/^\s*UPDATE template_regions SET state = 'ready'/.test(text)) {
        const [chunksTotal, chunksCopied, bytesCopied, templateId, region] = vals as any[];
        const r = table.get(`${templateId}:${region}`)!; Object.assign(r, { state: 'ready', chunks_total: chunksTotal, chunks_copied: chunksCopied, bytes_copied: bytesCopied, error: null });
        return [];
      }
      if (/^\s*UPDATE template_regions SET state = 'failed'/.test(text)) {
        const [chunksTotal, chunksCopied, bytesCopied, error, templateId, region] = vals as any[];
        const r = table.get(`${templateId}:${region}`)!; Object.assign(r, { state: 'failed', chunks_total: chunksTotal, chunks_copied: chunksCopied, bytes_copied: bytesCopied, error });
        return [];
      }
      if (/^\s*UPDATE template_regions SET chunks_total/.test(text)) return [];   // progress
      void params;
      throw new Error(`unexpected statement: ${text}`);
    },
  },
  sql: {}, url: '',
}));

// The SQL twin reads THIS control plane's region from the leaf module. Pin it
// to us-east so the predicate is built for a regional control plane.
const realCpRegion = await import('./cpRegion');
mock.module('./cpRegion', () => ({ ...realCpRegion, PT_REGION: 'us-east', isHomeRegion: () => false }));

const { residencyFor, residencySql, chunkKeysFor, templateDirOf, replicateTemplate, requestResidency, residencyQueueIdle, STALE_REPLICATING_MS, FAILED_RETRY_MS } = await import('./templateResidency');
const { PgDialect } = await import('drizzle-orm/pg-core');
const { sql } = await import('drizzle-orm');
const render = (q: any) => new PgDialect().sqlToQuery(q);

/** In-memory object store with the surface replicateTemplate uses. */
function memStore(initial: Record<string, string> = {}) {
  const objects = new Map<string, Uint8Array>(Object.entries(initial).map(([k, v]) => [k, new TextEncoder().encode(v)]));
  const writes: string[] = [];
  let failOn: string | null = null;
  let failTimes = 0;
  return {
    objects, writes,
    failNextWriteOf(key: string, times = 1) { failOn = key; failTimes = times; },
    file(key: string) {
      return {
        exists: async () => objects.has(key),
        arrayBuffer: async () => { const b = objects.get(key); if (!b) throw new Error(`NoSuchKey: ${key}`); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer; },
        text: async () => { const b = objects.get(key); if (!b) throw new Error(`NoSuchKey: ${key}`); return new TextDecoder().decode(b); },
      };
    },
    async write(key: string, data: ArrayBuffer | Uint8Array | string) {
      if (failOn === key && failTimes > 0) { if (--failTimes === 0) failOn = null; throw new Error(`injected write failure at ${key}`); }
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data instanceof Uint8Array ? data : new Uint8Array(data);
      objects.set(key, bytes); writes.push(key); return bytes.byteLength;
    },
    async list({ prefix }: { prefix: string }) {
      return { contents: [...objects.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key, size: objects.get(key)!.byteLength })), isTruncated: false };
    },
  };
}

const TPL = { id: 'tpl_1', manifestS3Key: 'prod/templates/tpl_1/manifest.json', manifestS3Bucket: 'platinum-production' };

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
    expect((await residencyFor(TPL, 'us-east') as any).state).toBe('replicating');
    table.set('tpl_1:us-east', { bucket: 'platinum-prod-us', state: 'failed', error: 'chunk prod/chunks/abc is missing in the source bucket' });
    const d = await residencyFor(TPL, 'us-east') as any;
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
    expect(r.chunksTotal).toBe(3); expect(r.chunksCopied).toBe(2); expect(r.chunksSkipped).toBe(1);
    expect(r.objectsCopied).toBe(2);                                  // meta.json + manifest
    expect(r.bytesCopied).toBe(8 + '{"cpu":2}'.length + manifest.length);
    expect(target.writes.at(-1)).toBe('prod/templates/tpl_1/manifest.json');
    expect(target.writes.indexOf('prod/templates/tpl_1/manifest.json')).toBeGreaterThan(target.writes.indexOf('prod/chunks/c3/c3'));
    expect(target.objects.has('prod/chunks/un/unrelated')).toBe(false);  // only what the manifest references
    expect(table.get('tpl_1:us-east')!.state).toBe('ready');
    expect(await residencyFor(TPL, 'us-east')).toEqual({ resident: true, bucket: 'platinum-prod-us' });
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
    const again = await replicateTemplate(TPL, 'us-east', { source, target }, { sleep: async () => {} });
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
    expect(r.chunksCopied).toBe(3);
    expect(table.get('tpl_1:us-east')!.state).toBe('ready');
    expect(slept).toEqual([500, 1000]);                               // backoff between the tries
  });

  test('refuses to copy a template into its own home bucket, and into a region with no bucket', async () => {
    await expect(replicateTemplate(TPL, 'eu-west', { source: memStore(), target: memStore() })).rejects.toThrow('already lives');
    regionMap['us-east'] = { label: 'US', datacenters: ['us-east'] };
    await expect(replicateTemplate(TPL, 'us-east', { source: memStore(), target: memStore() })).rejects.toThrow('no bucket configured');
  });
});

describe('the SQL twin (catalogue scans: prewarm, on-demand materialize)', () => {
  test('inert while no region declares a bucket: the predicate is `true` and the bucket is the column', () => {
    regionMap = { 'eu-west': { label: 'EU', datacenters: ['eu-west'] }, 'us-east': { label: 'US', datacenters: ['us-east'] } };
    const r = residencySql(sql`t`);
    expect(render(r.resident).sql).toBe('true');
    expect(render(r.bucket).sql).toBe('t.manifest_s3_bucket');
  });

  test('on a regional control plane: resident = legacy OR home bucket is ours OR a ready copy exists; bucket prefers the copy', () => {
    const r = residencySql(sql`t`);
    const pred = render(r.resident);
    // The three arms, in the order residencyFor() decides them.
    expect(pred.sql).toMatch(/^\(t\.manifest_s3_key IS NULL OR COALESCE\(t\.manifest_s3_bucket, CASE t\.region .* END, \$\d+::text\) = \$\d+ OR \(SELECT tr\.bucket FROM template_regions tr/s);
    expect(pred.sql).toContain("tr.region = $");
    expect(pred.sql).toContain("tr.state = 'ready'");
    // Home is resolved through the SAME region→bucket map as residencyFor():
    // every datacenter of every region with a bucket gets an arm.
    expect(pred.params).toEqual(expect.arrayContaining(['eu-west', 'nl-ams', 'platinum-production', 'us-east', 'platinum-prod-us']));
    // The comparison target is THIS region's bucket, the last param before the copy lookup's region.
    const regionalIdx = pred.params.lastIndexOf('platinum-prod-us');
    expect(pred.params[regionalIdx + 1]).toBe('us-east');
    const bucket = render(r.bucket);
    expect(bucket.sql).toMatch(/^COALESCE\(\(SELECT tr\.bucket FROM template_regions tr\s.*\), t\.manifest_s3_bucket\)$/s);
  });
});

// ── Auto-residency: the create path asks for the copy itself ─────────────────
describe('requestResidency (auto-residency)', () => {
  const NOW = Date.parse('2026-09-29T18:00:00Z');
  const refused = (over: Record<string, unknown> = {}) =>
    ({ resident: false, region: 'us-east', bucket: 'platinum-prod-us', state: 'absent', error: null, updatedAt: null, ...over }) as any;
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
      return { templateId: tpl.id, region, bucket: 'platinum-prod-us', manifestKey: 'm', chunksTotal: 1, chunksCopied: 1, chunksSkipped: 0, objectsCopied: 1, bytesCopied: 1, ms: 1 };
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
      return { templateId: tpl.id, region, bucket: 'b', manifestKey: 'm', chunksTotal: 1, chunksCopied: 1, chunksSkipped: 0, objectsCopied: 1, bytesCopied: 1, ms: 1 };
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
