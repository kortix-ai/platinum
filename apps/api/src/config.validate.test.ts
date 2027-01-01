// Config SHAPE validation. Before this existed, `type:'json'` was accepted on
// the sole test "non-null object", and numbers were only range-checked — so the
// money keys could be stored structurally broken and the damage only showed up
// as a wrong charge. Each case below is a value that WAS accepted and did harm:
//
//   billing.credit_packs bonus_pct:"oops"  → credit = usd × (1 + NaN/100) = NaN
//                                            → charge $10, grant 0, webhook 200s,
//                                              Stripe never retries. Money gone.
//   billing.credit_packs bonus_pct:1e9     → $10 charge grants $100,000,010.
//   pricing.*_micros 0.4                   → every emit does Math.round() → 0,
//                                            so that resource bills FREE fleet-wide.
//   billing.trial_credit_usd 100000        → $100k granted to every new signup.
//
// The packs, the custom amount and the prices are now code constants
// (BILLING_POLICY), not settable keys, so their validators are exercised
// directly and every shipped constant must pass its own validator.
// Runtime write/cache boundaries live in config.validation-boundary.test.ts,
// including invalid persisted rows retaining their last known good value.
//
// Run: `bun test src/config.validate.test.ts`
import { test, expect, describe } from 'bun:test';
import {
  REGISTRY, K, ORG_OVERRIDE_PATCH_FIELDS, configValidationError, cfgJson, cfgNumber, cfgString, isBillingPolicyKey,
  validateCreditPacks, validateCustomAmount, validateOrgIdList, validateMicrosPrice,
  validateTierLadder, validateTierMode,
} from './config';
import { validateMeteringSource } from './openmeter/meteringSource';

type Validator = (v: unknown) => string | null;
const PACKS: Validator = validateCreditPacks;
const CUSTOM: Validator = validateCustomAmount;

// A registry key is validated the way setConfig does (coarse type/bounds + the
// key's own shape validator), so those tests exercise the exact production
// path. A code constant has no registry entry; its validator is called directly.
const check = (key: string | Validator, v: unknown) =>
  typeof key === 'function' ? key(v) : configValidationError(REGISTRY[key], v);
const ok = (key: string | Validator, v: unknown) => expect(check(key, v)).toBeNull();
const bad = (key: string | Validator, v: unknown) => {
  const why = check(key, v);
  const label = typeof key === 'function' ? key.name || 'validator' : key;
  expect(why, `expected ${label}=${JSON.stringify(v)} to be REJECTED`).not.toBeNull();
  expect(typeof why).toBe('string');
  return why as string;
};

test('wait sampling is off by default and bounds activation expiry through the real registry validator', () => {
  const key = 'flags.db_wait_sampling_until_ms';
  expect(REGISTRY[key]?.default).toBe(0);
  ok(key, 0); ok(key, Date.now() + 59000);
  bad(key, Date.now() + 3600001); bad(key, 1.5); bad(key, -1); bad(key, '20000');
});

describe('billing.credit_packs', () => {
  test('accepts the shipped default and a valid bonus', () => {
    ok(PACKS, cfgJson(K.CREDIT_PACKS));
    ok(PACKS, [{ id: 'starter', usd: 10 }, { id: 'pro', usd: 50, bonus_pct: 10 }]);
    ok(PACKS, []);                                    // empty list = no packs offered
    ok(PACKS, [{ id: 'a', usd: 0.5, bonus_pct: 0 }]);  // sub-dollar pack, 0% bonus
    ok(PACKS, [{ id: 'a', usd: 10, bonus_pct: 100 }]); // 100% is the top of the range
  });

  test('rejects a non-array (an object of packs was silently accepted before)', () => {
    bad(PACKS, { starter: { usd: 10 } });
    bad(PACKS, 'starter');
    bad(PACKS, null);
    bad(PACKS, 10);
  });

  test('rejects bonus_pct:"oops" — the proven charge-and-grant-nothing bug', () => {
    bad(PACKS, [{ id: 'starter', usd: 10, bonus_pct: 'oops' }]);
  });

  test('rejects bonus_pct:-200 (grant less than paid) and 1e9 (grant a fortune)', () => {
    bad(PACKS, [{ id: 'a', usd: 10, bonus_pct: -200 }]);
    bad(PACKS, [{ id: 'a', usd: 10, bonus_pct: 1e9 }]);
  });

  test('rejects non-finite bonus_pct (NaN / Infinity round-trip via jsonb as null)', () => {
    bad(PACKS, [{ id: 'a', usd: 10, bonus_pct: null }]);
    bad(PACKS, [{ id: 'a', usd: 10, bonus_pct: true }]);
    bad(PACKS, [{ id: 'a', usd: 10, bonus_pct: [5] }]);
  });

  test('rejects a duplicate pack id (which pack was bought becomes ambiguous)', () => {
    bad(PACKS, [{ id: 'pro', usd: 50 }, { id: 'pro', usd: 200 }]);
  });

  test('rejects a missing/empty/non-string id', () => {
    bad(PACKS, [{ usd: 10 }]);
    bad(PACKS, [{ id: '', usd: 10 }]);
    bad(PACKS, [{ id: '   ', usd: 10 }]);
    bad(PACKS, [{ id: 42, usd: 10 }]);
  });

  test('rejects a bad usd: string, zero, negative, NaN, missing', () => {
    bad(PACKS, [{ id: 'a', usd: '10' }]);
    bad(PACKS, [{ id: 'a', usd: 0 }]);
    bad(PACKS, [{ id: 'a', usd: -10 }]);
    bad(PACKS, [{ id: 'a', usd: NaN }]);
    bad(PACKS, [{ id: 'a' }]);
  });

  test('rejects a non-object entry, including a nested array', () => {
    bad(PACKS, [null]);
    bad(PACKS, ['starter']);
    bad(PACKS, [[{ id: 'a', usd: 10 }]]);
  });

  test('rejects an invalid later entry after a valid pack', () => {
    bad(PACKS, [{ id: 'a', usd: 10 }, { id: 'b', usd: -1 }]);
  });

  test('the validator is total — never throws on hostile input', () => {
    for (const v of [undefined, Symbol.iterator, () => 1, new Map(), 0n]) {
      expect(validateCreditPacks(v)).not.toBeNull();
    }
    const cyclic: any = [{ id: 'a', usd: 10 }]; cyclic.self = cyclic;
    expect(validateCreditPacks(cyclic)).toBeNull();
  });
});

