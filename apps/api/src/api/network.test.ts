// Validator + normalizer tests for the per-sandbox network policy.
//
// This file is deliberately adversarial. Everything `normalizeNetwork` lets
// through reaches one of two root-adjacent sinks:
//   - `nft ... ip daddr <cidr> ...` in host-agent argv, as root
//   - an HTTP header the host's egress proxy writes onto the wire
// so the interesting tests are the REJECTIONS, not the happy paths.
//
// Run: cd apps/api && bun test src/api/network.test.ts
import { test, expect, describe } from 'bun:test';
import {
  normalizeNetwork, normalizeDomain, policyFromLegacy, legacyView,
  toPublicView, ALL_TRAFFIC, GUEST_RESOLVERS,
  storedPolicy, egressPayload, inheritedNetworkMetadata, toHostPayload,
  deriveRules, withDerivedRules, freeHeaderFor, unplacedBindings, PolicyCapError,
  MAX_HEADERS_PER_HOST, MAX_RULE_HOSTS, MAX_DOMAINS, policyCapCode,
  REDACTED_SECRET_HEADER, boundSecretHosts, effectivePolicyForApply,
  isSecretBootstrapPolicy, SECRET_BOOTSTRAP_NETWORK_SOURCE, unrestrictedNetworkPolicy,
  secretTrustEnvConflicts,
} from './network';

/** A db handle that answers the two selects the derive issues. `bindings` are
 *  read first; `secrets` only if there was at least one. */
const fakeDb = (bindings: any[] = [], secrets: any[] = []) => {
  let nth = 0;
  const b: any = {
    from() { return b; }, where() { return b; }, limit() { return b; },
    then(res: any, rej: any) { return Promise.resolve(nth++ === 0 ? bindings : secrets).then(res, rej); },
  };
  return { select: () => b };
};

const ok = (input: unknown) => normalizeNetwork(input)!;
const bad = (input: unknown) => expect(() => normalizeNetwork(input)).toThrow();

test('secret trust env conflicts are exact and do not reject unrelated env', () => {
  expect(secretTrustEnvConflicts({
    FOO: 'bar',
    SSL_CERT_FILE: '/caller/ca.pem',
    NODE_EXTRA_CA_CERTS: '',
  })).toEqual(['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE']);
  expect(secretTrustEnvConflicts({ PATH: '/bin', SSL_CERT_DIR: '/custom' })).toEqual([]);
  expect(secretTrustEnvConflicts(null)).toEqual([]);
});

describe('shape', () => {
  test('no network + no allowInternetAccess → null (nothing to apply)', () => {
    expect(normalizeNetwork({})).toBeNull();
    expect(normalizeNetwork(undefined)).toBeNull();
  });

  test('allowInternetAccess:true is the default and applies no rules', () => {
    const p = ok({ allowInternetAccess: true });
    expect(p.allow).toEqual([]);
    expect(p.deny).toEqual([]);
    expect(p.proxy).toBe(false);
  });

  test("allowInternetAccess:false ≡ denyOut ['0.0.0.0/0'] (E2B equivalence)", () => {
    const a = ok({ allowInternetAccess: false });
    const b = ok({ network: { denyOut: [ALL_TRAFFIC] } });
    expect(a.deny).toEqual([ALL_TRAFFIC]);
    expect(a.deny).toEqual(b.deny);
    expect(a.allow).toEqual(b.allow);
  });

  test('snake_case and camelCase are both accepted', () => {
    const a = ok({ network: { allow_out: ['1.1.1.1'], deny_out: [ALL_TRAFFIC] } });
    const b = ok({ network: { allowOut: ['1.1.1.1'], denyOut: [ALL_TRAFFIC] } });
    expect(a).toEqual(b);
  });

  test('bare IPs canonicalize to /32', () => {
    expect(ok({ network: { allowOut: ['8.8.8.8'], denyOut: [ALL_TRAFFIC] } }).allow).toEqual(['8.8.8.8/32']);
  });

  test('duplicates collapse', () => {
    const p = ok({ network: { denyOut: ['8.8.8.8', '8.8.8.8/32', '8.8.8.8'] } });
    expect(p.deny).toEqual(['8.8.8.8/32']);
  });
});

describe('allow beats deny (E2B precedence)', () => {
  test('an address in both lists ends up in both, allow ordered first', () => {
    const p = ok({ network: { denyOut: [ALL_TRAFFIC], allowOut: ['1.1.1.1', '8.8.8.8'] } });
    // The host chain emits allow-accepts before deny-drops, so nft's
    // first-match-wins yields "allow wins" without any extra logic.
    expect(p.allow).toEqual(['1.1.1.1/32', '8.8.8.8/32']);
    expect(p.deny).toEqual([ALL_TRAFFIC]);
  });
});

describe('domains', () => {
  test('hostnames route to domains[], addresses to allow[]', () => {
    const p = ok({ network: { allowOut: ['api.example.com', '*.github.com', '8.8.8.8'], denyOut: [ALL_TRAFFIC] } });
    expect(p.domains).toEqual(['api.example.com', '*.github.com']);
    expect(p.allow).toEqual(['8.8.8.8/32']);
    expect(p.proxy).toBe(true);
  });

  test('domain filtering auto-allows the guest resolvers (port 53 only)', () => {
    const p = ok({ network: { allowOut: ['google.com'], denyOut: [ALL_TRAFFIC] } });
    expect(p.allowDns).toEqual(GUEST_RESOLVERS);
    // NOT in the blanket allow list: a /32 there would also open :443 (DoH) to
    // the same address, which is wider than DNS needs.
    expect(p.allow).toEqual([]);
  });

  test('no domains → no resolver carve-out (pure CIDR policy is untouched)', () => {
    expect(ok({ network: { allowOut: ['1.1.1.1'], denyOut: [ALL_TRAFFIC] } }).allowDns).toEqual([]);
  });

  test('domains without deny-all are REJECTED, not silently ineffective', () => {
    // The trap this closes: caller thinks egress is restricted to google.com
    // while every other destination is still reachable.
    bad({ network: { allowOut: ['google.com'] } });
    bad({ network: { allowOut: ['google.com'], denyOut: ['8.8.8.8'] } });
  });

  test('domains in deny_out are REJECTED (E2B: not supported there)', () => {
    bad({ network: { denyOut: ['evil.com'] } });
    // and the message must point at the workaround
    try { normalizeNetwork({ network: { denyOut: ['evil.com'] } }); } catch (e: any) {
      expect(String(e.message)).toContain('allow_out');
    }
  });

  test('normalizeDomain canonicalizes case and the FQDN root dot', () => {
    expect(normalizeDomain('API.Example.COM.')).toBe('api.example.com');
    expect(normalizeDomain('*.Foo.com')).toBe('*.foo.com');
  });

  test('rejects schemes, ports, paths, spaces, wildcards mid-name', () => {
    for (const d of [
      'https://example.com', 'example.com:443', 'example.com/path', 'exa mple.com',
      'foo.*.com', '*foo.com', '**.foo.com', 'foo..com', '.foo.com', 'foo-.com',
      '-foo.com', 'foo_bar.com', 'exämple.com', '*.', '*', '',
    ]) {
      expect(() => normalizeDomain(d), `expected reject: ${JSON.stringify(d)}`).toThrow();
    }
  });

  test('rejects a label over 63 chars and a name over 253', () => {
    expect(() => normalizeDomain(`${'a'.repeat(64)}.com`)).toThrow();
    expect(() => normalizeDomain(`${'a'.repeat(60)}.`.repeat(5) + 'com')).toThrow();
  });

  test('a numeric-looking entry is validated as a CIDR, never accepted as a domain', () => {
    // '1.1.1' would otherwise sail through as a "domain" that can never match.
    bad({ network: { allowOut: ['1.1.1'], denyOut: [ALL_TRAFFIC] } });
    bad({ network: { allowOut: ['999.1.1.1'], denyOut: [ALL_TRAFFIC] } });
    bad({ network: { allowOut: ['1.2.3.4/33'], denyOut: [ALL_TRAFFIC] } });
  });
});

