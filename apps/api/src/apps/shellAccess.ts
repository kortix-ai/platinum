// Whether whoever opened a shell in an app would still be let in, asked again while it is open (apps/shell.ts).
//
// By the rules of the sign-in (auth.ts), from the rows in the database and not from the sign-in's cache (authCache.ts).
import { sql, type SQL } from 'drizzle-orm';
import { IMPERSONATION_MAX_MS, type AuthCtx } from '../auth';
import { dbGlobal } from '../db/global';

/** What a shell was opened with. Of a session or a token no more than its id. */
export type Opener = { by: 'operator' } | { by: 'key'; key: string } | { by: 'session'; session: string; user: string } | { by: 'oauth'; session: string; user: string; client: string };

/** `bearer` is the token that `auth` was made from: an OAuth token names the session behind it, and AuthCtx leaves that out. */
export function openerOf(auth: AuthCtx, bearer: string | undefined): Opener {
  if (auth.oauth) {
    const { sid, azp } = JSON.parse(Buffer.from(bearer!.split('.')[1]!, 'base64url').toString());
    return { by: 'oauth', session: sid, user: auth.userId!, client: azp };
  }
  if (auth.apiKeyId) return { by: 'key', key: auth.apiKeyId };
  if (auth.sessionId) return { by: 'session', session: auth.sessionId, user: auth.userId! };
  if (auth.role === 'admin') return { by: 'operator' };
  throw new Error('a shell cannot be opened by a sign-in that cannot be asked for again');
}

/** Throws when the database does not answer. */
export async function mayStillOpen(o: Opener, org: string): Promise<boolean> {
  if (o.by === 'operator') return true;
  const member = (user: SQL) => sql`EXISTS (SELECT 1 FROM bauth_member m WHERE m.organization_id = ${org} AND m.user_id = ${user})
    AND NOT EXISTS (SELECT 1 FROM bauth_user u WHERE u.id = ${user} AND u.banned AND (u.ban_expires IS NULL OR u.ban_expires > now()))`;
  // As every write is refused to it (server.ts).
  const open = sql`NOT EXISTS (SELECT 1 FROM org_tombstones WHERE org_id = ${org}) AND NOT EXISTS (SELECT 1 FROM org_suspensions WHERE org_id = ${org} AND expires_at > now())`;
  const session = (s: { session: string; user: string }) => sql`FROM bauth_session s WHERE s.id = ${s.session} AND s.user_id = ${s.user} AND s.expires_at > now()
    AND (s.impersonated_by IS NULL OR s.created_at > now() - ${IMPERSONATION_MAX_MS} * interval '1 millisecond')`;
  const yes = o.by === 'key'
    ? sql`SELECT 1 FROM api_keys k WHERE k.id = ${o.key} AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now()) AND (k.user_id IS NULL OR (${member(sql`k.user_id`)})) AND ${open}`
    : o.by === 'session'
      // An operator needs no membership, and no organization is closed to one.
      ? sql`SELECT 1 ${session(o)} AND (EXISTS (SELECT 1 FROM bauth_user a WHERE a.id = s.user_id AND a.role = 'admin') OR (${member(sql`s.user_id`)} AND ${open}))`
      // The token itself lives for minutes and its client renews it by itself, so its own end is none.
      : sql`SELECT 1 ${session(o)} AND ${member(sql`s.user_id`)} AND ${open} AND EXISTS (SELECT 1 FROM bauth_oauth_client c WHERE c.client_id = ${o.client} AND NOT c.disabled)`;
  const [row] = await dbGlobal.execute(sql`SELECT EXISTS (${yes}) AS yes`) as unknown as { yes: boolean }[];
  return row?.yes === true;
}
