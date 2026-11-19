// Better Auth endpoints must act on the session in the DATABASE, not on the
// cookie cache.
//
// The cookie cache (session.cookieCache in auth/index.ts, 30 s) is a payload
// HMAC'd with PT_BAUTH_SECRET and served by getSessionFromCtx() with no
// database read. Whoever holds that one secret can therefore write any user id
// into it. better-auth's own admin routes already refuse it: they read the
// session through getAuthoritativeSessionFromCtx(), which bypasses the cache.
// The organization plugin (orgSessionMiddleware → sessionMiddleware), the JWT
// plugin's /token and the OAuth provider's authorize and consent do not, so a
// forged payload naming a victim's user id could act in the victim's orgs,
// mint a JWT as the victim or grant an OAuth client the victim's access.
//
// This hook makes every endpoint except /get-session start from the database:
// it loads the session the way the admin routes do, which leaves it on
// ctx.context.session, where every later getSessionFromCtx() call returns it.
// /get-session keeps the cache because it only hands the payload back to the
// caller; the /v1 resolver (authBetterAuthInner in auth.ts) binds that payload
// to its bauth_session row itself.
//
// It changes no request header when a database session is found, so the
// bearer plugin's own header rewrite (which runs earlier) is left intact. Only
// when the cache names a session the database does not have (revoked,
// expired, or forged) does it drop the cache cookie, so the endpoint sees the
// signed-out state it would have seen without a cache.
import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthMiddleware, getAuthoritativeSessionFromCtx } from 'better-auth/api';

/**
 * The Cookie header without the cookie-cache cookie (`name`, and its chunks
 * `name.0`, `name.1`, …). Null when the header carries no such cookie, so the
 * caller can tell "nothing to drop" from "dropped everything".
 */
export function withoutCookieCache(cookieHeader: string | null | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(';').map((p) => p.trim()).filter(Boolean);
  const isCache = (n: string) => n === name || n.startsWith(`${name}.`);
  const kept = parts.filter((p) => {
    const eq = p.indexOf('=');
    return !isCache((eq < 0 ? p : p.slice(0, eq)).trim());
  });
  return kept.length === parts.length ? null : kept.join('; ');
}

export const cookieCacheGuard = (): BetterAuthPlugin => ({
  id: 'pt-cookie-cache-guard',
  hooks: {
    before: [{
      matcher: (ctx) => ctx.path !== '/get-session',
      handler: createAuthMiddleware(async (ctx) => {
        const name = ctx.context.authCookies.sessionData.name;
        const stripped = withoutCookieCache(ctx.headers?.get('cookie'), name);
        // No cache payload: better-auth reads the session from the database itself.
        if (stripped === null) return;
        const real = await getAuthoritativeSessionFromCtx(ctx);
        if (real?.session) return;
        // The cache names a session the database does not have. With a bearer
        // header present the bearer plugin has already rewritten the Cookie
        // header from the original request, so dropping the cache cookie here
        // would undo that rewrite: refuse instead.
        if (ctx.headers?.get('authorization')) {
          throw APIError.from('UNAUTHORIZED', { message: 'Unauthorized', code: 'UNAUTHORIZED' });
        }
        const headers = new Headers();
        headers.set('cookie', stripped);
        return { context: { headers } };
      }),
    }],
  },
});
