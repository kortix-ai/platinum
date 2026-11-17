// A member manages only the API keys they minted, and no webhooks; owners,
// admins, platform admins and legacy unattributed org keys are unchanged.
import { test, expect } from 'bun:test';
import { onlyOwnKeys } from './auth';

test('a member is confined to their own keys', () => {
  expect(onlyOwnKeys({ role: 'org', orgRole: 'member', userId: 'u_1' })).toBe(true);
});

test('owners, admins, platform admins and legacy unattributed keys manage every org key', () => {
  expect(onlyOwnKeys({ role: 'org', orgRole: 'owner', userId: 'u_1' })).toBe(false);
  expect(onlyOwnKeys({ role: 'org', orgRole: 'admin', userId: 'u_1' })).toBe(false);
  expect(onlyOwnKeys({ role: 'admin', orgRole: 'member', userId: 'u_1' })).toBe(false);
  expect(onlyOwnKeys({ role: 'org', userId: null })).toBe(false);
});

test('the key list and revoke both apply it, and webhook changes refuse a member', async () => {
  const auth = await Bun.file(new URL('./auth.ts', import.meta.url)).text();
  const list = auth.slice(auth.indexOf(".get('/api-keys'"), auth.indexOf(".get('/scopes'"));
  const revoke = auth.slice(auth.indexOf(".delete('/api-keys/:id'"));
  expect(list).toContain('onlyOwnKeys(auth)');
  expect(revoke.slice(0, 1500)).toContain('onlyOwnKeys(auth)');
  const hooks = await Bun.file(new URL('./webhooks.ts', import.meta.url)).text();
  for (const r of [".post('/'", ".delete('/:id'", ".patch('/:id'"]) {
    const body = hooks.slice(hooks.indexOf(r), hooks.indexOf(r) + 600);
    expect(body).toContain("auth.orgRole === 'member'");
  }
});
