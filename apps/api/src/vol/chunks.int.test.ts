// The format 2 chunk catalog (vol/chunks.ts) and its host routes, against a
// real schema: who stores a chunk, what concurrent uploads are told, takeover
// of a dead upload's claims, gone packs, and the hosts that may ask.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '';
let hostA = '';
let hostB = '';
const vols: string[] = [];
const FP = createHash('sha256').update(`chunks-int-${randomBytes(8).toString('hex')}`).digest('hex');
const sha = (s: string) => createHash('sha256').update(`${FP}/${s}`).digest('hex');

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostA = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  hostB = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  for (const h of [hostA, hostB]) {
    await pg`UPDATE hosts SET vol_v = 9, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1', proxy_reachable = true WHERE id = ${h}`;
  }
  await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 2}'::jsonb WHERE id = ${hostA}`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_chunks WHERE org_id = ${orgId}`;
  for (const v of vols) {
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  for (const h of [hostA, hostB]) await pg`DELETE FROM hosts WHERE id = ${h}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function volume(format: number, gateway: string | null): Promise<string> {
  const id = newVolumeId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${gateway}, ${format}, 0)`;
  return id;
}

const ref = (s: string, pack: string, raw = 1000) => ({ sha: s, pack, off: 0, stored: 300, frameRaw: raw, at: 0, raw });

dbTest('a claim writes nothing: every new chunk is mine, a concurrent claim on this process waits, the first report wins and is inserted stored', async () => {
  const { claimChunks, chunksStored, resetClaimed } = await import('./chunks');
  resetClaimed();
  const [c1, c2, c3] = ['c1', 'c2', 'c3'].map(sha);
  const p1 = sha('p1'), p2 = sha('p2');
  const a = await claimChunks(orgId, 'vc_up1', [{ sha: c1, raw: 1000 }, { sha: c2, raw: 1000 }], []);
  expect(new Map(a.map((x) => [x.sha, x.state]))).toEqual(new Map([[c1, 'mine'], [c2, 'mine']]));
  // Claimed again by the same upload (a retried commit): still mine. By
  // another while the first has not reported: pending, as a pending row was,
  // but nothing is written.
  expect((await claimChunks(orgId, 'vc_up1', [{ sha: c1, raw: 1000 }], []))[0]!.state).toBe('mine');
  const b = await claimChunks(orgId, 'vc_up2', [{ sha: c1, raw: 1000 }, { sha: c3, raw: 1000 }], []);
  expect(new Map(b.map((x) => [x.sha, x.state]))).toEqual(new Map([[c1, 'pending'], [c3, 'mine']]));
  expect((await pg`SELECT count(*)::int AS n FROM volume_chunks WHERE org_id = ${orgId} AND sha IN (${c1}, ${c2}, ${c3})`)[0]!.n).toBe(0);
  expect(await chunksStored(orgId, 'vc_up1', [ref(c1, p1)])).toBe(1);
  // One tuple per chunk: the row went in stored, not pending and then updated.
  const [row] = await pg`SELECT state, owner, xmax::text AS xmax FROM volume_chunks WHERE org_id = ${orgId} AND sha = ${c1}`;
  expect(row).toEqual({ state: 'stored', owner: 'vc_up1', xmax: '0' });
  const c = await claimChunks(orgId, 'vc_up2', [{ sha: c1, raw: 1000 }], []);
  expect(c).toEqual([{ sha: c1, state: 'stored', ref: ref(c1, p1) }]);
  // A second report of a stored chunk does not move it.
  expect(await chunksStored(orgId, 'vc_up2', [ref(c1, p2)])).toBe(0);
  expect((await claimChunks(orgId, 'vc_up3', [{ sha: c1, raw: 1000 }], []))[0]!.ref!.pack).toBe(p1);
  const c9 = sha('c9');
  expect(await chunksStored(orgId, 'vc_up4', [ref(c9, p2)])).toBe(1);
  expect((await claimChunks(orgId, 'vc_up5', [{ sha: c9, raw: 1000 }], []))[0]!.state).toBe('stored');
});