describe('nft argv injection (the root sink)', () => {
  test('shell/nft metacharacters never survive as a CIDR', () => {
    for (const evil of [
      '1.1.1.1/32 accept ; flush ruleset', '1.1.1.1/32;drop', '1.1.1.1/32\naccept',
      '$(id)', '`id`', '1.1.1.1/32 || true', '{1.1.1.1}',
    ]) {
      bad({ network: { denyOut: [evil] } });
    }
  });

  test('metacharacters never survive as a domain either', () => {
    for (const evil of ['ex;ample.com', 'ex ample.com', 'ex$ample.com', 'ex`ample.com', 'ex\nample.com']) {
      bad({ network: { allowOut: [evil], denyOut: [ALL_TRAFFIC] } });
    }
  });

  test('CIDRs with host bits set are rejected (would half-build the chain)', () => {
    bad({ network: { denyOut: ['10.1.2.3/24'] } });
  });

  test('the sandbox subnet is refused (neighbours are isolated elsewhere)', () => {
    bad({ network: { allowOut: ['10.42.0.0/16'], denyOut: [ALL_TRAFFIC] } });
  });
});

describe('header transforms (the wire sink)', () => {
  const withHeaders = (headers: Record<string, string>) =>
    ({ network: { rules: { 'api.example.com': [{ transform: { headers } }] } } });

  test('happy path', () => {
    const p = ok(withHeaders({ 'X-Header': 'Content' }));
    expect(p.rules).toEqual([{ host: 'api.example.com', headers: { 'X-Header': 'Content' } }]);
    expect(p.proxy).toBe(true);
    // A rule grants no egress by itself (E2B says the same).
    expect(p.allow).toEqual([]);
    expect(p.domains).toEqual([]);
  });

  test('transforms do NOT require deny-all (open sandbox + header injection is valid)', () => {
    expect(() => normalizeNetwork(withHeaders({ 'X-Trace': 'on' }))).not.toThrow();
  });

  test('CR/LF in a value is rejected — that is request smuggling', () => {
    for (const v of [
      'a\r\nX-Injected: 1', 'a\nX-Injected: 1', 'a\rX: 1', 'a\r\n\r\nGET /admin HTTP/1.1',
      'a\x00b', 'ab', 'a b',
    ]) {
      expect(() => normalizeNetwork(withHeaders({ 'X-H': v })), `expected reject: ${JSON.stringify(v)}`).toThrow();
    }
  });

  test('CR/LF in a NAME is rejected too', () => {
    expect(() => normalizeNetwork(withHeaders({ 'X-H\r\nEvil': 'v' }))).toThrow();
    expect(() => normalizeNetwork(withHeaders({ 'X H': 'v' }))).toThrow();
    expect(() => normalizeNetwork(withHeaders({ 'X:H': 'v' }))).toThrow();
    expect(() => normalizeNetwork(withHeaders({ '': 'v' }))).toThrow();
  });

  test('framing + proxy-auth headers are refused in any case form', () => {
    for (const n of [
      'Host', 'host', 'HOST', 'Content-Length', 'transfer-encoding', 'Connection',
      'Upgrade', 'Keep-Alive', 'TE', 'Trailer', 'Expect', 'Proxy-Authorization',
      'proxy-authenticate', 'Proxy-Connection',
    ]) {
      expect(() => normalizeNetwork(withHeaders({ [n]: 'x' })), `expected reject: ${n}`).toThrow();
    }
  });

  test('caps: header count, name length, value length, rule-host count', () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < 17; i++) many[`X-H${i}`] = 'v';
    expect(() => normalizeNetwork(withHeaders(many))).toThrow();
    expect(() => normalizeNetwork(withHeaders({ ['X' + 'a'.repeat(64)]: 'v' }))).toThrow();
    expect(() => normalizeNetwork(withHeaders({ 'X-H': 'v'.repeat(1025) }))).toThrow();

    const hosts: Record<string, any> = {};
    for (let i = 0; i < 33; i++) hosts[`h${i}.example.com`] = [{ transform: { headers: { 'X-H': 'v' } } }];
    expect(() => normalizeNetwork({ network: { rules: hosts } })).toThrow();
  });

  test('a rule host is validated exactly like a domain', () => {
    expect(() => normalizeNetwork({ network: { rules: { 'ex ample.com': [{ transform: { headers: { 'X-H': 'v' } } }] } } })).toThrow();
    expect(() => normalizeNetwork({ network: { rules: { 'https://x.com': [{ transform: { headers: { 'X-H': 'v' } } }] } } })).toThrow();
  });

  test('multiple entries for one host merge, later wins', () => {
    const p = ok({ network: { rules: { 'a.com': [
      { transform: { headers: { 'X-A': '1', 'X-B': '1' } } },
      { transform: { headers: { 'X-B': '2' } } },
    ] } } });
    expect(p.rules[0].headers).toEqual({ 'X-A': '1', 'X-B': '2' });
  });

  test('an empty rule is dropped and does not arm the proxy', () => {
    const p = ok({ network: { rules: { 'a.com': [{ transform: { headers: {} } }] } } });
    expect(p.rules).toEqual([]);
    expect(p.proxy).toBe(false);
  });

  test('the whole network object has a byte ceiling', () => {
    bad({ network: { rules: { 'a.com': [{ transform: { headers: { 'X-H': 'v'.repeat(1000) } } }] },
                     allowOut: Array.from({ length: 60 }, (_, i) => `10.${i}.0.0/16`) } });
  });
});

describe('proxy arming', () => {
  test('CIDR-only policies never arm the proxy (no MITM, no added latency)', () => {
    expect(ok({ network: { denyOut: [ALL_TRAFFIC], allowOut: ['1.1.1.1'] } }).proxy).toBe(false);
    expect(ok({ allowInternetAccess: false }).proxy).toBe(false);
  });
  test('domains or rules arm it', () => {
    expect(ok({ network: { allowOut: ['a.com'], denyOut: [ALL_TRAFFIC] } }).proxy).toBe(true);
    expect(ok({ network: { rules: { 'a.com': [{ transform: { headers: { 'X': 'y' } } }] } } }).proxy).toBe(true);
  });
});

