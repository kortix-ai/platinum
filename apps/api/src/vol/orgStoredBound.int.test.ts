// THE ORG STORED-BYTES FAST PASS NEVER COUNTS LESS THAN THE EXACT READ, AND
// NEVER PROBES EVERY VOLUME OF THE ORG.
//
// Prod 2026-11-04: Kortix's org budget read probed the uploads index once for
// each of its 2,326 counted volumes (80 ms warm, ~1 s cold) in every volume
// write and every GET /v1/volumes/limits. vol/service.ts orgStoredBound
// answers from a per-org snapshot (exact up to a cutoff) plus the uploads
// after the cutoff, read by time (volume_commit_uploads_created_idx).
//
// Run:
//   DATABASE_URL=... bun test src/vol/orgStoredBound.int.test.ts
import { expect, beforeAll, afterAll, spyOn } from 'bun:test';
import type postgres from 'postgres';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';
import { K, cfgJson, loadConfig, setConfig, __resetPolicyForTest } from '../config';

const ACTOR = 'orgStoredBound.int';
let pg: ReturnType<typeof postgres> | null = null;
/** One connection: a plan_cache_mode SET and its PREPARE must share it. */
let one: ReturnType<typeof postgres> | null = null;
let ORG = '';
const MIGRATION = readFileSync(join(import.meta.dir, '../../migrations/2026-11-04-volume-commit-uploads-created-index.sql'), 'utf8');
const RUN = `${process.pid}_${Date.now().toString(36)}`;
const MIB = 1024 ** 2;
const HOUR = 3_600_000;
let configSnapshot: Array<{ key: string; value: unknown; updated_by: string; updated_at: string }> = [];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  one = intPg(1);
  // CI applies the hand lane before the suite. A local DB may not have it yet:
  // apply the real file, one statement at a time.
  for (const stmt of MIGRATION.replace(/^--.*$/gm, '').replace(/\\gexec/g, ';').split(';').map((x) => x.trim()).filter(Boolean)) {
    const rows = await one.unsafe(stmt) as any[];
    for (const r of rows) if (typeof r?.format === 'string') await one.unsafe(r.format);
  }
  configSnapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at
                              FROM app_config WHERE key = ${K.ORG_OVERRIDES}` as any;
  __resetPolicyForTest();
  ORG = await makeOrg(pg);
  await loadConfig();
  // A 1 GiB org stored-bytes budget.
  const overrides = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {};
  await setConfig(K.ORG_OVERRIDES, { ...overrides, [ORG]: { volMaxStoredGiB: 1 } }, ACTOR);
  await loadConfig();
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM volume_commits WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volumes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volume_org_usage WHERE org_id = ${ORG}`;
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM app_config WHERE key = ${K.ORG_OVERRIDES}`;
  __resetPolicyForTest();
  for (const row of configSnapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
  await one?.end();
}, 60_000);

async function volume(name: string, measured: number): Promise<string> {
  const id = `vol_ob_${RUN}_${name}`.slice(0, 40);
  await pg!`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, unique_bytes, swept_bytes, swept_at)
            VALUES (${id}, ${ORG}, ${'ob-' + name + '-' + RUN}, 10, 'available', 'vol', 'vold', ${measured}, ${measured},
                    ${new Date(Date.now() - 2 * HOUR).toISOString()}::timestamptz)`;
  return id;
}

/** A commit of `vol` uploading `bytes`, made `agoMs` ago (its created_at). */
async function commit(vol: string, bytes: number, agoMs: number): Promise<void> {
  const id = `vc_ob_${RUN}_${Math.random().toString(36).slice(2, 10)}`;
  await pg!`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, mount_id, image_sha, index_sha, size_bytes, s3_written, stats, created_at)
            VALUES (${id}, ${vol}, ${ORG}, NULL, false, 'side', 'sandbox', ${'vm_ob_' + RUN}, ${'img_' + id}, ${'idx_' + id}, ${bytes}, true,
                    ${pg!.json({ uploadedBytes: bytes })}, ${new Date(Date.now() - agoMs).toISOString()}::timestamptz)`;
}

const rec = async (id: string) => {
  const [v] = await pg!`SELECT * FROM volumes WHERE id = ${id}` as any[];
  return { id: v.id, orgId: v.org_id, name: v.name, sizeGb: v.size_gb, maxBytes: v.max_bytes, uniqueBytes: v.unique_bytes } as any;
};

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try { await p; return 'ok'; } catch (e: any) { return String(e?.code ?? e?.body?.code ?? e?.message); }
};

dbTest('the fast pass answers what the exact read answers, for uploads before and after its snapshot', async () => {
  const { orgStoredBytes, resetOrgGrowthForTests, settleOrgGrowthForTests } = await import('./service');
  resetOrgGrowthForTests();
  const a = await volume('a', 100 * MIB);
  const b = await volume('b', 50 * MIB);
  await commit(a, 30 * MIB, HOUR / 2);   // before the snapshot's cutoff: in the snapshot
  await commit(b, 20 * MIB, 60_000);     // after the cutoff: read live
  const exact = await orgStoredBytes(ORG);
  expect(exact).toBe(200 * MIB);
  // The first ask has no snapshot: it reads exactly and starts one.
  expect(await orgStoredBytes(ORG, undefined, { bounded: true })).toBe(exact);
  await settleOrgGrowthForTests();
  expect(await orgStoredBytes(ORG, undefined, { bounded: true })).toBe(exact);

  // New uploads after the snapshot are read live, on any volume, new ones too.
  await commit(a, 7 * MIB, 0);
  const c = await volume('c', 0);
  await commit(c, 11 * MIB, 0);
  expect(await orgStoredBytes(ORG)).toBe(218 * MIB);
  expect(await orgStoredBytes(ORG, undefined, { bounded: true })).toBe(218 * MIB);

  // The snapshot is reused, not read again: an upload backdated past its
  // cutoff after it was read is the one thing it cannot see. Production never
  // writes one (a commit's created_at is its own submit's clock); here it
  // proves the second answer came from the snapshot.
  await commit(b, 5 * MIB, HOUR / 2);
  expect(await orgStoredBytes(ORG)).toBe(223 * MIB);
  expect(await orgStoredBytes(ORG, undefined, { bounded: true })).toBe(218 * MIB);
  resetOrgGrowthForTests();
  expect(await orgStoredBytes(ORG, undefined, { bounded: true })).toBe(223 * MIB);
  await settleOrgGrowthForTests();
  expect(await orgStoredBytes(ORG, undefined, { bounded: true })).toBe(223 * MIB);
}, 60_000);

// prod 2026-11-13: Kortix's snapshot read (frozen sweep) hit the statement timeout 14 times in 5 h, and every
// volume call after a failure started it again, 30 s of DB I/O each time on top of the exact read it fell back to.
dbTest('a failed snapshot read is not asked again on every call while it backs off', async () => {
  const { orgStoredBytes, resetOrgGrowthForTests, settleOrgGrowthForTests } = await import('./service');
  const rdb = await import('../retentionDb');
  resetOrgGrowthForTests();
  await volume('backoff', 10 * MIB);
  const exact = await orgStoredBytes(ORG);
  let reads = 0;
  const spy = spyOn(rdb, 'retentionDb').mockImplementation((() => ({
    execute: async () => { reads++; throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }); },
  })) as any);
  try {
    for (let i = 0; i < 3; i++) {
      expect(await orgStoredBytes(ORG, undefined, { bounded: true })).toBe(exact);   // the exact read still answers
      await settleOrgGrowthForTests();
    }
    expect(reads).toBe(1);
  } finally { spy.mockRestore(); resetOrgGrowthForTests(); }
});

dbTest('a sweep or a delete since the snapshot sends the next ask to the exact read', async () => {
  const { orgStoredBytes, recordSweep, resetOrgGrowthForTests, settleOrgGrowthForTests } = await import('./service');
  resetOrgGrowthForTests();
  const d = await volume('d', 10 * MIB);
  await commit(d, 40 * MIB, HOUR / 2);
  await orgStoredBytes(ORG, undefined, { bounded: true });
  await settleOrgGrowthForTests();
  const before = await orgStoredBytes(ORG, undefined, { bounded: true });
  expect(before).toBe(await orgStoredBytes(ORG));
  // The sweep measures d's growth: its unique bytes rise, its growth since the
  // sweep drops to nothing. The snapshot still holds the old growth; counting
  // it on top of the new measure would count d's 40 MiB twice.
  await recordSweep([{ id: d, bytes: 50 * MIB }], new Date());
  const exact = await orgStoredBytes(ORG);
  expect(exact).toBe(before);
  expect(await orgStoredBytes(ORG, undefined, { bounded: true })).toBe(exact);
  // A delete of a measured volume: the same.
  await pg!`UPDATE volumes SET deleted_at = now() WHERE id = ${d}`;
  const gone = await orgStoredBytes(ORG);
  expect(gone).toBe(before - 50 * MIB);
  expect(await orgStoredBytes(ORG, undefined, { bounded: true })).toBe(gone);
}, 60_000);

dbTest('the budget check refuses exactly what the exact read refuses', async () => {
  const { assertStoredBudget, orgStoredBytes, resetOrgGrowthForTests, settleOrgGrowthForTests } = await import('./service');
  resetOrgGrowthForTests();
  const e = await volume('e', 0);
  const used = await orgStoredBytes(ORG);
  const room = 1024 * MIB - used;
  expect(room).toBeGreaterThan(64 * MIB);
  // Take the snapshot, then fill to 32 MiB under the cap with uploads it has not seen.
  expect(await codeOf(assertStoredBudget(await rec(e), 0))).toBe('ok');
  await settleOrgGrowthForTests();
  await commit(e, room - 32 * MIB, 0);
  expect(await codeOf(assertStoredBudget(await rec(e), 31 * MIB))).toBe('ok');
  expect(await codeOf(assertStoredBudget(await rec(e), 33 * MIB))).toMatch(/quota_exceeded/);
  // From the other side: a write to another volume sees e's uploads too.
  const f = await volume('f', 0);
  expect(await codeOf(assertStoredBudget(await rec(f), 31 * MIB))).toBe('ok');
  expect(await codeOf(assertStoredBudget(await rec(f), 33 * MIB))).toMatch(/quota_exceeded/);
}, 60_000);

/** `db`, counting a budget check's exact reads of the org: the statement that probes every volume of it but one. */
async function counted() {
  const { db } = await import('../db/client');
  const ex = {
    exact: 0,
    execute(q: any) {
      const text = new PgDialect().sqlToQuery(q).sql;
      if (text.includes('CROSS JOIN LATERAL') && text.includes('v.id <>')) ex.exact++;
      return (db as any).execute(q);
    },
  };
  return ex as any;
}

// Issue #5633: prod 2026-12-30, an upload of one file took 26 s, 24 of them in its plan's budget check. A delete of
// any measured volume of the org dropped the snapshot, and the next write read ~46,000 volumes exactly (11 s) while
// it held the org's budget lock, with every other write and plan of the org queued behind it.
dbTest('a sweep or a delete since the snapshot does not send the next budget check to the exact read', async () => {
  const { assertStoredBudget, orgStoredBytes, recordSweep, resetOrgGrowthForTests, settleOrgGrowthForTests } = await import('./service');
  resetOrgGrowthForTests();
  const w = await volume('w', 0);
  const gone = await volume('gone', 10 * MIB);
  const swept = await volume('swept', 10 * MIB);
  await commit(gone, 5 * MIB, HOUR / 2);
  await commit(swept, 5 * MIB, HOUR / 2);
  expect(await codeOf(assertStoredBudget(await rec(w), 0))).toBe('ok');
  await settleOrgGrowthForTests();

  await pg!`UPDATE volumes SET deleted_at = now() WHERE id = ${gone}`;
  let ex = await counted();
  expect(await codeOf(assertStoredBudget(await rec(w), MIB, ex))).toBe('ok');
  expect(ex.exact).toBe(0);
  await settleOrgGrowthForTests();

  await recordSweep([{ id: swept, bytes: 15 * MIB }], new Date());
  ex = await counted();
  expect(await codeOf(assertStoredBudget(await rec(w), MIB, ex))).toBe('ok');
  expect(ex.exact).toBe(0);

  // The bound now counts what the sweep measured twice. It may only pass a
  // write: one that fits the exact number and not the bound is still taken,
  // and one that does not fit the exact number is still refused.
  await settleOrgGrowthForTests();
  await recordSweep([{ id: swept, bytes: 115 * MIB }], new Date());
  const room = 1024 * MIB - await orgStoredBytes(ORG);
  await pg!`UPDATE volumes SET deleted_at = now() WHERE id = ${swept}`;
  await commit(w, room, 0);   // the delete freed 115 MiB; the rest is full
  expect(await codeOf(assertStoredBudget(await rec(w), 114 * MIB))).toBe('ok');
  expect(await codeOf(assertStoredBudget(await rec(w), 116 * MIB))).toMatch(/quota_exceeded/);
  await pg!`DELETE FROM volume_commits WHERE volume_id = ${w}`;
  await settleOrgGrowthForTests();
}, 60_000);

dbTest('a volume measured larger since the snapshot counts at its new size: no write passes over the budget', async () => {
  const { assertStoredBudget, orgStoredBytes, resetOrgGrowthForTests, settleOrgGrowthForTests } = await import('./service');
  resetOrgGrowthForTests();
  const w = await volume('fits', 0);
  const grown = await volume('grown', MIB);
  await assertStoredBudget(await rec(w), 0);
  await settleOrgGrowthForTests();
  // Its measure rises with no upload to show for it (a Drive's meter does this), to 10 MiB under the cap.
  const room = 1024 * MIB - await orgStoredBytes(ORG);
  await pg!`UPDATE volumes SET unique_bytes = ${MIB + room - 10 * MIB} WHERE id = ${grown}`;
  expect(await codeOf(assertStoredBudget(await rec(w), 20 * MIB))).toMatch(/quota_exceeded/);
  await settleOrgGrowthForTests();
  await pg!`UPDATE volumes SET deleted_at = now() WHERE id = ${grown}`;
}, 60_000);

dbTest('a slow budget check logs the step that took the time, also when it fails', async () => {
  const { underStoredBudget } = await import('./service');
  const v = await rec(await volume('slowlog', 0));
  const lines: string[] = [];
  const spy = spyOn(console, 'log').mockImplementation(((...a: unknown[]) => { lines.push(a.join(' ')); }) as any);
  try {
    await expect(underStoredBudget(v, 0, 'vc_slowlog', async () => { await Bun.sleep(1_050); throw new Error('boom'); })).rejects.toThrow('boom');
  } finally { spy.mockRestore(); }
  expect(lines.filter((l) => l.startsWith('[perf] vol reserve')).join()).toMatch(/vc_slowlog lock=\d+ms budget=\d+ms write=1\d{3}ms\(failed\) total=/);
}, 60_000);

dbTest('a budget check after a quiet hour answers from the snapshot; one after two hours reads exactly', async () => {
  const { assertStoredBudget, growthSnapshotPath, orgStoredBytes, resetOrgGrowthForTests, saveOrgGrowth, settleOrgGrowthForTests } = await import('./service');
  await inStateDir(async () => {
    resetOrgGrowthForTests();
    const q = await volume('quiet', 0);
    const other = await volume('quiet2', 0);
    await assertStoredBudget(await rec(q), 0);
    await settleOrgGrowthForTests();
    await saveOrgGrowth();
    const path = growthSnapshotPath()!;
    const file = JSON.parse(readFileSync(path, 'utf8'));
    const aged = (min: number) => {
      file[ORG].at = Date.now() - min * 60_000;
      file[ORG].cutoff = new Date(Date.now() - (min + 5) * 60_000).toISOString();
      writeFileSync(path, JSON.stringify(file));
      resetOrgGrowthForTests();
    };
    // Uploaded after the aged cutoff: the bound must see it, or it would pass a write over the budget.
    await commit(other, 1024 * MIB - await orgStoredBytes(ORG) - 100 * MIB, 50 * 60_000);
    aged(60);
    let ex = await counted();
    expect(await codeOf(assertStoredBudget(await rec(q), MIB, ex))).toBe('ok');
    expect(ex.exact).toBe(0);
    await settleOrgGrowthForTests();
    aged(60);
    expect(await codeOf(assertStoredBudget(await rec(q), 200 * MIB))).toMatch(/quota_exceeded/);
    await settleOrgGrowthForTests();
    aged(121);
    ex = await counted();
    expect(await codeOf(assertStoredBudget(await rec(q), MIB, ex))).toBe('ok');
    expect(ex.exact).toBe(1);
    await settleOrgGrowthForTests();
    await pg!`DELETE FROM volume_commits WHERE volume_id = ${other}`;
  });
}, 60_000);

type Node = Record<string, any>;
function nodes(plan: Node, out: Node[] = []): Node[] {
  out.push(plan);
  for (const c of plan.Plans ?? []) nodes(c, out);
  return out;
}

dbTest('the uploads after a cutoff are read by time, not by probing each of the org\'s volumes', async () => {
  const { GROWTH_BUDGET_WINDOW, uploadsAfterCutoff } = await import('./service');
  // An org with many volumes and a long upload history (the prod shape),
  // freshly analyzed.
  const many = Array.from({ length: 300 }, (_, i) => `vol_obp_${RUN}_${i}`.slice(0, 40));
  await pg!`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, unique_bytes, swept_bytes, swept_at)
            SELECT x, ${ORG}, 'obp-' || x, 10, 'available', 'vol', 'vold', 0, 0, now() - interval '1 day'
              FROM unnest(${pg!.array(many)}::text[]) x`;
  await pg!`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, mount_id, image_sha, index_sha, size_bytes, s3_written, stats, created_at)
            SELECT 'vc_obp_' || ${RUN} || '_' || g, (${pg!.array(many)}::text[])[1 + g % 300], ${ORG}, NULL, false, 'side', 'sandbox', 'vm_obp',
                   'img_' || g, 'idx_' || g, 1, true, jsonb_build_object('uploadedBytes', 1), now() - (g || ' seconds')::interval
              FROM generate_series(1, 200000) g`;
  await pg!.unsafe('ANALYZE volume_commit_uploads');
  await pg!.unsafe('ANALYZE volumes');
  // An answer's window, and the budget check's longer one.
  for (const [age, window] of [['5 minutes', undefined], ['125 minutes', GROWTH_BUDGET_WINDOW]] as const) {
    const [{ cutoff }] = await pg!`SELECT (now() - ${age}::interval)::text AS cutoff` as any[];
    const q = new PgDialect().sqlToQuery(uploadsAfterCutoff(ORG, cutoff, null, window));
    const args = q.params.map((p) => `'${String(p).replace(/'/g, "''")}'`).join(', ');
    // Prepared, the way the app sends it: as a custom plan, and as the generic
    // plan Postgres may switch to, where the cutoff is a parameter it cannot see.
    for (const mode of ['force_custom_plan', 'force_generic_plan']) {
      await one!.unsafe(`SET plan_cache_mode = ${mode}`);
      await one!.unsafe(`PREPARE ob_plan AS SELECT ${q.sql}`);
      try {
        const [row] = await one!.unsafe(`EXPLAIN (FORMAT JSON) EXECUTE ob_plan(${args})`) as any[];
        const reads = nodes(row['QUERY PLAN'][0].Plan).filter((n) => n['Relation Name'] === 'volume_commit_uploads');
        expect(reads.length, `${mode}: the uploads were never read`).toBeGreaterThan(0);
        for (const n of reads) expect(n['Index Name'], `${mode}: read through ${n['Index Name'] ?? n['Node Type']}`).toBe('volume_commit_uploads_created_idx');
      } finally {
        await one!.unsafe('DEALLOCATE ob_plan');
        await one!.unsafe('RESET plan_cache_mode');
      }
    }
  }
}, 120_000);