dbTest('before the org\'s filter is loaded a claim looks every chunk up; after, only the ones it holds', async () => {
  const { claimChunks, chunksStored, chunkFilter } = await import('./chunks');
  const held = sha('f-held'), fresh = sha('f-new');
  await chunksStored(orgId, 'vc_f1', [ref(held, sha('f-pack'))]);
  chunkFilter.reset();
  // The claim's first ask starts the load and is not filtered.
  const asked = claimChunks(orgId, 'vc_f2', [{ sha: held, raw: 1000 }, { sha: fresh, raw: 1000 }], []);
  expect(chunkFilter.state(orgId)).toBe('loading');
  const before = await asked;
  expect(new Map(before.map((x) => [x.sha, x.state]))).toEqual(new Map([[held, 'stored'], [fresh, 'mine']]));
  await chunkFilter.settled();
  expect(chunkFilter.state(orgId)).toBe('ready');
  expect([...chunkFilter.probable(orgId, [held, fresh])!]).toEqual([held]);
  const after = await claimChunks(orgId, 'vc_f2', [{ sha: held, raw: 1000 }, { sha: fresh, raw: 1000 }], []);
  expect(new Map(after.map((x) => [x.sha, x.state]))).toEqual(new Map([[held, 'stored'], [fresh, 'mine']]));
  // A claim of nothing but new chunks does not touch the database.
  const news = Array.from({ length: 256 }, (_, i) => ({ sha: sha(`f-batch-${i}`), raw: 100 }));
  const t0 = performance.now();
  const got = await claimChunks(orgId, 'vc_f3', news, []);
  expect(got.length).toBe(256);
  expect(got.every((g) => g.state === 'mine')).toBe(true);
  expect(performance.now() - t0).toBeLessThan(50);
});

dbTest('a stale positive costs a lookup that finds nothing; a stale negative costs dedup until the catch-up reads it', async () => {
  const { claimChunks, chunksStored, chunkFilter } = await import('./chunks');
  chunkFilter.reset();
  await claimChunks(orgId, 'vc_s0', [{ sha: sha('s-warm'), raw: 1 }], []);
  await chunkFilter.settled();
  // Stored here, then dropped by another process: still in this filter.
  const pos = sha('s-pos');
  await chunksStored(orgId, 'vc_s1', [ref(pos, sha('s-pos-pack'))]);
  await pg`DELETE FROM volume_chunks WHERE org_id = ${orgId} AND sha = ${pos}`;
  expect(chunkFilter.probable(orgId, [pos])!.has(pos)).toBe(true);
  expect(await claimChunks(orgId, 'vc_s2', [{ sha: pos, raw: 1000 }], [])).toEqual([{ sha: pos, state: 'mine' }]);
  // Stored through another process: this filter does not hold it, so the
  // writer stores it again (a hint lost, never data) until a catch-up reads
  // the pages the table grew by.
  const neg = sha('s-neg'), negPack = sha('s-neg-pack');
  await pg`INSERT INTO volume_chunks (org_id, sha, state, owner, raw_len, pack_sha, frame_off, frame_stored, frame_raw, frame_at)
           VALUES (${orgId}, ${neg}, 'stored', 'vc_other_cp', 1000, ${negPack}, 0, 300, 1000, 0)`;
  expect(await claimChunks(orgId, 'vc_s3', [{ sha: neg, raw: 1000 }], [])).toEqual([{ sha: neg, state: 'mine' }]);
  await chunkFilter.catchUpNow();
  expect(await claimChunks(orgId, 'vc_s3', [{ sha: neg, raw: 1000 }], [])).toEqual([{ sha: neg, state: 'stored', ref: ref(neg, negPack) }]);
});

