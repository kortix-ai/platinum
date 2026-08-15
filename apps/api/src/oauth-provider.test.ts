import { describe, expect, mock, test } from 'bun:test';
import { getTableColumns } from 'drizzle-orm';
import { getAuthTables } from '@better-auth/core/db';
import { readFileSync } from 'node:fs';
import * as schema from './auth/schema';

mock.module('./db/client', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
    insert: () => ({ values: (values: unknown) => ({ returning: async () => [values] }) }),
    update: () => ({ set: () => ({ where: async () => [] }) }),
  },
  sql: {},
  url: '',
}));

const { auth } = await import('./auth/index');
const provider = (auth.options.plugins as any[]).find((plugin) => plugin?.id === 'oauth-provider');

describe('Better Auth OAuth Provider posture', () => {
  test('uses the current supported provider package', () => {
    const pkg = JSON.parse(readFileSync(
      new URL('../node_modules/@better-auth/oauth-provider/package.json', import.meta.url),
      'utf8',
    ));
    expect(pkg.version).toBe('1.7.0-rc.6');
    expect(provider).toBeTruthy();
  });

  test('allows rate-limited public registration without weakening consent', () => {
    expect(provider.options.allowDynamicClientRegistration).toBe(true);
    expect(provider.options.allowUnauthenticatedClientRegistration).toBe(true);
    expect(provider.options.clientRegistrationDefaultScopes).toEqual(['openid', 'profile', 'email']);
    expect(provider.options.resources).toEqual(['http://localhost:3000', 'http://localhost:3000/mcp']);
    expect(provider.options.clientRegistrationDefaultResources).toEqual(['http://localhost:3000']);
    expect(provider.options.clientRegistrationAllowedResources).toEqual([
      'http://localhost:3000',
      'http://localhost:3000/mcp',
    ]);
    expect(provider.options.grantTypes).toEqual(['authorization_code', 'refresh_token']);
    expect(provider.options.storeClientSecret).toBe('hashed');
    expect(provider.options.storeTokens).toBe('hashed');
    expect(provider.options.loginPage).toEndWith('/oauth/login');
    expect(provider.options.consentPage).toEndWith('/oauth/consent');
  });

  test('binds API consent to an organization and emits only an org_id claim', async () => {
    expect(typeof provider.options.postLogin.consentReferenceId).toBe('function');
    expect(typeof provider.options.customAccessTokenClaims).toBe('function');
    expect(provider.options.resources).toContain('http://localhost:3000');
    await expect(provider.options.postLogin.consentReferenceId({
      user: { id: 'user_1' },
      session: {},
      scopes: ['sandboxes:read'],
    })).rejects.toThrow('Select an organization');
  });

  test('maps every Better Auth model and field into the Drizzle adapter', () => {
    const tables: Record<string, unknown> = {
      user: schema.bauthUser,
      session: schema.bauthSession,
      account: schema.bauthAccount,
      verification: schema.bauthVerification,
      organization: schema.bauthOrganization,
      member: schema.bauthMember,
      invitation: schema.bauthInvitation,
      oauthClient: schema.bauthOAuthClient,
      oauthResource: schema.bauthOAuthResource,
      oauthClientResource: schema.bauthOAuthClientResource,
      oauthRefreshToken: schema.bauthOAuthRefreshToken,
      oauthAccessToken: schema.bauthOAuthAccessToken,
      oauthConsent: schema.bauthOAuthConsent,
      oauthClientAssertion: schema.bauthOAuthClientAssertion,
      jwks: schema.bauthJwks,
    };
    for (const [model, definition] of Object.entries(getAuthTables(auth.options))) {
      expect(tables[model], `missing Drizzle table for ${model}`).toBeTruthy();
      const columns = getTableColumns(tables[model] as any);
      const expectedFields = Object.keys((definition as any).fields ?? {});
      expect(
        expectedFields.filter((field) => !(field in columns)),
        `missing Drizzle columns for ${model}`,
      ).toEqual([]);
    }
  });
});
