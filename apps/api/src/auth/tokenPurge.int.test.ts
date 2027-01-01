// Sign-in tokens go 30 days after they expired, and not before (auth/tokenPurge.ts).
// What sending an old one does is in oauth-flow.int.test.ts.
// Run: bun test src/auth/tokenPurge.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { purgeExpiredTokens } from './tokenPurge';

const pg = intPg(1);
const ME = `purge_${process.pid}_`;
/** How many days ago each token expired. All were used. */
const OLD = [31, 45, 400], KEPT = [-30, 0, 29];

beforeAll(async () => {
  if (!DB_READY) return;
  await pg`INSERT INTO bauth_user (id, email) VALUES (${ME}, ${ME + '@example.test'})`;
  await pg`INSERT INTO bauth_oauth_client (id, client_id, redirect_uris) VALUES (${ME}, ${ME}, '{https://example.test/cb}')`;
  for (const days of [...OLD, ...KEPT]) {
    const id = ME + days, at = new Date(Date.now() - days * 86_400_000);
    await pg`INSERT INTO bauth_oauth_refresh_token (id, token, client_id, user_id, expires_at, revoked, scopes)
             VALUES (${id}, ${id}, ${ME}, ${ME}, ${at}, now(), '{openid}')`;
    await pg`INSERT INTO bauth_oauth_access_token (id, token, client_id, user_id, expires_at, revoked, scopes)
             VALUES (${id}, ${id}, ${ME}, ${ME}, ${at}, now(), '{openid}')`;
    await pg`INSERT INTO bauth_oauth_client_assertion (id, expires_at) VALUES (${id}, ${at})`;
  }
});
afterAll(async () => {
  if (DB_READY) {
    await pg`DELETE FROM bauth_oauth_client_assertion WHERE starts_with(id, ${ME})`;
    await pg`DELETE FROM bauth_oauth_client WHERE id = ${ME}`;
    await pg`DELETE FROM bauth_user WHERE id = ${ME}`;
  }
  await pg.end();
});

dbTest('tokens go 30 days after they expired, in as many batches as it takes', async () => {
  expect(await purgeExpiredTokens(2)).toBeGreaterThanOrEqual(3 * OLD.length);
  for (const t of ['bauth_oauth_access_token', 'bauth_oauth_refresh_token', 'bauth_oauth_client_assertion']) {
    const left = (await pg.unsafe(`SELECT id FROM ${t} WHERE starts_with(id, $1)`, [ME])).map((r) => Number(r.id.slice(ME.length)));
    expect(left.sort((a, b) => a - b), t).toEqual(KEPT);
  }
  expect(await purgeExpiredTokens(2)).toBe(0);
});