dbTest('pending rows an earlier control plane claimed are still answered and resolved by the report', async () => {
  const { claimChunks, chunksStored, chunkFilter, PENDING_TAKEOVER_MS } = await import('./chunks');
  const fresh = sha('lp-fresh'), stale = sha('lp-stale'), own = sha('lp-own');
  await pg`INSERT INTO volume_chunks (org_id, sha, state, owner, raw_len, updated_at) VALUES
           (${orgId}, ${fresh}, 'pending', 'vc_old_a', 500, now()),
           (${orgId}, ${stale}, 'pending', 'vc_old_b', 500, now() - make_interval(secs => ${PENDING_TAKEOVER_MS / 1000 + 5})),
           (${orgId}, ${own}, 'pending', 'vc_lp', 500, now())`;
  // Looked up (the filter is not loaded): another upload's live claim is
  // pending, a dead one's is mine without a takeover write, its own is mine.
  chunkFilter.reset();
  const got = await claimChunks(orgId, 'vc_lp', [fresh, stale, own].map((s) => ({ sha: s, raw: 500 })), []);
  expect(new Map(got.map((x) => [x.sha, x.state]))).toEqual(new Map([[fresh, 'pending'], [stale, 'mine'], [own, 'mine']]));
  const [st] = await pg`SELECT owner FROM volume_chunks WHERE org_id = ${orgId} AND sha = ${stale}`;
  expect(st!.owner).toBe('vc_old_b');
  // The filter reads pending rows too: once read, a live one is still looked up and waited on.
  await chunkFilter.settled();
  expect(chunkFilter.state(orgId)).toBe('ready');
  expect((await claimChunks(orgId, 'vc_lp2', [{ sha: fresh, raw: 500 }], []))[0]!.state).toBe('pending');
  // Whoever reports first resolves the pending row in the same statement.
  expect(await chunksStored(orgId, 'vc_lp', [ref(stale, sha('lp-pack'), 500), ref(own, sha('lp-pack'), 500)])).toBe(2);
  const rows = await pg`SELECT sha, state, owner FROM volume_chunks WHERE org_id = ${orgId} AND sha IN (${stale}, ${own}) ORDER BY owner`;
  expect(rows.map((r: any) => [r.state, r.owner])).toEqual([['stored', 'vc_lp'], ['stored', 'vc_lp']]);
  expect((await claimChunks(orgId, 'vc_lp3', [{ sha: own, raw: 500 }], []))[0]!.state).toBe('stored');
});

dbTest('a report is recorded in short statements within one call\'s time: what does not fit is left out, charged only the time it took', async () => {
  const { chunksStored, claimChunks, chunkFilter, catalogBudgetLeft, resetCatalogBudgets, STORED_STATEMENT_MAX, CATALOG_UPLOAD_BUDGET_MS } = await import('./chunks');
  resetCatalogBudgets();
  chunkFilter.reset();
  chunkFilter.probable(orgId, []);
  await chunkFilter.settled();
  expect(chunkFilter.state(orgId)).toBe('ready');
  const up = 'vc_split', p = sha('split-pack');
  // 300 refs, sorted: statements of 128, 128 and 44. A pending row in the
  // second statement's range is held by an open transaction, so that
  // statement waits on its lock until the report's time runs out.
  const refs = Array.from({ length: 300 }, (_, i) => ref(sha(`split-${i}`), p)).sort((a, b) => (a.sha < b.sha ? -1 : 1));
  const blocked = refs[STORED_STATEMENT_MAX + 5]!.sha;
  await pg`INSERT INTO volume_chunks (org_id, sha, state, owner, raw_len) VALUES (${orgId}, ${blocked}, 'pending', 'vc_split_holder', 1000)`;
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let locked!: () => void;
  const isLocked = new Promise<void>((r) => { locked = r; });
  const holder = pg.begin(async (tx) => {
    await tx`SELECT 1 FROM volume_chunks WHERE org_id = ${orgId} AND sha = ${blocked} FOR UPDATE`;
    locked();
    await held;
  });
  await isLocked;
  const t0 = Date.now();
  expect(await chunksStored(orgId, up, refs, { callMs: 800 })).toBe(STORED_STATEMENT_MAX);
  expect(Date.now() - t0).toBeLessThan(2_500);
  release();
  await holder;
  // The first statement committed and is in the filter; the rest is not recorded, and not in it.
  const n = (await pg`SELECT count(*)::int AS n FROM volume_chunks WHERE org_id = ${orgId} AND pack_sha = ${p}`)[0]!.n;
  expect(n).toBe(STORED_STATEMENT_MAX);
  const shas = refs.map((r) => r.sha);
  const probable = chunkFilter.probable(orgId, shas)!;
  expect(shas.slice(0, STORED_STATEMENT_MAX).every((s) => probable.has(s))).toBe(true);
  expect(shas.slice(STORED_STATEMENT_MAX).filter((s) => probable.has(s))).toEqual([]);
  // Charged what it spent, not the whole budget: the next report records.
  expect(catalogBudgetLeft(`stored:${up}`)).toBeGreaterThan(CATALOG_UPLOAD_BUDGET_MS - 2_500);
  expect(await chunksStored(orgId, up, refs.slice(STORED_STATEMENT_MAX))).toBe(300 - STORED_STATEMENT_MAX);
  const got = await claimChunks(orgId, 'vc_split_next', refs.map((r) => ({ sha: r.sha, raw: r.raw })), []);
  expect(got.filter((g) => g.state === 'stored').length).toBe(300);
  resetCatalogBudgets();
});

