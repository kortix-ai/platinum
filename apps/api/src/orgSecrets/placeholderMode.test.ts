// Placeholder mode, the pure half: the policy derivation, the env helpers, the
// lease payload, the host floors and the AAD. No database.

import { test, expect } from 'bun:test';

process.env.PT_SECRETS_ACTIVE_KID = 'K1';
process.env.PT_SECRETS_KEY_K1 = 'b'.repeat(64);

const { deriveRules, unplacedBindings, withDerivedRules, boundSecretHosts, ALL_TRAFFIC } = await import('../api/network');
const {
  defaultPlaceholderEnvName, placeholderEnvNameRefusal, placeholderValueRefusal, withoutPlaceholderEnv,
  PLACEHOLDER_MODE_DEFAULT_HEADERS,
} = await import('./placeholderEnv');
const {
  planLease, requiredSecretsWireV, hostCarriesSecretsAt, SECRETS_WIRE_VERSION, SECRETS_PLACEHOLDER_WIRE_VERSION,
} = await import('./lease');
const { secretAad } = await import('./crypto');
const { mint } = await import('./placeholder');

const PH_A = mint();
const PH_B = mint();
const PH_H = mint();

const pm = (id: string, allow: string[], headers: string[]) => ({ id, allow, headers, mode: 'placeholder' });
const hm = (id: string, allow: string[], headers: string[]) => ({ id, allow, headers, mode: 'header' });

test('deriveRules: a placeholder-mode binding grants substitution on every host, and carries no placeholder', () => {
  const rules = deriveRules(
    [{ id: 'sb_1', secretId: 's_a', placeholder: PH_A }],
    [pm('s_a', ['api.openai.com', 'eu.openai.com'], ['authorization', 'x-api-key'])],
  );
  expect(rules).toEqual([
    { host: 'api.openai.com', headers: {}, substitute: ['authorization', 'x-api-key'] },
    { host: 'eu.openai.com', headers: {}, substitute: ['authorization', 'x-api-key'] },
  ]);
  expect(JSON.stringify(rules)).not.toContain(PH_A);
});

test('deriveRules: grants are a union, and a header-mode binding never takes a granted header', () => {
  const d = {
    bindings: [
      { id: 'sb_1', secretId: 's_h', placeholder: PH_H },   // created FIRST, header mode
      { id: 'sb_2', secretId: 's_a', placeholder: PH_A },
      { id: 'sb_3', secretId: 's_b', placeholder: PH_B },
    ],
    secrets: [
      hm('s_h', ['api.example.com'], ['authorization', 'x-token']),
      pm('s_a', ['api.example.com'], ['authorization']),
      pm('s_b', ['api.example.com'], ['x-api-key']),
    ],
  };
  const rules = deriveRules(d.bindings, d.secrets);
  // The header-mode binding moves to its next permitted header whatever the
  // creation order; the grants are the union of the placeholder-mode headers.
  expect(rules).toEqual([{ host: 'api.example.com', headers: { 'x-token': PH_H }, substitute: ['authorization', 'x-api-key'] }]);
  expect(unplacedBindings({ rules, ...d })).toEqual([]);
});

test('unplacedBindings: a placeholder-mode binding is unplaced when a header it names is Set by the rule', () => {
  const secrets = [pm('s_a', ['api.example.com'], ['authorization'])];
  const bindings = [{ id: 'sb_1', secretId: 's_a', placeholder: PH_A }];
  expect(unplacedBindings({ rules: [{ host: 'api.example.com', headers: {}, substitute: ['authorization'] }], bindings, secrets })).toEqual([]);
  expect(unplacedBindings({ rules: [{ host: 'api.example.com', headers: { authorization: 'x' }, substitute: ['authorization'] }], bindings, secrets }))
    .toEqual([{ bindingId: 'sb_1', host: 'api.example.com' }]);
  expect(unplacedBindings({ rules: [], bindings, secrets })).toEqual([{ bindingId: 'sb_1', host: 'api.example.com' }]);
});

test('withDerivedRules: a grant wins over a tenant header of the same name, and opens the host under default-deny', () => {
  const tenant = {
    v: 2 as const, allow: [], deny: [ALL_TRAFFIC], domains: [], allowDns: [],
    rules: [{ host: 'api.example.com', headers: { Authorization: 'tenant-static', 'x-trace': '1' } }], proxy: true,
  };
  const d = { bindings: [{ id: 'sb_1', secretId: 's_a', placeholder: PH_A }], secrets: [pm('s_a', ['api.example.com'], ['authorization'])] };
  const derived = deriveRules(d.bindings, d.secrets);
  const merged = withDerivedRules(tenant as any, derived, boundSecretHosts({ rules: derived, ...d }))!;
  expect(merged.rules).toEqual([{ host: 'api.example.com', headers: { 'x-trace': '1' }, substitute: ['authorization'] }]);
  expect(merged.domains).toEqual(['api.example.com']);
  expect(merged.proxy).toBe(true);
  // Default-open: the grant is an overlay; the tenant's posture is unchanged.
  const open = withDerivedRules(null, derived, boundSecretHosts({ rules: derived, ...d }))!;
  expect(open.deny).not.toContain(ALL_TRAFFIC);
  expect(open.domains).toEqual([]);
  expect(open.rules).toEqual([{ host: 'api.example.com', headers: {}, substitute: ['authorization'] }]);
});

