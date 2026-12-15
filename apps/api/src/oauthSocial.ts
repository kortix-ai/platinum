// "Continue with Google" on the OAuth sign-in page (/oauth/login).
//
// The page took only an email and a password, and half of Platinum's accounts
// have no password: they signed up with Google. Such a person, not already
// signed in to the dashboard in that browser, could not connect an MCP client
// or any other OAuth client at all.
//
// Better Auth's OAuth provider resumes an authorization across a social
// sign-in by itself: /sign-in/social accepts the provider-signed oauth_query,
// verifies its signature, keeps it with the social state, and when the
// provider's callback sets the session it runs the authorize step again, which
// lands on the consent page. This module only starts that sign-in from a form
// post and turns its JSON answer into the browser redirect.
//
// Keep this file free of database imports: the integration test drives it with
// the auth handler directly.

import { oauthIssuer } from './oauth';

/** The social providers this control plane has credentials for, in button order. */
export function oauthSocialProviders(env: Record<string, string | undefined> = process.env): string[] {
  const providers: string[] = [];
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) providers.push('google');
  if (env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) providers.push('github');
  return providers;
}

export type SocialStart =
  | { ok: true; response: Response }
  | { ok: false; status: 400 | 403 | 502; error: string };

// Better Auth's callback-field length cap (auth/sandboxOrigins.ts:
// AUTH_CALLBACK_MAX_CHARS). A longer errorCallbackURL would refuse the whole
// sign-in, so a query that long goes without one.
const ERROR_CALLBACK_MAX_CHARS = 2048;

/**
 * Only the sign-in page itself may start this. The button is a same-origin
 * form on /oauth/login. Better Auth's cross-site form check guards
 * /sign-in/email but not /sign-in/social (which only ever answered JSON), and
 * this route turns that answer into a redirect: without the check, any site
 * (or tenant code on a sandbox preview, which is same-site) could send a
 * browser through Google into a fresh session on an attacker's consent page.
 */
//
// The page's origin is the issuer's public origin: TLS ends in front of a
// production control plane, so the request itself reads http://.
export function sameOriginPost(req: Request, pageOrigin: string = oauthIssuer()): boolean {
  const site = req.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin') return false;
  const origin = req.headers.get('origin');
  if (origin && origin !== 'null' && origin !== pageOrigin && origin !== new URL(req.url).origin) return false;
  return true;
}

/**
 * Start a social sign-in that resumes the OAuth authorization in `oauthQuery`.
 *
 * `handler` is Better Auth's request handler. The request goes to
 * /api/auth/sign-in/social on the same origin as `req`, carrying the browser's
 * headers (so Better Auth reads the same client address and origin) with a JSON
 * body. Its answer is `{ url }` plus the state cookie; the result redirects the
 * browser to `url` and passes every Set-Cookie through.
 */
export async function startOAuthSocialSignIn(
  req: Request,
  input: { provider: string; oauthQuery: string },
  handler: (request: Request) => Promise<Response>,
  providers: string[] = oauthSocialProviders(),
): Promise<SocialStart> {
  if (!sameOriginPost(req)) return { ok: false, status: 403, error: 'Start the sign-in from this page.' };
  if (!providers.includes(input.provider)) return { ok: false, status: 400, error: 'That sign-in method is not available.' };
  if (!input.oauthQuery.includes('sig=')) return { ok: false, status: 400, error: 'Invalid or expired authorization request.' };

  // A refused or cancelled sign-in (closed signups, a cancel at the provider, a
  // state mismatch) comes back to this sign-in page, not Better Auth's bare
  // error page; Better Auth appends `error=` and GET /oauth/login strips it.
  const errorCallbackURL = `/oauth/login?${input.oauthQuery}`;
  const body: Record<string, string> = { provider: input.provider, oauth_query: input.oauthQuery };
  if (errorCallbackURL.length <= ERROR_CALLBACK_MAX_CHARS) body.errorCallbackURL = errorCallbackURL;

  const headers = new Headers(req.headers);
  headers.delete('content-length');
  headers.set('content-type', 'application/json');
  headers.set('accept', 'application/json');
  const response = await handler(new Request(new URL('/api/auth/sign-in/social', req.url).toString(), {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  }));
  if (response.status >= 500) return { ok: false, status: 502, error: 'Sign-in could not start. Try again.' };
  if (response.status >= 400) {
    // A bad or expired signature is the common case: the page sat open too long.
    return { ok: false, status: 400, error: 'Invalid or expired authorization request.' };
  }
  let url: unknown;
  try { url = ((await response.json()) as { url?: unknown }).url; } catch { url = undefined; }
  if (typeof url !== 'string' || !/^https:\/\//.test(url)) {
    return { ok: false, status: 502, error: 'Sign-in could not start. Try again.' };
  }

  const out = new Headers({ location: url, 'cache-control': 'no-store' });
  const cookies = typeof (response.headers as any).getSetCookie === 'function'
    ? (response.headers as any).getSetCookie() as string[]
    : [response.headers.get('set-cookie') ?? ''].filter(Boolean);
  for (const cookie of cookies) out.append('set-cookie', cookie);
  return { ok: true, response: new Response(null, { status: 302, headers: out }) };
}

/**
 * The signed oauth_query on a GET /oauth/login, and whether a social sign-in
 * sent the browser back with Better Auth's `error=` (from errorCallbackURL).
 * The error fields are not part of the signed query, so they are dropped.
 */
export function readOAuthLoginQuery(url: URL): { oauthQuery: string; failed: boolean } {
  const params = new URLSearchParams(url.search);
  const failed = params.has('error');
  params.delete('error');
  params.delete('error_description');
  return { oauthQuery: params.toString(), failed };
}
