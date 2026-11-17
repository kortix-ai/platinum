// Size caps on OAuth client metadata (oauthRegisterLimit.ts
// oauthClientMetadataRefusal), wired into better-auth's before-hook for
// /oauth2/register, /oauth2/create-client and /oauth2/update-client
// (auth/index.ts).
//
// Registration is anonymous and better-auth's schema bounds no field, so the
// 1 MiB /api/auth body cap was the only limit on what one client row stored and
// a consent screen rendered. The decision is pinned on the helper; the wiring is
// proven through the REAL auth.handler with the database stubbed: a refused body
// never reaches the adapter's insert, and an ordinary one does.

import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { getTableName, type Table } from 'drizzle-orm';

let inserts = 0;
mock.module('./db/client', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
    update: () => ({ set: () => ({ where: async () => [] }) }),
    // Reaching the adapter's insert means every before-hook let the body
    // through. Thrown so nothing downstream needs a real row.
    // The provider's boot-time resource seed inserts too; only client rows count.
    insert: (t: Table) => {
      if (getTableName(t) === 'bauth_oauth_client') inserts++;
      throw new Error('insert reached (stub)');
    },
    execute: async () => [],
  },
  sql: {},
  url: '',
}));
process.env.PT_SHED_DELAY_MS = '0';

const { OAUTH_CLIENT_CAPS: C, oauthClientMetadataRefusal } = await import('./oauthRegisterLimit');
const { auth } = await import('./auth/index');
const { __resetBucketsForTest } = await import('./rateLimit');

beforeEach(() => { inserts = 0; __resetBucketsForTest(); });

// What MCP clients and agents send today (auth.md's example, plus the larger
// shapes seen on prod: two callbacks, a logo, one contact).
const ordinary = {
  client_name: 'My agent',
  redirect_uris: ['http://127.0.0.1:8765/callback', 'cursor://anysphere.cursor-retrieval/oauth/callback'],
  token_endpoint_auth_method: 'none',
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  logo_uri: 'https://agent.example.com/logo.png',
  contacts: ['ops@agent.example.com'],
  scope: 'openid profile sandboxes:read',
};

describe('oauthClientMetadataRefusal', () => {
  test('ordinary registrations pass, at and below every cap', () => {
    expect(oauthClientMetadataRefusal(ordinary)).toBeNull();
    const atCaps = {
      client_name: 'n'.repeat(C.clientNameChars),
      redirect_uris: Array.from({ length: C.redirectUris }, (_, i) => `https://a.example.com/${i}`),
      client_uri: 'https://a.example.com/' + 'p'.repeat(C.uriChars - 22),
      contacts: Array.from({ length: C.contacts }, () => 'c'.repeat(C.contactChars)),
      software_statement: 's'.repeat(C.softwareStatementChars),
    };
    expect(atCaps.client_uri.length).toBe(C.uriChars);
    expect(oauthClientMetadataRefusal(atCaps)).toBeNull();
  });

  test('each over-cap field is a 400 naming it', () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['redirect_uris', { redirect_uris: Array.from({ length: C.redirectUris + 1 }, (_, i) => `https://a.example.com/${i}`) }],
      ['redirect_uris', { redirect_uris: ['https://a.example.com/' + 'x'.repeat(C.uriChars)] }],
      ['post_logout_redirect_uris', { post_logout_redirect_uris: ['https://a.example.com/' + 'x'.repeat(C.uriChars)] }],
      ['client_uri', { client_uri: 'x'.repeat(C.uriChars + 1) }],
      ['logo_uri', { logo_uri: 'x'.repeat(C.uriChars + 1) }],
      ['tos_uri', { tos_uri: 'x'.repeat(C.uriChars + 1) }],
      ['policy_uri', { policy_uri: 'x'.repeat(C.uriChars + 1) }],
      ['jwks_uri', { jwks_uri: 'x'.repeat(C.uriChars + 1) }],
      ['client_name', { client_name: 'x'.repeat(C.clientNameChars + 1) }],
      ['contacts', { contacts: Array.from({ length: C.contacts + 1 }, (_, i) => `c${i}@example.com`) }],
      ['contacts', { contacts: ['c'.repeat(C.contactChars + 1)] }],
      ['software_statement', { software_statement: 's'.repeat(C.softwareStatementChars + 1) }],
    ];
    for (const [field, body] of cases) {
      const r = oauthClientMetadataRefusal(body);
      expect(r, field).toMatchObject({ status: 400, field });
      expect(r!.description).toContain(field === 'contacts' ? 'contact' : field);
    }
  });

  test('update-client nests the fields under `update`', () => {
    expect(oauthClientMetadataRefusal({ client_id: 'c', update: { client_name: 'x'.repeat(C.clientNameChars + 1) } }))
      .toMatchObject({ status: 400, field: 'client_name' });
    expect(oauthClientMetadataRefusal({ client_id: 'c', update: { client_name: 'renamed' } })).toBeNull();
  });

  test('a body over the byte cap is a 413, by its measured size or its Content-Length', () => {
    // jwks has no field cap of its own; the body cap is what bounds it.
    const jwks = { keys: [{ kty: 'RSA', n: 'n'.repeat(C.bodyBytes), e: 'AQAB' }] };
    expect(oauthClientMetadataRefusal({ ...ordinary, jwks })).toMatchObject({ status: 413 });
    expect(oauthClientMetadataRefusal(ordinary, C.bodyBytes + 1)).toMatchObject({ status: 413 });
    expect(oauthClientMetadataRefusal(ordinary, 400)).toBeNull();
  });

  test('wrong types and junk are left to better-auth\'s own schema', () => {
    for (const body of [null, undefined, 'x', 42, [], { client_name: 12 }, { redirect_uris: 'https://a' }, { contacts: [1, 2] }, { update: 'x' }]) {
      expect(oauthClientMetadataRefusal(body)).toBeNull();
    }
  });
});

