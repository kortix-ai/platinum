// migrations/2026-12-21-apps-global-slug-uniq.sql over live duplicates, run by
// psql as a deploy runs it, on a copy of the apps table in a schema of its own.
// Run: bun test src/apps/slugMigration.int.test.ts
import { afterAll, beforeEach, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { SLUG_HOLD_DAYS } from '../api/apps';

const FILE = `${import.meta.dir}/../../migrations/2026-12-21-apps-global-slug-uniq.sql`;
const S = `apps_slug_mig_${process.pid}`;
const pg = intPg(3);

beforeEach(async () => {
  if (!DB_READY) return;
  await pg.unsafe(`DROP SCHEMA IF EXISTS ${S} CASCADE; CREATE SCHEMA ${S}; CREATE TABLE ${S}.apps (LIKE public.apps INCLUDING DEFAULTS, PRIMARY KEY (id))`);
});
afterAll(async () => { if (DB_READY) await pg.unsafe(`DROP SCHEMA IF EXISTS ${S} CASCADE`); await pg.end(); });

/** `age` in days: the higher, the older. `deleted`: days since. */
const app = (id: string, org: string, slug: string, age: number, deleted?: number) => pg.unsafe(
  `INSERT INTO ${S}.apps (id, org_id, slug, source, port, created_at, deleted_at)
   VALUES ($1, $2, $3, '{}', 80, now() - make_interval(days => $4::int), now() - make_interval(days => $5::int))`, [id, org, slug, age, deleted ?? null]);
const slugs = async () => Object.fromEntries((await pg.unsafe(`SELECT id, slug FROM ${S}.apps ORDER BY id`)).map((r: any) => [r.id, r.slug]));
const index = async () => (await pg.unsafe(`SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('${S}.apps_live_slug_uniq')`))[0]?.indisvalid ?? null;
async function migrate(): Promise<{ code: number; err: string }> {
  const p = Bun.spawn(['psql', process.env.DATABASE_URL!, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-c', `SET search_path = ${S}; SET client_min_messages = warning`, '-f', FILE], { stdout: 'ignore', stderr: 'pipe' });
  const err = await new Response(p.stderr).text();
  return { code: await p.exited, err };
}

dbTest('the oldest live app keeps the slug, whatever its case; the others get one of their own; a second run changes nothing', async () => {
  const long = `${'a'.repeat(53)}-xyz`;
  await app('app_00000001', 'orgA', 'SHOP', 9);
  await app('app_0000000B', 'orgB', 'shop', 8);
  await app('app_00000003', 'orgC', long, 9);
  await app('app_00000004', 'orgD', long, 8);
  await app('app_00000005', 'orgE', 'solo', 8);
  await app('app_00000006', 'orgF', 'solo', 9, 1); // deleted: no duplicate
  for (let run = 0; run < 2; run++) {
    expect(await migrate()).toEqual({ code: 0, err: '' });
    expect(await slugs()).toEqual({
      app_00000001: 'SHOP', app_0000000B: 'shop-0000000b', app_00000003: long, app_00000004: `${'a'.repeat(53)}-00000004`, app_00000005: 'solo', app_00000006: 'solo',
    });
    expect(await index()).toBe(true);
  }
});

dbTest('a name another org deleted inside the hold is not given out: nothing changes and the slug is named', async () => {
  await app('app_00000001', 'orgA', 'shop', 9);
  await app('app_00000002', 'orgB', 'shop', 8);
  await app('app_00000003', 'orgC', 'shop-00000002', 40, SLUG_HOLD_DAYS - 1);
  const before = await slugs();
  const r = await migrate();
  expect(r.code).not.toBe(0);
  expect(r.err).toContain('more than one live app has the slug shop');
  expect(await slugs()).toEqual(before);
  expect(await index()).toBeNull();

  // Past the hold, as in the create route, the name is free.
  await pg.unsafe(`UPDATE ${S}.apps SET deleted_at = now() - make_interval(days => ${SLUG_HOLD_DAYS + 1}) WHERE id = 'app_00000003'`);
  expect((await migrate()).code).toBe(0);
  expect((await slugs()).app_00000002).toBe('shop-00000002');
});

for (const [which, id] of [['the duplicate', 'app_00000002'], ['the one that would keep the slug', 'app_00000001']] as const) {
  dbTest(`${which} deleted while the migration waits: no app is renamed`, async () => {
    await app('app_00000001', 'orgA', 'shop', 9);
    await app('app_00000002', 'orgB', 'shop', 8);
    let running!: ReturnType<typeof migrate>;
    await pg.begin(async (tx) => {
      await tx.unsafe(`UPDATE ${S}.apps SET deleted_at = now() WHERE id = '${id}'`);
      running = migrate();
      const by = Date.now() + 2500;
      while (!(await pg`SELECT 1 FROM pg_locks WHERE relation = to_regclass(${`${S}.apps`}) AND NOT granted`).length) {
        if (Date.now() > by) throw new Error('the migration never waited');
        await Bun.sleep(20);
      }
    });
    expect((await running).code).toBe(0);
    expect(await slugs()).toEqual({ app_00000001: 'shop', app_00000002: 'shop' });
    expect(await index()).toBe(true);
  });
}
