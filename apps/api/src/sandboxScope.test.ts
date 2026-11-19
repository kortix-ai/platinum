// Unit tests for sandbox-scoped API keys — the parsing half, which is where a
// silent WIDENING would hide. Membership (`inScope`) needs rows and is covered
// by sandboxScope.int.test.ts.
//
// The property under test throughout: a `sandbox:<id>` key must never be read
// as granting more than one sandbox and its children.

import { test, expect } from 'bun:test';
import { scopedSandboxIds, isSandboxScoped, sandboxIdFromPath, confinementRoots, confinedCopyParent } from './sandboxScope';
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

test('the SINGULAR token grants only sandboxes — never templates/volumes/apps/secrets', () => {
  const s = [`sandbox:${SBX}`];
  expect(scopeAllows(s, 'sandboxes', 'write')).toBe(true);   // route gate opens…
  expect(scopeAllows(s, 'templates', 'read')).toBe(false);
  expect(scopeAllows(s, 'volumes', 'read')).toBe(false);
  expect(scopeAllows(s, 'apps', 'read')).toBe(false);
  expect(scopeAllows(s, 'secrets', 'read')).toBe(false);
  expect(scopeAllows(s, 'secrets', 'write')).toBe(false);
  // The one that matters most: this is the credential injected INTO a sandbox.
  // If the short-circuit leaked `use`, a box could arm itself with an org
  // credential and read the plaintext off its own outbound request.
  expect(scopeAllows(s, 'secrets', 'use')).toBe(false);
  expect(scopeAllows(s, null, 'read')).toBe(false);          // account-level stays shut
});

test('the sandbox short-circuit cannot answer an action sandboxes never declares', () => {
  // `sandboxes:use` is not part of the grammar. The short-circuit opens the
  // sandboxes route group, so it must not become the way a nonexistent action
  // reads as granted if a future route ever asks for one.
  expect(scopeAllows([`sandbox:${SBX}`], 'sandboxes', 'use' as any)).toBe(false);
  expect(scopeAllows(['sandboxes:*'], 'sandboxes', 'use' as any)).toBe(false);
  expect(() => normalizeScopes(['sandboxes:use'])).toThrow();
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

// ── the self-delete guard ────────────────────────────────────────────────────
// A scoped key may delete its CHILDREN but never the sandbox it is scoped to.
// This is the rule that was missing when a cleanup loop scraped ids out of
// `children -o json`, picked up the parentId field, and deleted the scope root
// — which was the machine the agent was running on. The route enforces it by
// asking whether the target id is one of the scope roots, so that is what is
// pinned here.
test('the scope ROOT is identifiable as such — the delete guard depends on it', () => {
  const roots = scopedSandboxIds([`sandbox:${SBX}`]);
  expect(roots.includes(SBX)).toBe(true);        // → DELETE on it must be refused
  expect(roots.includes('sbx_a_child')).toBe(false); // → a child stays deletable
});

test('an unscoped credential is never caught by the self-delete guard', () => {
  // Deleting your own sandbox from the dashboard or with a full-access key is
  // still legitimate; the guard applies only to sandbox-scoped keys.
  expect(scopedSandboxIds(['*'])).toEqual([]);
  expect(scopedSandboxIds(undefined)).toEqual([]);
});

// ── fork / clone parenting ───────────────────────────────────────────────────
// A fork or clone by a `sandbox:<id>` key must land where that key can still
// reach it; before this a copy had no parent and the key 403'd on the id it had
// just been handed (sandboxes.scoped-fork.full.int.test.ts drives the routes).
test('a confined copy is a direct child of the scope root its source belongs to', () => {
  const roots = [SBX, 'sbx_two'];
  expect(confinedCopyParent({ id: SBX, parentId: null }, roots)).toBe(SBX);              // the root itself
  expect(confinedCopyParent({ id: 'sbx_two', parentId: SBX }, roots)).toBe('sbx_two');  // also a root: itself
  expect(confinedCopyParent({ id: 'sbx_kid', parentId: 'sbx_two' }, roots)).toBe('sbx_two'); // a child: its root,
  // never the child itself — a grandchild would be out of the one-level scope.
  expect(confinedCopyParent({ id: 'sbx_kid', parentId: 'sbx_two' }, roots)).not.toBe('sbx_kid');
  // Unreachable behind the gates; still somewhere the key can reach.
  expect(confinedCopyParent({ id: 'sbx_far', parentId: null }, roots)).toBe(SBX);
});

test('an unconfined caller gets NO parent — its copies are unchanged', () => {
  const src = { id: SBX, parentId: 'sbx_parent' };
  for (const auth of [
    undefined,
    { role: 'user', scopes: undefined },                 // a session
    { role: 'org', scopes: ['*'] },                      // a full-access key
    { role: 'org', scopes: ['sandboxes:*'] },            // org-wide sandboxes key
    { role: 'admin', scopes: [`sandbox:${SBX}`] },       // an operator is never confined
  ]) {
    expect(confinedCopyParent(src, confinementRoots(auth as any))).toBeNull();
  }
});
