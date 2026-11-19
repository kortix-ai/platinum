// subimageInRange reads a volume's live head commits from minSeq on through
// volume_commits_live_head_seq_idx: a few index entries. Without that index
// the planner walked volume_commits_retention_idx (keyed by volume_id alone)
// over every unpurged commit of the volume and filtered seq there. Prod
// 2026-11-03, read-only EXPLAIN ANALYZE of vol_01M60V80…'s paper-to-video
// folder: 24,474 rows read to keep 4, 2,717 heap fetches, 1,423 ms cold, and
// 9-10 s in [db-blockers] under load.
//
// Real Postgres, the statement as the code builds it (subimageInRangeQuery),
// planned with prod's random_page_cost. CI applies the hand migrations before
// this suite.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

process.env.PT_S3_BUCKET ??= 'subimage-range-index-test';
process.env.PT_S3_ENDPOINT ??= 'http://127.0.0.1:9';
process.env.PT_S3_ACCESS_KEY ??= 'test';
process.env.PT_S3_SECRET_KEY ??= 'test';
const { subimageInRange, subimageInRangeQuery } = await import('./mounts');

const HEADS = 2000;          // live head commits, seq 1..HEADS
const SIDES = 4000;          // side commits off the head (seq NULL), as most of a busy volume's rows are
const SUB = 'paper-to-video';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
const tag = `${process.pid}_${Date.now().toString(36)}`;
const volId = `vol_sri_${tag}`;
const commitPrefix = `vc_sri_${tag}_`;
const sha = (c: string) => c.repeat(64).slice(0, 64);

test('the migration builds the index the read needs, and the read still states its predicate', () => {
  const m = readFileSync(join(import.meta.dir, '../../migrations/2026-11-03-volume-commits-live-head-seq-index.sql'), 'utf8');
  expect(m).toContain("to_regclass('volume_commits_live_head_seq_idx')");
  expect(m).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS volume_commits_live_head_seq_idx\n'
    + '    ON volume_commits (volume_id, seq) INCLUDE (id)\n'
    + ' WHERE on_head AND expired_at IS NULL AND purged_at IS NULL;');
  const q = new PgDialect().sqlToQuery(subimageInRangeQuery('v', 's', 1, null)).sql;
  expect(q).toMatch(/c\.volume_id = \$\d+ AND c\.on_head AND c\.seq >= \$\d+\s+AND c\.expired_at IS NULL AND c\.purged_at IS NULL/);
});

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  orgId = await makeOrg(pg);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${'d'.repeat(64)}, 1, ${HEADS})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at)
           SELECT ${commitPrefix} || lpad(g::text, 6, '0'), ${volId}, ${orgId}, g, true, CASE WHEN g = 1 THEN 'init' ELSE 'merge' END, 'system',
                  ${sha('1')}, ${sha('e')}, 1073741824, true, now() - make_interval(secs => ${HEADS} - g)
             FROM generate_series(1, ${HEADS}) g`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at)
           SELECT ${commitPrefix} || 's' || lpad(g::text, 6, '0'), ${volId}, ${orgId}, NULL, false, 'side', 'sandbox',
                  ${sha('2')}, ${sha('f')}, 1073741824, true, now() - make_interval(secs => ${SIDES} - g)
             FROM generate_series(1, ${SIDES}) g`;
  // An image of the folder at most heads, as on a volume whose mounts sync
  // every head move. The newest head (seq HEADS) has none yet: the read must
  // answer the one below it.
  await pg`INSERT INTO volume_subimages (volume_id, commit_id, sub_path, image_sha, index_sha, size_bytes)
           SELECT ${volId}, ${commitPrefix} || lpad(g::text, 6, '0'), ${SUB}, ${sha('a')}, ${sha('b')}, 4096
             FROM generate_series(1, ${HEADS} - 1) g WHERE g % 4 <> 0`;
  await pg.unsafe('ANALYZE volume_commits');
  await pg.unsafe('ANALYZE volume_subimages');
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM volume_subimages WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volume_commits WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volumes WHERE id = ${volId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

type Node = Record<string, any>;
async function plan(minSeq: number): Promise<Node[]> {
  const q = new PgDialect().sqlToQuery(subimageInRangeQuery(volId, SUB, minSeq, null));
  const [row] = await pg!.begin(async (tx) => {
    await tx.unsafe('SET LOCAL random_page_cost = 1.1');   // prod's setting (2026-11-03)
    return await tx.unsafe(`EXPLAIN (FORMAT JSON) ${q.sql}`, q.params as any[]) as any[];
  }) as any[];
  const nodes: Node[] = [];
  (function walk(n: Node) { nodes.push(n); (n.Plans ?? []).forEach(walk); })(row['QUERY PLAN'][0].Plan);
  return nodes;
}

dbTest('a range near the head reads volume_commits_live_head_seq_idx, not every commit of the volume', async () => {
  const onCommits = (await plan(HEADS - 3)).filter((n) => n['Relation Name'] === 'volume_commits');
  expect(onCommits.map((n) => n['Index Name'])).toEqual(['volume_commits_live_head_seq_idx']);
  expect(onCommits[0]!['Index Cond']).toContain('seq >=');
});

dbTest('the read answers the newest image at a live head commit from minSeq on', async () => {
  const got = await subimageInRange(volId, SUB, HEADS - 3, null);
  // HEADS has no image and HEADS - 4 is below the range: HEADS - 1.
  expect(got?.seq).toBe(HEADS - 1);
  expect(got?.ref.commitId).toBe(`${commitPrefix}${String(HEADS - 1).padStart(6, '0')}`);
  expect(await subimageInRange(volId, SUB, HEADS, null)).toBeNull();
});
