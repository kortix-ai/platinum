// Regression tests for the host-credential privilege separation (SEC-B1).
//
// The defect: a `host:*`-scoped pt_live_ key — a machine credential sitting on
// every data-plane box, one guest→host escape from an attacker — resolved to
// role:'admin'. That satisfied every `role === 'admin'` gate in the codebase
// and collapsed orgScope() to `true`, i.e. cluster super-admin: exec into any
// tenant's sandbox, drain/delete the fleet, mint bootstrap tokens.
//
// These tests pin the two halves of the fix:
//   1. host credentials get their own role, so admin gates fail closed;
//   2. they are confined to a positive allowlist of the host-agent's own
//      endpoints, so a gate that bypasses on a falsy value can't re-admit them.

import { test, expect, describe } from 'bun:test';
import { isHostRouteAllowed, hostConfinementDenial } from './hostConfinement';
import { terminalScopeAllowed } from './scopes';
import { isCrossOrgActor } from './api/_helpers';
import type { AuthCtx } from './auth';

const hostAuth = (over: Partial<AuthCtx> = {}): AuthCtx => ({
  orgId: 'org_admin', apiKeyId: 'key_host', role: 'host',
  hostId: 'host_1', scopes: ['host:*'], ...over,
});

describe('allowlist — every endpoint the host-agent actually calls', () => {
  // Sourced from hosts/host-agent (every host→CP call is a POST under
  // /internal/). If a call is added there without being added here it 403s in
  // production, which is the intended failure direction.
  const ALLOWED: [string, string][] = [
    ['POST', '/v1/sandboxes/sbx_01ABC/resume'],   // the host edge's auto-resume (handler pins it to the host's own sandboxes)
    ['GET',  '/v1/sandboxes/sbx_01ABC'],          // the same edge's post-wake state poll (handler pins it the same way)
    ['POST', '/internal/hosts/register'],
    ['POST', '/internal/hosts/host_1/vsock-cert'],
    ['POST', '/internal/hosts/host_1/state'],
    ['POST', '/internal/hosts/host_1/heartbeat'],
    ['POST', '/internal/hosts/host_1/commands/poll'],
    ['POST', '/internal/hosts/host_1/commands/ack'],
    ['POST', '/internal/hosts/host_1/commands/complete'],
    ['POST', '/internal/hosts/host_1/build-logs'],
    ['POST', '/internal/hosts/host_1/sandboxes/sbx_1/snap-refs'],
    ['POST', '/internal/hosts/host_1/sandboxes/sbx_1/replica-arrived'],
    // Org secrets. Missing entries here are not a soft failure: the global
    // middleware 403s the call and the whole feature is silently dead.
    ['POST', '/internal/hosts/host_1/sealing-key'],
    ['POST', '/internal/hosts/host_1/secrets/lease'],
    // Restart recovery. Missing here, the global middleware 403s the call and
    // the agent leaves every recovered sandbox unhydrated — permanently, and on
    // a host that otherwise looks healthy.
    ['POST', '/internal/hosts/host_1/egress-policies'],
    ['POST', '/internal/gc/chunk-manifests'],
  ];
  for (const [method, path] of ALLOWED) {
    test(`${method} ${path} → allowed`, () => {
      expect(isHostRouteAllowed(method, path)).toBe(true);
      expect(hostConfinementDenial(hostAuth(), method, path)).toBeNull();
    });
  }

  // The secrets routes are POST-only and exact. A GET would be a different
  // handler (there isn't one) and a near-miss path must not be admitted by the
  // segment matcher.
  const NEAR_MISSES: [string, string][] = [
    ['GET',  '/internal/hosts/host_1/sealing-key'],
    ['GET',  '/internal/hosts/host_1/secrets/lease'],
    ['POST', '/internal/hosts/host_1/secrets'],
    ['POST', '/internal/hosts/host_1/secrets/lease/extra'],
    ['POST', '/internal/hosts/sealing-key'],
    ['POST', '/internal/hosts/host_1/secrets/%6cease'],
    ['GET',  '/internal/hosts/host_1/egress-policies'],
    ['POST', '/internal/hosts/host_1/egress-policies/extra'],
    ['POST', '/internal/hosts/egress-policies'],
    // The per-sandbox tenant route, which is NOT a host endpoint: a host
    // credential may READ the canonical policy for the boxes it holds, never
    // write one for an arbitrary sandbox.
    ['POST', '/v1/sandboxes/sbx_1/egress-policy'],
    ['POST', '/internal/hosts/host_1/egress-policy'],
  ];
  for (const [method, path] of NEAR_MISSES) {
    test(`${method} ${path} → denied`, () => {
      expect(isHostRouteAllowed(method, path)).toBe(false);
    });
  }
});

