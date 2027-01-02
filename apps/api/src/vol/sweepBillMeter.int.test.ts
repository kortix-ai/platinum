// The block sweep's bill write must never queue behind the volume meter.
//
// Prod 2026-10-29: a big org's sweep walked every shard, then its bill write
// hit statement_timeout every ~30 s and the org's run never completed. The
// write changes unique_bytes, so the volumes trigger (volume_billing_record)
// takes the volume's open billing interval FOR UPDATE, and the meter
// (sampleVolumeBilling) holds up to 200 open intervals FOR UPDATE for its
// whole settlement transaction (34 s idle in transaction on prod).
//
// Real Postgres, real gc.ts IO, an in-process S3. One connection holds the
// intervals the way the meter does; the CP pool runs under a short
// statement_timeout.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

const store = new Map<string, Uint8Array>();
const OLD = Math.floor(Date.now() / 1000) * 1000 - 100 * 3_600_000;
const pg = intPg();

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    const key = u.pathname.split('/').slice(2).map(decodeURIComponent).join('/');
    const nf = () => new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    const lm = new Date(OLD).toUTCString();
    if (req.method === 'GET' && !key) {
      const prefix = u.searchParams.get('prefix') ?? '';
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const items = keys.map((k) => `<Contents><Key>${k}</Key><LastModified>${new Date(OLD).toISOString()}</LastModified><ETag>"e"</ETag><Size>${store.get(k)!.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join('');
      return new Response(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>b</Name><Prefix>${prefix}</Prefix><KeyCount>${keys.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`);
    }
    const o = store.get(key);
    if (req.method === 'GET') return o ? new Response(o, { headers: { 'last-modified': lm } }) : nf();
    if (req.method === 'HEAD') return o ? new Response(null, { headers: { 'last-modified': lm, 'content-length': String(o.length) } }) : new Response(null, { status: 404 });
    if (req.method === 'DELETE') { store.delete(key); return new Response(null, { status: 204 }); }
    if (req.method === 'PUT') {
      const src = req.headers.get('x-amz-copy-source');
      if (src) {
        const s = store.get(decodeURIComponent(src.replace(/^\/[^/]+\//, '')));
        if (!s) return nf();
        store.set(key, s);
        return new Response('<CopyObjectResult></CopyObjectResult>');
      }
      store.set(key, new Uint8Array(await req.arrayBuffer()));
      return new Response(null);
    }
    return new Response(null, { status: 400 });
  },
});
process.env.PT_S3_BUCKET = `sweep-${crypto.randomUUID()}`;
process.env.PT_S3_ENDPOINT = `http://127.0.0.1:${server.port}`;
process.env.PT_S3_REGION = 'test';
process.env.PT_S3_PREFIX = 'it';
process.env.PT_S3_ACCESS_KEY = 'test';
process.env.PT_S3_SECRET_KEY = 'test';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const VOLS = 3;
type Seeded = { org: string; vols: string[]; garbage: string[] };
const seeded: Seeded[] = [];
const ok = (org: string, kind: string, s: string) => `it/vol/${org}/${kind}/${s.slice(0, 2)}/${s}`;