describe('legacy {mode, cidrs} ↔ canonical', () => {
  test('round-trips every form that has a distinct meaning', () => {
    for (const [mode, cidrs] of [
      ['allow', []], ['allow', ['1.1.1.1/32']],
      ['deny', []], ['deny', ['1.1.1.1/32']],
    ] as const) {
      expect(legacyView(policyFromLegacy(mode, [...cidrs]))).toEqual({ mode, cidrs: [...cidrs] });
    }
  });

  test('the two kill-all spellings collapse to ONE canonical policy', () => {
    // {allow,['0.0.0.0/0']} and {deny,[]} are the same enforcement, so the
    // round-trip is allowed to normalize one into the other — but they must not
    // normalize into something WEAKER.
    expect(policyFromLegacy('allow', [ALL_TRAFFIC])).toEqual(policyFromLegacy('deny', []));
    expect(legacyView(policyFromLegacy('allow', [ALL_TRAFFIC]))).toEqual({ mode: 'deny', cidrs: [] });
  });

  test('the documented kill-all forms both land on default-deny', () => {
    expect(policyFromLegacy('deny', []).deny).toEqual([ALL_TRAFFIC]);
    expect(policyFromLegacy('allow', [ALL_TRAFFIC]).deny).toEqual([ALL_TRAFFIC]);
  });

  test('legacyView of a domain policy fails CLOSED on an un-rolled host', () => {
    // Old host-agents understand only {mode,cidrs}. A domain allow-list must
    // degrade to "deny everything except the explicit CIDRs" — never to open.
    const p = ok({ network: { allowOut: ['google.com'], denyOut: [ALL_TRAFFIC] } });
    expect(legacyView(p)).toEqual({ mode: 'deny', cidrs: [] });
  });
});

describe('read-back view', () => {
  test('speaks E2B vocabulary, not nft', () => {
    const p = ok({ network: {
      allowOut: ['api.example.com', '1.1.1.1'], denyOut: [ALL_TRAFFIC],
      rules: { 'api.example.com': [{ transform: { headers: { 'X-H': 'v' } } }] },
    } });
    const view = toPublicView(p, '2026-07-25T00:00:00Z');
    expect(view.allow_internet_access).toBe(false);
    expect(view.allow_out).toEqual(['1.1.1.1/32', 'api.example.com']);
    expect(view.deny_out).toEqual([ALL_TRAFFIC]);
    expect(view.rules).toEqual({ 'api.example.com': [{ transform: { headers: { 'X-H': 'v' } } }] });
  });

  // ── the placeholder never leaves through the read path ────────────────────
  // A placeholder is a BEARER CAPABILITY for its sandbox. Every other surface
  // already withholds it (publicBinding omits it, orgSecrets/lease.ts refuses to
  // put one in an audit row); the read-back rendered r.headers verbatim, so a
  // `sandboxes:read` key — including the sandbox-scoped key inside the guest —
  // could read which credential lands in which header on which host.
  const PH = 'pt_secret_ABCDEFGHJKMNPQRSTVWXYZ0123';

  test('a CP-derived header value is REDACTED, host and header name kept', () => {
    const p = withDerivedRules(
      ok({ network: { allowOut: ['api.stripe.com'], denyOut: [ALL_TRAFFIC] } }),
      [{ host: 'api.stripe.com', headers: { authorization: PH } }],
    )!;
    const view = toPublicView(p);
    expect(JSON.stringify(view)).not.toContain('pt_secret_');
    expect(view.rules).toEqual({
      // The rule genuinely IS in force, so hiding it entirely would report a
      // policy the sandbox is not running. Only the token is withheld.
      'api.stripe.com': [{ transform: { headers: { authorization: REDACTED_SECRET_HEADER } } }],
    });
    expect(view.proxy).toBe(true);
  });

  test('a tenant header on the same host is untouched, and only the placeholder goes', () => {
    const p = withDerivedRules(
      ok({ network: {
        allowOut: ['api.stripe.com'], denyOut: [ALL_TRAFFIC],
        rules: { 'api.stripe.com': [{ transform: { headers: { 'X-Trace': 'on' } } }] },
      } }),
      [{ host: 'api.stripe.com', headers: { authorization: PH } }],
    )!;
    const headers = (toPublicView(p).rules as any)['api.stripe.com'][0].transform.headers;
    expect(headers).toEqual({ 'X-Trace': 'on', authorization: REDACTED_SECRET_HEADER });
  });

  test('a value that merely LOOKS like a token is left alone (the match is exact)', () => {
    const p = ok({ network: { rules: { 'a.com': [{ transform: { headers: {
      'X-A': 'pt_secret_TOO_SHORT', 'X-B': `${PH}x`, 'X-C': `bearer ${PH}`,
    } } }] } } });
    const headers = (toPublicView(p).rules as any)['a.com'][0].transform.headers;
    expect(headers).toEqual({ 'X-A': 'pt_secret_TOO_SHORT', 'X-B': `${PH}x`, 'X-C': `bearer ${PH}` });
  });

  test('a policy with no placeholder anywhere renders its headers by identity', () => {
    // The common case allocates nothing: redaction must not become a per-read
    // copy of every rule on every sandbox.
    const p = ok({ network: { rules: { 'a.com': [{ transform: { headers: { 'X-H': 'v' } } }] } } });
    expect((toPublicView(p).rules as any)['a.com'][0].transform.headers).toBe(p.rules[0].headers);
  });

  // ── owned / managed: the dashboard round trip ─────────────────────────────
  //
  // The top level reports what is IN FORCE, which now includes CP-derived
  // domains AND CP-derived headers. A client that hydrated a form from those and
  // POSTed them back froze the derived half into the tenant's own policy: the
  // `<org-secret>` marker becomes a literal header value forever, and the
  // secret's hostname stays reachable after the unbind. `owned` is the exact
  // subset POST replaces, so hydrate-from-owned is a no-op by construction.
  describe('owned / managed', () => {
    const TENANT = ok({ network: {
      allowOut: ['api.openai.com'], denyOut: [ALL_TRAFFIC],
      rules: { 'api.openai.com': [{ transform: { headers: { 'X-Trace': 'on' } } }] },
    } });
    const EFF = withDerivedRules(TENANT, [{ host: 'api.stripe.com', headers: { authorization: PH } }], ['api.stripe.com'])!;

    test('`owned` is exactly the tenant policy, with no derived domain and no derived header', () => {
      const v = toPublicView(EFF, undefined, TENANT);
      expect(v.owned).toEqual({
        allow_internet_access: false,
        allow_out: ['api.openai.com'],
        deny_out: [ALL_TRAFFIC],
        rules: { 'api.openai.com': [{ transform: { headers: { 'X-Trace': 'on' } } }] },
      });
      // The marker must NOT be in the writable half: the input schema refuses
      // it, so a client that re-posted `owned` would get a 400 it cannot fix.
      expect(JSON.stringify(v.owned)).not.toContain(REDACTED_SECRET_HEADER);
      expect(JSON.stringify(v.owned)).not.toContain('pt_secret_');
      expect(JSON.stringify(v.owned)).not.toContain('api.stripe.com');
    });

    test('re-posting `owned` reproduces the tenant policy byte-for-byte', () => {
      const v = toPublicView(EFF, undefined, TENANT);
      expect(normalizeNetwork({ network: {
        allow_out: v.owned.allow_out, deny_out: v.owned.deny_out, rules: v.owned.rules as any,
      } })).toEqual(TENANT);
    });

    test('`managed` names the derived delta and counts the credentials, never the rules', () => {
      const v = toPublicView(EFF, undefined, TENANT);
      expect(v.managed.allow_out).toEqual(['api.stripe.com']);
      expect(v.managed.rules).toEqual({
        'api.stripe.com': [{ transform: { headers: { authorization: REDACTED_SECRET_HEADER } } }],
      });
      expect(v.managed.bindings).toBe(1);
      expect(JSON.stringify(v.managed)).not.toContain('pt_secret_');
    });

    test('one binding on two hosts is ONE credential, not two', () => {
      const two = withDerivedRules(TENANT, [
        { host: 'api.stripe.com', headers: { authorization: PH } },
        { host: 'files.stripe.com', headers: { authorization: PH } },
      ], ['api.stripe.com', 'files.stripe.com'])!;
      const v = toPublicView(two, undefined, TENANT);
      expect(v.managed.bindings).toBe(1);
      expect(Object.keys(v.managed.rules)).toEqual(['api.stripe.com', 'files.stripe.com']);
    });

    test('a derived header that OVERRODE a tenant header leaves the tenant value in `owned`', () => {
      const clashing = ok({ network: {
        allowOut: ['api.stripe.com'], denyOut: [ALL_TRAFFIC],
        rules: { 'api.stripe.com': [{ transform: { headers: { authorization: 'tenant-value' } } }] },
      } });
      const eff = withDerivedRules(clashing, [{ host: 'api.stripe.com', headers: { authorization: PH } }], ['api.stripe.com'])!;
      const v = toPublicView(eff, undefined, clashing);
      expect((v.owned.rules as any)['api.stripe.com'][0].transform.headers).toEqual({ authorization: 'tenant-value' });
      expect((v.managed.rules as any)['api.stripe.com'][0].transform.headers)
        .toEqual({ authorization: REDACTED_SECRET_HEADER });
    });

    test('no `owned` argument ⇒ the policy IS the tenant\'s, and `managed` is empty', () => {
      const v = toPublicView(TENANT);
      expect(v.owned.allow_out).toEqual(['api.openai.com']);
      expect(v.managed).toEqual({
        allow_out: [], destinations: [], rules: {}, reason: v.managed.reason, bindings: 0,
      });
    });

    test('an absent/default-open owned base still exposes its managed transform destinations', () => {
      const eff = withDerivedRules(null, [
        { host: 'api.stripe.com', headers: { authorization: PH } },
      ])!;
      const v = toPublicView(eff, undefined, null);
      expect(v.allow_internet_access).toBe(true);
      expect(v.owned).toMatchObject({ allow_internet_access: true, allow_out: [], deny_out: [] });
      expect(v.managed.allow_out).toEqual([]);
      expect(v.managed.destinations).toEqual(['api.stripe.com']);
      expect(v.managed.bindings).toBe(1);
    });

    test('an old row still carrying a literal <org-secret> is stripped from `owned`, not echoed', () => {
      // Written before the input schema refused the marker. Echoing it back into
      // the writable half is how the corruption became permanent.
      const dirty: any = { ...TENANT, rules: [{ host: 'a.com', headers: { authorization: REDACTED_SECRET_HEADER } }] };
      expect(toPublicView(dirty, undefined, dirty).owned.rules).toEqual({});
    });
  });
});

