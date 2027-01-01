import { describe, expect, test } from 'bun:test';
import { oauthSocialProviders, readOAuthLoginQuery, sameOriginPost, startOAuthSocialSignIn } from './oauthSocial';
import { renderOAuthLoginHtml } from './oauth';

const req = () => new Request('https://api.platinum.dev/oauth/social', { method: 'POST', headers: { origin: 'https://api.platinum.dev' } });
const signed = 'client_id=c&state=s&exp=1&sig=abc';

describe('OAuth sign-in with a social provider', () => {
  test('offers only the providers this control plane has credentials for', () => {
    expect(oauthSocialProviders({})).toEqual([]);
    expect(oauthSocialProviders({ GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 's' })).toEqual(['google']);
    expect(oauthSocialProviders({ GOOGLE_CLIENT_ID: 'id' })).toEqual([]);
    expect(oauthSocialProviders({ GOOGLE_CLIENT_ID: 'i', GOOGLE_CLIENT_SECRET: 's', GITHUB_CLIENT_ID: 'i', GITHUB_CLIENT_SECRET: 's' })).toEqual(['google', 'github']);
  });

  test('refuses an unconfigured provider or an unsigned query without calling the auth handler', async () => {
    let calls = 0;
    const handler = async () => { calls++; return Response.json({ url: 'https://accounts.google.com/x' }); };
    expect(await startOAuthSocialSignIn(req(), { provider: 'github', oauthQuery: signed }, handler, ['google'])).toMatchObject({ ok: false, status: 400 });
    expect(await startOAuthSocialSignIn(req(), { provider: 'google', oauthQuery: 'client_id=c' }, handler, ['google'])).toMatchObject({ ok: false, status: 400 });
    expect(calls).toBe(0);
  });

  test('only a same-origin post from the sign-in page starts it, also behind a TLS terminator', async () => {
    const at = (headers: Record<string, string>, url = 'https://api.platinum.dev/oauth/social') => new Request(url, { method: 'POST', headers });
    const page = 'https://api.platinum.dev';
    expect(sameOriginPost(at({ 'sec-fetch-site': 'same-origin', origin: page }), page)).toBe(true);
    // Production: TLS ends in front of the process, so the request reads http://.
    expect(sameOriginPost(at({ 'sec-fetch-site': 'same-origin', origin: page }, 'http://api.platinum.dev/oauth/social'), page)).toBe(true);
    expect(sameOriginPost(at({}), page)).toBe(true);
    expect(sameOriginPost(at({ 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' }), page)).toBe(false);
    // Tenant code on a sandbox preview is same-site, not same-origin.
    expect(sameOriginPost(at({ 'sec-fetch-site': 'same-site', origin: 'https://3000-sbx.sbx.platinum.dev' }), page)).toBe(false);
    expect(sameOriginPost(at({ origin: 'https://evil.example' }), page)).toBe(false);

    let calls = 0;
    const handler = async () => { calls++; return Response.json({ url: 'https://accounts.google.com/x' }); };
    const crossSite = new Request('https://api.platinum.dev/oauth/social', { method: 'POST', headers: { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' } });
    expect(await startOAuthSocialSignIn(crossSite, { provider: 'google', oauthQuery: signed }, handler, ['google'])).toMatchObject({ ok: false, status: 403 });
    expect(calls).toBe(0);
  });

  test('a failed sign-in comes back to the sign-in page with the same signed query', async () => {
    let body: any;
    const handler = async (r: Request) => { body = await r.json(); return Response.json({ url: 'https://accounts.google.com/x' }); };
    await startOAuthSocialSignIn(req(), { provider: 'google', oauthQuery: signed }, handler, ['google']);
    expect(body.errorCallbackURL).toBe(`/oauth/login?${signed}`);
    // Better Auth appends error= to it; the page drops it and keeps the signed query.
    const back = new URL(`https://api.platinum.dev${body.errorCallbackURL}&error=access_denied&error_description=x`);
    expect(readOAuthLoginQuery(back)).toEqual({ oauthQuery: signed, failed: true });
    expect(readOAuthLoginQuery(new URL(`https://api.platinum.dev/oauth/login?${signed}`))).toEqual({ oauthQuery: signed, failed: false });
    // A query too long for Better Auth's callback cap goes without one rather than failing the sign-in.
    const long = `${signed}&pad=${'x'.repeat(2100)}`;
    await startOAuthSocialSignIn(req(), { provider: 'google', oauthQuery: long }, handler, ['google']);
    expect(body.errorCallbackURL).toBeUndefined();
  });

  test('sends the signed query to sign-in/social and redirects with its state cookie', async () => {
    let seen: any;
    const handler = async (r: Request) => {
      const { errorCallbackURL: _e, ...rest } = await r.json() as any;
      seen = { path: new URL(r.url).pathname, body: rest, origin: r.headers.get('origin') };
      const h = new Headers();
      h.append('set-cookie', 'pt.state=xyz; Path=/; HttpOnly');
      h.append('set-cookie', 'pt.pk=abc; Path=/; HttpOnly');
      return Response.json({ url: 'https://accounts.google.com/o/oauth2/auth?state=1', redirect: true }, { headers: h });
    };
    const out = await startOAuthSocialSignIn(req(), { provider: 'google', oauthQuery: signed }, handler, ['google']);
    expect(seen).toEqual({ path: '/api/auth/sign-in/social', body: { provider: 'google', oauth_query: signed }, origin: 'https://api.platinum.dev' });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.response.status).toBe(302);
    expect(out.response.headers.get('location')).toBe('https://accounts.google.com/o/oauth2/auth?state=1');
    expect(out.response.headers.getSetCookie()).toEqual(['pt.state=xyz; Path=/; HttpOnly', 'pt.pk=abc; Path=/; HttpOnly']);
  });

  test('a refused or malformed answer never redirects the browser', async () => {
    const refused = async () => Response.json({ code: 'INVALID_SIGNATURE' }, { status: 400 });
    expect(await startOAuthSocialSignIn(req(), { provider: 'google', oauthQuery: signed }, refused, ['google'])).toMatchObject({ ok: false, status: 400 });
    const broken = async () => new Response('db down', { status: 500 });
    expect(await startOAuthSocialSignIn(req(), { provider: 'google', oauthQuery: signed }, broken, ['google'])).toMatchObject({ ok: false, status: 502 });
    const plainHttp = async () => Response.json({ url: 'http://evil.example/' });
    expect(await startOAuthSocialSignIn(req(), { provider: 'google', oauthQuery: signed }, plainHttp, ['google'])).toMatchObject({ ok: false, status: 502 });
  });

  test('the sign-in page shows a button per provider, each carrying the signed query', () => {
    const html = renderOAuthLoginHtml(signed, undefined, ['google', 'unknown']);
    expect(html).toContain('action="/oauth/social"');
    expect(html).toContain('Continue with Google');
    expect(html).not.toContain('unknown');
    expect(html.match(/name="oauth_query" value="client_id=c&amp;state=s&amp;exp=1&amp;sig=abc"/g)?.length).toBe(2);
    expect(renderOAuthLoginHtml(signed)).not.toContain('/oauth/social');
    expect(renderOAuthLoginHtml('', 'Invalid', ['google'])).not.toContain('/oauth/social');
  });
});
