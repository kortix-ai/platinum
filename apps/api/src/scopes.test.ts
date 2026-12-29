// Unit tests for API-key scope resolution + enforcement. Pure module, no DB.
//
// Focus: the terminal-WS scope hardening. A GET terminal upgrade grants an
// interactive PTY (a write-class capability), so it must require sandboxes:write
// at BOTH enforcement points — requiredScope() (the /v1/* middleware table) and
// terminalScopeAllowed() (the WS upgrade guard that short-circuits before Hono).

import { describe, test, expect } from 'bun:test';
import { Hono } from 'hono';
import {
  requiredScope, scopeAllows, terminalScopeAllowed, pathToResource,
  normalizeScopes, suspiciousScopePath, SCOPE_RESOURCES, SCOPE_PRESETS,
  regionListAllowed, REGION_PLACED_RESOURCES, PLACEMENT_METADATA_ROUTES,
} from './scopes';
import { OAUTH_EXCLUDED_SCOPE_RESOURCES } from './oauth';

describe('requiredScope', () => {
  test('GET terminal upgrade requires sandboxes:WRITE (not read)', () => {
    expect(requiredScope('GET', '/v1/sandboxes/sbx_1/terminal'))
      .toEqual({ resource: 'sandboxes', action: 'write' });
  });
  test('plain GET on a sandbox is read', () => {
    expect(requiredScope('GET', '/v1/sandboxes/sbx_1'))
      .toEqual({ resource: 'sandboxes', action: 'read' });
  });
  test('GET list is read; POST/DELETE are write', () => {
    expect(requiredScope('GET', '/v1/sandboxes').action).toBe('read');
    expect(requiredScope('POST', '/v1/sandboxes').action).toBe('write');
    expect(requiredScope('DELETE', '/v1/sandboxes/sbx_1').action).toBe('write');
  });
  test('the /terminal override is scoped to sandboxes only', () => {
    // A hypothetical other resource path ending in /terminal is unaffected —
    // pathToResource keeps it null (not a scopeable group), so no write upgrade.
    expect(pathToResource('/v1/billing/terminal')).toBeNull();
    expect(requiredScope('GET', '/v1/templates/tpl_1').action).toBe('read');
  });
});

describe('scopeAllows', () => {
  test('sandboxes:read does NOT grant write', () => {
    expect(scopeAllows(['sandboxes:read'], 'sandboxes', 'write')).toBe(false);
  });
  test('write is granted by :write, :*, bare resource, and global *', () => {
    expect(scopeAllows(['sandboxes:write'], 'sandboxes', 'write')).toBe(true);
    expect(scopeAllows(['sandboxes:*'], 'sandboxes', 'write')).toBe(true);
    expect(scopeAllows(['sandboxes'], 'sandboxes', 'write')).toBe(true);
    expect(scopeAllows(['*'], 'sandboxes', 'write')).toBe(true);
  });
  test('write implies read', () => {
    expect(scopeAllows(['sandboxes:write'], 'sandboxes', 'read')).toBe(true);
  });
});

describe('terminalScopeAllowed', () => {
  test('scoped read-only key → false (403, no shell)', () => {
    expect(terminalScopeAllowed({ role: 'org', scopes: ['sandboxes:read'] })).toBe(false);
  });
  test('scoped write key → true', () => {
    expect(terminalScopeAllowed({ role: 'org', scopes: ['sandboxes:write'] })).toBe(true);
    expect(terminalScopeAllowed({ role: 'org', scopes: ['sandboxes:*'] })).toBe(true);
  });
  test("'*' scope → true", () => {
    expect(terminalScopeAllowed({ role: 'org', scopes: ['*'] })).toBe(true);
  });
  test('admin role → true (regardless of scopes)', () => {
    expect(terminalScopeAllowed({ role: 'admin', scopes: ['sandboxes:read'] })).toBe(true);
  });
  test('unscoped (scopes undefined/null) → true (sessions / ADMIN_TOKEN / host keys)', () => {
    expect(terminalScopeAllowed({ role: 'org', scopes: undefined })).toBe(true);
    expect(terminalScopeAllowed({ role: 'org', scopes: null })).toBe(true);
    expect(terminalScopeAllowed({ role: 'org' })).toBe(true);
  });
  test('a key scoped to a DIFFERENT resource cannot terminal', () => {
    expect(terminalScopeAllowed({ role: 'org', scopes: ['templates:write'] })).toBe(false);
  });
});

