// The chunk catalog across its two tables (vol/chunks.ts): the refs table it
// writes and the legacy table it reads until that is retired, the copy of the
// legacy sample (vol/chunkCatalogCopy.ts), and what must hold while claims,
// reports, the copy and the sweep's forgetPacks run at once.
//
// Invariants (docs/internal/chunk-catalog-refs.md):
//   I1 at most one row per (org, sha) in the refs table, and the first report wins;
//   I2 a refs row names the pack its writer reported, and a claim answers it with that ref;
//   I3 once forgetPacks of a pack returns, neither table holds a row naming it
//      (the copy cannot bring one back);
//   I4 every legacy pack's hooks and anchor end up in the refs table unless the pack was forgotten;
//   I5 the catalog decides nothing the sweep keeps or deletes (sweepChunked.test.ts: the live set
//      comes from recipes; forgetPacks is told only the packs the sweep deleted).
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { url } from '../db/client';

const pg = intPg();
const orgs: string[] = [];
const FP = randomBytes(8).toString('hex');
const sha = (s: string) => createHash('sha256').update(`${FP}/${s}`).digest('hex');
/** A sha that is (or is not) a hook: first byte below 04. */
function shaOf(s: string, hook: boolean): string {
  for (let i = 0; ; i++) {
    const h = sha(`${s}#${i}`);
    if ((h < '04') === hook) return h;
  }
}
async function org(): Promise<string> {
  const id = await makeOrg(pg);
  orgs.push(id);
  return id;
}
const ref = (s: string, pack: string, raw = 1000, off = 0, at = 0) => ({ sha: s, pack, off, stored: 300, frameRaw: 300_000, at, raw });

beforeAll(async () => {
  if (!DB_READY) return;
  const { setLegacyPresent } = await import('./chunks');
  setLegacyPresent(true);
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  const { setLegacyPresent } = await import('./chunks');
  setLegacyPresent(null);
  for (const o of orgs) {
    await pg`DELETE FROM volume_chunks WHERE org_id = ${o}`;
    await pg`DELETE FROM volume_chunk_refs WHERE org_id = ${o}`;
    await cleanupOrg(pg, o);
  }
  await pg.end();
});

async function legacyRow(o: string, s: string, pack: string, off = 0, at = 0, raw = 1000): Promise<void> {
  await pg`INSERT INTO volume_chunks (org_id, sha, state, owner, raw_len, pack_sha, frame_off, frame_stored, frame_raw, frame_at)
           VALUES (${o}, ${s}, 'stored', 'vc_legacy', ${raw}, ${pack}, ${off}, 300, 300000, ${at})`;
}
async function refsOf(o: string): Promise<Map<string, string>> {
  const rows = await pg<{ s: string; p: string }[]>`SELECT encode(sha, 'hex') AS s, encode(pack_sha, 'hex') AS p FROM volume_chunk_refs WHERE org_id = ${o}`;
  return new Map(rows.map((r) => [r.s, r.p]));
}
async function reported(o: string, upload: string, refs: ReturnType<typeof ref>[]): Promise<number> {
  const { chunksStored, chunkReportsDrained } = await import('./chunks');
  const n = await chunksStored(o, upload, refs);
  await chunkReportsDrained();
  return n;
}
/** Run the copy to its end; returns the batches it took. */
async function copyAll(pages = 1024): Promise<number> {
  const { copyLegacyBatch } = await import('./chunkCatalogCopy');
  let n = 0;
  for (;;) {
    const b = await copyLegacyBatch(pages);
    if (!b) return n;
    n++;
    if (b.done) return n;
  }
}

dbTest('a claim answers from both tables, the refs table first; a report of a chunk only the legacy table holds goes to the refs table', async () => {
  const { claimChunks, chunkFilter, legacyFilter, resetClaimed } = await import('./chunks');
  resetClaimed();
  const o = await org();
  const old = sha('old'), both = sha('both'), pOld = sha('p-old'), pNew = sha('p-new');
  await legacyRow(o, old, pOld);
  await legacyRow(o, both, pOld);
  expect(await reported(o, 'vc_b1', [ref(both, pNew)])).toBe(1);
  chunkFilter.reset();
  legacyFilter.reset();
  const got = await claimChunks(o, 'vc_b2', [{ sha: old, raw: 1000 }, { sha: both, raw: 1000 }], []);
  expect(new Map(got.map((g) => [g.sha, g.ref?.pack]))).toEqual(new Map([[old, pOld], [both, pNew]]));
  // Filters read: the same answers.
  await chunkFilter.settled();
  await legacyFilter.settled();
  const again = await claimChunks(o, 'vc_b3', [{ sha: old, raw: 1000 }, { sha: both, raw: 1000 }], []);
  expect(new Map(again.map((g) => [g.sha, g.ref?.pack]))).toEqual(new Map([[old, pOld], [both, pNew]]));
  // Legacy-only, answered mine (another length), then stored: recorded in the refs table.
  await claimChunks(o, 'vc_b4', [{ sha: old, raw: 999 }], []);
  expect(await reported(o, 'vc_b4', [ref(old, pNew, 999)])).toBe(1);
  expect((await refsOf(o)).get(old)).toBe(pNew);
});