// ── a policy REPLACE must not disarm an attached credential ─────────────────
//
// policyGapsForBinding is the host's own arming condition
// (secretsPolicySupportsArming). It had exactly one caller — bind — so a policy
// edit could silently take the default-deny or the hostname away from a live
// binding: the host then refuses the sandbox's whole lease while the derived
// rule still writes the placeholder, and every request to that host 503s
// forever.

describe('effectivePolicyForApply', () => {
  const CARRYING = ok({ network: { allowOut: ['api.stripe.com'], denyOut: [ALL_TRAFFIC] } });
  const BINDING = [{ id: 'sb_1', sandboxId: 'sbx_1', secretId: 'sec_1', placeholder: 'pt_secret_A' }];
  const SECRET = [{ id: 'sec_1', allow: ['api.stripe.com'], headers: ['authorization'] }];

  test('no bindings: the policy passes through and costs ONE read', async () => {
    let asked = 0;
    const counting = { select: () => { asked++; return fakeDb().select(); } };
    const r = await effectivePolicyForApply(counting, 'sbx_1', CARRYING);
    expect(r.ok).toBe(true);
    expect((r as any).wire).toBe(CARRYING);       // by identity: nothing to merge
    // The bindings read short-circuits the secrets read, exactly as
    // effectivePolicy does — the gate must not cost the 99% case a query.
    expect(asked).toBe(1);
  });

  test('a carrying policy merges the derived rule in', async () => {
    const r = await effectivePolicyForApply(fakeDb(BINDING, SECRET), 'sbx_1', CARRYING);
    expect(r.ok).toBe(true);
    expect((r as any).wire.rules).toEqual([{ host: 'api.stripe.com', headers: { authorization: 'pt_secret_A' } }]);
  });

  test('dropping the default-deny keeps the binding as a rule-only overlay', async () => {
    // Exactly what POST /:id/network {"allow_internet_access": true} produces.
    const open = ok({ allowInternetAccess: true });
    const r = await effectivePolicyForApply(fakeDb(BINDING, SECRET), 'sbx_1', open);
    expect(r.ok).toBe(true);
    const wire = (r as any).wire;
    expect(wire.deny).toEqual([]);
    expect(wire.domains).toEqual([]);
    expect(wire.rules).toEqual([{ host: 'api.stripe.com', headers: { authorization: 'pt_secret_A' } }]);
  });

  test('keeping the deny but dropping the hostname is now ACCEPTED and merged', async () => {
    // This was a refusal ("add api.stripe.com to allow_out"). Asking the caller
    // to type a hostname the control plane already knows was the single worst
    // thing about using this feature, so the merge supplies it instead.
    const elsewhere = ok({ network: { allowOut: ['api.openai.com'], denyOut: [ALL_TRAFFIC] } });
    const r = await effectivePolicyForApply(fakeDb(BINDING, SECRET), 'sbx_1', elsewhere);
    expect(r.ok).toBe(true);
    expect((r as any).wire.domains).toEqual(['api.openai.com', 'api.stripe.com']);
  });

  test('a binding whose secret is deleted imposes nothing (the lease drops it too)', async () => {
    const r = await effectivePolicyForApply(fakeDb(BINDING, []), 'sbx_1', ok({ allowInternetAccess: true }));
    expect(r.ok).toBe(true);
  });

  test('boundSecretHosts unions and lowercases, and ignores unbound secrets', () => {
    expect(boundSecretHosts({
      rules: [],
      bindings: [{ id: 'sb_1', secretId: 'sec_1', placeholder: 'pt_secret_A' }],
      secrets: [
        { id: 'sec_1', allow: ['API.Stripe.com', 'files.stripe.com'], headers: ['authorization'] },
        { id: 'sec_other', allow: ['nope.example.com'], headers: ['authorization'] },
      ],
    })).toEqual(['api.stripe.com', 'files.stripe.com']);
  });

  test('a policy naming a different host now MERGES the bound host in instead of being refused', async () => {
    const elsewhere = ok({ network: { allowOut: ['api.openai.com'], denyOut: [ALL_TRAFFIC] } });
    const r = await effectivePolicyForApply(fakeDb(BINDING, SECRET), 'sbx_1', elsewhere);
    expect(r.ok).toBe(true);
    const wire = (r as any).wire;
    expect(wire.domains).toEqual(['api.openai.com', 'api.stripe.com']);
    expect(wire.rules).toEqual([{ host: 'api.stripe.com', headers: { authorization: 'pt_secret_A' } }]);
    // The tenant's stored policy is NOT mutated — only the wire copy carries it.
    expect(elsewhere.domains).toEqual(['api.openai.com']);
  });

  test('dropping the default-deny preserves open egress and keeps the transform', async () => {
    const open = ok({ allowInternetAccess: true });
    const r = await effectivePolicyForApply(fakeDb(BINDING, SECRET), 'sbx_1', open);
    expect(r.ok).toBe(true);
    expect((r as any).wire).toMatchObject({ deny: [], domains: [], proxy: true });
  });
});

