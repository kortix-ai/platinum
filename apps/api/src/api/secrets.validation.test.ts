// Org Secrets - store-time input validation (design v2 sections 0, 3, 5).
//
// Every rule here is enforced ONCE, when the row is written, and never again.
// That is the whole point: a per-request refusal keyed on the value's content
// ("too long", "not header-safe") is a value oracle that anyone inside the
// sandbox can read off which requests fail. So the boundary has to be airtight
// at store time, which is what this file pins.
//
// Non-ASCII test inputs are written as \uXXXX escapes on purpose - a literal
// control byte in a source file is invisible in review, which is exactly the
// kind of thing this file exists to catch.
//
// Pure functions only - no DB, no routes. The route-level half lives in
// secrets.route.test.ts.

import { test, expect, mock } from 'bun:test';

// secrets.ts imports ../db/client transitively. Nothing here touches it, but a
// stub keeps the file DB-free and fast.
mock.module('../db/client', () => ({ db: {}, sql: {}, url: '' }));
mock.module('../audit', () => ({
  deleteAuditTail: () => ({ token: 'delete-audit-test', query: {} as any, finish: async () => {} }), audit: async () => {} }));

const {
  parseAllow, parseHeaderNames, parseOnEcho, parseSecretValue, parseSecretName, parseEnvName,
  parseAlias, readAlias,
  canManageSecrets, hasSecretsUse, touchesRouting, publicSecret, publicBinding,
  SecretInputError, ERASED_ENVELOPE,
  MAX_ALLOW_ENTRIES, MAX_HEADER_NAMES, MAX_BINDINGS_PER_SANDBOX, HEADER_SAFE_RE, ENV_NAME_RE, ALIAS_RE,
} = await import('./secrets');
const { MAX_SECRET_BYTES, openSecret } = await import('../orgSecrets/crypto');

const refuses = (fn: () => unknown, codeOrText?: string) => {
  let err: any = null;
  try { fn(); } catch (e) { err = e; }
  expect(err, 'expected a refusal, got none').toBeInstanceOf(SecretInputError);
  if (codeOrText) expect(`${err.code} ${err.message}`).toContain(codeOrText);
  return err;
};

// -- allow[]: EXACT hostnames only -------------------------------------------
// v2 section 0: every wildcard form that passed v1 validation
// (*.s3.amazonaws.com, *.r2.dev, *.pages.dev) hands the attacker a destination
// he legitimately owns.

test('allow: a leading *. wildcard is REFUSED (the finding that killed v1)', () => {
  for (const w of ['*.s3.amazonaws.com', '*.r2.dev', '*.pages.dev', '*.example.com', '*']) {
    refuses(() => parseAllow([w]), 'wildcard_allow_forbidden');
  }
});

test('allow: a wildcard hidden among valid hosts still refuses the whole list', () => {
  refuses(() => parseAllow(['api.stripe.com', '*.r2.dev']), 'wildcard_allow_forbidden');
});

test('allow: whitespace/uppercase/trailing-dot variants of a wildcard are refused too', () => {
  refuses(() => parseAllow(['  *.R2.DEV  ']), 'wildcard_allow_forbidden');
  refuses(() => parseAllow(['*.r2.dev.']), 'wildcard_allow_forbidden');
});

test('allow: exact hostnames are normalized, deduped and sorted (the bytes the AAD binds)', () => {
  expect(parseAllow(['API.Stripe.com.', 'api.stripe.com', 'b.example.com']))
    .toEqual(['api.stripe.com', 'b.example.com']);
});

test('allow: empty list is refused - a secret with no destination can never be spent', () => {
  refuses(() => parseAllow([]));
  refuses(() => parseAllow('api.stripe.com'));   // not an array
});

test(`allow: at most ${MAX_ALLOW_ENTRIES} entries`, () => {
  const ok = Array.from({ length: MAX_ALLOW_ENTRIES }, (_, i) => `h${i}.example.com`);
  expect(parseAllow(ok).length).toBe(MAX_ALLOW_ENTRIES);
  refuses(() => parseAllow([...ok, 'one.too.many.com']), `at most ${MAX_ALLOW_ENTRIES}`);
});

test('allow: schemes, ports, paths, IP literals and CIDRs are refused (normalizeDomain rules)', () => {
  // An IP is refused in every form: verify/giga's agents.secret_on_own_host relies on it where the
  // worker calls home to an IP.
  for (const bad of ['https://api.stripe.com', 'api.stripe.com:443', 'api.stripe.com/v1', '1.2.3.4',
    '1.2.3.4/32', '2001:db8::1', '[2001:db8::1]', '2001:db8::1/128']) {
    refuses(() => parseAllow([bad]));
  }
});

