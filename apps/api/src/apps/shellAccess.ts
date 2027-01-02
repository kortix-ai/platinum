// Whether whoever opened a shell in an app would still be let in, asked again while it is open (apps/shell.ts).
//
// By the rules of the sign-in (auth.ts), from the rows in the database and not from the sign-in's cache (authCache.ts).
import { sql, type SQL } from 'drizzle-orm';
import { IMPERSONATION_MAX_MS, type AuthCtx } from '../auth';
import { dbGlobal } from '../db/global';

/** What a shell was opened with. Of a session or a token no more than its id. `until`: when a token ends that no other follows. */
export type Opener = { by: 'operator' } | { by: 'key'; key: string } | { by: 'session'; session: string; user: string } | { by: 'oauth'; session: string; user: string; client: string; issued: number; until: number | null };

/** `bearer` is the token that `auth` was made from: an OAuth token names the session behind it, and AuthCtx leaves that out. */
export function openerOf(auth: AuthCtx, bearer: string | undefined): Opener {
  if (auth.oauth) {
    const { sid, azp, iat, exp, scope } = JSON.parse(Buffer.from(bearer!.split('.')[1]!, 'base64url').toString());
    return { by: 'oauth', session: sid, user: auth.userId!, client: azp, issued: iat, until: String(scope).split(' ').includes('offline_access') ? null : exp };
  }
  if (auth.apiKeyId) return { by: 'key', key: auth.apiKeyId };
  if (auth.sessionId) return { by: 'session', session: auth.sessionId, user: auth.userId! };
  if (auth.role === 'admin') return { by: 'operator' };
  throw new Error('a shell cannot be opened by a sign-in that cannot be asked for again');
}

/**
 * Whether the sign-in of a client's token can still be renewed. Its refresh token came with it, in the same second. Each
 * renewal ends that one, as `rotated`, and makes the next, with the same authorization code; a revoked one is not
 * rotated; one that is used twice ends them all, and their rows go. Between the end of one and the next there is none
 * for a moment. A client that asked for no refresh token has no row: its shell ends with the token.
 */
const renewable = (o: Opener & { by: 'oauth' }) => (o.until !== null ? sql`to_timestamp(${o.until}) > now()` : sql`COALESCE((
    SELECT bool_or(((t.revoked IS NULL AND t.expires_at > now()) OR (t.rotated_at > now() - interval '1 minute' AND NOT EXISTS (SELECT 1 FROM bauth_oauth_refresh_token n
      WHERE n.session_id = t.session_id AND n.client_id = t.client_id AND n.authorization_code_id IS NOT DISTINCT FROM t.authorization_code_id AND n.created_at >= t.rotated_at AND n.id <> t.id))) IS TRUE)
    FROM bauth_oauth_refresh_token mine JOIN bauth_oauth_refresh_token t ON t.session_id = mine.session_id AND t.client_id = mine.client_id AND t.authorization_code_id IS NOT DISTINCT FROM mine.authorization_code_id
    WHERE mine.session_id = ${o.session} AND mine.client_id = ${o.client} AND mine.created_at = to_timestamp(${o.issued})), false)`);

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
      // The token itself lives for minutes and its client renews it by itself, so its own end is none. That it cannot be renewed any more, or never could, is.
      : sql`SELECT 1 ${session(o)} AND ${member(sql`s.user_id`)} AND ${open} AND EXISTS (SELECT 1 FROM bauth_oauth_client c WHERE c.client_id = ${o.client} AND NOT c.disabled) AND ${renewable(o)}`;
  const [row] = await dbGlobal.execute(sql`SELECT EXISTS (${yes}) AS yes`) as unknown as { yes: boolean }[];
  return row?.yes === true;
}