dbTest('a pack a writer found gone loses its rows; the chunk is the next writer\'s to store', async () => {
  const { claimChunks, chunksStored, forgetPacks } = await import('./chunks');
  const c = sha('gone-c'), p = sha('gone-p');
  await chunksStored(orgId, 'vc_g1', [ref(c, p, 700)]);
  expect((await claimChunks(orgId, 'vc_g2', [{ sha: c, raw: 700 }], []))[0]!.state).toBe('stored');
  expect((await claimChunks(orgId, 'vc_g2', [{ sha: c, raw: 700 }], [p]))[0]!.state).toBe('mine');
  // And the sweep's delete of a pack drops its rows too.
  const c2 = sha('swept-c'), p2 = sha('swept-p');
  await chunksStored(orgId, 'vc_g3', [ref(c2, p2)]);
  expect(await forgetPacks(orgId, [p2])).toBe(1);
  expect((await claimChunks(orgId, 'vc_g4', [{ sha: c2, raw: 1000 }], []))[0]!.state).toBe('mine');
});

dbTest('a stored row of another length is not the chunk: the writer stores its own copy', async () => {
  const { claimChunks, chunksStored } = await import('./chunks');
  const c = sha('len');
  await chunksStored(orgId, 'vc_l1', [ref(c, sha('lp'), 100)]);
  expect(await claimChunks(orgId, 'vc_l2', [{ sha: c, raw: 200 }], [])).toEqual([]);
});

dbTest('pending claims past their end of life are reaped; stored rows stay', async () => {
  const { chunksStored, reapPendingChunks, PENDING_REAP_MS } = await import('./chunks');
  const old = sha('old-pending'), kept = sha('kept-stored');
  await pg`INSERT INTO volume_chunks (org_id, sha, state, owner, raw_len) VALUES (${orgId}, ${old}, 'pending', 'vc_r1', 10)`;
  await chunksStored(orgId, 'vc_r1', [ref(kept, sha('kp'), 10)]);
  await pg`UPDATE volume_chunks SET updated_at = now() - make_interval(secs => ${PENDING_REAP_MS / 1000 + 60}) WHERE org_id = ${orgId} AND sha IN (${old}, ${kept})`;
  expect(await reapPendingChunks()).toBeGreaterThanOrEqual(1);
  const rows = await pg`SELECT sha, state FROM volume_chunks WHERE org_id = ${orgId} AND sha IN (${old}, ${kept})`;
  expect(rows.map((r: any) => r.sha)).toEqual([kept]);
});

dbTest('only a host that commits a format 2 volume may use its catalog', async () => {
  const { hostClaimChunks, hostChunksStored } = await import('./hostApi');
  const v2 = await volume(2, hostA);
  const v1 = await volume(1, hostA);
  const body = (volumeId: string) => ({ volumeId, upload: newCommitId(), chunks: [{ sha: sha(`route-${volumeId}`), raw: 4096 }], gone: [] });
  const ok = await hostClaimChunks(hostA, body(v2));
  expect(ok.status).toBe(200);
  expect((ok.body.chunks as any[])[0].state).toBe('mine');
  expect((await hostClaimChunks(hostB, body(v2))).status).toBe(403);
  expect((await hostClaimChunks(hostA, body(v1))).status).toBe(409);
  expect((await hostClaimChunks(hostA, { volumeId: v2, upload: 'x', chunks: [{ sha: 'nothex', raw: 1 }] })).status).toBe(400);
  // A mount on another host makes that host an authority too.
  const sbxMount = `vm_${randomBytes(8).toString('hex')}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, generation, state)
           VALUES (${sbxMount}, ${v2}, ${orgId}, ${`sbx_${randomBytes(6).toString('hex')}`}, ${hostB}, '/data', '', false, 1, 'mounted')`;
  expect((await hostClaimChunks(hostB, body(v2))).status).toBe(200);
  const st = await hostChunksStored(hostB, { volumeId: v2, upload: 'vc_x', refs: [ref(sha(`route-${v2}`), sha('rp'), 4096)] });
  expect(st.status).toBe(200);
  expect((await hostChunksStored(hostB, { volumeId: v2, upload: 'vc_x', refs: [{ ...ref(sha('bad'), sha('rp')), at: 900 }] })).status).toBe(400);
  // A save acked before its chunks are stored may still be storing them when
  // its mount closes: the host keeps its catalog a grace past the close.
  await pg`UPDATE volume_mounts SET unmounted_at = now() - interval '1 minute', state = 'unmounted' WHERE id = ${sbxMount}`;
  expect((await hostClaimChunks(hostB, body(v2))).status).toBe(200);
  expect((await hostChunksStored(hostB, { volumeId: v2, upload: 'vc_y', refs: [ref(sha(`route-${v2}`), sha('rp'), 4096)] })).status).toBe(200);
  await pg`UPDATE volume_mounts SET unmounted_at = now() - interval '31 minutes' WHERE id = ${sbxMount}`;
  expect((await hostClaimChunks(hostB, body(v2))).status).toBe(403);
  // A deleted volume gets no grace.
  await pg`UPDATE volume_mounts SET unmounted_at = now() - interval '1 minute' WHERE id = ${sbxMount}`;
  await pg`UPDATE volumes SET deleted_at = now() WHERE id = ${v2}`;
  expect((await hostClaimChunks(hostB, body(v2))).status).toBe(403);
});