let ipSeq = 0;
function post(path: string, body: unknown) {
  return auth.handler(new Request(`http://localhost:3000/api/auth${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-pt-peer-ip': `203.0.113.${(++ipSeq % 250) + 1}`,
      origin: 'http://localhost:3000',
    },
    body: JSON.stringify(body),
  }));
}

describe('through the real better-auth handler', () => {
  test('an over-long client_name is refused before any write, in the RFC 7591 shape', async () => {
    const res = await post('/oauth2/register', { ...ordinary, client_name: 'x'.repeat(C.clientNameChars + 1) });
    expect(res.status).toBe(400);
    const j: any = await res.json();
    expect(j.error).toBe('invalid_client_metadata');
    expect(j.error_description).toContain('client_name');
    expect(inserts).toBe(0);
  });

  test('eleven redirect URIs are refused', async () => {
    const res = await post('/oauth2/register', {
      ...ordinary, redirect_uris: Array.from({ length: 11 }, (_, i) => `http://127.0.0.1:${8000 + i}/cb`),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error).toBe('invalid_client_metadata');
    expect(inserts).toBe(0);
  });

  test('a 20 KB software_statement is a 413 in the body-cap shape', async () => {
    const res = await post('/oauth2/register', { ...ordinary, software_statement: 'a'.repeat(20_000) });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: 'payload_too_large', max_bytes: C.bodyBytes });
    expect(inserts).toBe(0);
  });

  test('create-client and update-client are capped too', async () => {
    const big = { client_name: 'x'.repeat(C.clientNameChars + 1), redirect_uris: ['https://a.example.com/cb'] };
    expect((await post('/oauth2/create-client', big)).status).toBe(400);
    const up = await post('/oauth2/update-client', { client_id: 'c', update: { logo_uri: 'https://a.example.com/' + 'x'.repeat(C.uriChars) } });
    expect(up.status).toBe(400);
    expect(((await up.json()) as any).error_description).toContain('logo_uri');
    expect(inserts).toBe(0);
  });

  test('a backchannel_logout_uri is refused before any write: the CP would fetch it on sign-out', async () => {
    const res = await post('/oauth2/register', { ...ordinary, backchannel_logout_uri: 'https://rebind.example.com:5432/' });
    expect(res.status).toBe(400);
    const j: any = await res.json();
    expect(j.error).toBe('invalid_client_metadata');
    expect(j.error_description).toContain('backchannel_logout_uri');
    const up = await post('/oauth2/update-client', { client_id: 'c', update: { backchannel_logout_uri: 'https://a.example.com/bcl' } });
    expect(up.status).toBe(400);
    expect(inserts).toBe(0);
    expect(oauthClientMetadataRefusal({ update: { backchannel_logout_uri: null } })).toBeNull();
    expect(oauthClientMetadataRefusal({ ...ordinary, backchannel_logout_uri: '' })).toBeNull();
  });

  test('an ordinary registration still reaches the insert', async () => {
    await post('/oauth2/register', ordinary);
    expect(inserts).toBe(1);
  });
});
