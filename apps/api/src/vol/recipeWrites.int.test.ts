// The record of recipe writes (vol/recipeWrites.ts) against the migrated
// schema: a commit's blocks round-trip, two writers of one commit merge, one
// that cannot say makes the record "cannot say", a commit with no record is
// absent unless its kind writes no recipe, and old rows are pruned.
//
// Run:
//   DATABASE_URL=... bun test src/vol/recipeWrites.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { newCommitId, newVolumeId } from './paths';
import { pruneRecipeWrites, readRecipeWrites, recordRecipeWrites } from './recipeWrites';

const pg = intPg();
const d = drizzle(pg);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
let orgId = '';
const volId = newVolumeId();
const commits: Record<string, string> = {};

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${'d'.repeat(64)}, 2, 5)`;
  let seq = 1;
  for (const [name, kind] of [['a', 'fast'], ['b', 'fast'], ['c', 'fast'], ['fork', 'fork'], ['none', 'fast']] as const) {
    commits[name] = newCommitId();
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
             VALUES (${commits[name]!}, ${volId}, ${orgId}, ${seq++}, false, ${kind}, 'system', ${sha(name)}, ${sha(name + 'i')}, 1073741824, true)`;
  }
});
afterAll(async () => {
  if (DB_READY) {
    await pg`DELETE FROM volume_recipe_writes WHERE org_id = ${orgId}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${volId}`;
    await pg`DELETE FROM volumes WHERE id = ${volId}`;
    await cleanupOrg(pg, orgId);
  }
  await pg.end();
});

dbTest('records of recipe writes: round trip, merge, cannot-say, absent, prune', async () => {
  const [b1, b2, b3] = ['1', '2', '3'].map(sha);
  await recordRecipeWrites(d, { orgId, volumeId: volId, commitId: commits.a!, blocks: [b1!, b2!] });
  await recordRecipeWrites(d, { orgId, volumeId: volId, commitId: commits.b!, blocks: [b1!] });
  // A write behind the ack records the rest of b's blocks later.
  await recordRecipeWrites(d, { orgId, volumeId: volId, commitId: commits.b!, blocks: [b3!] });
  await recordRecipeWrites(d, { orgId, volumeId: volId, commitId: commits.c!, blocks: [b1!] });
  await recordRecipeWrites(d, { orgId, volumeId: volId, commitId: commits.c!, blocks: null });
  const got = await readRecipeWrites(d, Object.values(commits));
  expect(got.get(commits.a!)).toEqual([b1!, b2!]);
  expect(got.get(commits.b!)).toEqual([b1!, b3!]);
  expect(got.get(commits.c!)).toBeNull();
  expect(got.get(commits.fork!)).toEqual([]);
  expect(got.has(commits.none!)).toBe(false);
  await expect(recordRecipeWrites(d, { orgId, volumeId: volId, commitId: commits.none!, blocks: ['nope'] })).rejects.toThrow();
  expect(await pruneRecipeWrites(d, Date.now() + 60_000, orgId)).toBe(3);
  expect((await readRecipeWrites(d, [commits.a!])).has(commits.a!)).toBe(false);
});
