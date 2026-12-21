// migrations/2026-12-21-apps-global-slug-uniq.sql, run by
// psql as a deploy runs it, on a copy of the apps table in a schema of its own.
// Run: bun test src/apps/slugMigration.int.test.ts
import { afterAll, beforeEach, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';

const FILE = `${import.meta.dir}/../../migrations/2026-12-21-apps-global-slug-uniq.sql`;
const S = `apps_slug_mig_${process.pid}`;
const pg = intPg(3);

beforeEach(async () => {
  if (!DB_READY) return;
  await pg.unsafe(`DROP SCHEMA IF EXISTS ${S} CASCADE; CREATE SCHEMA ${S}; CREATE TABLE ${S}.apps (LIKE public.apps INCLUDING DEFAULTS, PRIMARY KEY (id))`);
});
afterAll(async () => { if (DB_READY) await pg.unsafe(`DROP SCHEMA IF EXISTS ${S} CASCADE`); await pg.end(); });

/** `age` in days: the higher, the older. */
const app = (id: string, org: string, slug: string, age: number, deleted = false) => pg.unsafe(
  `INSERT INTO ${S}.apps (id, org_id, slug, source, port, created_at, updated_at, deleted_at)
   VALUES ($1, $2, $3, '{}', 80, now() - make_interval(days => $4::int), now(), CASE WHEN $5::boolean THEN now() END)`, [id, org, slug, age, deleted]);
const rows = async () => (await pg.unsafe(`SELECT * FROM ${S}.apps ORDER BY id`)).map((r: any) => ({ ...r }));
const index = async (): Promise<any> => (await pg.unsafe(`SELECT indexrelid::int AS oid, indisvalid FROM pg_index WHERE indexrelid = to_regclass('${S}.apps_live_slug_uniq')`))[0] ?? null;
function migrate(): Promise<{ code: number; err: string }> {
  const p = Bun.spawn(['psql', process.env.DATABASE_URL!, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-c', `SET search_path = ${S}; SET client_min_messages = warning`, '-f', FILE], { stdout: 'ignore', stderr: 'pipe' });
  return Promise.all([p.exited, new Response(p.stderr).text()]).then(([code, err]) => ({ code, err }));
}

dbTest('live duplicates stop it: every slug and app is named, no app is changed, no index is left', async () => {
  // The newer one serves: which of the two owns the URL is not in the rows.
  await app('app_1', 'orgA', 'SHOP', 9);
  await app('app_2', 'orgB', 'shop', 8);
  await pg.unsafe(`UPDATE ${S}.apps SET current_sandbox_id = 'sbx_2' WHERE id = 'app_2'`);
  await app('app_3', 'orgC', 'blog', 7);
  await app('app_4', 'orgD', 'blog', 6);
  await app('app_5', 'orgE', 'solo', 5);
  const before = await rows();
  const r = await migrate();
  expect(r.code).not.toBe(0);
  expect(r.err).toContain('blog (app_3, app_4); shop (app_1, app_2)');
  expect(r.err).not.toContain('solo');
  expect(await rows()).toEqual(before);
  expect(await index()).toBeNull();

  // Settled by hand, it goes through.
  await pg.unsafe(`UPDATE ${S}.apps SET deleted_at = now() WHERE id IN ('app_1', 'app_4')`);
  expect(await migrate()).toEqual({ code: 0, err: '' });
  expect((await index()).indisvalid).toBe(true);
});

dbTest('a deleted app is no duplicate, and a second run changes nothing', async () => {
  await app('app_1', 'orgA', 'shop', 9, true);
  await app('app_2', 'orgB', 'shop', 8);
  expect(await migrate()).toEqual({ code: 0, err: '' });
  const built = await index();
  expect(built.indisvalid).toBe(true);
  expect(await migrate()).toEqual({ code: 0, err: '' });
  expect(await index()).toEqual(built);
});

dbTest('an INVALID index a failed build left is built again; one still being built is left to finish', async () => {
  await app('app_1', 'orgA', 'shop', 9);
  await app('app_2', 'orgB', 'shop', 8);
  await pg.unsafe(`CREATE UNIQUE INDEX CONCURRENTLY apps_live_slug_uniq ON ${S}.apps (lower(slug)) WHERE deleted_at IS NULL`).then(() => { throw new Error('built over a duplicate'); }, () => {});
  const left = await index();
  expect(left.indisvalid).toBe(false);
  await pg.unsafe(`DELETE FROM ${S}.apps WHERE id = 'app_2'`);
  expect((await migrate()).code).toBe(0);
  expect((await index()).indisvalid).toBe(true);
  expect((await index()).oid).not.toBe(left.oid);

  await pg.unsafe(`DROP INDEX ${S}.apps_live_slug_uniq`);
  const until = async (what: string, look: () => Promise<{ length: number }>) => {
    for (const by = Date.now() + 5000; !(await look()).length; await Bun.sleep(20)) if (Date.now() > by) throw new Error(`timed out: ${what}`);
  };
  let first!: ReturnType<typeof migrate>;
  let building: any;
  // A build waits for the transactions that were writing when it began.
  await pg.begin(async (tx) => {
    await tx.unsafe(`UPDATE ${S}.apps SET name = 'x' WHERE id = 'app_1'`);
    first = migrate();
    await until('the build to begin', () => pg`SELECT 1 FROM pg_stat_progress_create_index WHERE relid = to_regclass(${`${S}.apps`}) AND index_relid <> 0`);
    building = await index();
    expect(building.indisvalid).toBe(false);
    expect(await migrate()).toEqual({ code: 0, err: '' });
    expect(await index()).toEqual(building);
  });
  expect((await first).code).toBe(0);
  expect(await index()).toEqual({ oid: building.oid, indisvalid: true });
});