describe('billing.custom_amount', () => {
  test('accepts the shipped default and a disabled config', () => {
    ok(CUSTOM, cfgJson(K.CUSTOM_AMOUNT));
    ok(CUSTOM, { enabled: false, min_usd: 5, max_usd: 1000 });
    ok(CUSTOM, { enabled: true, min_usd: 5, max_usd: 5 }); // equal bounds = single amount
  });

  test('rejects a non-boolean enabled, a non-positive min, and max < min', () => {
    bad(CUSTOM, { enabled: 'true', min_usd: 5, max_usd: 10 });
    bad(CUSTOM, { enabled: true, min_usd: 0, max_usd: 10 });
    bad(CUSTOM, { enabled: true, min_usd: -5, max_usd: 10 });
    bad(CUSTOM, { enabled: true, min_usd: 100, max_usd: 10 });
  });

  test('rejects non-finite / missing / string bounds and a non-object', () => {
    bad(CUSTOM, { enabled: true, min_usd: '5', max_usd: 10 });
    bad(CUSTOM, { enabled: true, min_usd: 5, max_usd: Infinity });
    bad(CUSTOM, { enabled: true, min_usd: 5 });
    bad(CUSTOM, [{ enabled: true, min_usd: 5, max_usd: 10 }]);
    bad(CUSTOM, 'enabled');
  });

  test('the validator is total', () => {
    for (const v of [undefined, null, 0, () => 1]) expect(validateCustomAmount(v)).not.toBeNull();
  });
});