test('env helpers: names, defaults, scheme refusal, and the fork copy', () => {
  expect(defaultPlaceholderEnvName('openai-key')).toBe('OPENAI_KEY');
  expect(defaultPlaceholderEnvName('a_b-c')).toBe('A_B_C');
  expect(placeholderEnvNameRefusal('OPENAI_API_KEY')).toBeNull();
  expect(placeholderEnvNameRefusal('_x9')).toBeNull();
  for (const bad of ['openai-key', '9LIVES', '', 'A'.repeat(65), 'PATH', 'HOME', 'PT_TOKEN', 'LD_PRELOAD', 'SSL_CERT_FILE', 'https_proxy']) {
    expect(placeholderEnvNameRefusal(bad), bad).not.toBeNull();
  }
  for (const v of ['Bearer sk', 'bearer sk', 'Basic dXNlcg==', 'token ghp_x', 'Bot abc']) expect(placeholderValueRefusal(v), v).not.toBeNull();
  for (const v of ['sk-proj-x', 'ghp_x', 'Bearer-ish', 'tokenize']) expect(placeholderValueRefusal(v), v).toBeNull();
  expect(PLACEHOLDER_MODE_DEFAULT_HEADERS).toEqual(['authorization', 'x-api-key']);
  expect(withoutPlaceholderEnv({ OPENAI_API_KEY: PH_A, KEEP: 'v', ALMOST: `${PH_A}x` }))
    .toEqual({ KEEP: 'v', ALMOST: `${PH_A}x` });
});

test('host floors: placeholder mode needs v3, header mode v2, nothing needs nothing', () => {
  expect(SECRETS_WIRE_VERSION).toBe(2);
  expect(SECRETS_PLACEHOLDER_WIRE_VERSION).toBe(3);
  expect(requiredSecretsWireV([])).toBe(0);
  expect(requiredSecretsWireV(['header', 'header'])).toBe(2);
  expect(requiredSecretsWireV(['header', 'placeholder'])).toBe(3);
  expect(hostCarriesSecretsAt({ secretPolicyV: 2 }, 3)).toBe(false);
  expect(hostCarriesSecretsAt({ secretPolicyV: 3 }, 3)).toBe(true);
  expect(hostCarriesSecretsAt({ secretPolicyV: 3 }, 2)).toBe(true);
  expect(hostCarriesSecretsAt(null, 0)).toBe(true);
  expect(hostCarriesSecretsAt(null, 2)).toBe(false);
});

test('planLease: the payload names placeholder mode, and a header-mode binding is byte-identical to before', () => {
  const sbx = { id: 'sbx_1', hostId: 'h1', orgId: 'org', state: 'running', deletedAt: null, secretsEpoch: 4 };
  const secret = (id: string, mode?: 'header' | 'placeholder') => ({
    id, orgId: 'org', currentGen: 1, allow: ['api.example.com'], headers: ['authorization'], onEcho: 'block' as const,
    deletedAt: null, ...(mode ? { mode } : {}),
  });
  const binding = (id: string, secretId: string, placeholder: string) =>
    ({ id, sandboxId: 'sbx_1', orgId: 'org', secretId, envName: id.toUpperCase(), placeholder, revokedAt: null });
  const [item] = planLease({
    hostId: 'h1', sandboxIds: ['sbx_1'], have: {}, suspendedOrgs: new Set(),
    sandboxes: new Map([['sbx_1', sbx]]),
    bindings: new Map([['sbx_1', [binding('sb_p', 's_p', PH_A), binding('sb_h', 's_h', PH_H)]]]),
    secrets: new Map([['s_p', secret('s_p', 'placeholder')], ['s_h', secret('s_h')]]),
    open: () => 'v',
  }) as any[];
  const byId = Object.fromEntries(item.payload.bindings.map((b: any) => [b.bindingId, b]));
  expect(byId.sb_p.mode).toBe('placeholder');
  expect('mode' in byId.sb_h).toBe(false);
});

test('AAD: field 11 exists only in placeholder mode', () => {
  const ctx = { purpose: 'org_secret.value' as const, orgId: 'o', secretId: 's', gen: 1, allow: ['a.example.com'], headers: ['authorization'], onEcho: 'block' as const };
  const base = secretAad('K1', ctx);
  expect(secretAad('K1', { ...ctx, mode: 'header' }).equals(base)).toBe(true);
  const pmAad = secretAad('K1', { ...ctx, mode: 'placeholder' });
  expect(pmAad.equals(base)).toBe(false);
  expect(pmAad.subarray(0, base.length).equals(base)).toBe(true);
  expect(pmAad.subarray(base.length + 4).toString('utf8')).toBe('mode=placeholder');
  expect(() => secretAad('K1', { ...ctx, mode: 'body' as any })).toThrow();
});