dbTest('forgetPacks and a gone pack drop the rows of both tables', async () => {
  const { claimChunks, forgetPacks } = await import('./chunks');
  const o = await org();
  const a = sha('fa'), b = sha('fb'), c = sha('fc'), p1 = sha('fp1'), p2 = sha('fp2');
  await legacyRow(o, a, p1);
  expect(await reported(o, 'vc_f1', [ref(b, p1)])).toBe(1);
  await legacyRow(o, c, p2);
  expect(await reported(o, 'vc_f2', [ref(sha('fd'), p2)])).toBe(1);
  expect(await forgetPacks(o, [p1])).toBe(2);
  expect((await pg`SELECT count(*)::int AS n FROM volume_chunks WHERE org_id = ${o} AND pack_sha = ${p1}`)[0]!.n).toBe(0);
  expect([...(await refsOf(o)).values()].includes(p1)).toBe(false);
  // A writer that found p2 gone: both rows go, and the chunk is the writer's.
  const got = await claimChunks(o, 'vc_f3', [{ sha: c, raw: 1000 }], [p2]);
  expect(got).toEqual([{ sha: c, state: 'mine' }]);
  expect((await pg`SELECT count(*)::int AS n FROM volume_chunks WHERE org_id = ${o} AND pack_sha = ${p2}`)[0]!.n).toBe(0);
  expect([...(await refsOf(o)).values()].includes(p2)).toBe(false);
});

dbTest('the copy moves each legacy pack\'s anchor and hooks, nothing else, a report\'s row wins, and it resumes where it stopped', async () => {
  const { claimChunks, legacyFilter, chunkFilter, setLegacyPresent } = await import('./chunks');
  const o = await org();
  // Two packs of 40 chunks, written in order (offset, place in frame); a few hooks among them.
  const want = new Map<string, string>();
  const all: Array<{ s: string; p: string }> = [];
  for (const pk of ['cp-a', 'cp-b']) {
    const p = sha(pk);
    for (let i = 0; i < 40; i++) {
      const hook = i % 13 === 5;
      const s = shaOf(`${pk}-${i}`, hook);
      await legacyRow(o, s, p, Math.floor(i / 8) * 1000, (i % 8) * 4096);
      all.push({ s, p });
      if (i === 0 || hook) want.set(s, p);
    }
  }
  // A pending row is never copied; a chunk a report recorded first keeps its row.
  await pg`INSERT INTO volume_chunks (org_id, sha, state, owner, raw_len) VALUES (${o}, ${shaOf('cp-pending', true)}, 'pending', 'vc_x', 10)`;
  const first = [...want.keys()][1]!;
  const pRep = sha('cp-reported');
  expect(await reported(o, 'vc_cp', [ref(first, pRep)])).toBe(1);
  await pg`DELETE FROM volume_chunk_copy`;
  // Small batches: the cursor moves batch by batch.
  const batches = await copyAll(1);
  expect(batches).toBeGreaterThan(1);
  const [st] = await pg`SELECT done_at IS NOT NULL AS done, next_page::int AS next FROM volume_chunk_copy WHERE id = 1`;
  expect(st!.done).toBe(true);
  const refs = await refsOf(o);
  const expected = new Map(want);
  expected.set(first, pRep);
  expect(refs).toEqual(expected);
  // Done: nothing more to do. Reset and run again: the same rows (DO NOTHING).
  expect(await copyAll()).toBe(0);
  await pg`DELETE FROM volume_chunk_copy`;
  await copyAll();
  expect(await refsOf(o)).toEqual(expected);
  // With the legacy table set aside, a claim of the copied sample is answered from the refs table.
  setLegacyPresent(false);
  try {
    chunkFilter.reset();
    legacyFilter.reset();
    const asks = [...want.keys()].map((s) => ({ sha: s, raw: 1000 }));
    const got = await claimChunks(o, 'vc_cp2', asks, []);
    expect(got.filter((g) => g.state === 'stored').length).toBe(want.size);
    // A non-sample chunk is no longer found: dedup the footer of its pack gives back on the host.
    const non = all.find((x) => !want.has(x.s))!;
    expect((await claimChunks(o, 'vc_cp3', [{ sha: non.s, raw: 1000 }], []))[0]!.state).toBe('mine');
  } finally { setLegacyPresent(true); }
}, 60_000);