describe('limits.org_overrides product grants', () => {
  test('the apps grant is a boolean or a non-negative number', () => {
    ok(K.ORG_OVERRIDES, { org_a: { apps: true } });
    ok(K.ORG_OVERRIDES, { org_a: { apps: 3 } });
    for (const badValue of ['true', -1, null, {}, []]) {
      bad(K.ORG_OVERRIDES, { org_a: { apps: badValue } });
    }
  });

  test('fields a retired product left behind are still accepted as stored', () => {
    ok(K.ORG_OVERRIDES, { org_a: { sharedVolumes: true, localVolumeMaxCount: 3 } });
  });

  // residentialGrants.ts reads anything but a boolean as "no override", so a
  // number here would look applied and change nothing.
  test('the residential proxy grant is a boolean and nothing else, and patchable', () => {
    ok(K.ORG_OVERRIDES, { org_a: { residentialProxy: true } });
    ok(K.ORG_OVERRIDES, { org_a: { residentialProxy: false, tier: 'pro' } });
    for (const badValue of [1, 0, 'true', null, {}, []]) {
      expect(bad(K.ORG_OVERRIDES, { org_a: { residentialProxy: badValue } })).toContain('residentialProxy must be a boolean');
    }
    expect(ORG_OVERRIDE_PATCH_FIELDS.has('residentialProxy')).toBe(true);
  });

  // browserCamoWave3 reads anything but a boolean as "no override" (the flag decides).
  test('the camouflage wave 3 grant is a boolean and nothing else, and patchable', () => {
    ok(K.ORG_OVERRIDES, { org_a: { camoWave3: true } });
    ok(K.ORG_OVERRIDES, { org_a: { camoWave3: false, residentialProxy: true } });
    for (const badValue of [1, 0, 'true', null, {}, []]) {
      expect(bad(K.ORG_OVERRIDES, { org_a: { camoWave3: badValue } })).toContain('camoWave3 must be a boolean');
    }
    expect(ORG_OVERRIDE_PATCH_FIELDS.has('camoWave3')).toBe(true);
  });

  // browserCamoWave reads camoWave4 the same way: a boolean, or no override.
  test('the camouflage wave 4 grant is a boolean and nothing else, and patchable', () => {
    ok(K.ORG_OVERRIDES, { org_a: { camoWave4: true } });
    ok(K.ORG_OVERRIDES, { org_a: { camoWave4: false, camoWave3: true } });
    for (const badValue of [1, 0, 'true', null, {}, []]) {
      expect(bad(K.ORG_OVERRIDES, { org_a: { camoWave4: badValue } })).toContain('camoWave4 must be a boolean');
    }
    expect(ORG_OVERRIDE_PATCH_FIELDS.has('camoWave4')).toBe(true);
  });

  // residentialGrants.ts reads a provider name; the shape only, so a name a newer
  // control plane knows never invalidates every org's overrides here.
  test('the residential provider override is a provider name, and patchable', () => {
    ok(K.ORG_OVERRIDES, { org_a: { residentialProvider: 'brightdata' } });
    ok(K.ORG_OVERRIDES, { org_a: { residentialProvider: 'someday2', residentialProxy: true } });
    for (const badValue of [true, 1, '', 'Bright Data', 'iproyal,brightdata', '9lives', null, {}]) {
      expect(bad(K.ORG_OVERRIDES, { org_a: { residentialProvider: badValue } })).toContain('residentialProvider must be a provider name');
    }
    expect(ORG_OVERRIDE_PATCH_FIELDS.has('residentialProvider')).toBe(true);
  });

  // orgMaxRunners reads a non-negative integer; a string would read as absent.
  test('the runner cap is a number, and patchable', () => {
    ok(K.ORG_OVERRIDES, { org_a: { maxRunners: 40 } });
    ok(K.ORG_OVERRIDES, { org_a: { maxRunners: 0 } });
    bad(K.ORG_OVERRIDES, { org_a: { maxRunners: 'many' } });
    expect(ORG_OVERRIDE_PATCH_FIELDS.has('maxRunners')).toBe(true);
  });
});

describe('runners.host_pool', () => {
  test('empty (the general fleet) or a pool name', () => {
    for (const v of ['', 'general', 'fast', 'ci-9950x']) ok(K.RUNNERS_HOST_POOL, v);
    for (const v of ['Fast', '-fast', 'a'.repeat(33), 'fast pool', 3]) bad(K.RUNNERS_HOST_POOL, v);
  });
});

describe('billing.enforce_org_allowlist', () => {
  test('accepts an empty list and well-formed org ids', () => {
    ok(K.ENFORCE_ORG_ALLOWLIST, []);
    ok(K.ENFORCE_ORG_ALLOWLIST, ['org_01KVTQTXW6J0S00TJ35PTXVB2Y', 'org-with-dash', 'org_pool_warm_internal']);
  });

  test('rejects a non-array, non-string entries, and anything SQL-shaped', () => {
    bad(K.ENFORCE_ORG_ALLOWLIST, { org_a: true });
    bad(K.ENFORCE_ORG_ALLOWLIST, 'org_a');
    bad(K.ENFORCE_ORG_ALLOWLIST, ['org_a', 42]);
    bad(K.ENFORCE_ORG_ALLOWLIST, [null]);
    // The allowlist is interpolated into a Postgres array literal by the reaper
    // and the blast-radius preview; a comma/quote/brace must never be storable.
    bad(K.ENFORCE_ORG_ALLOWLIST, ["org_a','org_b"]);
    bad(K.ENFORCE_ORG_ALLOWLIST, ['org_a,org_b']);
    bad(K.ENFORCE_ORG_ALLOWLIST, ['org_a}']);
    bad(K.ENFORCE_ORG_ALLOWLIST, ['']);
    bad(K.ENFORCE_ORG_ALLOWLIST, ['org a']);
  });

  test('the validator is total', () => {
    for (const v of [undefined, null, 5]) expect(() => validateOrgIdList(v as any)).not.toThrow();
  });
});