// A BLUE-GREEN SWAP KEEPS THE SNAPSHOTS. Prod 2026-11-06: the new colour started
// with none, so GET /v1/volumes/limits took 13-22 s in the first minute after a
// swap, every budget check read exactly under the org's lock, and the statements
// behind them waited for the 5 s hedge.
const inStateDir = async (body: (dir: string) => Promise<void>): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), 'vol-growth-'));
  const had = process.env.STATE_DIRECTORY;
  process.env.STATE_DIRECTORY = dir;
  try { await body(dir); }
  finally {
    if (had === undefined) delete process.env.STATE_DIRECTORY; else process.env.STATE_DIRECTORY = had;
    rmSync(dir, { recursive: true, force: true });
  }
};

dbTest('a new colour answers from the snapshot the old one saved, without reading exactly', async () => {
  const { orgStoredBytes, resetOrgGrowthForTests, saveOrgGrowth, settleOrgGrowthForTests } = await import('./service');
  await inStateDir(async () => {
    resetOrgGrowthForTests();
    const v = await volume('swap', 10 * MIB);
    await orgStoredBytes(ORG, undefined, { bounded: true });
    await settleOrgGrowthForTests();
    await saveOrgGrowth();
    const saved = await orgStoredBytes(ORG, undefined, { bounded: true });

    // Only an exact read sees an upload backdated past the snapshot's cutoff
    // (see the first test), so an answer without it came from the snapshot.
    await commit(v, 5 * MIB, HOUR / 2);
    resetOrgGrowthForTests();   // a new process: nothing in memory
    expect(await orgStoredBytes(ORG, undefined, { bounded: true })).toBe(saved);
    expect(await orgStoredBytes(ORG)).toBe(saved + 5 * MIB);
  });
}, 60_000);

