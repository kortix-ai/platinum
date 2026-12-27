// What the database holds previews to: the check on apps, and the indexes of
// migrations/2026-12-27-apps-previews-indexes.sql, run by psql as a deploy runs
// it, on a copy of the apps table in a schema of its own.
// Run: bun test src/apps/previewTables.int.test.ts
import { afterAll, beforeEach, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';

const FILE = `${import.meta.dir}/../../migrations/2026-12-27-apps-previews-indexes.sql`;
const S = `apps_previews_${process.pid}`;
const NAMES = ['apps_live_preview_uniq', 'apps_previews_repository_idx'];
const pg = intPg(3);

beforeEach(async () => {
  if (!DB_READY) return;
  await pg.unsafe(`SET client_min_messages = warning; DROP SCHEMA IF EXISTS ${S} CASCADE; CREATE SCHEMA ${S};
    CREATE TABLE ${S}.apps (LIKE public.apps INCLUDING DEFAULTS INCLUDING CONSTRAINTS, PRIMARY KEY (id))`);
});
afterAll(async () => { if (DB_READY) await pg.unsafe(`SET client_min_messages = warning; DROP SCHEMA IF EXISTS ${S} CASCADE`); await pg.end(); });

let n = 0;
/** An app, with these columns of a preview; the code of an insert the database refuses. */
const app = (x: { of?: string; repository?: number; number?: number; previews?: unknown; deleted?: boolean } = {}): Promise<string | null> => pg.unsafe(
  `INSERT INTO ${S}.apps (id, org_id, slug, source, port, preview_of, preview_repository, preview_number, previews, deleted_at)
   VALUES ($1, 'org', $1, '{}', 80, $2, $3, $4, $5::text::jsonb, CASE WHEN $6::boolean THEN now() END)`,
  [`app_${++n}`, x.of ?? null, x.repository ?? null, x.number ?? null, x.previews ? JSON.stringify(x.previews) : null, !!x.deleted]).then(() => null, (e) => e.code);
const indexes = async () => (await pg.unsafe(`SELECT c.relname, i.indexrelid::int AS oid, i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
  WHERE i.indrelid = '${S}.apps'::regclass AND c.relname = ANY($1) ORDER BY 1`, [NAMES])).map((r: any) => ({ ...r }));
function migrate(): Promise<{ code: number; err: string }> {
  const p = Bun.spawn(['psql', process.env.DATABASE_URL!, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-c', `SET search_path = ${S}, pg_catalog; SET client_min_messages = warning`, '-f', FILE], { stdout: 'ignore', stderr: 'pipe' });
  return Promise.all([p.exited, new Response(p.stderr).text()]).then(([code, err]) => ({ code, err }));
}
const OK = { code: 0, err: '' };

dbTest('an app names nothing of a preview or all three, and a preview has no previews of its own', async () => {
  expect(await app()).toBeNull();
  expect(await app({ previews: { on_since: null } })).toBeNull();
  expect(await app({ of: 'app_a', repository: 700, number: 1 })).toBeNull();
  const check = '23514';
  expect(await app({ of: 'app_a' })).toBe(check);
  expect(await app({ of: 'app_a', number: 1 })).toBe(check);
  expect(await app({ repository: 700, number: 1 })).toBe(check);
  expect(await app({ of: 'app_a', repository: 700, number: 1, previews: { on_since: null } })).toBe(check);
});

dbTest('one live preview per app and pull request; a deleted one, another app or another repository is no hindrance', async () => {
  expect(await migrate()).toEqual(OK);
  const one = { of: 'app_a', repository: 700, number: 1 };
  expect(await app({ ...one, deleted: true })).toBeNull();
  expect(await app(one)).toBeNull();
  expect(await app(one)).toBe('23505');
  for (const other of [{ of: 'app_b' }, { repository: 701 }, { number: 2 }]) expect(await app({ ...one, ...other })).toBeNull();
  // Ordinary apps, any number of them.
  expect([await app(), await app()]).toEqual([null, null]);
});

dbTest('the apps with previews for a repository are found by the index', async () => {
  await migrate();
  const plan = await pg.begin(async (tx) => {
    await tx`SET LOCAL enable_seqscan = off`;
    return tx.unsafe(`EXPLAIN SELECT id FROM ${S}.apps WHERE previews->'repo'->>'repositoryId' = '700' AND deleted_at IS NULL`);
  });
  // By the number itself, not by reading the index through.
  expect(plan.map((r: any) => r['QUERY PLAN']).join('\n')).toMatch(/apps_previews_repository_idx[^]*Index Cond: .*repositoryId/);
});

dbTest('a second run changes nothing, and an INVALID index a failed build left is built again', async () => {
  expect(await migrate()).toEqual(OK);
  const built = await indexes();
  expect(built.map((i) => [i.relname, i.indisvalid])).toEqual(NAMES.map((name) => [name, true]));
  expect(await migrate()).toEqual(OK);
  expect(await indexes()).toEqual(built);

  await pg.unsafe(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = ANY($1)`, [built.map((i) => i.oid)]);
  expect(await migrate()).toEqual(OK);
  const again = await indexes();
  expect(again.map((i) => i.indisvalid)).toEqual([true, true]);
  for (const i of again) expect(built.map((b) => b.oid)).not.toContain(i.oid);
});

dbTest('nothing is built or dropped while an index of the table is being built', async () => {
  const until = async (what: string, look: () => Promise<{ length: number }>) => {
    for (const by = Date.now() + 5000; !(await look()).length; await Bun.sleep(20)) if (Date.now() > by) throw new Error(`timed out: ${what}`);
  };
  await app();
  let first!: ReturnType<typeof migrate>;
  let building: Awaited<ReturnType<typeof indexes>> = [];
  // A build waits for the transactions that were writing when it began.
  await pg.begin(async (tx) => {
    await tx.unsafe(`UPDATE ${S}.apps SET name = 'x'`);
    first = migrate();
    await until('the build to begin', () => pg`SELECT 1 FROM pg_stat_progress_create_index WHERE relid = to_regclass(${`${S}.apps`}) AND index_relid <> 0`);
    building = await indexes();
    expect(building.map((i) => i.indisvalid)).toEqual([false]);
    expect(await migrate()).toEqual(OK);
    expect(await indexes()).toEqual(building);
  });
  expect(await first).toEqual(OK);
  const after = await indexes();
  expect(after.map((i) => i.indisvalid)).toEqual([true, true]);
  expect(after[0]).toEqual({ ...building[0], indisvalid: true });
});

dbTest('a region\'s copy of the table gets neither', async () => {
  const sub = `${S}_copy`;
  await pg.unsafe(`SET client_min_messages = error; CREATE SUBSCRIPTION ${sub} CONNECTION 'dbname=none' PUBLICATION none WITH (connect = false, slot_name = NONE)`);
  try {
    // What a subscription that has connected writes for each table it copies.
    await pg.begin(async (tx) => {
      await tx`SET LOCAL allow_system_table_mods = on`;
      await tx.unsafe(`INSERT INTO pg_subscription_rel (srsubid, srrelid, srsubstate) SELECT oid, '${S}.apps'::regclass, 'r' FROM pg_subscription WHERE subname = '${sub}'`);
    });
    expect(await migrate()).toEqual(OK);
    expect(await indexes()).toEqual([]);
  } finally {
    await pg.unsafe(`DROP SUBSCRIPTION ${sub}`);
  }
  expect(await migrate()).toEqual(OK);
  expect((await indexes()).length).toBe(2);
});
