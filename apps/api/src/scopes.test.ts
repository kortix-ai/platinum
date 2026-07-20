// Unit tests for API-key scope resolution + enforcement. Pure module, no DB.
//
// Focus: the terminal-WS scope hardening. A GET terminal upgrade grants an
// interactive PTY (a write-class capability), so it must require sandboxes:write
// at BOTH enforcement points — requiredScope() (the /v1/* middleware table) and
// terminalScopeAllowed() (the WS upgrade guard that short-circuits before Hono).

import { describe, test, expect } from 'bun:test';
import { requiredScope, scopeAllows, terminalScopeAllowed, pathToResource } from './scopes';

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