dbTest('a legacy table renamed away: claims, reports, forgetPacks and the reaper go on with the refs table alone', async () => {
  const { claimChunks, forgetPacks, reapPendingChunks, legacyPresent, setLegacyPresent, chunkFilter, legacyFilter } = await import('./chunks');
  const { copyLegacyBatch } = await import('./chunkCatalogCopy');
  const o = await org();
  const s = sha('rn'), p = sha('rn-p');
  expect(await reported(o, 'vc_rn', [ref(s, p)])).toBe(1);
  setLegacyPresent(true); // this process still takes it to be there: the statements find out
  await pg`ALTER TABLE volume_chunks RENAME TO volume_chunks_retired_test`;
  try {
    chunkFilter.reset();
    legacyFilter.reset();
    expect((await claimChunks(o, 'vc_rn2', [{ sha: s, raw: 1000 }], []))[0]!.state).toBe('stored');
    expect(legacyPresent()).toBe(false);
    setLegacyPresent(true);
    expect(await forgetPacks(o, [p])).toBe(1);
    setLegacyPresent(true);
    expect(await reapPendingChunks()).toBe(0);
    setLegacyPresent(true);
    expect(await copyLegacyBatch()).toBe(null);
    expect((await claimChunks(o, 'vc_rn3', [{ sha: s, raw: 1000 }], []))[0]!.state).toBe('mine');
  } finally {
    await pg`ALTER TABLE volume_chunks_retired_test RENAME TO volume_chunks`;
    setLegacyPresent(true);
  }
});

