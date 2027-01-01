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

// An explicit start of a browser's sandbox starts its maximum run time's clock again: both start
// claims carry the restart (lifetimeKey.ts clockRestartSql), and nothing else in the route does.
test('the /start and /resume claims, and only they, restart a browser\'s clock', () => {
  const src = readFileSync(join(import.meta.dir, 'sandboxes.ts'), 'utf8');
  const claims = src.match(/lifecycle_claimed_at = NOW\(\), \$\{clockRestartSql\(\)\}/g) ?? [];
  expect(claims).toHaveLength(2);
  const start = src.indexOf(".post('/:id/start'");
  const resume = src.indexOf(".post('/:id/resume'");
  // Each route's claim and refusals sit within its first 16k characters (the start handler grew a resume variant).
  const at = [...src.matchAll(/\$\{clockRestartSql\(\)\}/g)].map((m) => m.index!);
  expect(at.filter((i) => i > start && i < start + 16_000)).toHaveLength(1);
  expect(at.filter((i) => i > resume && i < resume + 16_000)).toHaveLength(1);
  // ...and both refuse while the expiry sweep holds a pending delete of the browser.
  expect(src.match(/deleted_at IS NULL AND \$\{notDeletingSql\(\)\}/g) ?? []).toHaveLength(2);
  // A claim lost to that mark answers 409 sandbox_deleting, before the in_progress answer of a start in flight.
  for (const [route, inProgress] of [
    [start, "?? c.json({ error: 'start already in progress', code: 'in_progress' }, 409)"],
    [resume, "?? c.json({ error: 'resume already in progress', code: 'in_progress' }, 409)"],
  ] as const) {
    const body = src.slice(route, route + 16_000);
    const deleting = body.indexOf('if (await browserDeleting(db, id)) return c.json(SANDBOX_DELETING, 409);');
    expect(deleting).toBeGreaterThan(-1);
    expect(body.indexOf(inProgress)).toBeGreaterThan(deleting);
  }
});