dbTest('a saved snapshot past its age limit, or a damaged file, is a cold start: the exact read answers', async () => {
  const { growthSnapshotPath, orgStoredBytes, resetOrgGrowthForTests, saveOrgGrowth, settleOrgGrowthForTests } = await import('./service');
  await inStateDir(async () => {
    resetOrgGrowthForTests();
    const v = await volume('stale', 10 * MIB);
    await orgStoredBytes(ORG, undefined, { bounded: true });
    await settleOrgGrowthForTests();
    await saveOrgGrowth();
    await commit(v, 5 * MIB, HOUR / 2);
    const exact = await orgStoredBytes(ORG);

    const path = growthSnapshotPath()!;
    const file = JSON.parse(readFileSync(path, 'utf8'));
    file[ORG].at = Date.now() - 31 * 60_000;
    writeFileSync(path, JSON.stringify(file));
    resetOrgGrowthForTests();
    expect(await orgStoredBytes(ORG, undefined, { bounded: true })).toBe(exact);
    await settleOrgGrowthForTests();

    file[ORG].at = 'not a time';
    writeFileSync(path, JSON.stringify(file));
    resetOrgGrowthForTests();
    expect(await orgStoredBytes(ORG, undefined, { bounded: true })).toBe(exact);
    await settleOrgGrowthForTests();

    writeFileSync(path, '{"org_x":{"at":1');
    resetOrgGrowthForTests();
    expect(await orgStoredBytes(ORG, undefined, { bounded: true })).toBe(exact);
    await settleOrgGrowthForTests();
  });
}, 60_000);

