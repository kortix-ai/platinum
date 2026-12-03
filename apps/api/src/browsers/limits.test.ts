// The pure half of the browser cost guardrails (limits.ts): reading the stored policy, the
// sandbox create body that carries it, expires_at, and the org default idle timeout's
// resolution (config.ts browserIdleTimeoutDefault). No database.
import { afterEach, expect, test } from 'bun:test';
import { MAX_DURATION_MAX, expiresAt, lifetimeCreateBody, lifetimeInputError, lifetimeView, readLifetime } from './limits';
import { K, __setConfigValueForTest, browserIdleTimeoutDefault } from '../config';

afterEach(() => {
  __setConfigValueForTest(K.BROWSERS_DEFAULT_IDLE_TIMEOUT, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  __setConfigValueForTest(K.TIERS, undefined);
});

test('a create with max_duration_minutes carries the policy on its sandbox; pause is the default', () => {
  expect(lifetimeCreateBody({})).toEqual({});
  expect(lifetimeCreateBody({ max_duration_minutes: 30 })).toEqual({ metadata: { browser_lifetime: { max_duration_minutes: 30, on_expire: 'pause' } } });
  expect(lifetimeCreateBody({ max_duration_minutes: 5, on_expire: 'delete' })).toEqual({ metadata: { browser_lifetime: { max_duration_minutes: 5, on_expire: 'delete' } } });
  expect(lifetimeInputError({ on_expire: 'delete' })).toBe('on_expire needs max_duration_minutes');
  expect(lifetimeInputError({ max_duration_minutes: 5 })).toBeNull();
});

test('a stored policy is read only when it is one: anything a caller could PATCH in reads as none', () => {
  expect(readLifetime({ max_duration_minutes: 60, on_expire: 'delete' })).toEqual({ maxDurationMinutes: 60, onExpire: 'delete' });
  expect(readLifetime({ max_duration_minutes: 60 })).toEqual({ maxDurationMinutes: 60, onExpire: 'pause' });
  for (const bad of [null, undefined, 'x', [], {}, { max_duration_minutes: '60' }, { max_duration_minutes: 0 },
    { max_duration_minutes: MAX_DURATION_MAX + 1 }, { max_duration_minutes: 1.5 }]) {
    expect(readLifetime(bad)).toBeNull();
  }
});

test('expires_at is the latest start plus the duration while the browser runs, and null otherwise', () => {
  const policy = { maxDurationMinutes: 90, onExpire: 'pause' as const };
  const started = new Date('2026-12-02T10:00:00Z');
  const made = new Date('2026-12-02T09:00:00Z');
  expect(expiresAt(policy, 'running', started, made)?.toISOString()).toBe('2026-12-02T11:30:00.000Z');
  expect(expiresAt(policy, 'unresponsive', started, made)?.toISOString()).toBe('2026-12-02T11:30:00.000Z');
  // A sandbox that never recorded a start counts from its creation, as auto-stop does.
  expect(expiresAt(policy, 'running', null, made)?.toISOString()).toBe('2026-12-02T10:30:00.000Z');
  for (const s of ['paused', 'pausing', 'resuming', 'starting', 'failed', 'deleted']) expect(expiresAt(policy, s, started, made)).toBeNull();
  expect(expiresAt(null, 'running', started, made)).toBeNull();
});

test('every read carries the policy fields, null without one', () => {
  const sbx = { startedAt: new Date('2026-12-02T10:00:00Z'), sandboxCreatedAt: new Date('2026-12-02T09:59:00Z'),
    lifetime: { max_duration_minutes: 15, on_expire: 'delete' } };
  expect(lifetimeView(sbx, 'running')).toEqual({ max_duration_minutes: 15, on_expire: 'delete', expires_at: '2026-12-02T10:15:00.000Z' });
  expect(lifetimeView(sbx, 'paused')).toEqual({ max_duration_minutes: 15, on_expire: 'delete', expires_at: null });
  expect(lifetimeView(null, 'starting')).toEqual({ max_duration_minutes: null, on_expire: null, expires_at: null });
});

test('the default idle timeout: the org override wins, then its tier, then the global key, which is 0', () => {
  expect(browserIdleTimeoutDefault('org_a')).toBe(0);
  __setConfigValueForTest(K.BROWSERS_DEFAULT_IDLE_TIMEOUT, 30);
  expect(browserIdleTimeoutDefault('org_a')).toBe(30);
  __setConfigValueForTest(K.TIERS, { pro: { browserIdleTimeoutMinutes: 15 } });
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { tier: 'pro' }, org_b: { tier: 'pro', browserIdleTimeoutMinutes: 0 }, org_c: { browserIdleTimeoutMinutes: 99999 } });
  expect(browserIdleTimeoutDefault('org_a')).toBe(15);
  // 0 is a real value: never, under a tier that pauses.
  expect(browserIdleTimeoutDefault('org_b')).toBe(0);
  // Never above the create's own ceiling.
  expect(browserIdleTimeoutDefault('org_c')).toBe(43200);
  expect(browserIdleTimeoutDefault('org_unlisted')).toBe(30);
});