// ── the secrets three-action grammar ─────────────────────────────────────────
// `use` = the egress proxy writes the org credential onto a sandbox's outbound
// requests. It is a capability, not a rung above write, and nothing implies it.

describe('secrets:use is implied by nothing', () => {
  test('secrets:write does NOT grant secrets:use — the central claim', () => {
    expect(scopeAllows(['secrets:write'], 'secrets', 'use')).toBe(false);
  });
  test('secrets:read does not grant use or write', () => {
    expect(scopeAllows(['secrets:read'], 'secrets', 'use')).toBe(false);
    expect(scopeAllows(['secrets:read'], 'secrets', 'write')).toBe(false);
  });
  test('secrets:use grants use and NOTHING else — not read, not write', () => {
    expect(scopeAllows(['secrets:use'], 'secrets', 'use')).toBe(true);
    expect(scopeAllows(['secrets:use'], 'secrets', 'read')).toBe(false);
    expect(scopeAllows(['secrets:use'], 'secrets', 'write')).toBe(false);
  });
  test("secrets:write still implies secrets:read (write ⊇ read is unchanged)", () => {
    expect(scopeAllows(['secrets:write'], 'secrets', 'read')).toBe(true);
  });
  test('only the wildcards confer use: secrets:* and *', () => {
    expect(scopeAllows(['secrets:*'], 'secrets', 'use')).toBe(true);
    expect(scopeAllows(['secrets'], 'secrets', 'use')).toBe(true);
    expect(scopeAllows(['*'], 'secrets', 'use')).toBe(true);
  });
  test('a full-access SANDBOX key gets nothing on secrets', () => {
    for (const s of ['sandboxes:*', 'sandboxes:write', 'templates:*', 'volumes:*', 'apps:*']) {
      expect(scopeAllows([s], 'secrets', 'use')).toBe(false);
      expect(scopeAllows([s], 'secrets', 'read')).toBe(false);
      expect(scopeAllows([s], 'secrets', 'write')).toBe(false);
    }
  });
  test('a sandbox:<id> token does NOT grant secrets:use', () => {
    // The short-circuit in scopeAllows opens the `sandboxes` ROUTE group only.
    // If it leaked here, the agent credential injected into a box could arm its
    // own box with an org credential.
    const s = ['sandbox:sbx_01KYCGYMSXSAMSCETWFMDD5A1X'];
    expect(scopeAllows(s, 'sandboxes', 'write')).toBe(true);
    expect(scopeAllows(s, 'secrets', 'use')).toBe(false);
    expect(scopeAllows(s, 'secrets', 'read')).toBe(false);
    expect(scopeAllows(s, 'secrets', 'write')).toBe(false);
  });
});

describe('write ⊇ read still holds everywhere (no regression)', () => {
  for (const r of ['sandboxes', 'templates', 'volumes', 'apps'] as const) {
    test(`${r}: write grants read+write, read grants read only`, () => {
      expect(scopeAllows([`${r}:write`], r, 'read')).toBe(true);
      expect(scopeAllows([`${r}:write`], r, 'write')).toBe(true);
      expect(scopeAllows([`${r}:read`], r, 'read')).toBe(true);
      expect(scopeAllows([`${r}:read`], r, 'write')).toBe(false);
      expect(scopeAllows([`${r}:*`], r, 'write')).toBe(true);
      expect(scopeAllows([r], r, 'write')).toBe(true);
    });
  }
  test('cross-resource isolation is unchanged', () => {
    expect(scopeAllows(['templates:write'], 'sandboxes', 'read')).toBe(false);
    expect(scopeAllows(['sandboxes:write'], 'apps', 'read')).toBe(false);
  });
  test('account-level routes (resource null) still require *', () => {
    expect(scopeAllows(['secrets:*'], null, 'read')).toBe(false);
    expect(scopeAllows(['*'], null, 'write')).toBe(true);
  });
});

