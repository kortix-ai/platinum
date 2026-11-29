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
// The two bulk tests load hundreds and tens of thousands of chunks. In the shared org those rows fill its
// probable-stored filter, and a later single report (swept-c, own-client-upload) could be a false positive
// that chunksStored drops: never written, so forgetPacks deleted 0 (Dev deploy of d227ad6cd, 2026-11-09).
// Each bulk test writes into an org of its own.
const bulkOrgs: string[] = [];
async function bulkOrg(): Promise<string> {
  const id = await makeOrg(pg);
  bulkOrgs.push(id);
  return id;
}
const FP = createHash('sha256').update(`chunks-int-${randomBytes(8).toString('hex')}`).digest('hex');
const sha = (s: string) => createHash('sha256').update(`${FP}/${s}`).digest('hex');
/** A sha that is, or is not, a catalog hook (first byte below 04). */
function shaOf(s: string, hook: boolean): string {
  for (let i = 0; ; i++) {
    const h = sha(`${s}#${i}`);
    if ((h < '04') === hook) return h;
  }
}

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
  await pg`DELETE FROM volume_chunk_refs WHERE org_id = ${orgId}`;
  for (const v of vols) {
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  for (const h of [hostA, hostB]) await pg`DELETE FROM hosts WHERE id = ${h}`;
  await cleanupOrg(pg, orgId);
  for (const o of bulkOrgs) {
    await pg`DELETE FROM volume_chunks WHERE org_id = ${o}`;
    await pg`DELETE FROM volume_chunk_refs WHERE org_id = ${o}`;
    await cleanupOrg(pg, o);
  }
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

/** Rows of the refs table (binary shas) for these hex shas. */
async function refsRows(org: string, shas: string[]): Promise<number> {
  return (await pg`SELECT count(*)::int AS n FROM volume_chunk_refs WHERE org_id = ${org}
    AND sha = ANY(ARRAY(SELECT decode(x, 'hex') FROM unnest(${shas}::text[]) x))`)[0]!.n;
}

const ref = (s: string, pack: string, raw = 1000) => ({ sha: s, pack, off: 0, stored: 300, frameRaw: raw, at: 0, raw });

/** Report and wait for the queue to write: these tests read the table straight after. */
async function reported(orgId_: string, upload: string, refs: ReturnType<typeof ref>[]): Promise<number> {
  const { chunksStored, chunkReportsDrained } = await import('./chunks');
  const n = await chunksStored(orgId_, upload, refs);
  await chunkReportsDrained();
  return n;
}

dbTest('a claim writes nothing: every new chunk is mine, a concurrent claim on this process waits, the first report wins and is inserted stored', async () => {
  const { claimChunks, resetClaimed } = await import('./chunks');
  resetClaimed();
  // c1 is a hook: the only kind a claim holds for its first claimer.
  const c1 = shaOf('c1', true), [c2, c3] = ['c2', 'c3'].map(sha);
  const p1 = sha('p1'), p2 = sha('p2');
  const a = await claimChunks(orgId, 'vc_up1', [{ sha: c1, raw: 1000 }, { sha: c2, raw: 1000 }], []);
  expect(new Map(a.map((x) => [x.sha, x.state]))).toEqual(new Map([[c1, 'mine'], [c2, 'mine']]));
  // Claimed again by the same upload (a retried commit): still mine. By
  // another while the first has not reported: pending, as a pending row was,
  // but nothing is written.
  expect((await claimChunks(orgId, 'vc_up1', [{ sha: c1, raw: 1000 }], []))[0]!.state).toBe('mine');
  const b = await claimChunks(orgId, 'vc_up2', [{ sha: c1, raw: 1000 }, { sha: c3, raw: 1000 }], []);
  expect(new Map(b.map((x) => [x.sha, x.state]))).toEqual(new Map([[c1, 'pending'], [c3, 'mine']]));
  expect(await refsRows(orgId, [c1, c2, c3])).toBe(0);
  expect((await pg`SELECT count(*)::int AS n FROM volume_chunks WHERE org_id = ${orgId} AND sha IN (${c1}, ${c2}, ${c3})`)[0]!.n).toBe(0);
  expect(await reported(orgId, 'vc_up1', [ref(c1, p1)])).toBe(1);
  // One tuple per chunk, in the refs table: inserted once, never updated.
  const xmax = async () => (await pg`SELECT xmax::text AS x, encode(pack_sha, 'hex') AS p FROM volume_chunk_refs WHERE org_id = ${orgId} AND sha = decode(${c1}, 'hex')`)[0];
  expect(await xmax()).toEqual({ x: '0', p: p1 });
  const c = await claimChunks(orgId, 'vc_up2', [{ sha: c1, raw: 1000 }], []);
  expect(c).toEqual([{ sha: c1, state: 'stored', ref: ref(c1, p1) }]);
  // A second report of a stored chunk does not move it, and writes nothing to
  // its row (DO NOTHING: no tuple lock, so no heap write and no full page).
  // With the filter unread the report is not held back, so it reaches the INSERT.
  const { chunkFilter } = await import('./chunks');
  chunkFilter.reset();
  await reported(orgId, 'vc_up2', [ref(c1, p2)]);
  expect(await xmax()).toEqual({ x: '0', p: p1 });
  expect((await claimChunks(orgId, 'vc_up3', [{ sha: c1, raw: 1000 }], []))[0]!.ref!.pack).toBe(p1);
  const c9 = sha('c9');
  expect(await reported(orgId, 'vc_up4', [ref(c9, p2)])).toBe(1);
  expect((await claimChunks(orgId, 'vc_up5', [{ sha: c9, raw: 1000 }], []))[0]!.state).toBe('stored');
});

dbTest('a chunk that is not a hook is never held for another upload: its report need not record it, so nothing would end the wait', async () => {
  const { claimChunks, resetClaimed } = await import('./chunks');
  resetClaimed();
  const anchor = shaOf('nh-anchor', false), inner = shaOf('nh-inner', false), hook = shaOf('nh-hook', true);
  const pack = sha('nh-pack');
  const ask = [{ sha: anchor, raw: 1000 }, { sha: inner, raw: 1000 }, { sha: hook, raw: 1000 }];
  const a = await claimChunks(orgId, 'vc_nh1', ask, []);
  expect(a.every((x) => x.state === 'mine')).toBe(true);
  // A second upload before the first reports: only the hook waits.
  const b = await claimChunks(orgId, 'vc_nh2', ask, []);
  expect(new Map(b.map((x) => [x.sha, x.state]))).toEqual(new Map([[anchor, 'mine'], [inner, 'mine'], [hook, 'pending']]));
  // The first upload stores all three in one pack: its report records the
  // anchor (first in the pack) and the hook, and leaves the inner chunk out.
  // The inner chunk used to stay held, answered pending to every writer for
  // PENDING_TAKEOVER_MS, each of which waited out its PendingWait for it.
  await reported(orgId, 'vc_nh1', [ref(anchor, pack), { ...ref(inner, pack), off: 300 }, { ...ref(hook, pack), off: 600 }]);
  expect(await refsRows(orgId, [anchor, inner, hook])).toBe(2);
  const c = await claimChunks(orgId, 'vc_nh3', ask, []);
  expect(new Map(c.map((x) => [x.sha, x.state]))).toEqual(new Map([[anchor, 'stored'], [inner, 'mine'], [hook, 'stored']]));
});

dbTest('before the org\'s filter is loaded a claim looks every chunk up; after, only the ones it holds', async () => {
  const { claimChunks, chunkFilter } = await import('./chunks');
  const held = sha('f-held'), fresh = sha('f-new');
  await reported(orgId, 'vc_f1', [ref(held, sha('f-pack'))]);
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
  const { claimChunks, chunkFilter } = await import('./chunks');
  chunkFilter.reset();
  await claimChunks(orgId, 'vc_s0', [{ sha: sha('s-warm'), raw: 1 }], []);
  await chunkFilter.settled();
  // Stored here, then dropped by another process: still in this filter.
  const pos = sha('s-pos');
  await reported(orgId, 'vc_s1', [ref(pos, sha('s-pos-pack'))]);
  await pg`DELETE FROM volume_chunk_refs WHERE org_id = ${orgId} AND sha = decode(${pos}, 'hex')`;
  expect(chunkFilter.probable(orgId, [pos])!.has(pos)).toBe(true);
  expect(await claimChunks(orgId, 'vc_s2', [{ sha: pos, raw: 1000 }], [])).toEqual([{ sha: pos, state: 'mine' }]);
  // Stored through another process: this filter does not hold it, so the
  // writer stores it again (a hint lost, never data) until a catch-up reads
  // the pages the table grew by.
  const neg = sha('s-neg'), negPack = sha('s-neg-pack');
  await pg`INSERT INTO volume_chunk_refs (org_id, sha, pack_sha, frame_off, frame_stored, frame_raw, frame_at, raw_len)
           VALUES (${orgId}, decode(${neg}, 'hex'), decode(${negPack}, 'hex'), 0, 300, 1000, 0, 1000)`;
  expect(await claimChunks(orgId, 'vc_s3', [{ sha: neg, raw: 1000 }], [])).toEqual([{ sha: neg, state: 'mine' }]);
  await chunkFilter.catchUpNow();
  expect(await claimChunks(orgId, 'vc_s3', [{ sha: neg, raw: 1000 }], [])).toEqual([{ sha: neg, state: 'stored', ref: ref(neg, negPack) }]);
});

dbTest('pending rows an earlier control plane claimed are still answered, and the report records the chunk in the refs table', async () => {
  const { claimChunks, legacyFilter: chunkFilter, PENDING_TAKEOVER_MS } = await import('./chunks');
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
  // Whoever reports first records the chunk in the refs table, which a claim
  // answers from; the old pending row is left to the reaper.
  // Each in a pack of its own: the catalog keeps a pack's anchor (catalogKeep).
  expect(await reported(orgId, 'vc_lp', [ref(stale, sha('lp-pack-a'), 500), ref(own, sha('lp-pack-b'), 500)])).toBe(2);
  expect(await refsRows(orgId, [stale, own])).toBe(2);
  const rows = await pg`SELECT state FROM volume_chunks WHERE org_id = ${orgId} AND sha IN (${stale}, ${own})`;
  expect(rows.map((r: any) => r.state)).toEqual(['pending', 'pending']);
  expect((await claimChunks(orgId, 'vc_lp3', [{ sha: own, raw: 500 }], []))[0]!.state).toBe('stored');
});

// Prod 2026-11-08/09: 79% of the reported chunks were not recorded. A report
// held its INSERT's time, an upload's report time ran out within its first
// packs, and the rest were answered with nothing recorded.
dbTest('a report past the time the catalog can give it is recorded all the same (every row it keeps), behind a host that is answered at once', async () => {
  const chunks = await import('./chunks') as any;
  const { chunksStored, chunkFilter, resetCatalogBudgets, setCatalogUploadBudget } = chunks;
  resetCatalogBudgets();
  chunkFilter.reset();
  const org = await bulkOrg();
  // Every row of this org costs its INSERT a millisecond or so: a report of
  // packs is slow in the way a burst of cold PK pages is.
  await pg.unsafe(`CREATE OR REPLACE FUNCTION public.chunks_test_slow_row() RETURNS trigger AS $f$ BEGIN PERFORM pg_sleep(0.015); RETURN NEW; END $f$ LANGUAGE plpgsql`);
  await pg.unsafe(`CREATE TRIGGER chunks_test_slow BEFORE INSERT ON volume_chunk_refs FOR EACH ROW WHEN (NEW.org_id = '${org}') EXECUTE FUNCTION public.chunks_test_slow_row()`);
  const restore = setCatalogUploadBudget(1_500); // the 20 s budget a large write spends, scaled down
  try {
    const up = 'vc_slow_catalog';
    const packs = 12, perPack = 64;
    const all: ReturnType<typeof ref>[] = [];
    const t0 = Date.now();
    let slowest = 0;
    for (let p = 0; p < packs; p++) {
      const pk = sha(`slow-pack-${p}`);
      const refs = Array.from({ length: perPack }, (_, i) => ref(sha(`slow-${p}-${i}`), pk));
      all.push(...refs);
      const t1 = Date.now();
      await chunksStored(org, up, refs);
      slowest = Math.max(slowest, Date.now() - t1);
    }
    await chunks.chunkReportsDrained?.();
    await Bun.sleep(chunks.chunkReportsDrained ? 0 : 1_500);
    const shas = all.map((r) => r.sha);
    const n = await refsRows(org, shas);
    const kept = chunks.catalogKeep(all).length;
    console.log(`[slow catalog] ${n} of the ${kept} kept of ${all.length} recorded; reports took ${Date.now() - t0} ms in all, the slowest answered in ${slowest} ms`);
    expect(n).toBe(kept);
    expect(slowest).toBeLessThan(500); // the host is not kept waiting for the database
  } finally {
    restore();
    await pg.unsafe(`DROP TRIGGER IF EXISTS chunks_test_slow ON volume_chunk_refs`);
    await pg.unsafe(`DROP FUNCTION IF EXISTS public.chunks_test_slow_row()`);
    resetCatalogBudgets();
  }
}, 60_000);

dbTest('a chunk a report has queued is answered stored before its row is written', async () => {
  const { claimChunks, chunksStored, chunkReportsDrained } = await import('./chunks');
  const c = sha('queued-answer'), p = sha('queued-answer-p');
  // Hold the table so the report's INSERT cannot run.
  await pg.begin(async (tx) => {
    await tx`LOCK TABLE volume_chunk_refs IN SHARE ROW EXCLUSIVE MODE`;
    await chunksStored(orgId, 'vc_q1', [ref(c, p)]);
    const got = await claimChunks(orgId, 'vc_q2', [{ sha: c, raw: 1000 }], []);
    expect(got).toEqual([{ sha: c, state: 'stored', ref: ref(c, p) }]);
    expect((await tx`SELECT count(*)::int AS n FROM volume_chunk_refs WHERE org_id = ${orgId} AND sha = decode(${c}, 'hex')`)[0]!.n).toBe(0);
  });
  expect(await chunkReportsDrained()).toBe(true);
  expect(await refsRows(orgId, [c])).toBe(1);
}, 30_000);

dbTest('a pack a writer found gone loses its rows; the chunk is the next writer\'s to store', async () => {
  const { claimChunks, forgetPacks } = await import('./chunks');
  const c = sha('gone-c'), p = sha('gone-p');
  await reported(orgId, 'vc_g1', [ref(c, p, 700)]);
  expect((await claimChunks(orgId, 'vc_g2', [{ sha: c, raw: 700 }], []))[0]!.state).toBe('stored');
  expect((await claimChunks(orgId, 'vc_g2', [{ sha: c, raw: 700 }], [p]))[0]!.state).toBe('mine');
  // And the sweep's delete of a pack drops its rows too.
  const c2 = sha('swept-c'), p2 = sha('swept-p');
  expect(await reported(orgId, 'vc_g3', [ref(c2, p2)])).toBe(1);   // recorded, not taken for a stored one
  expect(await refsRows(orgId, [c2])).toBe(1);
  expect(await forgetPacks(orgId, [p2])).toBe(1);
  expect((await claimChunks(orgId, 'vc_g4', [{ sha: c2, raw: 1000 }], []))[0]!.state).toBe('mine');
});

dbTest('a stored row of another length is not the chunk: the writer stores its own copy', async () => {
  const { claimChunks } = await import('./chunks');
  const c = sha('len');
  await reported(orgId, 'vc_l1', [ref(c, sha('lp'), 100)]);
  expect(await claimChunks(orgId, 'vc_l2', [{ sha: c, raw: 200 }], [])).toEqual([]);
});

dbTest('pending claims past their end of life are reaped; stored rows stay', async () => {
  const { reapPendingChunks, PENDING_REAP_MS } = await import('./chunks');
  const old = sha('old-pending'), kept = sha('kept-stored');
  await pg`INSERT INTO volume_chunks (org_id, sha, state, owner, raw_len) VALUES (${orgId}, ${old}, 'pending', 'vc_r1', 10)`;
  await reported(orgId, 'vc_r1', [ref(kept, sha('kp'), 10)]);
  await pg`UPDATE volume_chunks SET updated_at = now() - make_interval(secs => ${PENDING_REAP_MS / 1000 + 60}) WHERE org_id = ${orgId} AND sha IN (${old}, ${kept})`;
  expect(await reapPendingChunks()).toBeGreaterThanOrEqual(1);
  const rows = await pg`SELECT sha, state FROM volume_chunks WHERE org_id = ${orgId} AND sha IN (${old}, ${kept})`;
  expect(rows.map((r: any) => r.sha)).toEqual([]);
  expect(await refsRows(orgId, [kept])).toBe(1);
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
  // A chunk it cannot look up is left out of the answer (the writer stores
  // it); the rest of the claim is answered. A claim of a hook with raw 0 was
  // refused whole (prod 2026-11-26..28).
  const good = sha(`route-good-${v2}`);
  const mixed = await hostClaimChunks(hostA, { volumeId: v2, upload: newCommitId(),
    chunks: [{ sha: 'nothex', raw: 1 }, { sha: sha('raw-zero'), raw: 0 }, { sha: good, raw: 4096 }] });
  expect(mixed.status).toBe(200);
  expect((mixed.body.chunks as any[]).map((c) => [c.sha, c.state])).toEqual([[good, 'mine']]);
  expect((await hostClaimChunks(hostA, { volumeId: v2, upload: 'x', chunks: 'nope' })).status).toBe(400);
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
dbTest('a claim that runs past its time answers nothing and costs its own time, so the upload is still answered; only a spent budget answers at once', async () => {
  const { claimChunks, chunkFilter, catalogBudgetLeft, resetCatalogBudgets, setCatalogUploadBudget, CATALOG_UPLOAD_BUDGET_MS } = await import('./chunks');
  resetCatalogBudgets();
  const up = 'vc_budget_slow';
  const c = sha('budget-slow'), p = sha('budget-gone');
  // A stored row of a pack the writer found gone, held by an open
  // transaction: the claim's delete of it waits on its row lock (one row, so
  // suites running beside this one are not held up).
  // Every precondition of the wait is asserted, not assumed: on main's Dev deploy of 8db3f9e78
  // (2026-11-09) the claim below answered 'mine' in 3.8 ms, i.e. it never waited on the lock, and the
  // test died with the lock still held, which hung the file's cleanup for bun's 5 s default.
  expect(await reported(orgId, 'vc_budget_holder', [ref(c, p, 100)])).toBe(1);
  expect(await refsRows(orgId, [c])).toBe(1);
  chunkFilter.reset();
  chunkFilter.probable(orgId, []);
  await chunkFilter.settled();
  // The claim must go to the database for c: a filter that does not hold it would answer 'mine' at once.
  const f = chunkFilter.probable(orgId, [c]);
  expect(f === null || f.has(c), 'the filter must hold the stored chunk (or not be read yet)').toBe(true);
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let locked!: (n: number) => void;
  const isLocked = new Promise<number>((r) => { locked = r; });
  const holder = pg.begin(async (tx) => {
    const rows = await tx`SELECT 1 FROM volume_chunk_refs WHERE org_id = ${orgId} AND sha = decode(${c}, 'hex') FOR UPDATE`;
    locked(rows.length);
    await held;
  });
  try {
    expect(await isLocked, 'the holder must hold the stored row').toBe(1);
    const t0 = Date.now();
    expect(await claimChunks(orgId, up, [{ sha: c, raw: 100 }], [p], { callMs: 300 })).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(2_500);
    // Charged what it spent, not the whole budget.
    expect(catalogBudgetLeft(up)).toBeGreaterThan(CATALOG_UPLOAD_BUDGET_MS - 2_500);
  } finally {
    // However the test ends, the lock goes: a held row lock hung afterAll's DELETE (5 s default).
    release();
    await holder.catch(() => {});
  }
  // The upload's next claim is answered from the database, gone pack and all.
  expect((await claimChunks(orgId, up, [{ sha: c, raw: 100 }], [p]))[0]!.state).toBe('mine');
  expect(await refsRows(orgId, [c])).toBe(0);
  // A budget actually spent answers at once, without the database.
  const restore = setCatalogUploadBudget(0);
  try {
    const t1 = Date.now();
    expect(await claimChunks(orgId, 'vc_budget_spent', [{ sha: sha('budget-new'), raw: 100 }], [p])).toEqual([]);
    expect(Date.now() - t1).toBeLessThan(50);
  } finally { restore(); resetCatalogBudgets(); }
}, 30_000);

dbTest('an 83 GB-shaped backlog: tens of thousands of chunks claimed in host-sized batches, stored, then found stored by a retry', async () => {
  const { claimChunks, chunksStored, chunkReportsDrained, chunkFilter, resetCatalogBudgets, setCatalogUploadBudget, catalogKeep } = await import('./chunks');
  resetCatalogBudgets();
  // The first batches are looked up while the org's filter loads, the rest are not.
  chunkFilter.reset();
  const org = await bulkOrg();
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
    const got = await claimChunks(org, up, all.slice(i, i + BATCH), [], slow);
    mine += got.filter((g) => g.state === 'mine').length;
  }
  const claimMs = Date.now() - t0;
  expect(mine).toBe(N);
  // Each phase is its own budget here: this test is about batching, not about
  // how fast the CI database is.
  resetCatalogBudgets();
  // A pack holds ~530 chunks: report them pack by pack, as the uploads do.
  const PACK = 530;
  let recorded = 0, kept = 0;
  const t1 = Date.now();
  for (let i = 0; i < N; i += PACK) {
    const p = sha(`backlog-pack-${i}`);
    const refs = all.slice(i, i + PACK).map((c, j) => ({ sha: c.sha, pack: p, off: j * 64, stored: 64, frameRaw: c.raw, at: 0, raw: c.raw }));
    kept += catalogKeep(refs).length;
    recorded += await chunksStored(org, up, refs);
  }
  // The catalog keeps a sample (hooks, one anchor a pack); a writer learns the
  // rest of a pack from its footer (volimg/catalogsample.go).
  expect(recorded).toBe(kept);
  expect(kept).toBeLessThan(N / 64 * 1.3 + N / PACK + 1);
  expect(await chunkReportsDrained(120_000)).toBe(true);
  const reportMs = Date.now() - t1;
  // The retry (same upload id) and a later commit both find every chunk stored.
  for (const who of [up, 'vc_backlog_next']) {
    resetCatalogBudgets();
    let stored = 0;
    for (let i = 0; i < N; i += BATCH) {
      stored += (await claimChunks(org, who, all.slice(i, i + BATCH), [], slow)).filter((g) => g.state === 'stored').length;
    }
    expect(stored).toBe(kept);
  }
  console.log(`[backlog] ${N} chunks (${kept} rows) claimed in ${claimMs} ms (${Math.ceil(N / BATCH)} claims), reported in ${reportMs} ms (${Math.ceil(N / PACK)} reports)`);
  restore();
  resetCatalogBudgets();
}, 300_000);

// CATALOG CALLS HAVE THEIR OWN CONNECTIONS. Prod 2026-11-06 11:31-11:35: they held
// the equivalent of 11-12 of the 24 request connections in cold reads, and user
// reads queued behind them until the 5 s hedge (vol/catalogDb.ts).
dbTest('a claim and a report run on the catalog client, not the request pool', async () => {
  const { claimChunks, chunksStored, chunkReportsDrained, resetCatalogBudgets } = await import('./chunks');
  const { egressMeter } = await import('../db/egressMeter');
  resetCatalogBudgets();
  const s = sha('own-client');
  egressMeter.roll(1_000); // start a clean window
  await claimChunks(orgId, 'own-client-upload', [{ sha: s, raw: 100 }], []);
  await chunksStored(orgId, 'own-client-upload', [{ sha: s, pack: sha('own-client-pack'), off: 0, stored: 10, frameRaw: 100, at: 0, raw: 100 }]);
  await chunkReportsDrained();
  const window = egressMeter.roll(1_000);
  const mine = window.top.filter((t) => t.text.includes('volume_chunk'));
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

// The filter's table read sends one row per org a page range holds, its prefixes end to end (2026-11-16: a
// rebuild was 91.5% of the CP's database egress at a row per chunk). It must read exactly what a row per
// chunk read: every chunk of each org asked for, nothing of the others.
dbTest('a filter scan reads every chunk of the orgs it asks for, and none of the others', async () => {
  const { chunkFilterSource } = await import('./chunks');
  const a = await bulkOrg(), b = await bulkOrg(), c = await bulkOrg();
  const sa = Array.from({ length: 30 }, (_, i) => sha(`scan-a-${i}`));
  const sb = Array.from({ length: 7 }, (_, i) => sha(`scan-b-${i}`));
  // Each in a pack of its own: the catalog keeps a pack's anchor (catalogKeep).
  await reported(a, 'vc_sa', sa.map((x, i) => ref(x, sha(`scan-pack-a-${i}`))));
  await reported(b, 'vc_sb', sb.map((x, i) => ref(x, sha(`scan-pack-b-${i}`))));
  await reported(c, 'vc_sc', [ref(sha('scan-c'), sha('scan-pack-c'))]);
  const pages = await chunkFilterSource.pages();
  const got = await chunkFilterSource.scan([a, b], 0, pages + 1);
  const want = await pg<{ o: string; p: string }[]>`
    SELECT org_id AS o, encode(substring(sha from 1 for 5), 'hex') AS p FROM volume_chunk_refs WHERE org_id IN (${a}, ${b})`;
  const key = (r: { o: string; p: string }) => `${r.o}/${r.p}`;
  expect(got.map(key).sort()).toEqual(want.map(key).sort());
  expect(got.filter((r) => r.o === a).map((r) => r.p).sort()).toEqual(sa.map((x) => x.slice(0, 10)).sort());
  expect(got.filter((r) => r.o === b).length).toBe(7);
  expect(got.some((r) => r.o === c)).toBe(false);
});