// -- headers[] ---------------------------------------------------------------

test('headers: lowercased, deduped, sorted; at least one required', () => {
  expect(parseHeaderNames(['Authorization', 'authorization', 'X-Api-Key']))
    .toEqual(['authorization', 'x-api-key']);
  refuses(() => parseHeaderNames([]));
});

test('headers: framing + proxy-hop names are refused (smuggling via a header the PROXY writes)', () => {
  for (const bad of ['host', 'Content-Length', 'transfer-encoding', 'connection', 'proxy-authorization']) {
    refuses(() => parseHeaderNames([bad]), 'forbidden_header');
  }
});

test('headers: a non-token name is refused', () => {
  for (const bad of ['x api key', 'x:key', 'x\r\ninjected', '']) refuses(() => parseHeaderNames([bad]));
});

test(`headers: at most ${MAX_HEADER_NAMES} names`, () => {
  const many = Array.from({ length: MAX_HEADER_NAMES + 1 }, (_, i) => `x-h${i}`);
  refuses(() => parseHeaderNames(many), `at most ${MAX_HEADER_NAMES}`);
});

// -- value: size + charset, at STORE time ------------------------------------

test('value: an oversized value is REFUSED at store time', () => {
  const ok = 'a'.repeat(MAX_SECRET_BYTES);
  expect(parseSecretValue(ok)).toBe(ok);
  refuses(() => parseSecretValue('a'.repeat(MAX_SECRET_BYTES + 1)), 'value_too_large');
});

test('value: the cap is in BYTES, not characters (multi-byte UTF-8 counts)', () => {
  // U+00E9 is 2 bytes in UTF-8: 2049 of them is 4098 bytes, over the 4096 cap,
  // while String.length is only 2049. A char-based check would let it through.
  refuses(() => parseSecretValue('é'.repeat(2049)), 'value_too_large');
});

test('value: a non-header-safe value is REFUSED (CR/LF is request smuggling)', () => {
  const bad = [
    'tok\r\nX-Injected: 1',   // the smuggling payload itself
    'tok\nnext',
    'tok\r',
    'tok\x00',                // NUL
    'tok\x07',                // BEL - any C0 control, not just CR/LF
    'tok\x7f',                // DEL sits just past the printable range
    'toké',              // non-ASCII: not representable in a header value
  ];
  for (const v of bad) refuses(() => parseSecretValue(v), 'value_not_header_safe');
});

test('value: the charset that IS allowed is visible ASCII plus SP and HTAB', () => {
  for (const ok of ['sk-live_AbC123', 'tok with spaces', 'tok\twith\ttabs', '~!@#$%^&*()_+']) {
    expect(parseSecretValue(ok)).toBe(ok);
    expect(HEADER_SAFE_RE.test(ok)).toBe(true);
  }
});

test('value: empty / non-string is refused', () => {
  refuses(() => parseSecretValue(''));
  refuses(() => parseSecretValue(undefined));
  refuses(() => parseSecretValue(12345));
});

test('value: NO refusal message ever echoes the value, its length, or an offset', () => {
  const secret = 'sk-live_THE_ACTUAL_CREDENTIAL\r\n';
  const err = refuses(() => parseSecretValue(secret));
  expect(err.message).not.toContain('sk-live');
  expect(err.message).not.toContain('THE_ACTUAL_CREDENTIAL');
  const big = refuses(() => parseSecretValue('z'.repeat(MAX_SECRET_BYTES + 7)));
  expect(big.message).not.toContain(String(MAX_SECRET_BYTES + 7));   // no length oracle
});

// -- names -------------------------------------------------------------------

test('secret name: lowercase DNS-ish label, anchored, <= 64', () => {
  expect(parseSecretName('stripe-live')).toBe('stripe-live');
  for (const bad of ['Stripe', '1stripe', '-stripe', 'stripe key', 'a'.repeat(65), '', 'a\n']) {
    refuses(() => parseSecretName(bad));
  }
});

test('alias / env name: anchored identifier, <= 64, a SUPERSET of what shipped', () => {
  // Everything the old uppercase-only rule accepted still passes — a widening
  // cannot break a stored row or an existing caller.
  expect(parseEnvName('STRIPE_KEY')).toBe('STRIPE_KEY');
  expect(parseEnvName('_X')).toBe('_X');
  // And the shapes it has to accept now: `alias` defaults to the SECRET'S NAME,
  // which is lowercase and may carry '-' by construction (SECRET_NAME_RE), so
  // the old rule would have 400'd every attach that did not spell one out.
  expect(parseAlias('stripe')).toBe('stripe');
  expect(parseAlias('stripe-live')).toBe('stripe-live');
  for (const bad of ['1KEY', 'A B', '-lead', 'A'.repeat(65), '', 'A\nB', 'A.B', 'A/B']) {
    refuses(() => parseAlias(bad));
  }
  expect(ENV_NAME_RE).toBe(ALIAS_RE);      // one regex, never two that can drift
});