describe('normalizeScopes enforces the PER-RESOURCE action grammar', () => {
  test('sandboxes:use is REJECTED — use is not part of that resource', () => {
    expect(() => normalizeScopes(['sandboxes:use'])).toThrow(/invalid scope action "use" for resource "sandboxes"/);
    for (const r of ['templates', 'volumes', 'apps']) {
      expect(() => normalizeScopes([`${r}:use`])).toThrow();
    }
  });
  test('secrets:use is accepted', () => {
    expect(normalizeScopes(['secrets:use'])).toEqual(['secrets:use']);
    expect(normalizeScopes(['SECRETS:USE'])).toEqual(['secrets:use']);
    expect(normalizeScopes(['secrets:read', 'secrets:write', 'secrets:use']))
      .toEqual(['secrets:read', 'secrets:write', 'secrets:use']);
  });
  test('secrets and secrets:* still collapse to the wildcard', () => {
    expect(normalizeScopes(['secrets'])).toEqual(['secrets:*']);
    expect(normalizeScopes(['secrets:*'])).toEqual(['secrets:*']);
  });
  test('unknown actions and unknown resources still throw', () => {
    expect(() => normalizeScopes(['secrets:bind'])).toThrow();
    expect(() => normalizeScopes(['secret:use'])).toThrow(/unknown scope resource/);
  });
  test('a third component is refused, not silently dropped', () => {
    expect(() => normalizeScopes(['secrets:use:extra'])).toThrow(/expected <resource>/);
    expect(() => normalizeScopes(['sandboxes:read:write'])).toThrow();
  });
  test('existing tokens are untouched', () => {
    expect(normalizeScopes(['sandboxes:read', 'templates:write', 'volumes', 'apps:*']))
      .toEqual(['sandboxes:read', 'templates:write', 'volumes:*', 'apps:*']);
    expect(normalizeScopes(['*', 'sandboxes:read'])).toEqual(['*']);
  });
});

describe('requiredScope for /v1/secrets', () => {
  test('GET is read', () => {
    expect(requiredScope('GET', '/v1/secrets')).toEqual({ resource: 'secrets', action: 'read' });
    expect(requiredScope('GET', '/v1/secrets/sec_1')).toEqual({ resource: 'secrets', action: 'read' });
    expect(requiredScope('HEAD', '/v1/secrets/sec_1').action).toBe('read');
    // listing bindings is a read, not a use
    expect(requiredScope('GET', '/v1/secrets/bindings')).toEqual({ resource: 'secrets', action: 'read' });
  });
  test('POST/PATCH/DELETE on a secret are write', () => {
    expect(requiredScope('POST', '/v1/secrets')).toEqual({ resource: 'secrets', action: 'write' });
    expect(requiredScope('PATCH', '/v1/secrets/sec_1')).toEqual({ resource: 'secrets', action: 'write' });
    expect(requiredScope('DELETE', '/v1/secrets/sec_1')).toEqual({ resource: 'secrets', action: 'write' });
  });
  test('POST/DELETE on a binding is USE, not write', () => {
    expect(requiredScope('POST', '/v1/secrets/bindings')).toEqual({ resource: 'secrets', action: 'use' });
    expect(requiredScope('DELETE', '/v1/secrets/bindings/bnd_1')).toEqual({ resource: 'secrets', action: 'use' });
  });
  test('the bindings override does not leak onto a lookalike prefix', () => {
    // /v1/secrets/bindingsX is a different route and must stay `write`.
    expect(requiredScope('POST', '/v1/secrets/bindingsX').action).toBe('write');
    expect(requiredScope('POST', '/v1/secrets/sec_1/bindings').action).toBe('write');
  });
  test('secrets is a scopeable resource with a use action; sandboxes is not', () => {
    expect(pathToResource('/v1/secrets/sec_1')).toBe('secrets');
    const byKey = Object.fromEntries(SCOPE_RESOURCES.map((r) => [r.key, r.actions as readonly string[]]));
    expect(byKey.secrets).toEqual(['read', 'write', 'use']);
    expect(byKey.sandboxes).toEqual(['read', 'write']);
  });
});

