// Sign-ins through a client that is gone, in a region that is not the home one
// (orgErasure.ts orphanSignInSweep).
//
// The clients are written in the home region and replicated (db/ownership.ts);
// what signing in through them leaves is each region's own. Here the home is a
// second schema of the test database, which dbGlobal finds first.
// Run: bun test src/orgErasure.region.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';

// Before anything loads db/global.ts, so nothing that does is imported statically.
const { url } = await import('./db/client');
process.env.PT_DATABASE_URL_GLOBAL = `${url}${url.includes('?') ? '&' : '?'}search_path=home,public`;
const { DB_READY, dbTest, intPg } = await import('./test/integration');
const { GLOBAL_DB_IS_SEPARATE } = await import('./db/global');
const { orphanSignInSweep } = await import('./orgErasure');

const pg = intPg(2);
const TABLES = ['bauth_oauth_consent', 'bauth_oauth_refresh_token', 'bauth_oauth_access_token'];
const [KEPT, GONE] = [`ocl_a_kept_${process.pid}`, `ocl_b_gone_${process.pid}`] as const;
const USER = `usr_${process.pid}`;

/** Through which of the two clients somebody is signed in, table by table. */
const signedIn = () => Promise.all(TABLES.map(async (t) =>
  (await pg.unsafe(`SELECT client_id FROM ${t} WHERE user_id = $1 ORDER BY 1`, [USER])).map((r) => r.client_id)));
const allOf = (...clients: string[]) => TABLES.map(() => clients);

beforeAll(async () => {
  if (!DB_READY) return;
  expect(GLOBAL_DB_IS_SEPARATE).toBe(true);
  await pg.unsafe('CREATE SCHEMA home; CREATE TABLE home.bauth_oauth_client (LIKE public.bauth_oauth_client INCLUDING ALL)');
  await pg`INSERT INTO bauth_user (id, email) VALUES (${USER}, ${USER + '@example.test'})`;
  for (const c of [KEPT, GONE]) {
    for (const at of ['home', 'public']) {
      await pg`INSERT INTO ${pg(at)}.bauth_oauth_client (id, client_id, redirect_uris) VALUES (${c}, ${c}, '{https://example.test/cb}')`;
    }
    await pg`INSERT INTO bauth_oauth_consent (id, client_id, user_id, scopes) VALUES (${c}, ${c}, ${USER}, '{openid}')`;
    await pg`INSERT INTO bauth_oauth_refresh_token (id, token, client_id, user_id, expires_at, scopes)
             VALUES (${c}, ${c}, ${c}, ${USER}, now() + interval '30 days', '{openid}')`;
    await pg`INSERT INTO bauth_oauth_access_token (id, token, client_id, user_id, refresh_id, expires_at, scopes)
             VALUES (${c}, ${c}, ${c}, ${USER}, ${c}, now() + interval '15 minutes', '{openid}')`;
  }
});
afterAll(async () => {
  if (DB_READY) {
    await pg`DROP SCHEMA home CASCADE`;
    await pg`DELETE FROM bauth_user WHERE id = ${USER}`;
    await pg`DELETE FROM bauth_oauth_client WHERE client_id = ANY(${[KEPT, GONE]})`;
  }
  await pg.end();
});

dbTest('they go once the client is gone in the home region, not while only the copy of it is missing here', async () => {
  // As while the copy is loaded again: this region knows no client. Replicated deletes do not cascade.
  await pg.begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    await tx`DELETE FROM public.bauth_oauth_client WHERE client_id = ANY(${[KEPT, GONE]})`;
  });
  expect(await orphanSignInSweep('on')).toEqual({ clients: 0, done: 0 });
  expect(await signedIn()).toEqual(allOf(KEPT, GONE));

  await pg`DELETE FROM home.bauth_oauth_client WHERE client_id = ${GONE}`;
  expect(await orphanSignInSweep('off')).toEqual({ clients: 0, done: 0 });
  expect(await orphanSignInSweep('dry_run')).toEqual({ clients: 1, done: 0 });
  expect(await signedIn()).toEqual(allOf(KEPT, GONE));

  expect(await orphanSignInSweep('on')).toEqual({ clients: 1, done: 3 });
  expect(await signedIn()).toEqual(allOf(KEPT));
  expect(await orphanSignInSweep('on')).toEqual({ clients: 0, done: 0 });
});
