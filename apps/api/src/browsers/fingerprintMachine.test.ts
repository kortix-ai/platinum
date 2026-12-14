// The machine a browser presents (fingerprint.ts Machine, machineFor) and where its platform comes
// from: the create's own fingerprint.platform, else the profile's pin, else
// browsers.default_platform (config.ts browserDefaultPlatform). No database: the pin's save and
// read are in profilePin.int.test.ts.
import { afterEach, expect, test } from 'bun:test';
import { fingerprintFor, machineFor, parseMachine } from './fingerprint';
import { K, REGISTRY, __setConfigValueForTest, browserDefaultPlatform, configValidationError } from '../config';

afterEach(() => __setConfigValueForTest(K.BROWSERS_DEFAULT_PLATFORM, undefined));

test('the platform: the create names it, else the profile is pinned to it, else the default', () => {
  const pin = { platform: 'linux' as const, seed: 'brw_first' };
  expect(machineFor({}, 'brw_new', 'windows')).toEqual({ seed: 'brw_new', platform: 'windows' });
  expect(machineFor({ profileId: 'bpf_1', profilePin: null }, 'brw_new', 'windows')).toEqual({ seed: 'bpf_1', platform: 'windows' });
  expect(machineFor({ profileId: 'bpf_1', profilePin: pin }, 'brw_new', 'windows')).toEqual({ seed: 'brw_first', platform: 'linux' });
  // An explicit platform wins over the pin, for this browser; the machine's seed stays the pin's.
  expect(machineFor({ profileId: 'bpf_1', profilePin: pin, fingerprint: { platform: 'mac' } }, 'brw_new', 'windows'))
    .toEqual({ seed: 'brw_first', platform: 'mac' });
  // A fingerprint that names only a place leaves the platform to the pin or the default.
  expect(machineFor({ fingerprint: { country: 'DE' } }, 'brw_new', 'mac')).toEqual({ seed: 'brw_new', platform: 'mac' });
  expect(machineFor({ profileId: 'bpf_1', profilePin: pin, fingerprint: { country: 'DE' } }, 'brw_new', 'mac').platform).toBe('linux');
  // A pin with no seed (an old profile, or one saved from a browser without a fingerprint): the profile is the seed.
  expect(machineFor({ profileId: 'bpf_1', profilePin: { platform: 'linux' } }, 'brw_new', 'windows')).toEqual({ seed: 'bpf_1', platform: 'linux' });
});

test('an old profile pinned to linux draws exactly the machine it drew before pinning existed', () => {
  // Before: fingerprintFor(profileId, input) with platform defaulting to linux. After: the
  // backfilled pin { platform: linux } with the default flipped to windows.
  for (const pid of ['bpf_a', 'bpf_b', 'bpf_c']) {
    const m = machineFor({ profileId: pid, profilePin: { platform: 'linux' } }, 'brw_x', 'windows');
    expect(fingerprintFor(m.seed, { platform: m.platform, country: 'US' })).toEqual(fingerprintFor(pid, { country: 'US' }));
  }
});

test('a stored machine is read only when it is one', () => {
  expect(parseMachine({ platform: 'windows', seed: 'brw_1' })).toEqual({ platform: 'windows', seed: 'brw_1' });
  expect(parseMachine({ platform: 'linux' })).toEqual({ platform: 'linux' });
  expect(parseMachine({ platform: 'mac', seed: '' })).toEqual({ platform: 'mac' });
  for (const bad of [null, undefined, 'linux', [], {}, { platform: 'beos' }, { platform: 1 }, { seed: 'x' }]) expect(parseMachine(bad)).toBeNull();
});

test('browsers.default_platform: linux unless set; macos reads as mac; the validator takes only platforms', () => {
  expect(browserDefaultPlatform()).toBe('linux');
  for (const [v, want] of [['windows', 'windows'], ['mac', 'mac'], ['macos', 'mac'], ['linux', 'linux']] as const) {
    __setConfigValueForTest(K.BROWSERS_DEFAULT_PLATFORM, v);
    expect(browserDefaultPlatform()).toBe(want);
  }
  // Anything else never gets in: the same check guards the admin API's write.
  expect(() => __setConfigValueForTest(K.BROWSERS_DEFAULT_PLATFORM, 'beos')).toThrow(/must be one of linux, windows, mac/);
  const def = REGISTRY[K.BROWSERS_DEFAULT_PLATFORM];
  expect(def.default).toBe('linux');
  for (const ok of ['linux', 'windows', 'mac', 'macos']) expect(configValidationError(def, ok)).toBeNull();
  for (const bad of ['Windows', 'win', '', 1, null]) expect(configValidationError(def, bad)).not.toBeNull();
});