// ── the derived-domain half, and the resolver that must ride with it ────────

describe('derived domains', () => {
  const LOCKED_NO_DOMAINS = normalizeNetwork({ allowInternetAccess: false })!;
  const RULE = { host: 'api.stripe.com', headers: { authorization: 'pt_secret_A' } };

  test('a bound host is merged into `domains` even when the tenant never named it', () => {
    const p = withDerivedRules(LOCKED_NO_DOMAINS, [RULE], ['api.stripe.com'])!;
    expect(p.domains).toEqual(['api.stripe.com']);
    expect(p.deny).toEqual([ALL_TRAFFIC]);         // the tenant's verdict, untouched
  });

  test('THE silent failure: domains without resolvers deny :53, so allowDns is forced on', () => {
    // A policy with domains and an empty allowDns is a default-deny chain with
    // port 53 closed. The guest cannot resolve api.stripe.com, the request never
    // leaves, the proxy never sees it, and the symptom is indistinguishable from
    // "the secret does not work".
    expect(LOCKED_NO_DOMAINS.allowDns).toEqual([]);            // the input state
    const p = withDerivedRules(LOCKED_NO_DOMAINS, [RULE], ['api.stripe.com'])!;
    expect(p.allowDns.length).toBeGreaterThan(0);
    expect(p.allowDns).toEqual(GUEST_RESOLVERS);
  });

  test('a tenant that set its OWN resolvers keeps them (split-horizon DNS survives)', () => {
    const own = { ...LOCKED_NO_DOMAINS, allowDns: ['10.0.0.53/32'] };
    expect(withDerivedRules(own, [RULE], ['api.stripe.com'])!.allowDns).toEqual(['10.0.0.53/32']);
  });

  test('a host the tenant already allows is not duplicated', () => {
    const both = ok({ network: { allowOut: ['api.stripe.com'], denyOut: [ALL_TRAFFIC] } });
    expect(withDerivedRules(both, [RULE], ['API.Stripe.com'])!.domains).toEqual(['api.stripe.com']);
  });

  test('a bound host with no free header still gets its DOMAIN (unarmable beats unreachable)', () => {
    // deriveRules drops a host whose headers are all claimed, so there is no
    // rule — but the reachability half is still granted, because "unarmable" is
    // a far cheaper thing to debug than "unarmable AND unreachable".
    const p = withDerivedRules(LOCKED_NO_DOMAINS, [], ['api.stripe.com'])!;
    expect(p.domains).toEqual(['api.stripe.com']);
    expect(p.rules).toEqual([]);
  });

  test('over the domain ceiling it THROWS rather than shipping a policy the host rejects wholesale', () => {
    const many = Array.from({ length: MAX_DOMAINS }, (_, i) => `d${i}.example.com`);
    const full = ok({ network: { allowOut: many, denyOut: [ALL_TRAFFIC] } });
    let err: any = null;
    try { withDerivedRules(full, [RULE], ['api.stripe.com']); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PolicyCapError);
    expect(err.cap).toBe('domains');
    expect(err.limit).toBe(MAX_DOMAINS);
    // Exactly at the ceiling is fine.
    const nearly = ok({ network: { allowOut: many.slice(0, MAX_DOMAINS - 1), denyOut: [ALL_TRAFFIC] } });
    expect(withDerivedRules(nearly, [RULE], ['api.stripe.com'])!.domains.length).toBe(MAX_DOMAINS);
  });

  test('default-ALLOW uses a rule-only overlay and does not invent a domain allow-list', () => {
    const open = ok({ allowInternetAccess: true });
    const p = withDerivedRules(open, [RULE], ['api.stripe.com'])!;
    expect(p.domains).toEqual([]);
    expect(p.allowDns).toEqual([]);
    expect(p.rules).toEqual([RULE]);
    expect(p.proxy).toBe(true);
  });

  test('a rule-only overlay preserves explicit deny CIDRs byte-for-byte', () => {
    const openWithDeny = ok({ network: { denyOut: ['203.0.113.0/24'] } });
    const p = withDerivedRules(openWithDeny, [RULE], ['api.stripe.com'])!;
    expect(p.deny).toEqual(['203.0.113.0/24']);
    expect(p.domains).toEqual([]);
    expect(p.rules).toEqual([RULE]);
    expect(openWithDeny.deny).toEqual(['203.0.113.0/24']);
  });

  test('no bindings and no hosts ⇒ identity, so the replay stays byte-identical', () => {
    expect(withDerivedRules(LOCKED_NO_DOMAINS, [], [])).toBe(LOCKED_NO_DOMAINS);
  });
});

// ── fresh-TAP replay ────────────────────────────────────────────────────────
//
// The wire-level half of this (which OPS carry the policy, and the guarantee
// that a new one cannot forget) lives in ../hostCommandPolicy.freshtap.test.ts.
// Here: the pure functions it is built out of.

const LOCKED = { network: ok({ allowInternetAccess: false }) };

describe('storedPolicy', () => {
  test('reads the canonical v2 shape off metadata', () => {
    expect(storedPolicy({ metadata: LOCKED })!.deny).toEqual([ALL_TRAFFIC]);
  });

  test('reads the legacy {mode,cidrs} shape rows written before v2 still carry', () => {
    const p = storedPolicy({ metadata: { egress: { mode: 'deny', cidrs: ['1.1.1.1/32'] } } })!;
    expect(p).toEqual(policyFromLegacy('deny', ['1.1.1.1/32']));
    expect(p.deny).toEqual([ALL_TRAFFIC]); // mode:"deny" ≡ default-deny
  });

  test('no policy → null (open egress is a real answer, not a missing one)', () => {
    expect(storedPolicy({ metadata: {} })).toBeNull();
    expect(storedPolicy({ metadata: { clonedFrom: 'sbx_x' } })).toBeNull();
    expect(storedPolicy(null)).toBeNull();
    expect(storedPolicy(undefined)).toBeNull();
  });

  test('a metadata.network from a FUTURE wire version is not misread as v2', () => {
    expect(storedPolicy({ metadata: { network: { v: 3, deny: [] } } })).toBeNull();
  });
});

