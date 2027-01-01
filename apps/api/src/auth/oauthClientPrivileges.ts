// Who may change an OAuth client: the provider's `clientPrivileges` hook.
//
// @better-auth/oauth-provider asks this before every client action
// (assertClientPrivileges in its dist). With no hook, as before, the provider's
// only rule was ownership: a user-owned client (user_id) is its user's, and an
// org-owned client (reference_id, set from the session's active org at
// registration by clientReference in auth/index.ts) belongs to whoever's
// active org matches. Every MEMBER of that org matches, so any member could
// POST /oauth2/update-client (redirect URIs included), /oauth2/client/
// rotate-secret or /oauth2/delete-client on a client their team runs. Prod
// (2026-11-15): 9 of 137 clients are org-owned.
//
// Now an org-owned client is changed only by that org's owner or admin, the
// roles that manage the org's other credentials (/v1 key revoke, members).
// Everything else is as before: create, read and list stay open to the
// session, a user-owned client stays its user's (the provider checks that
// after this hook), and an unknown client id is left to the provider's 404.
// configure-client-credentials-scopes stays refused, as the provider refuses
// it whenever no hook is configured; client_credentials is not a grant type
// here anyway.
import { sql } from 'drizzle-orm';
import { APIError } from 'better-auth/api';
import { db } from '../db/client';

export type OAuthClientAction =
  | 'create' | 'read' | 'update' | 'delete' | 'list' | 'rotate' | 'configure-client-credentials-scopes';

const MANAGE = new Set<OAuthClientAction>(['update', 'rotate', 'delete']);
const MANAGER_ROLES = new Set(['owner', 'admin']);
const REFUSAL = "only an owner or admin of the client's organization can change this OAuth client";

function managesOrg(role: string | null | undefined): boolean {
  return typeof role === 'string' && role.split(',').some((r) => MANAGER_ROLES.has(r.trim()));
}

export async function oauthClientPrivileges(ctx: {
  action: OAuthClientAction;
  user?: { id?: string } & Record<string, unknown>;
  session?: { userId?: string } & Record<string, unknown>;
  clientId?: string;
}): Promise<boolean> {
  if (ctx.action === 'configure-client-credentials-scopes') return false;
  if (!MANAGE.has(ctx.action) || !ctx.clientId) return true;
  const userId = ctx.user?.id ?? ctx.session?.userId;
  if (!userId) return false;
  const [client] = await db.execute(sql`
    SELECT c.user_id, c.reference_id, m.role
      FROM bauth_oauth_client c
      LEFT JOIN bauth_member m ON m.organization_id = c.reference_id AND m.user_id = ${userId}
     WHERE c.client_id = ${ctx.clientId}
     LIMIT 1`) as unknown as { user_id: string | null; reference_id: string | null; role: string | null }[];
  // Unknown id: the provider answers 404. A user_id decides ownership before a
  // reference_id does in the provider, so such a client stays its user's.
  if (!client || client.user_id || !client.reference_id) return true;
  if (managesOrg(client.role)) return true;
  throw new APIError('FORBIDDEN', {
    error: 'access_denied',
    error_description: REFUSAL,
    message: REFUSAL,
    code: 'owner_or_admin_required',
  });
}