/** An org of VOLS volumes billed 1 byte each (an open interval), one retained commit each, plus old garbage. */
async function seed(name: string): Promise<Seeded> {
  const tag = `${name}${Math.random().toString(36).slice(2, 8)}`;
  const org = await makeOrg(pg);
  const vols: string[] = [];
  for (let v = 0; v < VOLS; v++) {
    const vol = `vol_${tag}${v}`.padEnd(30, '0');
    const commit = `vc_${tag}${v}`.padEnd(29, '0');
    vols.push(vol);
    const blocks = Array.from({ length: 10 + v }, (_, i) => sha(`${tag}-v${v}-b${i}`));
    const map = Buffer.alloc(12 + blocks.length * 32);
    map.write('PTVM', 0, 'latin1'); map.writeUInt16LE(1, 4); map.writeUInt32LE(blocks.length, 8);
    blocks.forEach((s, i) => map.write(s, 12 + i * 32, 32, 'hex'));
    const mapSha = sha(`${tag}-map-${v}`);
    const dir = `it/vol/${org}/${vol}/commits/${commit}/`;
    store.set(`${dir}image.json`, new TextEncoder().encode(JSON.stringify({ v: 1, blockSize: 1048576, sizeBytes: 1073741824, segmentBlocks: 4096, segments: [mapSha] })));
    const page = sha(`${tag}-page-${v}`);
    const idx = Buffer.alloc(20 + 39 + 4);
    idx.write('PTVI', 0, 'latin1'); idx.writeUInt16LE(1, 4); idx.writeUInt32LE(1, 16);
    idx.writeUInt16LE(1, 20); idx.write('k', 22); idx.write(page, 23, 32, 'hex');
    store.set(`${dir}index.bin`, new Uint8Array(idx));
    store.set(ok(org, 'idx', page), new Uint8Array(10));
    store.set(ok(org, 'maps', mapSha), new Uint8Array(map));
    blocks.forEach((b, i) => store.set(ok(org, 'blocks', b), new Uint8Array(100 + i)));
    const at = new Date(OLD + v * 1000);
    await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, created_at, swept_at)
             VALUES (${vol}, ${org}, ${'v' + v}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, ${at}, ${at})`;
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at)
             VALUES (${commit}, ${vol}, ${org}, 1, true, 'fast', 'system', ${sha('i')}, ${sha('x')}, 1073741824, true, ${at})`;
    // A billed volume: the trigger opens its interval.
    await pg`UPDATE volumes SET unique_bytes = 1 WHERE id = ${vol}`;
  }
  const garbage = Array.from({ length: 8 }, (_, i) => sha(`${tag}-garbage-${i}`));
  for (const g of garbage) store.set(ok(org, 'blocks', g), new Uint8Array(100));
  const s = { org, vols, garbage };
  seeded.push(s);
  return s;
}

const bills = async (s: Seeded) => {
  const rows = await pg`SELECT id, unique_bytes::bigint AS b FROM volumes WHERE org_id = ${s.org}`;
  const by = new Map(rows.map((r: any) => [r.id, Number(r.b)]));
  return s.vols.map((v) => by.get(v)!);
};
/** What each volume measures: an identical org's bills, swept with nothing held. */
let MEASURED: number[] = [];
const open = async (s: Seeded) => (await pg`SELECT resource_id, billable_bytes::bigint AS b FROM volume_billing_intervals
                                            WHERE org_id = ${s.org} AND ended_at IS NULL ORDER BY resource_id`).map((r: any) => [r.resource_id, Number(r.b)]);

/** The meter's settlement transaction: the intervals of `vols` FOR UPDATE until `release()` or 40 s. */
function holdIntervals(vols: string[]) {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let held!: () => void;
  const ready = new Promise<void>((r) => { held = r; });
  const done = pg.begin(async (t) => {
    await t`SELECT id FROM volume_billing_intervals WHERE source_kind = 'volumes' AND resource_id IN ${t(vols)} AND ended_at IS NULL FOR UPDATE`;
    held();
    await Promise.race([gate, Bun.sleep(40_000)]);
  });
  return { ready, release: async () => { release(); await done; } };
}

/** Every CP pool session from now on runs under `ms` statement_timeout (0 = the default). */
async function cpStatementTimeout(ms: number) {
  const [{ db }] = await pg`SELECT current_database() AS db`;
  if (ms) await pg.unsafe(`ALTER DATABASE "${db}" SET statement_timeout = '${ms}ms'`);
  else await pg.unsafe(`ALTER DATABASE "${db}" RESET statement_timeout`);
  await pg`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
            WHERE application_name IN (${`platinum-cp-${process.pid}`}, ${`platinum-cp-ctl-vms-crons-${process.pid}`}, ${`platinum-cp-sweep-${process.pid}`})`;
}