describe('pricing.*_micros must be whole µ$', () => {
  // The prices are code constants now; each carries the validator its unit
  // implies, and the shipped value has to pass it (see the BILLING_POLICY test).
  const PRICES: [string, Validator][] = [
    [K.CPU_PRICE, validateMicrosPrice('per vCPU-second')],
    [K.RAM_PRICE, validateMicrosPrice('per GiB-second')],
    [K.STORAGE_PRICE, validateMicrosPrice('per GiB-hour')],
    [K.REQUESTS_PRICE, validateMicrosPrice('per request')],
  ];

  test('accepts the shipped prices, 0 (free), and large integers', () => {
    for (const [k, v] of PRICES) {
      expect(v(cfgNumber(k)), k).toBeNull();
      ok(v, 0);      // 0 is a LEGITIMATE "this resource is free" policy
      ok(v, 1);
      ok(v, 1000);
    }
  });

  test('rejects a fractional rate — Math.round() at emit makes 0.4 bill FREE', () => {
    for (const [, v] of PRICES) {
      bad(v, 0.4);
    }
    // A fraction that rounds UP is still wrong (the number written isn't the
    // one in effect), just not free.
    bad(PRICES[0][1], 10.6);
  });

  test('rejects non-numbers, non-finite, and negatives', () => {
    for (const [, v] of PRICES) {
      bad(v, '10');
      bad(v, NaN);
      bad(v, Infinity);
      bad(v, -1);
      bad(v, null);
      bad(v, true);
    }
  });
});

describe('newly bounded billing numbers', () => {
  test('billing.trial_credit_usd is bounded to [0, 1000]', () => {
    ok(K.TRIAL_CREDIT_USD, 0);      // 0 disables the grant
    ok(K.TRIAL_CREDIT_USD, 10);
    ok(K.TRIAL_CREDIT_USD, 1000);
    bad(K.TRIAL_CREDIT_USD, 100000); // the fat-finger: $100k to every signup
    bad(K.TRIAL_CREDIT_USD, 1001);
    bad(K.TRIAL_CREDIT_USD, -1);
  });
});

describe('the validation hook itself', () => {
  test('rejects wrong primitive types for boolean, string and JSON settings', () => {
    expect(check('flags.billing_enforced', 'true')).not.toBeNull();
    expect(check('github.app_id', 42)).not.toBeNull();
    expect(check(K.TIERS, 7)).not.toBeNull();
  });

  test('a throwing validator is reported as invalid, never propagated', () => {
    // loadConfig() runs this on every refresh; a throw there would take the
    // whole config cache down and, with it, every accessor's live value.
    const def = { ...REGISTRY[K.ORG_OVERRIDES],
      validate: () => { throw new Error('boom'); } };
    expect(configValidationError(def, {})).not.toBeNull();
  });

  test('every REGISTRY default passes its own validation', () => {
    // A default that fails validation would make the key permanently unsettable
    // and log a warning on every load.
    for (const [key, def] of Object.entries(REGISTRY)) {
      expect(configValidationError(def, def.default), `default for ${key}`).toBeNull();
    }
  });

  test('every BILLING_POLICY constant passes its own validator', () => {
    // The constants ship with a deploy and no write path validates them, so this
    // is the only gate between a typo in config.ts and a wrong charge.
    const constants: [string, unknown, Validator][] = [
      [K.CPU_PRICE, cfgNumber(K.CPU_PRICE), validateMicrosPrice('per vCPU-second')],
      [K.RAM_PRICE, cfgNumber(K.RAM_PRICE), validateMicrosPrice('per GiB-second')],
      [K.STORAGE_PRICE, cfgNumber(K.STORAGE_PRICE), validateMicrosPrice('per GiB-hour')],
      [K.REQUESTS_PRICE, cfgNumber(K.REQUESTS_PRICE), validateMicrosPrice('per request')],
      [K.CREDIT_PACKS, cfgJson(K.CREDIT_PACKS), validateCreditPacks],
      [K.CUSTOM_AMOUNT, cfgJson(K.CUSTOM_AMOUNT), validateCustomAmount],
      [K.TIER_LADDER, cfgJson(K.TIER_LADDER), validateTierLadder],
      [K.TIER_UPGRADE_MODE, cfgString(K.TIER_UPGRADE_MODE), validateTierMode],
      [K.METERING_SOURCE, cfgString(K.METERING_SOURCE), validateMeteringSource],
      [K.SPEND_LIMIT_STALE_POLICY, cfgString(K.SPEND_LIMIT_STALE_POLICY),
        (v) => (v === 'open' || v === 'last_known') ? null : `must be 'open' or 'last_known', got ${String(v)}`],
    ];
    for (const [key, value, validate] of constants) {
      expect(isBillingPolicyKey(key), `${key} is a BILLING_POLICY constant`).toBe(true);
      expect(REGISTRY[key], `${key} must not also be a settable key`).toBeUndefined();
      expect(validate(value), `${key}=${JSON.stringify(value)}`).toBeNull();
    }
  });
});