describe('confinement — the surfaces that made a host key a super-admin', () => {
  // Each of these was reachable with a host key before the fix.
  const DENIED: [string, string][] = [
    ['POST', '/v1/sandboxes/sbx_victim/exec'],         // exec into any tenant's VM
    // GET /v1/sandboxes/:id is allowed here and pinned in the handler to the
    // host's own sandboxes (sandboxes.resume-by-host.full.int.test.ts proves
    // another host's key reads 404) — a stranger's env_vars stay unreadable.
    ['GET',  '/v1/sandboxes'],                         // fleet-wide sandbox list
    ['DELETE', '/v1/sandboxes/sbx_victim'],
    ['POST', '/v1/admin/hosts/bootstrap-tokens'],      // mint a replacement credential
    ['DELETE', '/v1/admin/hosts/host_2'],              // destroy another host
    ['POST', '/v1/admin/hosts/host_2/drain'],
    ['GET',  '/internal/admin/config.json'],           // github app private key
    ['PUT',  '/internal/admin/config/flags.billing_enforced'],
    ['POST', '/internal/admin/invites'],               // join any org as its admin
    ['POST', '/internal/admin/orgs/org_victim/purge-storage'],
    ['POST', '/internal/admin/providers/p1/provision-host'],
    ['GET',  '/internal/admin/audit.json'],
    ['GET',  '/metrics'],
    ['POST', '/internal/gc/cas-sweep'],                // adjacent to an allowed gc route
    ['GET',  '/internal/gc/cas-sweep/report'],
    ['GET',  '/v1/audit'],
    ['POST', '/v1/auth/api-keys'],
    ['GET',  '/v1/billing/usage'],
    ['POST', '/v1/templates'],
  ];
  for (const [method, path] of DENIED) {
    test(`${method} ${path} → confined`, () => {
      expect(isHostRouteAllowed(method, path)).toBe(false);
      expect(hostConfinementDenial(hostAuth(), method, path)).toBeTruthy();
    });
  }
});

describe('allowlist cannot be walked out of', () => {
  test('method is part of the match — GET on an allowed path is denied', () => {
    expect(isHostRouteAllowed('GET', '/internal/hosts/host_1/heartbeat')).toBe(false);
    expect(isHostRouteAllowed('DELETE', '/internal/hosts/register')).toBe(false);
  });

  test('dot segments are refused rather than resolved', () => {
    for (const p of [
      '/internal/hosts/host_1/../admin/config.json',
      '/internal/hosts/host_1/heartbeat/../../admin/config.json',
      '/internal/hosts/./register',
    ]) expect(isHostRouteAllowed('POST', p)).toBe(false);
  });

  test('percent-encoding is refused rather than decoded', () => {
    // The matcher must never disagree with the router about what a path means.
    for (const p of [
      '/internal/hosts/host_1/%2e%2e/admin/config.json',
      '/internal/hosts/host_1%2fheartbeat',
      '/internal/%67c/chunk-manifests',
    ]) expect(isHostRouteAllowed('POST', p)).toBe(false);
  });

  test('a wildcard segment matches exactly one segment, not a subtree', () => {
    expect(isHostRouteAllowed('POST', '/internal/hosts/host_1/commands/poll/extra')).toBe(false);
    expect(isHostRouteAllowed('POST', '/internal/hosts/host_1/sandboxes/sbx_1/snap-refs/x')).toBe(false);
    // prefix-only match must not pass
    expect(isHostRouteAllowed('POST', '/internal/hosts/host_1')).toBe(false);
    expect(isHostRouteAllowed('POST', '/internal/hosts')).toBe(false);
  });

  test('an allowed path as a PREFIX of an admin path is denied', () => {
    expect(isHostRouteAllowed('POST', '/internal/hosts/registerx')).toBe(false);
    expect(isHostRouteAllowed('POST', '/internal/gc/chunk-manifests-all')).toBe(false);
  });
});