describe('egressPayload', () => {
  test('carries the stored policy keyed on the sandbox it is for', async () => {
    const eg = await egressPayload('sbx_1', { metadata: LOCKED }, fakeDb()) as any;
    expect(eg.egress).toEqual(toHostPayload('sbx_1', LOCKED.network));
    expect(eg.egress.sandboxId).toBe('sbx_1');
    expect(eg.egress.deny).toEqual([ALL_TRAFFIC]);
    expect(eg.egress.mode).toBe('deny'); // legacy view rides along for old hosts
  });

  test('adds NOTHING when the sandbox has no policy (never an empty policy)', async () => {
    // An `egress` key carrying an empty policy would FLUSH the chain on the
    // host — "no policy" and "a policy that allows everything" must not be the
    // same bytes.
    expect(await egressPayload('sbx_1', { metadata: {} }, fakeDb())).toEqual({});
    expect(await egressPayload('sbx_1', null, fakeDb())).toEqual({});
  });

  test('a stale secret-bootstrap marker with no binding can never replay deny-all on a fresh TAP', async () => {
    const bootstrap = {
      metadata: {
        network: { ...LOCKED.network, source: SECRET_BOOTSTRAP_NETWORK_SOURCE },
      },
    };
    expect(await egressPayload('sbx_1', bootstrap, fakeDb())).toEqual({});
    // The same default-deny without the ownership marker is tenant-authored and
    // remains authoritative.
    expect((await egressPayload('sbx_1', { metadata: LOCKED }, fakeDb()) as any).egress.deny)
      .toEqual([ALL_TRAFFIC]);
  });

  test('checks bindings even without a stored policy so fresh-TAP replay cannot lose an open-base transform', async () => {
    let asked = 0;
    const counting = { select: () => { asked++; return fakeDb().select(); } };
    await egressPayload('sbx_1', { metadata: {} }, counting);
    expect(asked).toBe(1);
  });

  test('replays a rule-only transform on a fresh TAP with no stored tenant policy', async () => {
    const db = fakeDb(
      [{ id: 'sb_1', secretId: 'sec_1', placeholder: 'pt_secret_A' }],
      [{ id: 'sec_1', allow: ['api.stripe.com'], headers: ['authorization'] }],
    );
    const eg = await egressPayload('sbx_1', { metadata: {} }, db) as any;
    expect(eg.egress).toMatchObject({ deny: [], domains: [], allowDns: [], proxy: true });
    expect(eg.egress.rules).toEqual([{ host: 'api.stripe.com', headers: { authorization: 'pt_secret_A' } }]);
  });

  test('merges the binding-derived transform rules in', async () => {
    const db = fakeDb(
      [{ id: 'sb_1', secretId: 'sec_1', placeholder: 'pt_secret_A' }],
      [{ id: 'sec_1', allow: ['api.stripe.com'], headers: ['authorization'] }],
    );
    const eg = await egressPayload('sbx_1', { metadata: LOCKED }, db) as any;
    expect(eg.egress.rules).toEqual([{ host: 'api.stripe.com', headers: { authorization: 'pt_secret_A' } }]);
    expect(eg.egress.proxy).toBe(true);
  });
});

// ── org-secret transform rules: derived, never stored ────────────────────────

describe('deriveRules', () => {
  const S = (id: string, allow: string[], headers: string[]) => ({ id, allow, headers });

  test('one rule per host, one entry per (host, header)', () => {
    expect(deriveRules(
      [{ id: 'sb_1', secretId: 'sec_1', placeholder: 'pt_secret_A' }],
      [S('sec_1', ['API.Stripe.com', 'files.stripe.com'], ['authorization'])],
    )).toEqual([
      { host: 'api.stripe.com', headers: { authorization: 'pt_secret_A' } },
      { host: 'files.stripe.com', headers: { authorization: 'pt_secret_A' } },
    ]);
  });

  test('two secrets on one host with different headers merge into ONE rule', () => {
    // Never two array entries for the same host: the host-agent's RuleFor returns
    // the FIRST exact match, so a duplicate is a rule that is silently never
    // applied — and its binding then has no header carrying its placeholder.
    const rules = deriveRules(
      [{ id: 'sb_1', secretId: 'sec_1', placeholder: 'pt_secret_A' },
       { id: 'sb_2', secretId: 'sec_2', placeholder: 'pt_secret_B' }],
      [S('sec_1', ['api.stripe.com'], ['authorization']), S('sec_2', ['api.stripe.com'], ['x-api-key'])],
    );
    expect(rules.length).toBe(1);
    expect(rules[0].headers).toEqual({ authorization: 'pt_secret_A', 'x-api-key': 'pt_secret_B' });
  });

  test('ONE header per binding per host, even when the secret names several', () => {
    // `headers` is a permission list, not an instruction to fill all of them. The
    // host resolves a binding at most ONCE per request and refuses a request that
    // still carries an unresolved placeholder, so writing the same placeholder
    // into two headers 503s every HTTPS call to that hostname.
    const rules = deriveRules(
      [{ id: 'sb_1', secretId: 'sec_1', placeholder: 'pt_secret_A' }],
      [S('sec_1', ['api.stripe.com'], ['authorization', 'x-api-key'])],
    );
    expect(rules).toEqual([{ host: 'api.stripe.com', headers: { authorization: 'pt_secret_A' } }]);
  });

  test('a second binding takes the next free header the secret names', () => {
    const rules = deriveRules(
      [{ id: 'sb_1', secretId: 'sec_1', placeholder: 'pt_secret_A' },
       { id: 'sb_2', secretId: 'sec_2', placeholder: 'pt_secret_B' }],
      [S('sec_1', ['api.stripe.com'], ['authorization', 'x-api-key']),
       S('sec_2', ['api.stripe.com'], ['authorization', 'x-api-key'])],
    );
    expect(rules[0].headers).toEqual({ authorization: 'pt_secret_A', 'x-api-key': 'pt_secret_B' });
  });

  test('a binding with no free header left gets no rule, and an empty host is not emitted', () => {
    // Bind and the routing edit both refuse this state; the derive must still be
    // total, and a rule with no headers is dropped by the host-agent anyway.
    expect(deriveRules(
      [{ id: 'sb_1', secretId: 'sec_1', placeholder: 'pt_secret_A' },
       { id: 'sb_2', secretId: 'sec_2', placeholder: 'pt_secret_B' }],
      [S('sec_1', ['api.stripe.com'], ['authorization']), S('sec_2', ['api.stripe.com'], ['authorization'])],
    )).toEqual([{ host: 'api.stripe.com', headers: { authorization: 'pt_secret_A' } }]);
    expect(deriveRules(
      [{ id: 'sb_1', secretId: 'sec_1', placeholder: 'pt_secret_A' },
       { id: 'sb_2', secretId: 'sec_2', placeholder: 'pt_secret_B' }],
      [S('sec_1', ['a.example.com'], ['authorization']), S('sec_2', ['a.example.com', 'b.example.com'], ['authorization'])],
    ).map((r) => r.host)).toEqual(['a.example.com', 'b.example.com']);
  });

  test('freeHeaderFor answers the first unclaimed name, case-insensitively on the host', () => {
    const derived = [{ host: 'api.stripe.com', headers: { authorization: 'pt_secret_A' } }];
    expect(freeHeaderFor(derived, 'API.Stripe.com', ['authorization', 'x-api-key'])).toBe('x-api-key');
    expect(freeHeaderFor(derived, 'api.stripe.com', ['authorization'])).toBeNull();
    expect(freeHeaderFor(derived, 'files.stripe.com', ['authorization'])).toBe('authorization');
  });

  test('a (host, header) collision resolves to the OLDER binding, deterministically', () => {
    // Bind refuses this pair outright; this is the tie-break for a routing edit
    // that creates one. Sorted by binding id (ULID = creation order), NOT by row
    // order, so two pushes that should be identical are.
    const rows = [
      { id: 'sb_2', secretId: 'sec_2', placeholder: 'pt_secret_B' },
      { id: 'sb_1', secretId: 'sec_1', placeholder: 'pt_secret_A' },
    ];
    const secrets = [S('sec_1', ['api.stripe.com'], ['authorization']), S('sec_2', ['api.stripe.com'], ['authorization'])];
    expect(deriveRules(rows, secrets)[0].headers.authorization).toBe('pt_secret_A');
    expect(deriveRules([...rows].reverse(), secrets)[0].headers.authorization).toBe('pt_secret_A');
  });

  test('a binding whose secret is deleted contributes nothing', () => {
    expect(deriveRules([{ id: 'sb_1', secretId: 'sec_gone', placeholder: 'pt_secret_A' }], [])).toEqual([]);
  });
});