describe('SCOPE_PRESETS never mint a secrets scope', () => {
  test('no preset contains any secrets token', () => {
    for (const p of SCOPE_PRESETS) {
      if (p.key === 'full') continue;               // '*' is full access by definition
      for (const s of p.scopes) expect(s.startsWith('secrets')).toBe(false);
    }
  });
  test('there is no one-click secrets preset', () => {
    // Cast: if the preset list ever gains a secrets entry this stops being a
    // type error and starts being a failing assertion — both are the alarm.
    expect(SCOPE_PRESETS.some((p) => (p.key as string) === 'secrets')).toBe(false);
  });
  test('the Read-only preset still covers every presetable resource', () => {
    const read = SCOPE_PRESETS.find((p) => p.key === 'read')!;
    expect([...read.scopes]).toEqual(['sandboxes:read', 'templates:read', 'volumes:read', 'apps:read', 'inference:read', 'browsers:read']);
  });
  test('every preset scope survives normalizeScopes', () => {
    for (const p of SCOPE_PRESETS) expect(() => normalizeScopes([...p.scopes])).not.toThrow();
  });
});

// ── FIX 1: the gate and the router must read the same path ───────────────────

describe('suspiciousScopePath', () => {
  test('refuses percent-encoding in any position or case', () => {
    expect(suspiciousScopePath('/v1/sandboxes/sbx_A/%73ecrets')).toBe(true);   // lower hex
    expect(suspiciousScopePath('/v1/sandboxes/sbx_A/%53ECRETS')).toBe(true);   // upper hex
    expect(suspiciousScopePath('/v1/sandboxes/sbx_A/sec%72ets')).toBe(true);   // mid-segment
    expect(suspiciousScopePath('/v1/sandboxes/sbx_A/%2573ecrets')).toBe(true); // double-encoded
    expect(suspiciousScopePath('/v1/secrets/%62indings')).toBe(true);
    expect(suspiciousScopePath('/v1/sandboxes/sbx_A%2Fsecrets')).toBe(true);   // encoded separator
  });
  test('refuses dot segments, encoded or not', () => {
    expect(suspiciousScopePath('/v1/sandboxes/../secrets')).toBe(true);
    expect(suspiciousScopePath('/v1/sandboxes/%2e%2e/secrets')).toBe(true);
    expect(suspiciousScopePath('/v1/sandboxes/./sbx_A')).toBe(true);
  });
  test('passes every legitimate shape', () => {
    for (const p of [
      '/v1/sandboxes',
      '/v1/sandboxes/sbx_01KYCGYMSXSAMSCETWFMDD5A1X',
      '/v1/sandboxes/sbx_01KY/terminal',
      '/v1/sandboxes/sbx_01KY/files/list',
      '/v1/secrets/bindings/bnd_01KY',
      '/v1/auth/me',
      '/v1/templates/pt-base',
      '/v1/billing/checkout-session/cs_test_a1b2',
      // a dot INSIDE a segment is fine — only '.' and '..' segments are refused
      '/v1/templates/my.template.v2',
    ]) expect(suspiciousScopePath(p)).toBe(false);
  });
});

