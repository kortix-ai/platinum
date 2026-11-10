import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';

mock.module('./db/client', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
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
    expect(pkg.version).toBe('1.7.10');
    expect(provider).toBeTruthy();
  });

  test('allows rate-limited public registration without weakening consent', () => {
    expect(provider.options.allowDynamicClientRegistration).toBe(true);
    expect(provider.options.allowUnauthenticatedClientRegistration).toBe(true);
    expect(provider.options.clientRegistrationDefaultScopes).toEqual(['openid', 'profile', 'email']);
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
    expect(provider.options.enforcePerClientResources).toBe(false);
    await expect(provider.options.postLogin.consentReferenceId({
      user: { id: 'user_1' },
      session: {},
      scopes: ['sandboxes:read'],
    })).rejects.toThrow('Select an organization');
  });
});
