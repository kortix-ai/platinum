// The org tag on a build-context key (buildContextKey.ts): deterministic per
// (org, ulid) under one PT_BAUTH_SECRET, different for every other org or
// secret, and never minted from the published dev root in production.
// Run: `bun test src/buildContextKey.test.ts`
import { afterEach, expect, test } from 'bun:test';
import {
  LEGACY_CONTEXT_RE, TAGGED_CONTEXT_RE, buildContextTag, isForeignBuildContextKey, mintBuildContextKey,
} from './buildContextKey';

const ULID = '01JDZ8Q3S7M5X2N4P6R8T0V1W3';
const saved = { s: process.env.PT_BAUTH_SECRET, p: process.env.PT_PRODUCTION };
afterEach(() => {
  if (saved.s === undefined) delete process.env.PT_BAUTH_SECRET; else process.env.PT_BAUTH_SECRET = saved.s;
  if (saved.p === undefined) delete process.env.PT_PRODUCTION; else process.env.PT_PRODUCTION = saved.p;
});

test('a minted key is the tagged shape, not the legacy one, and the same for the same org and ulid', () => {
  process.env.PT_BAUTH_SECRET = 'k'.repeat(64);
  const key = mintBuildContextKey('org_a', ULID);
  expect(key).toBe(`build-contexts/${ULID}-${buildContextTag('org_a', ULID)}.tar.gz`);
  expect(TAGGED_CONTEXT_RE.test(key)).toBe(true);
  expect(LEGACY_CONTEXT_RE.test(key)).toBe(false);
  expect(mintBuildContextKey('org_a', ULID)).toBe(key);
  expect(mintBuildContextKey('org_a')).not.toBe(mintBuildContextKey('org_a'));   // a fresh ulid each time
});

test('the tag binds the org and the secret', () => {
  process.env.PT_BAUTH_SECRET = 'k'.repeat(64);
  const a = buildContextTag('org_a', ULID);
  expect(buildContextTag('org_b', ULID)).not.toBe(a);
  expect(buildContextTag('org_a', '01JDZ8Q3S7M5X2N4P6R8T0V1W4')).not.toBe(a);
  // Any other org string is another tag, even one a trailing ':' away.
  expect(buildContextTag('org_a:', ULID)).not.toBe(a);
  process.env.PT_BAUTH_SECRET = 'j'.repeat(64);
  expect(buildContextTag('org_a', ULID)).not.toBe(a);
});

test('only another org\'s tagged key is foreign; admins and untagged keys pass', () => {
  const key = mintBuildContextKey('org_a', ULID);
  expect(isForeignBuildContextKey({ orgId: 'org_a', role: 'org' }, key)).toBe(false);
  expect(isForeignBuildContextKey({ orgId: 'org_b', role: 'org' }, key)).toBe(true);
  expect(isForeignBuildContextKey({ orgId: undefined, role: 'org' }, key)).toBe(true);
  expect(isForeignBuildContextKey({ orgId: 'org_b', role: 'admin' }, key)).toBe(false);
  for (const k of [`build-contexts/${ULID}.tar.gz`, 'build-contexts/x', `build-contexts/${ULID}-0123456789ABCDEF.tar.gz`]) {
    expect(isForeignBuildContextKey({ orgId: 'org_b', role: 'org' }, k)).toBe(false);
  }
});

test('production with no PT_BAUTH_SECRET refuses to mint or check a tag', () => {
  delete process.env.PT_BAUTH_SECRET;
  process.env.PT_PRODUCTION = '1';
  expect(() => mintBuildContextKey('org_a', ULID)).toThrow('PT_BAUTH_SECRET is required');
  delete process.env.PT_PRODUCTION;
  expect(TAGGED_CONTEXT_RE.test(mintBuildContextKey('org_a', ULID))).toBe(true);   // dev/test root
});
