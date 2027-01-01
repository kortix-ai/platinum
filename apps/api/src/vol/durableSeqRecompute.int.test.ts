// THE DURABLE_SEQ RECOMPUTE IS INDEX PROBES PER PENDING COMMIT, NEVER A JOIN THE PLANNER CAN HASH.
//
// Prod 2026-11-10 18:20-18:40Z: a Kortix volume (one commit every ~7 s) had 75k
// pending blocks over 1,899 commits. With that many pending rows the planner
// joined them to volume_merge_jobs by hash: a seq scan of all 383k merge jobs
// plus a volume_commits probe for each, evaluated twice per UPDATE (SET and
// WHERE). Every flush report then held a request-pool connection ~14 s, the
// reports queued on the volume's row lock (54-74 s transactions, 503 at 60 s),
// and GET /v1/sandboxes/:id went to a p90 of 1.8 s.
//
// The plan test disables nested loops, which is what a planner that would
// rather hash does on its own at prod's row counts: a statement with any join
// left shows it as a Hash or Merge Join. The value test pins the semantics the
// rewrite must keep: on-head commits, side commits merged (their merge's seq),
// side commits not merged (hold nothing), lost rows (hold nothing).
//
// Run:
//   DATABASE_URL=... bun test src/vol/durableSeqRecompute.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { sql, type SQL } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '';
let hostId = '';
const vols: string[] = [];
const FP = 'f'.repeat(64);
const fakeSha = (c: string) => c.repeat(64).slice(0, 64);

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_pending_blocks WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_pending_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

/** A volume with on-head commits seq 1..head, each id returned by seq. */
async function volume(head: number): Promise<{ id: string; bySeq: string[] }> {
  const id = newVolumeId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, durable_seq)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 2, ${head}, ${head})`;
  const bySeq = [''];
  for (let s = 1; s <= head; s++) {
    const c = newCommitId();
    bySeq.push(c);
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
             VALUES (${c}, ${id}, ${orgId}, ${s}, true, ${s === 1 ? 'init' : 'fast'}, 'sandbox', ${fakeSha('1')}, ${fakeSha('2')}, 1073741824, true)`;
  }
  await pg`UPDATE volumes SET head_commit_id = ${bySeq[head]} WHERE id = ${id}`;
  return { id, bySeq };
}

/** A side commit (no seq, off the head); merged into `into` when given. */
async function side(v: string, into?: string): Promise<string> {
  const c = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${c}, ${v}, ${orgId}, NULL, false, 'side', 'sandbox', ${fakeSha('3')}, ${fakeSha('4')}, 1073741824, true)`;
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state, result_commit_id, finished_at)
           VALUES (${'vmj_' + c.slice(3)}, ${v}, ${c}, ${into ? 'done' : 'pending'}, ${into ?? null}, ${into ? new Date() : null})`;
  return c;
}

let blockN = 0;
async function pending(v: string, commit: string, n: number, lost = false): Promise<void> {
  for (let i = 0; i < n; i++) {
    const sha = (++blockN).toString(16).padStart(64, '0');
    await pg`INSERT INTO volume_pending_blocks (commit_id, sha, org_id, volume_id, host_id, lost_at)
             VALUES (${commit}, ${sha}, ${orgId}, ${v}, ${hostId}, ${lost ? new Date() : null})`;
  }
}

const durable = async (v: string) => (await pg`SELECT durable_seq::int AS d FROM volumes WHERE id = ${v}`)[0]!.d as number;

/** The statements recomputeDurableSeq sends inside a caller's transaction. */
async function recomputeStatements(v: string): Promise<SQL[]> {
  const { recomputeDurableSeq } = await import('./fastack');
  const seen: SQL[] = [];
  await recomputeDurableSeq(v, { execute: async (q: SQL) => { seen.push(q); return []; } });
  return seen;
}

function nodeTypes(plan: any, out: string[] = []): string[] {
  out.push(plan['Node Type']);
  for (const p of plan.Plans ?? []) nodeTypes(p, out);
  return out;
}

dbTest('the recompute has no join to hash, even when the planner would rather not loop', async () => {
  const { db } = await import('../db/client');
  const v = await volume(4);
  await pending(v.id, v.bySeq[3]!, 3);
  await pending(v.id, await side(v.id, v.bySeq[4]!), 2);
  const stmts = await recomputeStatements(v.id);
  expect(stmts.length).toBe(2); // the row lock, then the UPDATE
  const update = stmts[1]!;
  const types = await db.transaction(async (tx: any) => {
    await tx.execute(sql`SET LOCAL enable_nestloop = off`);
    const rows: any[] = await tx.execute(sql`EXPLAIN (FORMAT JSON) ${update}`);
    const doc = rows[0]['QUERY PLAN'];
    return nodeTypes((typeof doc === 'string' ? JSON.parse(doc) : doc)[0].Plan);
  });
  const joins = types.filter((t) => /Join|Nested Loop/.test(t));
  expect(joins).toEqual([]);
});

dbTest('durable_seq: one below the lowest held head seq; merged side commits hold their merge, unmerged and lost rows hold nothing', async () => {
  const { recomputeDurableSeq } = await import('./fastack');
  const v = await volume(6);
  await pending(v.id, v.bySeq[5]!, 4);                     // on-head seq 5
  const merged = await side(v.id, v.bySeq[4]!);            // folded in by the merge at seq 4
  await pending(v.id, merged, 3);
  await pending(v.id, await side(v.id), 2);                // not merged: off the head
  await pending(v.id, v.bySeq[2]!, 5, true);               // lost: rewound, not held

  await recomputeDurableSeq(v.id);
  expect(await durable(v.id)).toBe(3);                     // held at 4 (the merge) -> 3

  await pg`DELETE FROM volume_pending_blocks WHERE commit_id = ${merged}`;
  await pg`DELETE FROM volume_pending_commits WHERE commit_id = ${merged}`;
  await recomputeDurableSeq(v.id);
  expect(await durable(v.id)).toBe(4);                     // held at 5 -> 4

  await pg`DELETE FROM volume_pending_blocks WHERE commit_id = ${v.bySeq[5]!}`;
  await pg`DELETE FROM volume_pending_commits WHERE commit_id = ${v.bySeq[5]!}`;
  await recomputeDurableSeq(v.id);
  expect(await durable(v.id)).toBe(6);                     // nothing on the head held: the head seq

  // Never above the head, whatever is pending.
  await pg`UPDATE volumes SET commit_seq = 2 WHERE id = ${v.id}`;
  await pending(v.id, v.bySeq[6]!, 1);
  await recomputeDurableSeq(v.id);
  expect(await durable(v.id)).toBe(2);
});

dbTest('concurrent flush reports for one volume all see durable_seq advance past their rows', async () => {
  const { blocksFlushed } = await import('./fastack');
  const v = await volume(5);
  const shas: string[][] = [];
  for (const s of [2, 3, 4, 5]) {
    const mine: string[] = [];
    for (let i = 0; i < 3; i++) {
      const sha = (++blockN).toString(16).padStart(64, '0');
      mine.push(sha);
      await pg`INSERT INTO volume_pending_blocks (commit_id, sha, org_id, volume_id, host_id) VALUES (${v.bySeq[s]!}, ${sha}, ${orgId}, ${v.id}, ${hostId})`;
    }
    shas.push(mine);
  }
  await pg`UPDATE volumes SET durable_seq = 1 WHERE id = ${v.id}`;
  const n = await Promise.all(shas.map((s) => blocksFlushed(hostId, s)));
  expect(n).toEqual([3, 3, 3, 3]);
  expect(await durable(v.id)).toBe(5);
});
