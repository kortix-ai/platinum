// Unit tests for sandbox-scoped API keys — the parsing half, which is where a
// silent WIDENING would hide. Membership (`inScope`) needs rows and is covered
// by sandboxScope.int.test.ts.
//
// The property under test throughout: a `sandbox:<id>` key must never be read
// as granting more than one sandbox and its children.

import { test, expect } from 'bun:test';
import { scopedSandboxIds, isSandboxScoped, sandboxIdFromPath } from './sandboxScope';
import { normalizeScopes, scopeAllows } from './scopes';

const SBX = 'sbx_01KYCGYMSXSAMSCETWFMDD5A1X';   // a real-shaped id: UPPERCASE ULID

test('a sandbox scope survives normalizeScopes with its case intact', () => {
  // normalizeScopes lowercases every other token. If it lowercased this one the
  // key would name a sandbox that does not exist and 403 forever, for a reason
  // invisible to whoever minted it.
  expect(normalizeScopes([`sandbox:${SBX}`])).toEqual([`sandbox:${SBX}`]);
});

test('sandbox:* is REJECTED — it must never read as every sandbox', () => {
  expect(() => normalizeScopes(['sandbox:*'])).toThrow();
  expect(scopedSandboxIds(['sandbox:*'])).toEqual([]);
});

test('a malformed sandbox scope is rejected, not silently dropped', () => {
  expect(() => normalizeScopes(['sandbox:'])).toThrow();
  expect(() => normalizeScopes(['sandbox:has spaces'])).toThrow();
  expect(() => normalizeScopes(['sandbox:../../etc/passwd'])).toThrow();
});

test('the SINGULAR token grants only sandboxes — never templates/volumes/apps', () => {
  const s = [`sandbox:${SBX}`];
  expect(scopeAllows(s, 'sandboxes', 'write')).toBe(true);   // route gate opens…
  expect(scopeAllows(s, 'templates', 'read')).toBe(false);
  expect(scopeAllows(s, 'volumes', 'read')).toBe(false);
  expect(scopeAllows(s, 'apps', 'read')).toBe(false);
  expect(scopeAllows(s, null, 'read')).toBe(false);          // account-level stays shut
});

test('the plural `sandboxes` token is NOT a subtree scope (org-wide, unconfined)', () => {
  expect(isSandboxScoped(['sandboxes:*'])).toBe(false);
  expect(scopedSandboxIds(['sandboxes:write'])).toEqual([]);
});

test('unscoped and wildcard credentials are not confined', () => {
  expect(isSandboxScoped(undefined)).toBe(false);
  expect(isSandboxScoped(null)).toBe(false);
  expect(isSandboxScoped(['*'])).toBe(false);
});

test('multiple sandbox scopes are all honoured', () => {
  expect(scopedSandboxIds([`sandbox:${SBX}`, 'sandbox:sbx_two', 'templates:read']))
    .toEqual([SBX, 'sbx_two']);
});

test('sandboxIdFromPath extracts the target, and only from a real sandboxes path', () => {
  expect(sandboxIdFromPath(`/v1/sandboxes/${SBX}`)).toBe(SBX);
  expect(sandboxIdFromPath(`/v1/sandboxes/${SBX}/terminal`)).toBe(SBX);
  expect(sandboxIdFromPath(`/v1/sandboxes/${SBX}/files/list`)).toBe(SBX);
  // Collection routes carry no id — confinement for those lives in sandboxes.ts
  // (list filtered, create forced), so returning null here must not read as
  // "allowed".
  expect(sandboxIdFromPath('/v1/sandboxes')).toBeNull();
  expect(sandboxIdFromPath('/v1/sandboxes?parent_id=none')).toBeNull();
  // A lookalike prefix must never be parsed into an id.
  expect(sandboxIdFromPath('/v1/sandboxes-evil/sbx_x')).toBeNull();
  expect(sandboxIdFromPath('/v1/templates/tpl_x')).toBeNull();
});