dbTest('a format 2 volume needs a reader host', async () => {
  const { volumeFormat } = await import('./service');
  const { pickGatewayHost } = await import('./gateway');
  expect(volumeFormat({ volFormat: null })).toBe(1);
  expect(volumeFormat({ volFormat: 2 })).toBe(2);
  // Only hostA reads chunked blocks (volChunkV 2): a format 2 gateway is never hostB.
  for (let i = 0; i < 12; i++) {
    const gw = await pickGatewayHost(FP, null, undefined, 1);
    expect(gw?.id).toBe(hostA);
  }
  const any = new Set<string>();
  for (let i = 0; i < 24; i++) any.add((await pickGatewayHost(FP))!.id);
  expect(any.has(hostB)).toBe(true);
});

// 2026-10-28, main2: a 34 GB backlog asked the catalog ~1000 times on the
// planner's path, each claim slower than the host's timeout, and no try
// finished. The catalog now spends a bounded time per upload.
dbTest('a catalog call that runs past its time answers nothing, and the upload is answered at once from then on', async () => {
  const { claimChunks, chunksStored, chunkFilter, catalogBudgetLeft, resetCatalogBudgets } = await import('./chunks');
  resetCatalogBudgets();
  const up = 'vc_budget_slow';
  const c = sha('budget-slow'), p = sha('budget-gone');
  // A stored row of a pack the writer found gone, held by an open
  // transaction: the claim's delete of it waits on its row lock (one row, so
  // suites running beside this one are not held up).
  await chunksStored(orgId, 'vc_budget_holder', [ref(c, p, 100)]);
  chunkFilter.reset();
  chunkFilter.probable(orgId, []);
  await chunkFilter.settled();
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let locked!: () => void;
  const isLocked = new Promise<void>((r) => { locked = r; });
  const holder = pg.begin(async (tx) => {
    await tx`SELECT 1 FROM volume_chunks WHERE org_id = ${orgId} AND sha = ${c} FOR UPDATE`;
    locked();
    await held;
  });
  await isLocked;
  const t0 = Date.now();
  expect(await claimChunks(orgId, up, [{ sha: c, raw: 100 }], [p], { callMs: 300 })).toEqual([]);
  expect(Date.now() - t0).toBeLessThan(2_500);
  expect(catalogBudgetLeft(up)).toBe(0);
  release();
  await holder;
  // The lock is gone, but the upload's budget is spent: answered without the database.
  const t1 = Date.now();
  expect(await claimChunks(orgId, up, [{ sha: c, raw: 100 }], [p])).toEqual([]);
  expect(Date.now() - t1).toBeLessThan(50);
  // Nothing of the timed-out claim landed: the row is still there, and still in the filter.
  const [row] = await pg`SELECT owner FROM volume_chunks WHERE org_id = ${orgId} AND sha = ${c}`;
  expect(row!.owner).toBe('vc_budget_holder');
  expect(chunkFilter.probable(orgId, [c])!.has(c)).toBe(true);
  // Reports spend their own budget: the upload still records what it stored.
  const c2 = sha('budget-reported');
  expect(await chunksStored(orgId, up, [ref(c2, sha('budget-p'), 100)])).toBe(1);
  // Another upload is not charged for it: its claim drops the gone pack's row.
  expect((await claimChunks(orgId, 'vc_budget_other', [{ sha: c, raw: 100 }], [p]))[0]!.state).toBe('mine');
  expect((await pg`SELECT count(*)::int AS n FROM volume_chunks WHERE org_id = ${orgId} AND sha = ${c}`)[0]!.n).toBe(0);
  resetCatalogBudgets();
});

