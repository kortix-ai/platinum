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

test('a create with max_duration_minutes carries the policy and its clock start on its sandbox; pause is the default', () => {
  expect(lifetimeCreateBody({})).toEqual({});
  expect(lifetimeCreateBody({ max_duration_minutes: 30 }, 1000)).toEqual({ metadata: { browser_lifetime: { max_duration_minutes: 30, on_expire: 'pause', started_ms: 1000 } } });
  expect(lifetimeCreateBody({ max_duration_minutes: 5, on_expire: 'delete' }, 2000)).toEqual({ metadata: { browser_lifetime: { max_duration_minutes: 5, on_expire: 'delete', started_ms: 2000 } } });
  expect(lifetimeInputError({ on_expire: 'delete' })).toBe('on_expire needs max_duration_minutes');
  expect(lifetimeInputError({ max_duration_minutes: 5 })).toBeNull();
});

test('a stored policy is read only when it is one: anything a caller could PATCH in reads as none', () => {
  expect(readLifetime({ max_duration_minutes: 60, on_expire: 'delete', started_ms: 5 })).toEqual({ maxDurationMinutes: 60, onExpire: 'delete', startedMs: 5 });
  expect(readLifetime({ max_duration_minutes: 60, started_ms: '5' })).toEqual({ maxDurationMinutes: 60, onExpire: 'pause', startedMs: null });
  for (const bad of [null, undefined, 'x', [], {}, { max_duration_minutes: '60' }, { max_duration_minutes: 0 },
    { max_duration_minutes: MAX_DURATION_MAX + 1 }, { max_duration_minutes: 1.5 }]) {
    expect(readLifetime(bad)).toBeNull();
  }
});

test("expires_at counts from the policy's own start, not from every re-stamp of started_at", () => {
  const at = (iso: string) => new Date(iso);
  const policy = { maxDurationMinutes: 90, onExpire: 'pause' as const, startedMs: at('2026-12-02T10:00:00Z').getTime() };
  const made = at('2026-12-02T09:59:00Z');
  // The create: started_ms.
  expect(expiresAt(policy, 'running', { startedAt: at('2026-12-02T10:00:05Z'), stoppedAt: null, sandboxCreatedAt: made })?.toISOString())
    .toBe('2026-12-02T11:30:00.000Z');
  // A live migration, a failed stop or a re-start re-stamps started_at with no completed stop: nothing moves.
  expect(expiresAt(policy, 'running', { startedAt: at('2026-12-02T11:20:00Z'), stoppedAt: null, sandboxCreatedAt: made })?.toISOString())
    .toBe('2026-12-02T11:30:00.000Z');
  expect(expiresAt(policy, 'running', { startedAt: at('2026-12-02T11:20:00Z'), stoppedAt: at('2026-12-01T08:00:00Z'), sandboxCreatedAt: made })?.toISOString())
    .toBe('2026-12-02T11:30:00.000Z');
  // A wake from paused: a completed stop after started_ms, then a start. Its clock starts at that start.
  expect(expiresAt(policy, 'running', { startedAt: at('2026-12-02T15:00:00Z'), stoppedAt: at('2026-12-02T11:31:00Z'), sandboxCreatedAt: made })?.toISOString())
    .toBe('2026-12-02T16:30:00.000Z');
  // No started_ms (a policy older than it): the sandbox's creation, never started_at.
  expect(expiresAt({ ...policy, startedMs: null }, 'running', { startedAt: at('2026-12-02T11:00:00Z'), sandboxCreatedAt: made })?.toISOString())
    .toBe('2026-12-02T11:29:00.000Z');
  for (const s of ['paused', 'pausing', 'resuming', 'starting', 'failed', 'deleted']) expect(expiresAt(policy, s, { startedAt: made, sandboxCreatedAt: made })).toBeNull();
  expect(expiresAt(null, 'running', { startedAt: made, sandboxCreatedAt: made })).toBeNull();
});

test('every read carries the policy fields, null without one', () => {
  const sbx = { startedAt: new Date('2026-12-02T10:00:03Z'), stoppedAt: null, sandboxCreatedAt: new Date('2026-12-02T09:59:00Z'),
    lifetime: { max_duration_minutes: 15, on_expire: 'delete', started_ms: Date.parse('2026-12-02T10:00:00Z') } };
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
