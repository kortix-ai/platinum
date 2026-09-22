// The /v2 volume entitlement resolver: with nothing configured for an
// organization, it resolves to the free tier's complete, working bundle.
import { expect, test } from 'bun:test';
import { resolveVolumesEntitlement, VOLUME_TIER_DEFAULTS } from './volumesEntitlement';

test('no override and no tier resolves to the free defaults, enabled', () => {
  const ent = resolveVolumesEntitlement({ globallyEnabled: true });
  expect(ent).toEqual({ ...VOLUME_TIER_DEFAULTS.free!, tier: 'free', enabled: true, emergency_write_lock: false });
  for (const [key, value] of Object.entries(VOLUME_TIER_DEFAULTS.free!)) expect(value, key).toBeGreaterThan(0);
});
