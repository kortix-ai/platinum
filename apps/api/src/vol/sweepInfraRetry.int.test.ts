// A database blip during the daily block sweep must not cost an org a day.
//
// Prod 2026-10-14 09:25: the database terminated connections (57P01, then
// CONNECTION_CLOSED) for a few minutes while the sweep ran. Three orgs aborted,
// the run still recorded itself a success, so the loop was not due again for
// 24 h: their bill was not refreshed, nothing was reclaimed, and the alert
// paged all day. Real Postgres, real gc.ts IO, and an in-process S3 that has
// the database terminate the control plane's connections mid-sweep, once.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

const store = new Map<string, Uint8Array>();
const OLD = Math.floor(Date.now() / 1000) * 1000 - 100 * 3_600_000;
const pg = intPg();
let killOnList = false;
let killed = 0;

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    const key = u.pathname.split('/').slice(2).map(decodeURIComponent).join('/');
    const nf = () => new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    const lm = new Date(OLD).toUTCString();
    if (req.method === 'GET' && !key) {
      if (killOnList) {
        // What the database did in prod: drop every connection of this process.
        killOnList = false;
        const r = await pg`SELECT count(pg_terminate_backend(pid))::int AS n FROM pg_stat_activity
                            WHERE application_name IN (${`platinum-cp-${process.pid}`}, ${`platinum-cp-ctl-vms-crons-${process.pid}`}, ${`platinum-cp-sweep-${process.pid}`})`;
        killed = r[0]!.n;
      }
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
let org = '';
let orgB = '';
let orgC = '';
const vol = 'vol_0000000000000000000INFRA1';
const volB = 'vol_0000000000000000000INFRA2';
const volC = 'vol_0000000000000000000INFRA3';
const commit = 'vc_00000000000000000000INFRA1';
const ok = (kind: string, s: string) => `it/vol/${org}/${kind}/${s.slice(0, 2)}/${s}`;

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  const blocks = [sha('b0'), sha('b1')];
  const map = Buffer.alloc(12 + blocks.length * 32);
  map.write('PTVM', 0, 'latin1'); map.writeUInt16LE(1, 4); map.writeUInt32LE(blocks.length, 8);
  blocks.forEach((s, i) => map.write(s, 12 + i * 32, 32, 'hex'));
  const idx = Buffer.alloc(20 + 39 + 4);
  idx.write('PTVI', 0, 'latin1'); idx.writeUInt16LE(1, 4); idx.writeUInt32LE(1, 16);
  idx.writeUInt16LE(1, 20); idx.write('k', 22); idx.write(sha('page'), 23, 32, 'hex');
  const dir = `it/vol/${org}/${vol}/commits/${commit}/`;
  store.set(`${dir}image.json`, new TextEncoder().encode(JSON.stringify({ v: 1, blockSize: 1048576, sizeBytes: 1073741824, segmentBlocks: 4096, segments: [sha('map')] })));
  store.set(`${dir}index.bin`, new Uint8Array(idx));
  store.set(ok('maps', sha('map')), new Uint8Array(map));
  store.set(ok('idx', sha('page')), new Uint8Array(10));
  for (const b of blocks) store.set(ok('blocks', b), new Uint8Array(100));
  store.set(ok('blocks', sha('garbage')), new Uint8Array(100));
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, created_at)
           VALUES (${vol}, ${org}, 'v', 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, ${new Date(OLD)})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at)
           VALUES (${commit}, ${vol}, ${org}, 1, true, 'fast', 'system', ${sha('i')}, ${sha('x')}, 1073741824, true, ${new Date(OLD)})`;
  orgB = await makeOrg(pg);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, created_at)
           VALUES (${volB}, ${orgB}, 'v', 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, ${new Date(OLD)})`;
});

/** An org whose sweep aborts every time: a commit's inline metadata unflushed for over an hour. */
async function makeAbortingOrg() {
  orgC = await makeOrg(pg);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, created_at)
           VALUES (${volC}, ${orgC}, 'v', 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, ${new Date(OLD)})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, meta_flushed, created_at)
           VALUES ('vc_00000000000000000000INFRA3', ${volC}, ${orgC}, 1, true, 'fast', 'system', ${sha('ci')}, ${sha('cx')}, 1073741824, true, false, ${new Date(OLD)})`;
}
afterAll(async () => {
  server.stop(true);
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_commits WHERE org_id = ${org}`;
  await pg`DELETE FROM volumes WHERE org_id = ${org}`;
  await pg`DELETE FROM region_state WHERE key = ${'vol.gc.block_sweep.org.' + org}`;
  await pg`DELETE FROM volumes WHERE org_id = ${orgB}`;
  if (orgC) {
    await pg`DELETE FROM volume_commits WHERE org_id = ${orgC}`;
    await pg`DELETE FROM volumes WHERE org_id = ${orgC}`;
    await cleanupOrg(pg, orgC);
  }
  await pg`DELETE FROM region_state WHERE key = ${'vol.gc.block_sweep.org.' + orgB}`;
  await cleanupOrg(pg, org);
  await cleanupOrg(pg, orgB);
  await pg.end();
});

dbTest('an org whose sweep hit a database blip is swept again in the same run, not a day later', async () => {
  const { runBlockSweep, readLoop, SWEEP_STATE } = await import('./gc');
  killOnList = true;
  const out = await runBlockSweep({ infraRetryWaitMs: [50, 50, 50] });
  expect(killed).toBeGreaterThan(0);
  const mine = out.find((r) => r.org === org)!;
  expect(mine.reason).toBeUndefined();
  expect(mine.ran).toBe(true);
  // Swept for real: the garbage block is reclaimed, the live ones kept, the bill set.
  expect(store.has(ok('blocks', sha('garbage')))).toBe(false);
  expect(store.has(ok('blocks', sha('b0')))).toBe(true);
  const [v] = await pg`SELECT unique_bytes::bigint AS b FROM volumes WHERE id = ${vol}`;
  expect(Number(v!.b)).toBeGreaterThan(0);
  const st = await readLoop(SWEEP_STATE);
  expect(st.abortedCount).toBe(0);
}, 60_000);

