// Which browsers may receive a Platinum session cookie.
//
// Reported 2026-08-01: clicking "Continue with Google" on a PREVIEW deployment
// returned `Invalid origin`. TRUSTED_ORIGINS listed only platinum.dev,
// api.platinum.dev and localhost, so a preview on any other host was refused
// before the OAuth round-trip started.
//
// These assertions run Better Auth's OWN matcher, not a reimplementation of it.
// The wildcard behaviour is a property of the library version we ship (1.6.24
// matches a pattern containing '*' via wildcardMatch); testing our own copy of
// the rule would prove nothing about what the running server accepts.
//
// The negative cases carry the weight. This list decides who can be handed a
// session, so the failure that matters is not "a preview is refused" — it is
// "some other site is allowed".

import { test, expect, describe } from 'bun:test';
// Not an exported subpath, so this reaches the shipped file directly. That is
// deliberate: the point is to assert against the matcher the RUNNING SERVER
// uses, and a hand-rolled copy of the rule would prove nothing.
// @ts-expect-error — no .d.ts for this internal path; the runtime export is
// what we are asserting against.
import { matchesOriginPattern } from '../../node_modules/better-auth/dist/auth/trusted-origins.mjs';
import { TRUSTED_ORIGINS } from './index';

const trusted = (url: string) => TRUSTED_ORIGINS.some((p) => matchesOriginPattern(url, p));

describe('previews', () => {
  test('THE REPORTED CASE: a platinum.dev preview subdomain is trusted', () => {
    expect(trusted('https://preview-abc123.platinum.dev')).toBe(true);
    expect(trusted('https://platinum-git-some-branch.platinum.dev')).toBe(true);
  });

  test('the apex and the api host still work', () => {
    expect(trusted('https://platinum.dev')).toBe(true);
    expect(trusted('https://api.platinum.dev')).toBe(true);
  });

  test('local dev still works', () => {
    expect(trusted('http://localhost:3000')).toBe(true);
    expect(trusted('http://localhost:5173')).toBe(true);
  });
});

describe('the wildcard must not be a hole', () => {
  test('a lookalike apex is NOT trusted', () => {
    // The classic mistake is a pattern that also matches an attacker-registered
    // domain ending in the same string.
    for (const bad of [
      'https://platinum.dev.evil.com',
      'https://notplatinum.dev',
      'https://evil-platinum.dev',
      'https://platinum-dev.com',
    ]) {
      expect(trusted(bad), bad).toBe(false);
    }
  });

  test('the preview HOST is not trusted wholesale', () => {
    // Trusting the domain a preview happens to live on would trust every app
    // deployed there. Previews are reached via a platinum.dev subdomain.
    for (const bad of [
      'https://platinum-abc.vercel.app',
      'https://anything.vercel.app',
      'https://someone-elses-app.vercel.app',
    ]) {
      expect(trusted(bad), bad).toBe(false);
    }
  });

  test('plain http against the real domain is not trusted', () => {
    expect(trusted('http://platinum.dev')).toBe(false);
    expect(trusted('http://preview.platinum.dev')).toBe(false);
  });

  test('a deeper subdomain still belongs to us', () => {
    // *.platinum.dev is ours whatever the depth; this is intentional, not a gap.
    expect(trusted('https://a.b.platinum.dev')).toBe(true);
  });
});