let saved: any[] = [];
const KEYS: string[] = [];
beforeAll(async () => {
  if (!DB_READY) return;
  const { K, setConfig } = await import('../config');
  KEYS.push(K.BILL_VOLUMES, K.BILLING_WRITE_MODE);
  saved = await pg`SELECT key, value, updated_by, updated_at FROM app_config WHERE key IN ${pg(KEYS)}`;
  await setConfig(K.BILLING_WRITE_MODE, 'events', 'it:sweepBillMeter');
  await setConfig(K.BILL_VOLUMES, true, 'it:sweepBillMeter');
  const gc = await import('./gc');
  gc.setSweepDbRetryWaits([100, 300, 600]);
  (gc as any).setSweepBillRetryWaits?.([200, 400]);
  const control = await seed('ctl');
  expect((await gc.sweepOrg(control.org, { shards: 1, shardsPerPass: 1 })).reason).toBeUndefined();
  MEASURED = await bills(control);
  expect(MEASURED.every((b) => b > 1)).toBe(true);
});
afterAll(async () => {
  server.stop(true);
  if (!DB_READY) return pg.end();
  await cpStatementTimeout(0).catch(() => {});
  for (const s of seeded) {
    await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${s.org}`;
    await pg`DELETE FROM volume_commits WHERE org_id = ${s.org}`;
    await pg`DELETE FROM volumes WHERE org_id = ${s.org}`;
    await pg`DELETE FROM region_state WHERE key LIKE ${'vol.gc.block_sweep.%' + s.org}`;
    await cleanupOrg(pg, s.org);
  }
  await pg`DELETE FROM app_config WHERE key IN ${pg(KEYS)}`;
  for (const r of saved) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${r.key}, ${JSON.stringify(r.value)}::jsonb, ${r.updated_by}, ${r.updated_at})`;
  }
  await pg.end();
}, 60_000);

dbTest('the meter holding intervals: the sweep completes, reclaims, and bills the held volumes once they are free', async () => {
  const gc = await import('./gc');
  const s = await seed('mtr');
  const held = [s.vols[0]!, s.vols[2]!];
  const hold = holdIntervals(held);
  await hold.ready;
  await cpStatementTimeout(1000);
  let r: Awaited<ReturnType<typeof gc.sweepOrg>>;
  try {
    r = await gc.sweepOrg(s.org, { shards: 1, shardsPerPass: 1 });
  } finally {
    await cpStatementTimeout(0);
  }
  // Not aborted: the walk and reclaim stand, and the free volume is billed.
  expect(r.reason).toBeUndefined();
  expect(r.ran).toBe(true);
  expect(r.billPending).toBe(2);
  expect(s.garbage.filter((g) => store.has(ok(s.org, 'blocks', g)))).toEqual([]);
  expect(await bills(s)).toEqual([1, MEASURED[1]!, 1]);
  expect((await pg`SELECT 1 FROM region_state WHERE key = ${gc.sweepProgressKey(s.org)}`).length).toBe(0);

  // The meter's pass ends; the next try writes what was left, once.
  await hold.release();
  await gc.retryPendingSweepBills();
  expect(await bills(s)).toEqual(MEASURED);
  expect(await open(s)).toEqual(s.vols.map((v, i) => [v, MEASURED[i]!]));
  const intervals = (await pg`SELECT count(*)::int AS n FROM volume_billing_intervals WHERE org_id = ${s.org}`)[0]!.n;
  await gc.retryPendingSweepBills();
  expect((await pg`SELECT count(*)::int AS n FROM volume_billing_intervals WHERE org_id = ${s.org}`)[0]!.n).toBe(intervals);
  expect((await pg`SELECT 1 FROM region_state WHERE key LIKE ${'vol.gc.block_sweep.bill.%' + s.org}`).length).toBe(0);
}, 90_000);

dbTest('the meter\'s pass ending while the sweep waits: the held volumes are billed in the same run', async () => {
  const gc = await import('./gc');
  const s = await seed('mtl');
  const hold = holdIntervals([s.vols[1]!]);
  await hold.ready;
  await cpStatementTimeout(1000);
  // Released once the free volumes are billed: while the sweep waits to retry the held one.
  let stop = false;
  const watch = (async () => {
    while (!stop && (await bills(s))[0] !== MEASURED[0]) await Bun.sleep(5);
    await hold.release();
  })();
  try {
    const r = await gc.sweepOrg(s.org, { shards: 1, shardsPerPass: 1 });
    expect(r.reason).toBeUndefined();
    expect(r.billPending).toBeUndefined();
  } finally {
    stop = true;
    await watch;
    await cpStatementTimeout(0);
  }
  expect(await bills(s)).toEqual(MEASURED);
  expect((await pg`SELECT 1 FROM region_state WHERE key LIKE ${'vol.gc.block_sweep.bill.%' + s.org}`).length).toBe(0);
}, 90_000);

