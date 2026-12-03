// A browser's maximum run time rides on its sandbox as metadata.browser_lifetime
// (browsers/limits.ts), and only the browsers service may write it: a caller's is dropped on
// every create, fork and clone, a copy never carries the source's, and the browsers service's
// create (the one carrying the in-process service channel) keeps it only in its exact shape.
//
// Run: `bun test src/api/sandboxes.browser-lifetime.test.ts`
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as sandboxes from './sandboxes';
import { LIFETIME_KEY, dropLifetime, serviceLifetime } from '../browsers/lifetimeKey';

const POLICY = { max_duration_minutes: 30, on_expire: 'pause' as const, started_ms: 1_764_000_000_000 };

test('a caller\'s browser_lifetime is dropped, every other key kept', () => {
  expect(dropLifetime({ [LIFETIME_KEY]: POLICY, team: 'growth' })).toEqual({ team: 'growth' });
});

test('a copy of a browser\'s sandbox does not carry its policy: a copy is no browser', () => {
  expect(sandboxes.carriedMetadata({ [LIFETIME_KEY]: POLICY, team: 'growth' })).toEqual({ team: 'growth' });
});

test('the browsers service\'s create keeps the policy only in the shape limits.ts writes', () => {
  expect(serviceLifetime({ metadata: { [LIFETIME_KEY]: POLICY } })).toEqual(POLICY);
  for (const bad of [
    { ...POLICY, max_duration_minutes: 0 }, { ...POLICY, max_duration_minutes: 10_081 }, { ...POLICY, max_duration_minutes: '30' },
    { ...POLICY, on_expire: 'stop' }, { ...POLICY, started_ms: -1 }, { ...POLICY, started_ms: 1.5 }, { max_duration_minutes: 30 }, [], 'x',
  ]) expect(serviceLifetime({ metadata: { [LIFETIME_KEY]: bad } })).toBeNull();
  expect(serviceLifetime({})).toBeNull();
  expect(serviceLifetime(null)).toBeNull();
});

// The create route itself needs hosts to run, so its two steps are pinned in its source: the
// metadata transform drops a caller's key, and the handler puts the body's back only on a request
// that carries the service channel.
test('the create drops it from caller metadata and restores it only under the service channel', () => {
  const src = readFileSync(join(import.meta.dir, 'sandboxes.ts'), 'utf8');
  expect(src).toContain('return dropLifetime(stripReservedMetadata(m as Record<string, unknown>));');
  expect(src).toMatch(/const serviceMeta = serviceMetadataOf\(c\);[\s\S]{0,400}const lifetime = serviceMeta \? serviceLifetime\(createJson\) : null;/);
});