dbTest('an 83 GB-shaped backlog: tens of thousands of chunks claimed in host-sized batches, stored, then found stored by a retry', async () => {
  const { claimChunks, chunksStored, chunkFilter, resetCatalogBudgets, setCatalogUploadBudget } = await import('./chunks');
  resetCatalogBudgets();
  // The first batches are looked up while the org's filter loads, the rest are not.
  chunkFilter.reset();
  // This test is about batching, not about how fast the CI database is: a
  // budget the shared CI Postgres can outrun under parallel suites made it
  // flaky (2026-10-28). The budget's own behaviour is the test above.
  const restore = setCatalogUploadBudget(10 * 60_000);
  const slow = { callMs: 30_000 };
  const up = 'vc_backlog';
  const N = 20_000; // ~300 MB at the 15 KB average chunk main2's commits cut; the shape, not the bytes
  const BATCH = 256; // volimg.catalogClaimMax
  const all = Array.from({ length: N }, (_, i) => ({ sha: sha(`backlog-${i}`), raw: 1000 + (i % 3000) }));
  let mine = 0;
  const t0 = Date.now();
  for (let i = 0; i < N; i += BATCH) {
    const got = await claimChunks(orgId, up, all.slice(i, i + BATCH), [], slow);
    mine += got.filter((g) => g.state === 'mine').length;
  }
  const claimMs = Date.now() - t0;
  expect(mine).toBe(N);
  // Each phase is its own budget here: this test is about batching, not about
  // how fast the CI database is.
  resetCatalogBudgets();
  // A pack holds ~530 chunks: report them pack by pack, as the uploads do.
  const PACK = 530;
  let recorded = 0;
  const t1 = Date.now();
  for (let i = 0; i < N; i += PACK) {
    const p = sha(`backlog-pack-${i}`);
    recorded += await chunksStored(orgId, up, all.slice(i, i + PACK).map((c, j) => ({ sha: c.sha, pack: p, off: j * 64, stored: 64, frameRaw: c.raw, at: 0, raw: c.raw })), slow);
  }
  expect(recorded).toBe(N);
  const reportMs = Date.now() - t1;
  // The retry (same upload id) and a later commit both find every chunk stored.
  for (const who of [up, 'vc_backlog_next']) {
    resetCatalogBudgets();
    let stored = 0;
    for (let i = 0; i < N; i += BATCH) {
      stored += (await claimChunks(orgId, who, all.slice(i, i + BATCH), [], slow)).filter((g) => g.state === 'stored').length;
    }
    expect(stored).toBe(N);
  }
  console.log(`[backlog] ${N} chunks claimed in ${claimMs} ms (${Math.ceil(N / BATCH)} claims), reported in ${reportMs} ms (${Math.ceil(N / PACK)} reports)`);
  restore();
  resetCatalogBudgets();
}, 300_000);

// CATALOG CALLS HAVE THEIR OWN CONNECTIONS. Prod 2026-11-06 11:31-11:35: they held
// the equivalent of 11-12 of the 24 request connections in cold reads, and user
// reads queued behind them until the 5 s hedge (vol/catalogDb.ts).
dbTest('a claim and a report run on the catalog client, not the request pool', async () => {
  const { claimChunks, chunksStored, resetCatalogBudgets } = await import('./chunks');
  const { egressMeter } = await import('../db/egressMeter');
  resetCatalogBudgets();
  const s = sha('own-client');
  egressMeter.roll(1_000); // start a clean window
  await claimChunks(orgId, 'own-client-upload', [{ sha: s, raw: 100 }], []);
  await chunksStored(orgId, 'own-client-upload', [{ sha: s, pack: sha('own-client-pack'), off: 0, stored: 10, frameRaw: 100, at: 0, raw: 100 }]);
  const window = egressMeter.roll(1_000);
  const mine = window.top.filter((t) => t.text.includes('volume_chunks'));
  expect(mine.length).toBeGreaterThan(0);
  for (const t of mine) expect(t.pool, t.text).toBe('catalog');
});