// The retry budget is the org's, not the run's. A run-wide count let the
// first org's blips use up every org's: here org B (the big org, sliced in
// the first round) hit its first blip after A had spent the run's two.
dbTest('each org gets its own database retries in a run', async () => {
  const { runBlockSweep, sweepOrg, resetBlockSweepStopForTests } = await import('./gc');
  resetBlockSweepStopForTests();
  await pg`DELETE FROM leader_lease WHERE scope = 'vol-block-sweep'`;
  store.set(ok('blocks', sha('garbage')), new Uint8Array(100));
  const script: Record<string, Array<'infra' | 'paused'>> = { [org]: ['infra', 'infra'], [orgB]: ['paused', 'infra', 'infra'] };
  const calls: Record<string, number> = {};
  const warns: string[] = [];
  const orig = console.warn;
  console.warn = (...a: unknown[]) => { warns.push(a.map(String).join(' ')); };
  let out;
  try {
    out = await runBlockSweep({
      infraRetryWaitMs: [50, 50],
      sweepOrg: async (o, opts) => {
        const step = script[o]?.[(calls[o] = (calls[o] ?? 0) + 1) - 1];
        const base = { org: o, live: 0, listed: 0, quarantined: 0, skippedRelive: 0, trashDeleted: 0, trashRestored: 0 };
        if (step === 'infra') return { ...base, ran: false, infra: true, reason: 'aborted, nothing deleted in this pass: CONNECTION_CLOSED' };
        if (step === 'paused') return { ...base, ran: true, paused: true };
        return sweepOrg(o, opts);
      },
    });
  } finally { console.warn = orig; }
  for (const o of [org, orgB]) {
    const r = out.find((x) => x.org === o)!;
    expect(r.reason).toBeUndefined();
    expect(r.ran).toBe(true);
    expect(warns.filter((l) => l.includes(`sweep ${o}: database unavailable, retrying in this run`)).length).toBe(2);
  }
  expect(calls[org]).toBe(3);
  expect(calls[orgB]).toBe(4);
  expect(store.has(ok('blocks', sha('garbage')))).toBe(false);
}, 60_000);

// The first round slices each org so every org gets an early turn, but the
// last one has no one to make room for: sliced, the biggest org (orgs run
// smallest first) paused after 20 min and walked all its roots again in the
// next round, every run. It is still sliced while an org it passed waits.
dbTest('the first round\'s last org runs to its end in one call unless an org it passed is waiting', async () => {
  const { runBlockSweep, sweepOrg, resetBlockSweepStopForTests } = await import('./gc');
  resetBlockSweepStopForTests();
  const run = async (slice: (ms: number | undefined) => number | undefined) => {
    await pg`DELETE FROM leader_lease WHERE scope = 'vol-block-sweep'`;
    const calls: Array<{ org: string; sliced: boolean; resumed: boolean; paused: boolean }> = [];
    await runBlockSweep({
      sweepOrg: async (o, opts) => {
        const r = await sweepOrg(o, { ...opts, sliceMs: slice(opts?.sliceMs) });
        calls.push({ org: o, sliced: opts?.sliceMs !== undefined, resumed: !!r.resumed, paused: !!r.paused });
        return r;
      },
    });
    const orgs = [...new Set(calls.map((c) => c.org))];
    expect(orgs.length).toBeGreaterThanOrEqual(2);
    return { calls, round0: calls.slice(0, orgs.length) };
  };

  // Every org before the last finishes inside its slice: the last is not sliced.
  const a = await run((ms) => ms);
  for (const c of a.round0.slice(0, -1)) expect(c).toMatchObject({ sliced: true, paused: false });
  expect(a.round0.at(-1)).toMatchObject({ sliced: false, paused: false, resumed: false });
  expect(a.calls.length).toBe(a.round0.length);

  // A slice that ends right after the walk: the first org pauses, so the
  // last is sliced too and both resume, unsliced, in the next round.
  const b = await run((ms) => (ms === undefined ? undefined : 0));
  for (const c of b.round0) expect(c).toMatchObject({ sliced: true, paused: true });
  for (const c of b.calls.slice(b.round0.length)) expect(c).toMatchObject({ sliced: false, paused: false, resumed: true });
  expect(b.calls.length).toBe(2 * b.round0.length);
}, 60_000);

// An org that aborts says why where the page reads it: region_state's
// abortedWhy, next to abortedOrgs.
dbTest('an org whose sweep aborts is recorded with its reason', async () => {
  const { runBlockSweep, readLoop, SWEEP_STATE, resetBlockSweepStopForTests } = await import('./gc');
  resetBlockSweepStopForTests();
  await pg`DELETE FROM leader_lease WHERE scope = 'vol-block-sweep'`;
  await makeAbortingOrg();
  const errors: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => { errors.push(a.map(String).join(' ')); };
  try { await runBlockSweep(); } finally { console.error = orig; }
  const st = await readLoop(SWEEP_STATE);
  expect(st.abortedOrgs).toContain(orgC);
  expect(st.abortedWhy?.[orgC]).toContain('inline metadata unflushed for over an hour');
  expect(st.abortedWhy?.[org]).toBeUndefined();
  expect(errors.some((l) => l.includes(`ALERT sweep ${orgC}`))).toBe(true);
}, 60_000);
