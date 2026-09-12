// An org a user CREATED must never be labelled PERSONAL.
//
// THE BUG (reported 2026-08-01, visible in the org switcher):
//
//     Kortix                     OWNER
//     Kortix Dev                 OWNER
//     Marko Kraemer's Wor…       OWNER
//     weq        PERSONAL        OWNER      ← created by hand
//     ESSENTIA   PERSONAL        OWNER      ← created by hand
//
// "Personal" meant the org auto-created at signup, and it was detected by SLUG
// SHAPE:
//
//     personal: /^[a-z0-9-]+-[a-z0-9]{6}$/.test(r.slug)
//
// But POST /orgs builds its slug the same way — name, then a 6-char ulid tail
// for uniqueness:
//
//     const slug = name.toLowerCase()… + '-' + ulid().slice(-6)
//
// so the two are indistinguishable and EVERY hand-made org matched. The older
// orgs escaped only because their slugs predate that suffix.
//
// The fix records `metadata.personal` on the row at signup, so this is a lookup
// rather than a judgement. The fallback below exists only for rows written
// before that, and is anchored on what actually distinguishes a personal org:
// signup derives the slug from the EMAIL LOCAL-PART.

import { test, expect, describe } from 'bun:test';
import { isPersonalOrg } from './auth';

describe('recorded flag wins — no guessing', () => {
  test('metadata.personal true is personal, whatever the slug looks like', () => {
    expect(isPersonalOrg({ slug: 'anything-at-all', metadata: { personal: true } }, 'marko@kortix.ai')).toBe(true);
  });

  test('metadata.personal FALSE is respected even when the slug would match', () => {
    // The decisive case: a hand-made org whose slug happens to look personal.
    // Before the fix the regex called this personal; now the row says otherwise
    // and the row wins.
    expect(isPersonalOrg({ slug: 'marko-a1b2c3', metadata: { personal: false } }, 'marko@kortix.ai')).toBe(false);
  });

  test('unrelated metadata does not accidentally mark it personal', () => {
    expect(isPersonalOrg({ slug: 'weq-x9y8z7', metadata: { gpuEnabled: true } }, 'marko@kortix.ai')).toBe(false);
  });
});

describe('legacy rows with no recorded flag', () => {
  // THE PROD CASES, verbatim from the screenshot.
  test('a hand-made org is NOT personal, even with the ulid suffix', () => {
    for (const slug of ['weq-a1b2c3', 'essentia-x9y8z7', 'acme-inc-9f8e7d']) {
      expect(isPersonalOrg({ slug }, 'marko@kortix.ai'), slug).toBe(false);
    }
  });

  test('the signup org IS personal — slug derives from the email local-part', () => {
    expect(isPersonalOrg({ slug: 'marko-a1b2c3' }, 'marko@kortix.ai')).toBe(true);
    expect(isPersonalOrg({ slug: 'vukasin-0f9e8d' }, 'vukasin@kortix.ai')).toBe(true);
  });

  test('a near-miss on the local-part is not personal', () => {
    // Same shape, different owner — the old regex could not tell these apart.
    expect(isPersonalOrg({ slug: 'marko2-a1b2c3' }, 'marko@kortix.ai')).toBe(false);
    expect(isPersonalOrg({ slug: 'mark-a1b2c3' }, 'marko@kortix.ai')).toBe(false);
  });

  test('the suffix must be exactly 6 chars, as signup writes it', () => {
    expect(isPersonalOrg({ slug: 'marko-a1b2c' }, 'marko@kortix.ai')).toBe(false);
    expect(isPersonalOrg({ slug: 'marko-a1b2c3d' }, 'marko@kortix.ai')).toBe(false);
    expect(isPersonalOrg({ slug: 'marko' }, 'marko@kortix.ai')).toBe(false);
  });

  test('an email local-part with dots still matches — signup normalises them', () => {
    // signup: local.replace(/[^a-z0-9-]+/g, '-'), so first.last → first-last
    expect(isPersonalOrg({ slug: 'first-last-a1b2c3' }, 'first.last@kortix.ai')).toBe(true);
  });

  test('regex metacharacters in an email cannot break or widen the match', () => {
    // A local-part like `a+b` must be escaped, not treated as a quantifier —
    // otherwise a crafted address could match slugs it should not.
    expect(isPersonalOrg({ slug: 'a-b-a1b2c3' }, 'a+b@kortix.ai')).toBe(true);
    expect(isPersonalOrg({ slug: 'aab-a1b2c3' }, 'a+b@kortix.ai')).toBe(false);
    expect(() => isPersonalOrg({ slug: 'x-a1b2c3' }, 'a(b[c@kortix.ai')).not.toThrow();
  });

  test('no email ⇒ never personal, rather than guessing from shape', () => {
    // API-key callers have no user. Guessing here is what caused the bug.
    expect(isPersonalOrg({ slug: 'marko-a1b2c3' }, null)).toBe(false);
    expect(isPersonalOrg({ slug: 'marko-a1b2c3' }, '')).toBe(false);
  });

  test('a missing slug is handled', () => {
    expect(isPersonalOrg({}, 'marko@kortix.ai')).toBe(false);
    expect(isPersonalOrg({ slug: null }, 'marko@kortix.ai')).toBe(false);
  });
});
