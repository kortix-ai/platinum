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

/** The social providers this control plane has credentials for, in button order. */
export function oauthSocialProviders(env: Record<string, string | undefined> = process.env): string[] {
  const providers: string[] = [];
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) providers.push('google');
  if (env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) providers.push('github');
  return providers;
}

export type SocialStart =
  | { ok: true; response: Response }
  | { ok: false; status: 400 | 502; error: string };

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
  if (!providers.includes(input.provider)) return { ok: false, status: 400, error: 'That sign-in method is not available.' };
  if (!input.oauthQuery.includes('sig=')) return { ok: false, status: 400, error: 'Invalid or expired authorization request.' };

  const headers = new Headers(req.headers);
  headers.delete('content-length');
  headers.set('content-type', 'application/json');
  headers.set('accept', 'application/json');
  const response = await handler(new Request(new URL('/api/auth/sign-in/social', req.url).toString(), {
    method: 'POST',
    headers,
    body: JSON.stringify({ provider: input.provider, oauth_query: input.oauthQuery }),
  }));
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