// I3 at its narrowest: a copy batch has read a pack's legacy rows and not yet
// committed when the sweep forgets the pack. forgetPacks waits for the batch
// (CATALOG_COPY_LOCK) and then deletes the copies too.
dbTest('forgetPacks of a pack a copy batch is copying waits for it and drops the copies', async () => {
  const { forgetPacks, CATALOG_COPY_LOCK } = await import('./chunks');
  const o = await org();
  const p = sha('mid-copy-p'), s = sha('mid-copy-s');
  await legacyRow(o, s, p);
  const copier = postgres(url, { max: 1, onnotice: () => {} });
  try {
    let copied!: () => void;
    const inserted = new Promise<void>((r) => { copied = r; });
    let commit!: () => void;
    const gate = new Promise<void>((r) => { commit = r; });
    // The batch's statements, held open between its INSERT and its COMMIT.
    const batch = copier.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${CATALOG_COPY_LOCK}))`;
      await tx`INSERT INTO volume_chunk_refs (org_id, sha, pack_sha, frame_off, frame_stored, frame_raw, frame_at, raw_len, created_at)
               SELECT org_id, decode(sha, 'hex'), decode(pack_sha, 'hex'), frame_off, frame_stored, frame_raw, frame_at, raw_len, created_at
                 FROM volume_chunks WHERE org_id = ${o} AND pack_sha = ${p}`;
      copied();
      await gate;
    });
    await inserted;
    const forgot = forgetPacks(o, [p]);
    await Bun.sleep(200);
    commit();
    await batch;
    expect(await forgot).toBe(2); // the legacy row and its copy
    expect((await refsOf(o)).size).toBe(0);
  } finally {
    await copier.end();
  }
});

// The race: two "processes" (this one's report queue, and a second connection
// running the same INSERT), the copy, claims and the sweep's forgetPacks, all at once.
dbTest('claims, reports from two processes, the copy and forgetPacks at once: one row per chunk, nothing names a forgotten pack, every kept pack keeps its sample', async () => {
  const chunks = await import('./chunks');
  const { claimChunks, forgetPacks, resetClaimed, chunkFilter, legacyFilter } = chunks;
  const { copyLegacyBatch } = await import('./chunkCatalogCopy');
  resetClaimed();
  chunkFilter.reset();
  legacyFilter.reset();
  const o = await org();
  const other = postgres(url, { max: 4, onnotice: () => {} });
  try {
    // 60 legacy packs of 12 chunks, the anchor and a hook each.
    const legacyPacks: Array<{ p: string; sample: string[]; chunks: string[] }> = [];
    for (let k = 0; k < 60; k++) {
      const p = sha(`race-legacy-${k}`);
      const cs: string[] = [];
      for (let i = 0; i < 12; i++) {
        const s = shaOf(`race-${k}-${i}`, i === 7);
        cs.push(s);
        await legacyRow(o, s, p, i * 100, 0);
      }
      legacyPacks.push({ p, sample: [cs[0]!, cs[7]!], chunks: cs });
    }
    // 40 new packs each reported by both processes with different refs of the same chunks.
    const newPacks = Array.from({ length: 40 }, (_, k) => ({ a: sha(`race-new-a-${k}`), b: sha(`race-new-b-${k}`), s: sha(`race-new-${k}`) }));
    await pg`DELETE FROM volume_chunk_copy`;
    const forgotten = new Set(legacyPacks.filter((_, k) => k % 3 === 0).map((x) => x.p));
    const tasks: Promise<unknown>[] = [];
    // The copy, a page at a time.
    tasks.push((async () => { for (;;) { const b = await copyLegacyBatch(1); if (!b || b.done) return; } })());
    // The sweep forgets every third legacy pack, and some new packs of process B.
    tasks.push((async () => {
      for (const p of forgotten) { await forgetPacks(o, [p]); await Bun.sleep(1); }
    })());
    // Process A: this process's claim + report path.
    tasks.push((async () => {
      for (const n of newPacks) {
        await claimChunks(o, `vc_ra_${n.s.slice(0, 6)}`, [{ sha: n.s, raw: 1000 }], []);
        await chunks.chunksStored(o, `vc_ra_${n.s.slice(0, 6)}`, [ref(n.s, n.a)]);
      }
      await chunks.chunkReportsDrained();
    })());
    // Process B: the same statement on its own connections.
    tasks.push(Promise.all(newPacks.map(async (n) => {
      const r = await other`INSERT INTO volume_chunk_refs (org_id, sha, pack_sha, frame_off, frame_stored, frame_raw, frame_at, raw_len)
        VALUES (${o}, decode(${n.s}, 'hex'), decode(${n.b}, 'hex'), 0, 300, 300000, 0, 1000) ON CONFLICT (org_id, sha) DO NOTHING RETURNING 1`;
      return r.length;
    })));
    // Claims of the legacy sample while all that runs.
    tasks.push((async () => {
      for (const lp of legacyPacks) await claimChunks(o, 'vc_race_reader', lp.sample.map((s) => ({ sha: s, raw: 1000 })), []);
    })());
    await Promise.all(tasks);
    // Finish the copy if the race left it short (it never is past done).
    for (;;) { const b = await copyLegacyBatch(); if (!b || b.done) break; }

    const refs = await refsOf(o);
    // I1/I2: one row per new chunk, naming one of the two packs its writers reported.
    const dup = (await pg`SELECT count(*)::int AS n FROM (SELECT sha FROM volume_chunk_refs WHERE org_id = ${o} GROUP BY sha HAVING count(*) > 1) d`)[0]!.n;
    expect(dup).toBe(0);
    for (const n of newPacks) expect([n.a, n.b]).toContain(refs.get(n.s) ?? 'missing');
    resetClaimed();
    const ans = await claimChunks(o, 'vc_race_after', newPacks.map((n) => ({ sha: n.s, raw: 1000 })), []);
    for (const a of ans) expect(a.ref?.pack).toBe(refs.get(a.sha));
    // I3: nothing names a forgotten pack, in either table.
    for (const p of refs.values()) expect(forgotten.has(p)).toBe(false);
    const left = await pg`SELECT count(*)::int AS n FROM volume_chunks WHERE org_id = ${o} AND pack_sha = ANY(${[...forgotten]})`;
    expect(left[0]!.n).toBe(0);
    // I4: every kept legacy pack's sample is in the refs table.
    for (const lp of legacyPacks) {
      if (forgotten.has(lp.p)) continue;
      for (const s of lp.sample) expect(refs.get(s)).toBe(lp.p);
    }
  } finally {
    await other.end();
  }
}, 120_000);

dbTest('the job copies on the reapers\' client, not the request pool', async () => {
  const { copyBatchOnLane } = await import('./chunkCatalogCopy');
  const { inVolLoopLane } = await import('./gc');
  const { db } = await import('../db/client');
  const { sql: dsql } = await import('drizzle-orm');
  const [r] = await inVolLoopLane(async () => await db.execute(dsql`SELECT current_setting('application_name') AS a`)) as unknown as Array<{ a: string }>;
  expect(r!.a).toStartWith('platinum-cp-vol-loops-');
  const o = await org();
  const p = shaOf('lane-pack', false);
  const s = shaOf('lane-hook', true);
  await legacyRow(o, s, p);
  await pg`DELETE FROM volume_chunk_copy`;
  for (;;) { const b = await copyBatchOnLane(); if (!b || b.done) break; }
  expect((await refsOf(o)).get(s)).toBe(p);
});