describe('only host credentials are confined', () => {
  const admin: AuthCtx = { orgId: 'org_admin', apiKeyId: null, role: 'admin' };
  const org: AuthCtx = { orgId: 'org_1', apiKeyId: 'key_1', role: 'org', scopes: ['*'] };

  test('ADMIN_TOKEN is unaffected', () => {
    expect(hostConfinementDenial(admin, 'POST', '/v1/admin/hosts/bootstrap-tokens')).toBeNull();
    expect(hostConfinementDenial(admin, 'GET', '/internal/admin/config.json')).toBeNull();
  });

  test('ordinary org keys are unaffected (their own gates still apply)', () => {
    expect(hostConfinementDenial(org, 'POST', '/v1/sandboxes')).toBeNull();
  });

  test('an undefined auth is not treated as a host', () => {
    expect(hostConfinementDenial(undefined, 'GET', '/v1/sandboxes')).toBeNull();
  });

  test('a host credential whose name failed to parse (no hostId) is still confined', () => {
    // hostId parsing is fail-OPEN; confinement must key off role, not hostId.
    const unbound = hostAuth({ hostId: undefined });
    expect(hostConfinementDenial(unbound, 'GET', '/internal/admin/config.json')).toBeTruthy();
  });
});

describe('the gates a host credential used to satisfy now fail closed', () => {
  test('orgScope no longer collapses to cross-org for a host credential', () => {
    // The bug: role 'admin' + no sessionId ⇒ tenant predicate became `true`.
    expect(isCrossOrgActor(hostAuth())).toBe(false);
    // ...and belt-and-braces, even if something re-stamps the admin role.
    expect(isCrossOrgActor({ ...hostAuth(), role: 'admin' } as AuthCtx)).toBe(false);
    // The legitimate bare ADMIN_TOKEN path is untouched.
    expect(isCrossOrgActor({ orgId: 'org_admin', apiKeyId: null, role: 'admin' })).toBe(true);
    // A dashboard (session) super-admin stays org-scoped, as before.
    expect(isCrossOrgActor({ orgId: 'o', apiKeyId: null, role: 'admin', sessionId: 's' })).toBe(false);
  });

  test('terminal PTY is refused — the "unscoped ⇒ full access" branch is closed', () => {
    // This is why host keys carry a literal ['host:*'] instead of undefined:
    // terminalScopeAllowed treats a non-array scopes as unscoped ⇒ allow.
    expect(terminalScopeAllowed(hostAuth())).toBe(false);
    // Denied on role alone, so an absent scope set can't reopen it.
    expect(terminalScopeAllowed({ role: 'host', scopes: undefined })).toBe(false);
    // Regression guard on the shapes that must keep working.
    expect(terminalScopeAllowed({ role: 'admin' })).toBe(true);
    expect(terminalScopeAllowed({ role: 'org', scopes: ['sandboxes:write'] })).toBe(true);
    expect(terminalScopeAllowed({ role: 'org', scopes: ['sandboxes:read'] })).toBe(false);
  });
});

// The /v1 scope middleware sits AFTER confinement. A host key's scopes are
// ['host:*'] — no resource — so without this line every confined-allowed /v1
// route (the edge's auto-resume) is 403'd one middleware later. Pinned in
// source: the check must be the role, before the resource-scope lookup.
import { readFileSync } from 'node:fs';
test("the /v1 scope middleware lets a host credential through — confinement is its allowlist", () => {
  const src = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
  const mw = src.slice(src.indexOf("app.use('/v1/*', async (c: any, next: any) => {"));
  const roleGate = mw.indexOf("if (auth.role === 'host') return next();");
  const scopeLookup = mw.indexOf('requiredScope(method, path)');
  expect(roleGate).toBeGreaterThan(0);
  expect(roleGate).toBeLessThan(scopeLookup);
});