// Prod 2026-11-07 04:30:32: a catalog transaction sat idle in transaction with its
// client gone quiet, holding one of the six catalog connections until a swap.
dbTest('a catalog transaction left waiting for its client is ended by the server, and the connection comes back', async () => {
  const { catalogBudgetLeft, claimChunks, resetCatalogBudgets, setCatalogIdleTx, withinBudget } = await import('./chunks');
  const { catalogDb } = await import('./catalogDb');
  const { sql } = await import('drizzle-orm');
  resetCatalogBudgets();
  const restore = setCatalogIdleTx(250);
  const app = `chunks-idle-tx-${process.pid}`;
  try {
    const stuck = withinBudget('idle-tx-upload', 'answered', async (_tx, send) => {
      await send([sql`SELECT set_config('application_name', ${app}, true)`], { commit: false });
      await Bun.sleep(1_000);        // the client goes quiet inside the transaction
      await send([sql`select 1`], { commit: false });
      return 'still in the transaction';
    }, { callMs: 3_000, slackMs: 2_000 }).catch((e) => e?.code ?? String(e));
    await Bun.sleep(700);

    const open = await pg`SELECT pid FROM pg_stat_activity WHERE application_name = ${app} AND state LIKE 'idle in transaction%'`;
    expect(open.length).toBe(0);
    expect(await stuck).not.toBe('still in the transaction');
  } finally {
    restore();
  }
  expect(catalogBudgetLeft('idle-tx-after')).toBeGreaterThan(0);
  const s = sha('idle-tx-after');
  await catalogDb().execute(sql`select 1`);
  expect(await claimChunks(orgId, 'idle-tx-after', [{ sha: s, raw: 100 }], [])).toEqual([{ sha: s, state: 'mine' }]);
});

dbTest('with every catalog connection busy: requests are unaffected, a claim answers in its time, and what it would have done is left undone', async () => {
  const { claimChunks, catalogBudgetLeft, resetCatalogBudgets, CATALOG_WAIT_MS } = await import('./chunks');
  const { catalogDb } = await import('./catalogDb');
  const { CATALOG_DB_MAX } = await import('../db/poolSize');
  const { db } = await import('../db/client');
  const { sql } = await import('drizzle-orm');
  resetCatalogBudgets();
  // A row the claim would drop: its pack is gone.
  const kept = sha('left-undone');
  const pack = sha('left-undone-pack');
  await pg`INSERT INTO volume_chunks (org_id, sha, state, owner, raw_len, pack_sha, frame_off, frame_stored, frame_raw, frame_at, updated_at)
           VALUES (${orgId}, ${kept}, 'stored', 'x', 100, ${pack}, 0, 10, 100, 0, now())`;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const held = Array.from({ length: CATALOG_DB_MAX }, () => catalogDb().transaction(async () => { await gate; }));
  await Bun.sleep(100); // every connection is in its transaction
  const t0 = Date.now();
  const ping = await db.execute(sql`select 1 as ok`);
  expect((ping as any)[0].ok).toBe(1);
  expect(Date.now() - t0).toBeLessThan(1_000);

  const upload = 'queued-past-its-time';
  const s = sha('queued');
  const t1 = Date.now();
  const answers = await claimChunks(orgId, upload, [{ sha: s, raw: 100 }], [pack]);
  // It waits CATALOG_WAIT_MS for a connection, not its whole call time (4 s).
  expect(Date.now() - t1).toBeGreaterThanOrEqual(CATALOG_WAIT_MS - 5);
  expect(Date.now() - t1).toBeLessThan(CATALOG_WAIT_MS + 700);
  expect(answers).toEqual([]); // out of time: every chunk is the writer's to store
  expect(catalogBudgetLeft(upload)).toBeGreaterThan(0); // not this upload's fault

  release();
  await Promise.all(held);
  await Bun.sleep(300); // the queued transaction has its connection now
  const rows = await pg`SELECT 1 FROM volume_chunks WHERE org_id = ${orgId} AND sha = ${kept}`;
  expect(rows.length).toBe(1);
}, 30_000);
