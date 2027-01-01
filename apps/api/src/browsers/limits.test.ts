// The pure half of the browser cost guardrails (limits.ts): reading the stored policy, the
// sandbox create body that carries it, expires_at, and the org default idle timeout's
// resolution (config.ts browserIdleTimeoutDefault), and the prices the limits carry. No database.
import { afterEach, expect, test } from 'bun:test';
import { MAX_DURATION_MAX, browserPrices, expiresAt, lifetimeCreateBody, lifetimeInputError, lifetimeView, readLifetime } from './limits';
import { K, __setConfigValueForTest, browserCamoWave3, browserIdleTimeoutDefault } from '../config';
import { quotedPrices } from '../billingFinalize';
import { BROWSER_SANDBOX } from './image';

afterEach(() => {
  __setConfigValueForTest(K.BROWSERS_DEFAULT_IDLE_TIMEOUT, undefined);
  __setConfigValueForTest(K.BROWSERS_CAMO_WAVE3, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  __setConfigValueForTest(K.TIERS, undefined);
  __setConfigValueForTest(K.RESIDENTIAL_PRICE, undefined);
  __setConfigValueForTest(K.EGRESS_PRICE, undefined);
  __setConfigValueForTest(K.BILL_STORAGE, undefined);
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

test("expires_at counts from the policy's own start, whatever the sandbox's start and stop stamps say", () => {
  const at = (iso: string) => new Date(iso);
  const policy = { maxDurationMinutes: 90, onExpire: 'pause' as const, startedMs: at('2026-12-02T10:00:00Z').getTime() };
  const made = at('2026-12-02T09:59:00Z');
  expect(expiresAt(policy, 'running', { sandboxCreatedAt: made })?.toISOString()).toBe('2026-12-02T11:30:00.000Z');
  // The sandbox's started_at and stopped_at are no input at all: a migration, a heal, a restart or
  // crash recovery stamps them, and none of those is a start the policy counts from.
  const stamped = { sandboxCreatedAt: made, startedAt: at('2026-12-02T15:00:00Z'), stoppedAt: at('2026-12-02T14:59:00Z') };
  expect(expiresAt(policy, 'running', stamped)?.toISOString()).toBe('2026-12-02T11:30:00.000Z');
  // No started_ms (a policy older than it): the sandbox's creation.
  expect(expiresAt({ ...policy, startedMs: null }, 'running', { sandboxCreatedAt: made })?.toISOString()).toBe('2026-12-02T11:29:00.000Z');
  for (const s of ['paused', 'pausing', 'resuming', 'starting', 'failed', 'deleted']) expect(expiresAt(policy, s, { sandboxCreatedAt: made })).toBeNull();
  expect(expiresAt(null, 'running', { sandboxCreatedAt: made })).toBeNull();
});

test('every read carries the policy fields, null without one', () => {
  const sbx = { sandboxCreatedAt: new Date('2026-12-02T09:59:00Z'),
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

test('the limits carry the live prices in dollars: the config defaults, then whatever the config says now', () => {
  // pricing.residential_proxy_gib_micros 8000000 and pricing.egress_gib_micros 40000. A running hour of
  // 2 vCPU, 2 GiB and 10 GB with disk metered (flags.bill_storage on, as billing.mode projects it):
  // 2 × 9 µ$/s and 2 × 3 µ$/s for 3600 s, plus 10 × 72 µ$ of disk = 87120 µ$.
  __setConfigValueForTest(K.BILL_STORAGE, true);
  expect(browserPrices()).toEqual({ residential_gib_usd: 8, egress_gib_usd: 0.04, running_hour_usd: 0.08712 });
  __setConfigValueForTest(K.RESIDENTIAL_PRICE, 6_500_000);
  __setConfigValueForTest(K.EGRESS_PRICE, 0);
  // The compute and disk prices are billing policy (config.ts BILLING_POLICY): a change is a deploy, not a config write.
  expect(browserPrices()).toEqual({ residential_gib_usd: 6.5, egress_gib_usd: 0, running_hour_usd: 0.08712 });
});

test('the running price is what billing charges: no disk while flags.bill_storage is off, as the sampler and the flushes bill none', () => {
  // The flag's own default (off): vCPU and memory only, 2 × 9 + 2 × 3 µ$/s for 3600 s = 86400 µ$.
  expect(browserPrices().running_hour_usd).toBe(0.0864);
  // The same prices billingFinalize.ts quotes any sandbox's running time at, for this size.
  const p = quotedPrices();
  expect(p.storage).toBe(0);
  const micros = (BROWSER_SANDBOX.cpu * p.cpu + (BROWSER_SANDBOX.ram_mb / 1024) * p.ram) * 3600 + BROWSER_SANDBOX.disk_gb * p.storage;
  expect(browserPrices().running_hour_usd).toBe(micros / 1_000_000);
  __setConfigValueForTest(K.BILL_STORAGE, true);
  expect(quotedPrices().storage).toBe(72);
  expect(browserPrices().running_hour_usd).toBe(0.08712);
  __setConfigValueForTest(K.BILL_STORAGE, false);
  expect(browserPrices().running_hour_usd).toBe(0.0864);
});

test('camouflage wave 3 is off by default, and an org\'s own boolean wins over the flag either way', () => {
  expect(browserCamoWave3('org_a')).toBe(false);
  expect(browserCamoWave3(null)).toBe(false);
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { camoWave3: true }, org_b: { camoWave3: false }, org_c: { residentialProxy: true } });
  expect([browserCamoWave3('org_a'), browserCamoWave3('org_b'), browserCamoWave3('org_c'), browserCamoWave3('org_d')]).toEqual([true, false, false, false]);
  __setConfigValueForTest(K.BROWSERS_CAMO_WAVE3, true);
  expect([browserCamoWave3('org_a'), browserCamoWave3('org_b'), browserCamoWave3('org_c'), browserCamoWave3('org_d'), browserCamoWave3(undefined)]).toEqual([true, false, true, true, true]);
});
