// The exit race's zone preference (browsers/exitZones.ts, config.ts exitPreferredZones): who has it, the zones it reads
// per country, and what the config takes. The race itself is tested in exitRace.test.ts (the zone preference cases).
//
// Run: cd apps/api && bun test src/browsers/exitZones.test.ts
import { afterEach, describe, expect, test } from 'bun:test';
import { __setConfigValueForTest, configValidationError, exitPreferredZones, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from '../config';
import { US_PREFERRED_EXIT_ZONES } from './exitZones';

afterEach(() => {
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  __setConfigValueForTest(K.BROWSERS_EXIT_ZONE_PREFERENCE, undefined);
  __setConfigValueForTest(K.BROWSERS_EXIT_PREFERRED_ZONES, undefined);
});

describe('who has it', () => {
  test('off by default; the flag turns every org on; an org override wins either way; patchable, a boolean', () => {
    expect(exitPreferredZones('org_a', 'us')).toBeNull();
    __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserExitZones: true } });
    expect(exitPreferredZones('org_a', 'us')?.size).toBe(US_PREFERRED_EXIT_ZONES.length);
    expect(exitPreferredZones('org_b', 'us')).toBeNull();
    __setConfigValueForTest(K.BROWSERS_EXIT_ZONE_PREFERENCE, true);
    __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserExitZones: false } });
    expect([exitPreferredZones('org_a', 'US'), exitPreferredZones('org_b', 'US')?.has('America/Chicago'), exitPreferredZones(null, 'US')?.has('America/New_York')])
      .toEqual([null, true, true]);
    expect(ORG_OVERRIDE_PATCH_FIELDS.has('browserExitZones')).toBe(true);
    expect(configValidationError(REGISTRY[K.ORG_OVERRIDES], { org_a: { browserExitZones: 'yes' } })).toContain('browserExitZones must be a boolean');
  });

  test('a country with no list, or no country, has no preference; the country is matched in either case', () => {
    __setConfigValueForTest(K.BROWSERS_EXIT_ZONE_PREFERENCE, true);
    expect(exitPreferredZones('org_a', 'de')).toBeNull();
    expect(exitPreferredZones('org_a', null)).toBeNull();
    expect(exitPreferredZones('org_a', 'us')).toEqual(exitPreferredZones('org_a', 'US'));
    __setConfigValueForTest(K.BROWSERS_EXIT_PREFERRED_ZONES, { DE: ['Europe/Berlin'] });
    expect([...(exitPreferredZones('org_a', 'de') ?? [])]).toEqual(['Europe/Berlin']);
    expect(exitPreferredZones('org_a', 'us')).toBeNull();
  });
});

describe('the zones', () => {
  test('the default is the United States\' Eastern and Central zones, and no zone west of them', () => {
    expect(US_PREFERRED_EXIT_ZONES).toContain('America/New_York');
    expect(US_PREFERRED_EXIT_ZONES).toContain('America/Chicago');
    for (const west of ['America/Los_Angeles', 'America/Denver', 'America/Phoenix', 'America/Boise', 'America/Anchorage', 'Pacific/Honolulu']) {
      expect(US_PREFERRED_EXIT_ZONES).not.toContain(west);
    }
    expect(configValidationError(REGISTRY[K.BROWSERS_EXIT_PREFERRED_ZONES], REGISTRY[K.BROWSERS_EXIT_PREFERRED_ZONES].default)).toBeNull();
  });

  test('the config takes upper-case countries and lists of IANA zone names only', () => {
    const v = (x: unknown) => configValidationError(REGISTRY[K.BROWSERS_EXIT_PREFERRED_ZONES], x);
    expect(v({ US: ['America/North_Dakota/New_Salem', 'America/Indiana/Tell_City'] })).toBeNull();
    expect(v({ us: ['America/New_York'] })).toContain('not an upper-case');
    expect(v({ US: [] })).toContain('1 to 64');
    expect(v({ US: ['UTC'] })).toContain('not an IANA zone name');
    expect(v({ US: ['America/A/B/C'] })).toContain('not an IANA zone name');
    expect(v(['America/New_York'])).toContain('must be an OBJECT');
  });
});
