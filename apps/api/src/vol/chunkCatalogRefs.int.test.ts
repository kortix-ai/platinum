// The chunk catalog's table (vol/chunks.ts, volume_chunk_refs), and what must
// hold while claims, reports and the sweep's forgetPacks run at once.
//
// Invariants (docs/internal/chunk-catalog-refs.md):
//   I1 at most one row per (org, sha), and the first report wins;
//   I2 a row names the pack its writer reported, and a claim answers it with that ref;
//   I3 once forgetPacks of a pack returns, no row names it;
//   I5 the catalog decides nothing the sweep keeps or deletes (sweepChunked.test.ts: the live set
//      comes from recipes; forgetPacks is told only the packs the sweep deleted).
import { afterAll, expect } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { url } from '../db/client';

const pg = intPg();
const orgs: string[] = [];
const FP = randomBytes(8).toString('hex');
const sha = (s: string) => createHash('sha256').update(`${FP}/${s}`).digest('hex');
async function org(): Promise<string> {
  const id = await makeOrg(pg);
  orgs.push(id);
  return id;
}
const ref = (s: string, pack: string, raw = 1000, off = 0, at = 0) => ({ sha: s, pack, off, stored: 300, frameRaw: 300_000, at, raw });

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const o of orgs) {
    await pg`DELETE FROM volume_chunk_refs WHERE org_id = ${o}`;
    await cleanupOrg(pg, o);
  }
  await pg.end();
});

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

dbTest('forgetPacks and a gone pack drop the pack\'s rows', async () => {
  const { claimChunks, forgetPacks } = await import('./chunks');
  const o = await org();
  const b = sha('fb'), c = sha('fc'), p1 = sha('fp1'), p2 = sha('fp2');
  expect(await reported(o, 'vc_f1', [ref(b, p1)])).toBe(1);
  expect(await reported(o, 'vc_f2', [ref(c, p2)])).toBe(1);
  expect(await forgetPacks(o, [p1])).toBe(1);
  expect([...(await refsOf(o)).values()].includes(p1)).toBe(false);
  // A writer that found p2 gone: its row goes, and the chunk is the writer's.
  const got = await claimChunks(o, 'vc_f3', [{ sha: c, raw: 1000 }], [p2]);
  expect(got).toEqual([{ sha: c, state: 'mine' }]);
  expect([...(await refsOf(o)).values()].includes(p2)).toBe(false);
});

// The race: two "processes" (this one's report queue, and a second connection
// running the same INSERT), claims and the sweep's forgetPacks, all at once.
dbTest('claims, reports from two processes and forgetPacks at once: one row per chunk, nothing names a forgotten pack', async () => {
  const chunks = await import('./chunks');
  const { claimChunks, forgetPacks, resetClaimed, chunkFilter } = chunks;
  resetClaimed();
  chunkFilter.reset();
  const o = await org();
  const other = postgres(url, { max: 4, onnotice: () => {} });
  try {
    // 40 new packs each reported by both processes with different refs of the same chunks.
    const newPacks = Array.from({ length: 40 }, (_, k) => ({ a: sha(`race-new-a-${k}`), b: sha(`race-new-b-${k}`), s: sha(`race-new-${k}`) }));
    // 30 packs reported up front, every third forgotten while the rest runs.
    const old = Array.from({ length: 30 }, (_, k) => ({ p: sha(`race-old-p-${k}`), s: sha(`race-old-${k}`) }));
    expect(await reported(o, 'vc_race_old', old.map((x) => ref(x.s, x.p)))).toBe(old.length);
    const forgotten = new Set(old.filter((_, k) => k % 3 === 0).map((x) => x.p));
    const tasks: Promise<unknown>[] = [];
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
    // Claims of the up-front chunks while all that runs.
    tasks.push((async () => {
      for (const x of old) await claimChunks(o, 'vc_race_reader', [{ sha: x.s, raw: 1000 }], []);
    })());
    await Promise.all(tasks);

    const refs = await refsOf(o);
    // I1/I2: one row per new chunk, naming one of the two packs its writers reported.
    const dup = (await pg`SELECT count(*)::int AS n FROM (SELECT sha FROM volume_chunk_refs WHERE org_id = ${o} GROUP BY sha HAVING count(*) > 1) d`)[0]!.n;
    expect(dup).toBe(0);
    for (const n of newPacks) expect([n.a, n.b]).toContain(refs.get(n.s) ?? 'missing');
    resetClaimed();
    const ans = await claimChunks(o, 'vc_race_after', newPacks.map((n) => ({ sha: n.s, raw: 1000 })), []);
    for (const a of ans) expect(a.ref?.pack).toBe(refs.get(a.sha));
    // I3: nothing names a forgotten pack; every kept one keeps its row.
    for (const p of refs.values()) expect(forgotten.has(p)).toBe(false);
    for (const x of old) if (!forgotten.has(x.p)) expect(refs.get(x.s)).toBe(x.p);
  } finally {
    await other.end();
  }
}, 120_000);