describe('unplacedBindings', () => {
  const D = (bindings: any[], secrets: any[]) => ({ bindings, secrets, rules: deriveRules(bindings, secrets) });

  test('every binding placed ⇒ nothing unplaced', () => {
    expect(unplacedBindings(D(
      [{ id: 'sb_1', secretId: 'sec_1', placeholder: 'pt_secret_A' }],
      [{ id: 'sec_1', allow: ['api.stripe.com'], headers: ['authorization'] }],
    ))).toEqual([]);
  });

  test('the DISPLACED binding is reported, whichever one it is', () => {
    // Two bindings claiming the one header a host can give them. This is the
    // host's own arming condition, and its answer to one unarmable binding is to
    // refuse the sandbox's WHOLE lease — so the loser has to be findable no matter
    // which of the two it is.
    const b1 = { id: 'sb_1', secretId: 'sec_1', placeholder: 'pt_secret_A' };
    const b2 = { id: 'sb_2', secretId: 'sec_2', placeholder: 'pt_secret_B' };
    const secrets = [
      { id: 'sec_1', allow: ['api.stripe.com'], headers: ['authorization'] },
      { id: 'sec_2', allow: ['api.stripe.com'], headers: ['authorization'] },
    ];
    expect(unplacedBindings(D([b1, b2], secrets))).toEqual([{ bindingId: 'sb_2', host: 'api.stripe.com' }]);
    // Reversed row order changes nothing: the derive sorts by binding id.
    expect(unplacedBindings(D([b2, b1], secrets))).toEqual([{ bindingId: 'sb_2', host: 'api.stripe.com' }]);
  });

  test('a binding placed on one host but not another reports only the unplaced host', () => {
    const out = unplacedBindings(D(
      [{ id: 'sb_1', secretId: 'sec_1', placeholder: 'pt_secret_A' },
       { id: 'sb_2', secretId: 'sec_2', placeholder: 'pt_secret_B' }],
      [{ id: 'sec_1', allow: ['a.example.com'], headers: ['authorization'] },
       { id: 'sec_2', allow: ['a.example.com', 'b.example.com'], headers: ['authorization'] }],
    ));
    expect(out).toEqual([{ bindingId: 'sb_2', host: 'a.example.com' }]);
  });
});

describe('withDerivedRules', () => {
  const TENANT = normalizeNetwork({ network: { allowOut: ['api.stripe.com'], denyOut: [ALL_TRAFFIC] } })!;
  const RULE = { host: 'api.stripe.com', headers: { authorization: 'pt_secret_A' } };

  test('no bindings ⇒ the stored policy back BY IDENTITY (the replay stays byte-identical)', () => {
    expect(withDerivedRules(TENANT, [])).toBe(TENANT);
  });

  test('a derived rule forces the proxy on — substitution needs TLS terminated', () => {
    const p = withDerivedRules(TENANT, [RULE])!;
    expect(p.proxy).toBe(true);
    expect(p.rules).toEqual([RULE]);
    // The tenant's own fields are untouched.
    expect(p.deny).toEqual(TENANT.deny);
    expect(p.domains).toEqual(TENANT.domains);
  });

  test('a derived header WINS over a tenant header of the same name on the same host', () => {
    const withTenantRule = normalizeNetwork({ network: {
      allowOut: ['api.stripe.com'], denyOut: [ALL_TRAFFIC],
      rules: { 'api.stripe.com': [{ transform: { headers: { authorization: 'tenant', 'x-t': 'keep' } } }] },
    } })!;
    const p = withDerivedRules(withTenantRule, [RULE])!;
    // Losing the placeholder means the host refuses to arm and drops the WHOLE
    // lease — a worse answer to the conflict than overriding one header value.
    expect(p.rules[0].headers).toEqual({ authorization: 'pt_secret_A', 'x-t': 'keep' });
  });

  test('no stored policy composes an internal unrestricted rule-only wire policy', () => {
    const p = withDerivedRules(null, [RULE])!;
    expect(p).toMatchObject({ allow: [], deny: [], domains: [], allowDns: [], proxy: true });
    expect(p.rules).toEqual([RULE]);
  });

  test('over the per-host header ceiling it THROWS, naming the cap and the host', () => {
    const many = Object.fromEntries(
      Array.from({ length: MAX_HEADERS_PER_HOST + 1 }, (_, i) => [`x-h${i}`, 'pt_secret_A']),
    );
    let err: any = null;
    try { withDerivedRules(TENANT, [{ host: 'api.stripe.com', headers: many }]); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PolicyCapError);
    expect(err.cap).toBe('headers_per_host');
    expect(err.limit).toBe(MAX_HEADERS_PER_HOST);
    expect(err.host).toBe('api.stripe.com');
    // Exactly at the ceiling is fine — the refusal is for what a host REJECTS,
    // not a safety margin of its own invention.
    const { [`x-h${MAX_HEADERS_PER_HOST}`]: _drop, ...atCap } = many;
    expect(withDerivedRules(TENANT, [{ host: 'api.stripe.com', headers: atCap }])!.rules[0].headers).toEqual(atCap);
  });

  test('over the rule-host ceiling it throws too', () => {
    const rules = Array.from({ length: MAX_RULE_HOSTS + 1 }, (_, i) => ({
      host: `h${i}.example.com`, headers: { authorization: 'pt_secret_A' },
    }));
    let err: any = null;
    try { withDerivedRules(TENANT, rules); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PolicyCapError);
    expect(err.cap).toBe('rule_hosts');
  });

  test('the tenant\'s OWN rules count toward the ceiling — the cap is on the MERGE', () => {
    const tenantHeaders = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`x-t${i}`, 'v']));
    const busy = normalizeNetwork({ network: {
      allowOut: ['api.stripe.com'], denyOut: [ALL_TRAFFIC],
      rules: { 'api.stripe.com': [{ transform: { headers: tenantHeaders } }] },
    } })!;
    expect(withDerivedRules(busy, [RULE])!.rules[0].headers.authorization).toBe('pt_secret_A');  // 16, exactly
    expect(() => withDerivedRules(busy, [{
      host: 'api.stripe.com', headers: { authorization: 'pt_secret_A', 'x-api-key': 'pt_secret_B' },
    }])).toThrow(PolicyCapError);                                                                 // 17
  });
});