// Prod 2026-11-08 14:53: five orgs' snapshot reads ran at once on the request pool, 6.3-17.6 s each on
// cold data pages; 41 new connections opened behind them and 10 user GETs took over 1 s. The reads
// now run one at a time (nobody awaits them), and each org retakes at its own age.
dbTest('the snapshot reads of several orgs run one at a time, and every org still gets its snapshot', async () => {
  const { orgStoredBytes, resetOrgGrowthForTests, settleOrgGrowthForTests } = await import('./service');
  // The snapshot reads run on the background client (retentionDb.ts), never the request pool: spying
  // on it also proves where they go (a read on db would leave this count at 0).
  const { retentionDb } = await import('../retentionDb');
  const db = retentionDb();
  const orgs: string[] = [];
  for (let i = 0; i < 5; i++) {
    const o = await makeOrg(pg!);
    orgs.push(o);
    const id = `vol_ob1_${RUN}_${i}`.slice(0, 40);
    await pg!`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, unique_bytes, swept_bytes, swept_at)
              VALUES (${id}, ${o}, ${'ob1-' + i + '-' + RUN}, 10, 'available', 'vol', 'vold', ${MIB}, ${MIB},
                      ${new Date(Date.now() - 2 * HOUR).toISOString()}::timestamptz)`;
    const cid = `vc_ob1_${RUN}_${i}`;
    await pg!`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, mount_id, image_sha, index_sha, size_bytes, s3_written, stats, created_at)
              VALUES (${cid}, ${id}, ${o}, NULL, false, 'side', 'sandbox', ${'vm_ob1_' + RUN}, ${'img_' + cid}, ${'idx_' + cid}, ${MIB}, true,
                      ${pg!.json({ uploadedBytes: MIB })}, ${new Date(Date.now() - HOUR / 2).toISOString()}::timestamptz)`;
  }
  const dialect = new PgDialect();
  const real = db.execute.bind(db);
  let inFlight = 0, peak = 0, reads = 0;
  const { spyOn } = await import('bun:test');
  const spy = spyOn(db, 'execute').mockImplementation((async (q: any) => {
    const snapRead = (() => { try { return dialect.sqlToQuery(q).sql.includes('make_interval(secs'); } catch { return false; } })();
    if (!snapRead) return real(q);
    reads++; inFlight++; peak = Math.max(peak, inFlight);
    try { await new Promise((r) => setTimeout(r, 30)); return await real(q); } finally { inFlight--; }
  }) as any);
  try {
    resetOrgGrowthForTests();
    const exact = await Promise.all(orgs.map((o) => orgStoredBytes(o, undefined, { bounded: true })));
    await settleOrgGrowthForTests();
    expect(reads).toBe(5);
    expect(peak).toBe(1);
    // Every org's snapshot landed: the bounded answer is now the snapshot's, and equals the exact one.
    expect(await Promise.all(orgs.map((o) => orgStoredBytes(o, undefined, { bounded: true })))).toEqual(exact);
    expect(reads).toBe(5);
  } finally {
    spy.mockRestore();
    for (const o of orgs) {
      await pg!`DELETE FROM volume_commits WHERE org_id = ${o}`;
      await pg!`DELETE FROM volumes WHERE org_id = ${o}`;
      await cleanupOrg(pg!, o);
    }
  }
}, 60_000);

dbTest('each org retakes its snapshot at its own age, within 20% of ten minutes', async () => {
  const { growthRetakeMs } = await import('./service');
  const ages = Array.from({ length: 200 }, (_, i) => growthRetakeMs(`org_${i.toString(36)}_x`));
  expect(Math.min(...ages)).toBeGreaterThanOrEqual(8 * 60_000);
  expect(Math.max(...ages)).toBeLessThanOrEqual(12 * 60_000);
  expect(Math.max(...ages) - Math.min(...ages)).toBeGreaterThan(3 * 60_000);   // spread, not one minute
  expect(growthRetakeMs('org_same')).toBe(growthRetakeMs('org_same'));          // fixed per org
});
