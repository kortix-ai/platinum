// Sign-in tokens are deleted 30 days after they expired.
//
// The sign-in library (@better-auth/oauth-provider) deletes none. A tool that is
// signed in gets a new refresh token every 15 minutes while it is in use, and
// each is a row. The library keeps a used one to notice that it is sent again,
// which ends the sign-in. Not once it has expired: the token endpoint refuses an
// expired token before it looks whether it was used. oauth-flow.int.test.ts holds
// the next version of the library to that.
//
// The tables are each region's own (db/ownership.ts), so every region purges
// its own, with the reconciler's other hourly purges.
import { sql } from 'drizzle-orm';
import { db } from '../db/client';

const TABLES = [
  'bauth_oauth_access_token',      // of tools that ask for no JWT
  'bauth_oauth_refresh_token',
  'bauth_oauth_client_assertion',  // a client's signed assertions: each is good for one use
];

/** Delete what expired 30 days ago, `batch` rows at a time. Returns how many rows went. */
export async function purgeExpiredTokens(batch = 5_000): Promise<number> {
  let total = 0;
  for (const table of TABLES) {
    let gone: number;
    do {
      gone = (await db.execute(sql`DELETE FROM ${sql.raw(table)} WHERE ctid IN (
        SELECT ctid FROM ${sql.raw(table)} WHERE expires_at < now() - interval '30 days' LIMIT ${batch}) RETURNING 1`)).length;
      total += gone;
    } while (gone === batch);
  }
  return total;
}