test('alias and env_name are the same field, and disagreeing is a 400', () => {
  expect(readAlias({ alias: 'stripe' })).toBe('stripe');
  expect(readAlias({ env_name: 'STRIPE' })).toBe('STRIPE');
  expect(readAlias({ envName: 'STRIPE' })).toBe('STRIPE');
  expect(readAlias({})).toBeUndefined();
  // Same value in two spellings is fine; two DIFFERENT values is two intentions
  // in one request, and honouring either silently attaches under a key the
  // caller will then fail to find.
  expect(readAlias({ alias: 'x', env_name: 'x' })).toBe('x');
  let err: any = null;
  try { readAlias({ alias: 'x', env_name: 'y' }); } catch (e) { err = e; }
  expect(err?.code).toBe('alias_conflict');
});

test('on_echo: block | redact only (block is the default the create route applies)', () => {
  expect(parseOnEcho('block')).toBe('block');
  expect(parseOnEcho('redact')).toBe('redact');
  for (const bad of ['allow', '', undefined, null, 1]) refuses(() => parseOnEcho(bad));
});

// -- authorization predicates ------------------------------------------------

test('canManageSecrets: owner/admin yes, member no, host never, userless key no', () => {
  expect(canManageSecrets({ role: 'org', orgRole: 'owner' } as any)).toBe(true);
  expect(canManageSecrets({ role: 'org', orgRole: 'admin' } as any)).toBe(true);
  expect(canManageSecrets({ role: 'org', orgRole: 'member' } as any)).toBe(false);
  // A legacy pt_live_ key minted with no user_id carries no orgRole -> denied.
  expect(canManageSecrets({ role: 'org' } as any)).toBe(false);
  expect(canManageSecrets({ role: 'admin' } as any)).toBe(true);
  // A host credential is a machine identity on hardware that runs untrusted
  // guests. It never manages credentials, whatever else it carries.
  expect(canManageSecrets({ role: 'host', orgRole: 'owner', scopes: ['*'] } as any)).toBe(false);
});

test('canManageSecrets: an explicitly trusted service key needs write and use', () => {
  const previous = process.env.PT_SECRET_MANAGER_API_KEY_IDS;
  process.env.PT_SECRET_MANAGER_API_KEY_IDS = ' key_other, key_kortix ';
  try {
    expect(canManageSecrets({
      role: 'org', apiKeyId: 'key_kortix', scopes: ['secrets:write', 'secrets:use'],
    } as any)).toBe(true);
    expect(canManageSecrets({
      role: 'org', apiKeyId: 'key_kortix', scopes: ['*'],
    } as any)).toBe(true);
    expect(canManageSecrets({
      role: 'org', apiKeyId: 'key_other', scopes: ['secrets:write'],
    } as any)).toBe(false);
    expect(canManageSecrets({
      role: 'org', apiKeyId: 'key_unlisted', scopes: ['*'],
    } as any)).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.PT_SECRET_MANAGER_API_KEY_IDS;
    else process.env.PT_SECRET_MANAGER_API_KEY_IDS = previous;
  }
});

test('hasSecretsUse: `secrets:write` alone does NOT confer `use`', () => {
  expect(hasSecretsUse({ role: 'org', scopes: ['secrets:write'] } as any)).toBe(false);
  expect(hasSecretsUse({ role: 'org', scopes: ['secrets:read', 'secrets:write'] } as any)).toBe(false);
  expect(hasSecretsUse({ role: 'org', scopes: ['secrets:use'] } as any)).toBe(true);
  expect(hasSecretsUse({ role: 'org', scopes: ['secrets:*'] } as any)).toBe(true);
  expect(hasSecretsUse({ role: 'org', scopes: ['*'] } as any)).toBe(true);
  // A sandbox-confined key never gains `use` from being a sandbox key - that is
  // what stops a box arming itself with its own injected credential.
  expect(hasSecretsUse({ role: 'org', scopes: ['sandbox:sbx_1', 'sandboxes:write'] } as any)).toBe(false);
  // Unscoped credentials (cookie session, ADMIN_TOKEN) are full access.
  expect(hasSecretsUse({ role: 'org' } as any)).toBe(true);
  expect(hasSecretsUse({ role: 'host', scopes: ['host:*'] } as any)).toBe(false);
});

