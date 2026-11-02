// The OAuth consent page (GET /oauth/consent, rendered by oauth.ts) must show
// WHERE the authorization code goes, and must not let a self-chosen client name
// pass for a vetted one.
//
// Registration is anonymous and open (auth/index.ts), so the client name is
// whatever the registrant typed: "Platinum CLI" can be anybody. Before this, the
// page showed that name, the scopes and the client id, and nothing about the
// destination. The redirect URI is the one field the client cannot dress up (the
// provider binds it to the registered list and signs it into the query; the int
// test proves the shown host is where the code lands), so the page leads with it.
//
// Namespace import on purpose: the renderer cases below fail on their
// ASSERTIONS against code that predates this, not on a missing export.

import { describe, expect, test } from 'bun:test';
const oauth = await import('./oauth');

const base = {
  clientId: 'client_abc', clientName: 'Platinum Official CLI',
  oauthQuery: 'client_id=client_abc&sig=s', scopes: ['openid', 'sandboxes:read'],
};
const render = (redirectUri?: string) => oauth.renderOAuthConsentHtml({ ...base, redirectUri } as any);

describe('the consent page names the destination host', () => {
  test('https: the exact host, port included', () => {
    const html = render('https://agent.example.com:8443/oauth/callback?x=1');
    expect(html).toContain('agent.example.com:8443');
    expect(html).toContain('sent to');
  });

  test('loopback http: the host, labelled as an app on this computer', () => {
    const html = render('http://127.0.0.1:8765/callback');
    expect(html).toContain('127.0.0.1:8765');
    expect(html).toContain('on this computer');
  });

  test('a private-use scheme: the scheme and host, labelled as an app on this device', () => {
    const html = render('cursor://anysphere.cursor-retrieval/oauth/callback');
    expect(html).toContain('cursor://anysphere.cursor-retrieval');
    expect(html).toContain('opens cursor: links');
  });

  test('a sandbox preview host is not allowed to borrow platinum.dev\'s credibility', () => {
    const html = render('https://3000-sbx_01abc.eu.sbx.platinum.dev/cb');
    expect(html).toContain('3000-sbx_01abc.eu.sbx.platinum.dev');
    expect(html).toContain('Platinum does not operate it');
  });

  test('a look-alike IDN host is shown in punycode, as the browser will resolve it', () => {
    // Cyrillic "а" in place of Latin "a".
    const html = render('https://plаtinum.dev/cb');
    expect(html).toContain('xn--');
    expect(html).not.toContain('plаtinum.dev');
  });

  test('the full redirect URI is printed too, escaped', () => {
    const html = render('https://agent.example.com/cb?next="><script>alert(1)</script>');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('agent.example.com');
  });
});

describe('the client is marked as unverified', () => {
  test('every client: none is vetted by Platinum, and the name is self-chosen', () => {
    for (const uri of ['https://agent.example.com/cb', 'http://127.0.0.1:1/cb', undefined]) {
      const html = render(uri);
      expect(html).toContain('not verified by Platinum');
      expect(html).toContain('Self-registered client');
    }
  });

  test('the self-chosen name stays escaped', () => {
    const html = oauth.renderOAuthConsentHtml({ ...base, clientName: '<img src=x onerror=alert(1)>' } as any);
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });
});

describe('oauthConsentRequest reads the signed authorization query', () => {
  const q = (o: Record<string, string>) => new URLSearchParams(o);

  test('carries the redirect URI, scopes and the query through unchanged', () => {
    const params = q({
      client_id: 'c1', redirect_uri: 'http://127.0.0.1:8765/callback',
      scope: 'openid  sandboxes:read', sig: 'abc', exp: '1',
    });
    const r = oauth.oauthConsentRequest(params)!;
    expect(r.clientId).toBe('c1');
    expect(r.redirectUri).toBe('http://127.0.0.1:8765/callback');
    expect(r.scopes).toEqual(['openid', 'sandboxes:read']);
    expect(r.oauthQuery).toBe(params.toString());
  });

  test('is null without a client or a signature', () => {
    expect(oauth.oauthConsentRequest(q({ client_id: 'c1', redirect_uri: 'https://a.example/cb' }))).toBeNull();
    expect(oauth.oauthConsentRequest(q({ sig: 'abc', redirect_uri: 'https://a.example/cb' }))).toBeNull();
  });

  // A signed query without a readable redirect_uri still reaches the session
  // check (401 "Sign in again" with no session), as it did before the
  // destination was shown; it just shows no destination.
  test('keeps a signed query whose redirect_uri is missing or unreadable, with no destination', () => {
    const extras: Record<string, string>[] = [{}, { redirect_uri: 'not a url' }];
    for (const extra of extras) {
      const r = oauth.oauthConsentRequest(q({ client_id: 'c1', sig: 'abc', ...extra }))!;
      expect(r).not.toBeNull();
      expect(r.redirectUri).toBe('');
      expect(oauth.renderOAuthConsentHtml({ ...r, clientName: 'c1' })).not.toContain('the authorization code is sent to');
    }
  });
});