describe('clone/fork policy inheritance', () => {
  test('a child inherits its parent policy VERBATIM (byte-identical replay)', () => {
    expect(inheritedNetworkMetadata({ metadata: LOCKED })).toEqual({ network: LOCKED.network });
  });

  test('a locked-down parent can never produce an open child', () => {
    const parent = { metadata: { network: ok({ network: { allowOut: ['1.1.1.1'], denyOut: [ALL_TRAFFIC] } }) } };
    const childMeta = { clonedFrom: 'sbx_parent', ...inheritedNetworkMetadata(parent) };
    // The child row is self-sufficient: its OWN metadata drives its own later
    // starts/migrations, with no reference back to the parent.
    expect(storedPolicy({ metadata: childMeta })).toEqual(parent.metadata.network);
    expect(storedPolicy({ metadata: childMeta })!.deny).toEqual([ALL_TRAFFIC]);
  });

  test('a legacy-shaped parent hands the child the canonical v2 policy', () => {
    const child = inheritedNetworkMetadata({ metadata: { egress: { mode: 'allow', cidrs: ['10.0.0.0/8'] } } }) as any;
    expect(child.network.v).toBe(2);
    expect(child.network.deny).toEqual(['10.0.0.0/8']);
  });

  test('an unrestricted parent adds no key (child stays open, as it should)', () => {
    expect(inheritedNetworkMetadata({ metadata: { foo: 1 } })).toEqual({});
    expect(inheritedNetworkMetadata(null)).toEqual({});
  });

  test('a child does not inherit the legacy CP-authored secret bootstrap lockdown', () => {
    const parent = { metadata: { network: {
      v: 2, allow: [], deny: [ALL_TRAFFIC], domains: [], allowDns: [], rules: [], proxy: false,
      source: SECRET_BOOTSTRAP_NETWORK_SOURCE,
    } } };
    expect(isSecretBootstrapPolicy(parent)).toBe(true);
    const child = inheritedNetworkMetadata(parent) as any;
    expect(child).toEqual({});
    expect(isSecretBootstrapPolicy({ metadata: child })).toBe(false);
  });
});

test('bootstrap marker is accepted only on the exact synthesized policy', () => {
  const base = {
    ...unrestrictedNetworkPolicy(),
    deny: [ALL_TRAFFIC],
    source: SECRET_BOOTSTRAP_NETWORK_SOURCE,
  };
  expect(isSecretBootstrapPolicy({ metadata: { network: base } })).toBe(true);
  expect(isSecretBootstrapPolicy({ metadata: { network: { ...base, allow: ['1.1.1.1/32'] } } })).toBe(false);
  expect(isSecretBootstrapPolicy({ metadata: { network: { ...base, source: 'tenant' } } })).toBe(false);
});

// ── the read-back round trip ────────────────────────────────────────────────
//
// GET /:id/network reports the EFFECTIVE policy, so a caller that reads it,
// edits one field and POSTs the whole object back — which replace-semantics
// invites, and which the dashboard does — used to store the redaction marker as
// a TENANT rule. It survived an unbind (nothing derived it, so nothing removed
// it) and the proxy wrote the literal bytes to the origin on every request.
describe('CP-owned transform values are not tenant-writable', () => {
  const withRule = (value: string) => ({
    network: {
      deny_out: ['0.0.0.0/0'], allow_out: ['api.github.com'],
      rules: { 'api.github.com': [{ transform: { headers: { authorization: value } } }] },
    },
  });

  test('POSTing back the redaction marker is refused, not stored', () => {
    expect(() => normalizeNetwork(withRule(REDACTED_SECRET_HEADER))).toThrow();
  });

  test('POSTing back a live placeholder is refused too', () => {
    expect(() => normalizeNetwork(withRule('pt_secret_ABCDEFGHJKMNPQRSTVWXYZ0123'))).toThrow();
  });

  test('the refusal names the field and says what to do instead', () => {
    let msg = '';
    try { normalizeNetwork(withRule(REDACTED_SECRET_HEADER)); } catch (e: any) { msg = String(e?.message ?? e); }
    expect(msg).toContain('control-plane value');
    expect(msg).toMatch(/bind or unbind/);
  });

  test('an ordinary tenant transform still round-trips', () => {
    const p = normalizeNetwork(withRule('static-value'))!;
    expect(p.rules).toEqual([{ host: 'api.github.com', headers: { authorization: 'static-value' } }]);
  });

  test('a row poisoned before the input gate heals on read', () => {
    const poisoned = {
      metadata: { network: {
        v: 2 as const, deny: ['0.0.0.0/0'], allow: [], domains: ['api.github.com'], allowDns: [], proxy: true,
        rules: [{ host: 'api.github.com', headers: { authorization: REDACTED_SECRET_HEADER, 'x-trace': 'on' } }],
      } },
    };
    expect(storedPolicy(poisoned)!.rules).toEqual([{ host: 'api.github.com', headers: { 'x-trace': 'on' } }]);
  });

  test('a rule left with no headers is dropped, not pushed as an empty transform', () => {
    const poisoned = {
      metadata: { network: {
        v: 2 as const, deny: ['0.0.0.0/0'], allow: [], domains: ['api.github.com'], allowDns: [], proxy: true,
        rules: [{ host: 'api.github.com', headers: { authorization: REDACTED_SECRET_HEADER } }],
      } },
    };
    expect(storedPolicy(poisoned)!.rules).toEqual([]);
  });

  test('a clean stored policy is returned by identity (no allocation)', () => {
    const net = {
      v: 2 as const, deny: ['0.0.0.0/0'], allow: [], domains: [], allowDns: [], proxy: false,
      rules: [{ host: 'a.com', headers: { 'x-trace': 'on' } }],
    };
    expect(storedPolicy({ metadata: { network: net } })).toBe(net);
  });
});

// egresspolicy.Parse (hosts/host-agent/internal/egresspolicy/policy.go:272)
// requires Proxy == (domains>0 || rules>0) EXACTLY and rejects the whole policy
// otherwise, which fails every later start/resume/restore. So a heal that drops
// the last rule has to drop `proxy` with it.
describe('healing keeps the host-side proxy invariant', () => {
  const poisoned = (domains: string[]) => ({
    metadata: { network: {
      v: 2 as const, deny: ['0.0.0.0/0'], allow: [], domains, allowDns: [], proxy: true,
      rules: [{ host: 'api.github.com', headers: { authorization: REDACTED_SECRET_HEADER } }],
    } },
  });

  test('last rule dropped and no domains left -> proxy goes false', () => {
    const p = storedPolicy(poisoned([]))!;
    expect(p.rules).toEqual([]);
    expect(p.proxy).toBe(false);
    expect(p.proxy).toBe(p.domains.length > 0 || p.rules.length > 0);
  });

  test('domains still present -> proxy stays true', () => {
    const p = storedPolicy(poisoned(['api.github.com']))!;
    expect(p.rules).toEqual([]);
    expect(p.proxy).toBe(true);
    expect(p.proxy).toBe(p.domains.length > 0 || p.rules.length > 0);
  });
});