test('hasSecretsUse: an OAuth-issued * does NOT confer secrets:use (API-key * still does)', () => {
  // The sibling path the /v1 gate misses: the bind route is graded
  // `sandboxes:write`, so this is the real secrets:use check for it. An OAuth
  // '*' must be refused — `secrets` is never grantable over OAuth, even under
  // '*' — or a consent-phished OAuth client could arm a sandbox with an org
  // credential (irreversible disclosure).
  expect(hasSecretsUse({ role: 'org', oauth: true, scopes: ['*'] } as any)).toBe(false);
  // The dangerous caller is an OAuth token for an org owner/admin (it clears
  // the manager gate); the scope narrowing is what still stops it.
  expect(hasSecretsUse({ role: 'org', orgRole: 'owner', oauth: true, scopes: ['*'] } as any)).toBe(false);
  // A real pt_live_ API key with '*' is a different, deliberately minted
  // credential and is UNCHANGED.
  expect(hasSecretsUse({ role: 'org', scopes: ['*'] } as any)).toBe(true);
});

test('touchesRouting keys on PRESENCE, so the 403 is not a "did it change?" oracle', () => {
  expect(touchesRouting({ allow: ['a.example.com'] })).toBe(true);
  expect(touchesRouting({ headers: ['authorization'] })).toBe(true);
  expect(touchesRouting({ on_echo: 'block' })).toBe(true);
  expect(touchesRouting({ onEcho: 'block' })).toBe(true);
  expect(touchesRouting({ allow: undefined })).toBe(true);   // present, even as undefined
  expect(touchesRouting({ name: 'x', description: 'y' })).toBe(false);
  expect(touchesRouting({})).toBe(false);
});

// -- projections: the value can never ride along -----------------------------

test('publicSecret projects an explicit field list - an extra column cannot leak', () => {
  const row: any = {
    id: 'sec_1', orgId: 'org_a', name: 'stripe', description: null, currentGen: 3,
    allow: ['api.stripe.com'], headers: ['authorization'], onEcho: 'block',
    createdAt: new Date(0), createdBy: 'usr_1', lastUsedAt: null, deletedAt: null,
    // Two columns that must NOT survive the projection, whatever they are called.
    valueEnc: { v: 2, kid: 'K1', n: 'nn', c: 'THE-CIPHERTEXT' },
    plaintext: 'sk-live_LEAK',
  };
  const out = publicSecret(row);
  expect(JSON.stringify(out)).not.toContain('THE-CIPHERTEXT');
  expect(JSON.stringify(out)).not.toContain('sk-live_LEAK');
  expect(Object.keys(out).sort()).toEqual([
    'allow', 'created_at', 'created_by', 'current_gen', 'description',
    'headers', 'id', 'last_used_at', 'mode', 'name', 'on_echo',
  ]);
});

test('publicBinding never returns the placeholder (a bearer capability with no consumer)', () => {
  const out = publicBinding({
    id: 'sb_1', sandboxId: 'sbx_1', orgId: 'org_a', secretId: 'sec_1', envName: 'STRIPE_KEY',
    placeholder: 'pt_secret_0123456789ABCDEFGHJKMNPQRS',
    createdAt: new Date(0), revokedAt: null,
  } as any);
  expect(JSON.stringify(out)).not.toContain('pt_secret_');
  expect(Object.keys(out).sort()).toEqual([
    // `alias` and `env_name` are the same field in two spellings and are always
    // equal — `env_name` stays because every shipped SDK reads it.
    'alias', 'created_at', 'env_name', 'header', 'id', 'revoked_at', 'sandbox_id', 'secret_id',
  ]);
  expect(out.alias).toBe(out.env_name);
  expect(out.header).toBeNull();          // NULL = the derive picks the first free header
});

// -- the delete tombstone ----------------------------------------------------

test('ERASED_ENVELOPE carries no ciphertext and can never be opened', () => {
  expect(ERASED_ENVELOPE.c).toBe('');
  expect(ERASED_ENVELOPE.n).toBe('');
  expect(() => openSecret(ERASED_ENVELOPE, {
    purpose: 'org_secret.value', orgId: 'org_a', secretId: 'sec_1', gen: 1,
    allow: ['api.stripe.com'], headers: ['authorization'], onEcho: 'block',
  })).toThrow();
});

test('the binding cap is 16 - at most 1 substitution per binding per request', () => {
  expect(MAX_BINDINGS_PER_SANDBOX).toBe(16);
});