dbTest('a volume whose own bill statement never finishes: the org still completes, reclaims, and leaves that one bill pending', async () => {
  // Prod 2026-11-15: Kortix's bill of one volume hit statement_timeout on every
  // try (not a meter lock: the statement itself ran past the limit). The sweep
  // threw, the org aborted with nothing deleted, and its progress never cleared,
  // so every run re-walked the org to fail the same way. A trigger that sleeps
  // on that one volume's UPDATE stands in for the slow statement.
  const gc = await import('./gc');
  const s = await seed('slw');
  const slow = s.vols[1]!;
  const fn = `slow_bill_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  await pg.unsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.id = '${slow}' THEN PERFORM pg_sleep(3); END IF; RETURN NEW; END $$`);
  await pg.unsafe(`CREATE TRIGGER ${fn} BEFORE UPDATE OF unique_bytes ON volumes FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
  let r: Awaited<ReturnType<typeof gc.sweepOrg>>;
  try {
    await cpStatementTimeout(1000);
    try {
      r = await gc.sweepOrg(s.org, { shards: 1, shardsPerPass: 1 });
    } finally {
      await cpStatementTimeout(0);
    }
    expect(r.reason, 'the org completes').toBeUndefined();
    expect(r.ran).toBe(true);
    expect(r.billPending).toBe(1);
    expect(s.garbage.filter((g) => store.has(ok(s.org, 'blocks', g))), 'reclaim stands').toEqual([]);
    expect(await bills(s)).toEqual([MEASURED[0]!, 1, MEASURED[2]!]);
    expect((await pg`SELECT 1 FROM region_state WHERE key = ${gc.sweepProgressKey(s.org)}`).length, 'progress cleared').toBe(0);

    // Still slow: the retry keeps it pending and does not throw.
    await cpStatementTimeout(1000);
    try {
      await gc.retryPendingSweepBills();
    } finally {
      await cpStatementTimeout(0);
    }
    expect((await bills(s))[1]).toBe(1);
    expect((await pg`SELECT 1 FROM region_state WHERE key LIKE ${'vol.gc.block_sweep.bill.%' + s.org}`).length).toBe(1);
  } finally {
    await pg.unsafe(`DROP TRIGGER IF EXISTS ${fn} ON volumes`);
    await pg.unsafe(`DROP FUNCTION IF EXISTS ${fn}()`);
  }
  // Fast again: the next retry writes it, once.
  await gc.retryPendingSweepBills();
  expect(await bills(s)).toEqual(MEASURED);
  expect((await pg`SELECT 1 FROM region_state WHERE key LIKE ${'vol.gc.block_sweep.bill.%' + s.org}`).length).toBe(0);
}, 120_000);

/** What a catch-up read past statement_timeout throws (57014). */
const statementTimeout = () => Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });

dbTest('a volume whose catch-up the database will not read whole: the sweep bills it in windows', async () => {
  // Prod 2026-11-18: three volumes last recorded 11-05 held 13 days of commits.
  // Their whole catch-up read passed statement_timeout on every try, so the
  // sweep left them pending, swept_at never moved, and the backlog only grew.
  const gc = await import('./gc');
  const { setSweepPlanReadHookForTests } = await import('./service');
  const s = await seed('day');
  const long = s.vols[1]!;
  // Every whole read that includes it fails; a windowed read does not.
  setSweepPlanReadHookForTests((mode, ids) => { if (mode === 'whole' && ids.includes(long)) throw statementTimeout(); });
  try {
    const r = await gc.sweepOrg(s.org, { shards: 1, shardsPerPass: 1 });
    expect(r.reason).toBeUndefined();
    expect(r.billPending, 'nothing left pending').toBeUndefined();
    expect(await bills(s)).toEqual(MEASURED);
    expect((await pg`SELECT 1 FROM region_state WHERE key LIKE ${'vol.gc.block_sweep.bill.%' + s.org}`).length).toBe(0);
  } finally {
    setSweepPlanReadHookForTests(null);
  }
}, 90_000);

dbTest('a bill left pending because its catch-up never finished is written in windows by the retry', async () => {
  const gc = await import('./gc');
  const { setSweepPlanReadHookForTests } = await import('./service');
  const s = await seed('dpr');
  const long = s.vols[2]!;
  try {
    // Neither read finishes (the 11-18 state on prod): left pending, the org completes.
    setSweepPlanReadHookForTests((_mode, ids) => { if (ids.includes(long)) throw statementTimeout(); });
    const r = await gc.sweepOrg(s.org, { shards: 1, shardsPerPass: 1 });
    expect(r.reason).toBeUndefined();
    expect(r.billPending).toBe(1);
    expect(await bills(s)).toEqual([MEASURED[0]!, MEASURED[1]!, 1]);
    // The whole read still fails, a windowed read finishes: the retry writes it, once.
    setSweepPlanReadHookForTests((mode, ids) => { if (mode === 'whole' && ids.includes(long)) throw statementTimeout(); });
    await gc.retryPendingSweepBills();
    expect(await bills(s)).toEqual(MEASURED);
    expect((await pg`SELECT 1 FROM region_state WHERE key LIKE ${'vol.gc.block_sweep.bill.%' + s.org}`).length).toBe(0);
  } finally {
    setSweepPlanReadHookForTests(null);
  }
}, 90_000);

dbTest('a pending bill whose retries keep failing waits an hour, then six, instead of a 30 s statement every tick', async () => {
  // Prod 2026-11-18 22:27-23:20: three bills whose catch-up never finished were retried every 10 minutes,
  // each a statement that ran to statement_timeout on the request pool, and the two orgs' user reads waited
  // 3-11 s behind them. The first failed retry still tries again next tick; the second waits an hour, any
  // later one six; a bill waiting out its backoff is not read at all; one that finishes is written once.
  const gc = await import('./gc');
  const { setSweepPlanReadHookForTests } = await import('./service');
  const s = await seed('bko');
  const long = s.vols[2]!;
  const key = `vol.gc.block_sweep.bill.${s.org}`;
  const entry = async () => ((await pg`SELECT value FROM region_state WHERE key = ${key}`)[0]?.value?.bills ?? [])
    .find((b: any) => b.id === long) as { fails?: number; retryAfter?: string } | undefined;
  const minutesAhead = (iso?: string) => (iso ? (Date.parse(iso) - Date.now()) / 60_000 : NaN);
  let reads = 0;
  const failing = (_mode: string, ids: string[]) => { if (ids.includes(long)) { reads++; throw statementTimeout(); } };
  try {
    setSweepPlanReadHookForTests(failing);
    expect((await gc.sweepOrg(s.org, { shards: 1, shardsPerPass: 1 })).billPending).toBe(1);
    expect(await entry(), "the sweep's own tries are not retry failures").toMatchObject({ id: long });
    expect((await entry())?.fails).toBeUndefined();

    await gc.retryPendingSweepBills();
    expect((await entry())?.fails, 'first failed retry').toBe(1);
    expect((await entry())?.retryAfter, 'tried again on the next tick').toBeUndefined();

    await gc.retryPendingSweepBills();
    const second = await entry();
    expect(second?.fails).toBe(2);
    expect(minutesAhead(second?.retryAfter), 'second failure waits an hour').toBeGreaterThan(55);
    expect(minutesAhead(second?.retryAfter)).toBeLessThan(65);

    reads = 0;
    const r = await gc.retryPendingSweepBills();
    expect(reads, 'a bill waiting out its backoff is not read').toBe(0);
    expect(r.waiting).toBe(1);
    expect((await entry())?.fails, 'and its count does not move').toBe(2);

    // The hour passes; it fails again: six hours.
    await pg`UPDATE region_state SET value = jsonb_set(value, '{bills}', (SELECT jsonb_agg(CASE WHEN b->>'id' = ${long}
      THEN b || jsonb_build_object('retryAfter', ${new Date(Date.now() - 1000).toISOString()}::text) ELSE b END) FROM jsonb_array_elements(value->'bills') b))
      WHERE key = ${key}`;
    await gc.retryPendingSweepBills();
    const third = await entry();
    expect(third?.fails).toBe(3);
    expect(minutesAhead(third?.retryAfter), 'any later failure waits six hours').toBeGreaterThan(355);
    expect(minutesAhead(third?.retryAfter)).toBeLessThan(365);
    expect((await bills(s))[2], 'nothing written while it fails').toBe(1);

    // Its wait passes and the read finishes: written once, the entry goes.
    setSweepPlanReadHookForTests(null);
    await pg`UPDATE region_state SET value = jsonb_set(value, '{bills}', (SELECT jsonb_agg(CASE WHEN b->>'id' = ${long}
      THEN b || jsonb_build_object('retryAfter', ${new Date(Date.now() - 1000).toISOString()}::text) ELSE b END) FROM jsonb_array_elements(value->'bills') b))
      WHERE key = ${key}`;
    await gc.retryPendingSweepBills();
    expect(await bills(s)).toEqual(MEASURED);
    expect((await pg`SELECT 1 FROM region_state WHERE key = ${key}`).length).toBe(0);
  } finally {
    setSweepPlanReadHookForTests(null);
  }
}, 120_000);