describe('percent-encoding cannot split the gate from Hono’s router', () => {
  // Reproduces the bug against the real router, then pins the fix. The gate
  // grades `new URL(c.req.url).pathname`; the router matches its own decoded
  // `getPath`. Without the guard those are different strings for `%73ecrets`.
  const build = (guard: boolean) => {
    const app = new Hono();
    const graded: string[] = [];
    app.use('/v1/*', async (c: any, next: any) => {
      const path = new URL(c.req.url).pathname;
      if (guard && suspiciousScopePath(path)) return c.text('REFUSED', 400);
      const { resource, action } = requiredScope(c.req.method, path);
      graded.push(`${resource}:${action}`);
      return next();
    });
    app.post('/v1/secrets/bindings', (c) => c.text('BINDING-HANDLER'));
    app.all('*', (c) => c.text('NOTFOUND', 404));
    return { app, graded };
  };
  // Encode a character in a LATER segment. Encoding the resource segment itself
  // fails CLOSED (pathToResource returns null → the gate demands '*'); the
  // dangerous shape is the one that keeps the resource and only defeats the
  // per-route override, downgrading secrets:use to secrets:write.
  const ENCODED = '/v1/secrets/%62indings';

  test('the bug is real: unguarded, a secrets:WRITE grade reaches the bindings handler', async () => {
    const { app, graded } = build(false);
    const res = await app.request('http://x' + ENCODED, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('BINDING-HANDLER');   // router decoded it
    expect(graded).toEqual(['secrets:write']);          // gate did not — `use` never required
    // …and a write-only key satisfies that grade, which is the whole bypass.
    expect(scopeAllows(['secrets:write'], 'secrets', 'write')).toBe(true);
    expect(scopeAllows(['secrets:write'], 'secrets', 'use')).toBe(false);
  });

  test('encoding the RESOURCE segment instead fails closed (resource → null)', async () => {
    const { app, graded } = build(false);
    const res = await app.request('http://x/v1/%73ecrets/bindings', { method: 'POST' });
    expect(res.status).toBe(200);                       // router still reaches it
    expect(graded).toEqual(['null:write']);             // but the gate demands '*'
    expect(scopeAllows(['secrets:*'], null, 'write')).toBe(false);
  });

  test('guarded, the same request is refused before it is graded', async () => {
    const { app, graded } = build(true);
    const res = await app.request('http://x' + ENCODED, { method: 'POST' });
    expect(res.status).toBe(400);
    expect(await res.text()).toBe('REFUSED');
    expect(graded).toEqual([]);
  });

  test('the clean path still routes AND grades as secrets:use', async () => {
    const { app, graded } = build(true);
    const res = await app.request('http://x/v1/secrets/bindings', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('BINDING-HANDLER');
    expect(graded).toEqual(['secrets:use']);
  });

  test('the pre-existing /terminal override was bypassable the same way', () => {
    // It survived only because a second object-level check in the WS open()
    // handler closed it. The gate itself downgraded write → read.
    expect(requiredScope('GET', '/v1/sandboxes/sbx_A/terminal').action).toBe('write');
    expect(requiredScope('GET', '/v1/sandboxes/sbx_A/%74erminal').action).toBe('read');
    expect(suspiciousScopePath('/v1/sandboxes/sbx_A/%74erminal')).toBe(true);
  });
});

// ── Mount-by-path: the one encoded segment the gate admits ──────────────────

describe('a volume mount addressed by its encoded guest path', () => {
  test('admits exactly /v1/sandboxes/<id>/volumes/%2F<path>[/commit|/pull]', () => {
    for (const p of [
      '/v1/sandboxes/sbx_01KY/volumes/%2Fdata',
      '/v1/sandboxes/sbx_01KY/volumes/%2fdata',
      '/v1/sandboxes/sbx_01KY/volumes/%2Fmnt%2Fmodels',
      '/v1/sandboxes/sbx_01KY/volumes/%2Fdata/commit',
      '/v1/sandboxes/sbx_01KY/volumes/%2Fdata/pull',
    ]) expect(suspiciousScopePath(p)).toBe(false);
  });
  test('refuses every other encoded shape', () => {
    for (const p of [
      '/v1/sandboxes/sbx_01KY/volumes/%2Fdata/%74erminal',   // a second encoded segment
      '/v1/sandboxes/sbx_01KY/volumes/%2Fdata/exec',         // an unknown suffix
      '/v1/sandboxes/sbx%5F01KY/volumes/%2Fdata',            // encoded id
      '/v1/sandboxes/sbx_01KY/%76olumes/%2Fdata',            // encoded literal
      '/v1/sandboxes/sbx_01KY/volumes/data%2F',              // not an absolute path
      '/v1/sandboxes/sbx_01KY/volumes/%2F%2525',             // double encoding
      '/v1/sandboxes/sbx_01KY/volumes/%2F..%2Fetc',          // dot segment inside
      '/v1/sandboxes/sbx_01KY/volumes/%2F%E0%A4%A',          // malformed escape
    ]) expect(suspiciousScopePath(p)).toBe(true);
  });
  test('the router reaches the mount handler the gate graded, with the decoded path', async () => {
    const app = new Hono();
    const graded: string[] = [];
    app.use('/v1/*', async (c: any, next: any) => {
      const path = new URL(c.req.url).pathname;
      if (suspiciousScopePath(path)) return c.text('REFUSED', 400);
      const { resource, action } = requiredScope(c.req.method, path);
      graded.push(`${resource}:${action}`);
      return next();
    });
    app.get('/v1/sandboxes/:id/terminal', (c) => c.text('TERMINAL'));
    app.post('/v1/sandboxes/:id/volumes/:mount/commit', (c) => c.text(`COMMIT ${c.req.param('mount')}`));
    app.get('/v1/sandboxes/:id/volumes/:mount', (c) => c.text(`MOUNT ${c.req.param('mount')}`));
    app.all('*', (c) => c.text('NOTFOUND', 404));
    let res = await app.request('http://x/v1/sandboxes/sbx_A/volumes/%2Fdata%2Fx', { method: 'GET' });
    expect(await res.text()).toBe('MOUNT /data/x');
    res = await app.request('http://x/v1/sandboxes/sbx_A/volumes/%2Fdata/commit', { method: 'POST' });
    expect(await res.text()).toBe('COMMIT /data');
    res = await app.request('http://x/v1/sandboxes/sbx_A/volumes/%2Fterminal', { method: 'GET' });
    expect(await res.text()).toBe('MOUNT /terminal');
    expect(graded).toEqual(['sandboxes:read', 'sandboxes:write', 'sandboxes:read']);
  });
});

// ── An OAuth-issued '*' is narrowed away from secrets + inference ───────────
//
// Finding: scopeAllows(['*'], 'secrets', 'use') returned true, so an OAuth
// client that phished user consent to a bare '*' obtained secrets:use
// (irreversible credential disclosure) and inference spend — even though those
// resources are never grantable over OAuth (OAUTH_EXCLUDED_SCOPE_RESOURCES).
// An OAuth credential now passes that list as `starExcept`; a real API key with
// '*' does not, so it is UNCHANGED.
describe("an OAuth '*' does not reach secrets or inference", () => {
  const EXCL = OAUTH_EXCLUDED_SCOPE_RESOURCES;   // ['secrets','inference']

  test('an OAuth * is refused every action on the excluded resources', () => {
    for (const action of ['use', 'read', 'write'] as const) {
      expect(scopeAllows(['*'], 'secrets', action, EXCL)).toBe(false);
    }
    for (const action of ['read', 'write'] as const) {
      expect(scopeAllows(['*'], 'inference', action, EXCL)).toBe(false);
    }
  });

  test('an OAuth * still grants every non-excluded resource', () => {
    for (const r of ['sandboxes', 'templates', 'volumes', 'apps'] as const) {
      expect(scopeAllows(['*'], r, 'write', EXCL)).toBe(true);
      expect(scopeAllows(['*'], r, 'read', EXCL)).toBe(true);
    }
    // …and account-level routes (resource null) stay full account access.
    expect(scopeAllows(['*'], null, 'write', EXCL)).toBe(true);
  });

  test('a real API-key * is UNCHANGED — starExcept defaults to empty', () => {
    expect(scopeAllows(['*'], 'secrets', 'use')).toBe(true);
    expect(scopeAllows(['*'], 'inference', 'write')).toBe(true);
    expect(scopeAllows(['*'], 'secrets', 'use', [])).toBe(true);
  });

  test('narrowing touches ONLY the excluded resources, not the whole * grant', () => {
    // A single excluded resource does not disable * for the others.
    expect(scopeAllows(['*'], 'secrets', 'use', ['secrets'])).toBe(false);
    expect(scopeAllows(['*'], 'inference', 'write', ['secrets'])).toBe(true);  // not excluded here
  });

  // The /v1 gate decision (server.ts) is fast-path '*' UNLESS it is an OAuth
  // credential whose path resolves to an excluded resource — then grade with
  // the exclusion list. This reproduces exactly that composition.
  test('gate composition: OAuth * denied on secrets/inference, allowed elsewhere', () => {
    const gatePasses = (oauth: boolean, method: string, path: string): boolean => {
      const scopes = ['*'];
      const starRes = oauth ? pathToResource(path) : null;
      if (!(starRes && (EXCL as readonly string[]).includes(starRes))) return true;   // fast-path
      const { resource, action } = requiredScope(method, path);
      return !!resource && scopeAllows(scopes, resource, action, oauth ? EXCL : undefined);
    };
    // OAuth *: the two excluded resources are refused…
    expect(gatePasses(true, 'POST', '/v1/inference/chat/completions')).toBe(false);
    expect(gatePasses(true, 'POST', '/v1/secrets/bindings')).toBe(false);   // graded secrets:use
    expect(gatePasses(true, 'GET', '/v1/secrets')).toBe(false);
    // …everything else still passes.
    expect(gatePasses(true, 'POST', '/v1/sandboxes')).toBe(true);
    expect(gatePasses(true, 'GET', '/v1/templates')).toBe(true);
    expect(gatePasses(true, 'GET', '/v1/billing')).toBe(true);              // account-level (resource null)
    // A real API-key * is unchanged: it fast-paths everywhere.
    expect(gatePasses(false, 'POST', '/v1/inference/chat/completions')).toBe(true);
    expect(gatePasses(false, 'POST', '/v1/secrets/bindings')).toBe(true);
  });
});

// GET /v1/regions graded as account-level, so it needed '*' while a
// `sandboxes:*` key could create in every region it lists (prod docs run,
// 2026-11-17). Any key that can place something in a region may read it.
describe('regionListAllowed', () => {
  test('a key that can place something in a region may list regions', () => {
    for (const scopes of [['sandboxes:*'], ['sandboxes:read'], ['sandboxes'], ['sandboxes:write'],
      ['templates:read'], ['apps:write'], ['browsers:*'], ['sandbox:sbx_01KYCGYMSXSAMSCETWFMDD5A1X'],
      ['volumes:*', 'sandboxes:read'], ['*']]) {
      expect({ scopes, ok: regionListAllowed(scopes) }).toEqual({ scopes, ok: true });
    }
  });
  test('a key that places nothing does not', () => {
    for (const scopes of [['volumes:*'], ['inference:read'], ['secrets:*'], ['secrets:use'], []]) {
      expect({ scopes, ok: regionListAllowed(scopes) }).toEqual({ scopes, ok: false });
    }
  });
  test('the resources it names are real resources whose creates take a region', () => {
    const keys = new Set<string>(SCOPE_RESOURCES.map((r) => r.key));
    for (const r of REGION_PLACED_RESOURCES) expect({ r, real: keys.has(r) }).toEqual({ r, real: true });
    expect([...REGION_PLACED_RESOURCES]).not.toContain('secrets');
    expect([...REGION_PLACED_RESOURCES]).not.toContain('inference');
  });
  test('the route is still not a resource group: every other gate decision is unchanged', () => {
    expect(pathToResource('/v1/regions')).toBeNull();
    expect(requiredScope('GET', '/v1/regions')).toEqual({ resource: null, action: 'read' });
  });
});

// GET /v1/runtimes, /v1/capacity and /v1/gpu/capacity graded as account-level,
// so they needed '*' while a `sandboxes:*` key could create the sandbox they
// describe (prod docs run, 2026-11-17). Each is read on `sandboxes` now.
describe('placement metadata routes', () => {
  const ROUTES = ['/v1/runtimes', '/v1/capacity', '/v1/gpu/capacity'];
  test('each is graded sandboxes:read, for GET and HEAD', () => {
    for (const path of ROUTES) for (const method of ['GET', 'HEAD']) {
      expect({ method, path, s: requiredScope(method, path) })
        .toEqual({ method, path, s: { resource: 'sandboxes', action: 'read' } });
    }
  });
  test('a key that can read sandboxes passes; one that cannot is refused sandboxes:read', () => {
    for (const path of ROUTES) {
      const { resource, action } = requiredScope('GET', path);
      for (const scopes of [['sandboxes:*'], ['sandboxes:read'], ['sandboxes:write'], ['sandboxes'],
        ['sandbox:sbx_01KYCGYMSXSAMSCETWFMDD5A1X'], ['volumes:*', 'sandboxes:read'], ['*']]) {
        expect({ path, scopes, ok: scopeAllows(scopes, resource, action) }).toEqual({ path, scopes, ok: true });
      }
      for (const scopes of [['volumes:*'], ['templates:*'], ['apps:*'], ['browsers:*'], ['inference:*'], ['secrets:*'], []]) {
        expect({ path, scopes, ok: scopeAllows(scopes, resource, action) }).toEqual({ path, scopes, ok: false });
      }
    }
  });
  test('only the exact read routes: a write, a sub-path or a lookalike stays account-level', () => {
    for (const [method, path] of [['POST', '/v1/capacity'], ['DELETE', '/v1/runtimes'], ['PUT', '/v1/gpu/capacity'],
      ['GET', '/v1/capacity/'], ['GET', '/v1/runtimes/microvm'], ['GET', '/v1/gpu'], ['GET', '/v1/gpu/capacityx'],
      ['GET', '/v1/constructor'], ['GET', '/v1/billing']] as const) {
      expect({ method, path, s: requiredScope(method, path) })
        .toEqual({ method, path, s: { resource: null, action: method === 'GET' ? 'read' : 'write' } });
    }
    expect([...PLACEMENT_METADATA_ROUTES.keys()].sort()).toEqual([...ROUTES].sort());
  });
  test('the routes are still no resource group, and /v1/regions keeps its own rule', () => {
    for (const path of ROUTES) expect(pathToResource(path)).toBeNull();
    expect(requiredScope('GET', '/v1/regions')).toEqual({ resource: null, action: 'read' });
  });
});

describe('a scope that binds a key to an app stands alone', () => {
  test('the app is kept as it is written, and :read is all that may follow it', () => {
    expect(normalizeScopes([' app:app_01KYCGAB '])).toEqual(['app:app_01KYCGAB']);
    expect(normalizeScopes(['APP:my-app:READ', 'app:app_1', 'app:app_1', ''])).toEqual(['app:my-app:read', 'app:app_1']);
    for (const bad of ['app:', 'app:*', 'app::read', 'app:a:write', 'app:a:read:x', 'app:a b', 'app:../x', 'app:a%2f']) expect(() => normalizeScopes([bad])).toThrow(/invalid app scope/);
  });
  test('it is refused beside any other, whichever comes first', () => {
    for (const other of ['*', 'apps:read', 'apps:*', 'sandboxes:write', 'sandbox:sbx_1', 'volume:vol_1', 'host', 'nonsense']) {
      for (const both of [['app:app_1', other], [other, 'app:app_1']]) expect(() => normalizeScopes(both)).toThrow(/cannot be combined with/);
    }
  });
});
