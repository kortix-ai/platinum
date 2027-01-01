// A disconnect stops an export that is running: no bucket write starts after
// it, and the run records nothing more (the tracking rows the disconnect
// deleted stay deleted). Writes already in flight finish unrecorded.
import { afterAll, beforeAll, expect } from 'bun:test';

const { dbTest, intPg, DB_READY } = await import('../../test/integration');
const { cleanupOrg, makeOrg } = await import('../../test/factories');
const { newVolumeId } = await import('../paths');
const svc = await import('./service');
const { cfgNumber, K } = await import('../../config');
const { clampConcurrency } = await import('./mover');
const { MemBucket, MemVolume } = await import('./testDoubles');

const pg = intPg();
let orgId = '';
let volId = '';

/** A bucket whose writes wait at a gate until it opens. */
class GatedBucket extends MemBucket {
  started = 0;
  inFlight = 0;
  private open!: () => void;
  readonly gate = new Promise<void>((r) => { this.open = r; });
  release() { this.open(); }
  override async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array, opts: { size: number; ifMatch?: string; ifNoneMatch?: boolean; meta?: Record<string, string> }) {
    this.started++;
    this.inFlight++;
    try {
      await this.gate;
      return await super.put(key, body, opts);
    } finally { this.inFlight--; }
  }
}

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  volId = newVolumeId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1)`;
});
afterAll(async () => {
  svc.__setRunSidesForTests(null);
  if (DB_READY) {
    await pg`DELETE FROM volume_source_objects WHERE source_id IN (SELECT id FROM volume_sources WHERE volume_id = ${volId})`;
    await pg`DELETE FROM volume_source_runs WHERE volume_id = ${volId}`;
    await pg`DELETE FROM volume_sources WHERE volume_id = ${volId}`;
    await pg`DELETE FROM volumes WHERE id = ${volId}`;
    await cleanupOrg(pg, orgId);
  }
  await pg.end();
});

const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
};

dbTest('a disconnect stops a running export: no new bucket writes, no tracking rows written back', async () => {
  const volume = new MemVolume();
  const slots = clampConcurrency(cfgNumber(K.VOL_SOURCE_CONCURRENCY));
  for (let i = 0; i < slots * 2; i++) volume.edit(`f${String(i).padStart(2, '0')}.txt`, `file ${i}`);
  const bucket = new GatedBucket();
  svc.__setRunSidesForTests(() => ({ volume, bucket }));
  const sid = `vsrc_${crypto.randomUUID().replace(/-/g, '').slice(0, 26).toUpperCase()}`;
  await pg`INSERT INTO volume_sources (id, org_id, volume_id, provider, endpoint, region, bucket, prefix)
           VALUES (${sid}, ${orgId}, ${volId}, 'custom', 'https://s3.example.test', 'us-east-1', 'b', '')`;
  const [s] = await pg`SELECT * FROM volume_sources WHERE id = ${sid}`;
  const row = { id: s.id, orgId: s.org_id, volumeId: s.volume_id } as any;
  await svc.enqueueRun(row, 'export', null);

  // Hold a complete wave in the bucket, leaving another wave queued.
  // A fixed delay can count only part of the first wave on a busy runner.
  try {
    await until('all export slots to fill', () => bucket.inFlight === slots);
    await svc.disconnectSource(orgId, volId);
  } finally {
    bucket.release();
  }
  await until('the writes in flight', () => bucket.inFlight === 0);
  await Bun.sleep(300); // a run that went on would start its next writes now

  expect(bucket.started).toBe(slots);
  const [n] = await pg`SELECT count(*)::int AS n FROM volume_source_objects WHERE source_id = ${sid}`;
  expect(n.n).toBe(0);
  const [run] = await pg`SELECT state FROM volume_source_runs WHERE source_id = ${sid}`;
  expect(run.state).toBe('failed');
}, 60_000);
