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
// Run: `bun test src/config.validate.test.ts`
import { test, expect, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  REGISTRY, K, configValidationError, setConfig,
  validateCreditPacks, validateCustomAmount, validateOrgIdList, validateMicrosPrice,
} from './config';

// Validate a value the way setConfig does (coarse type/bounds + the key's own
// shape validator), so these tests exercise the exact production path.
const check = (key: string, v: unknown) => configValidationError(REGISTRY[key], v);
const ok = (key: string, v: unknown) => expect(check(key, v)).toBeNull();
const bad = (key: string, v: unknown) => {
  const why = check(key, v);
  expect(why, `expected ${key}=${JSON.stringify(v)} to be REJECTED`).not.toBeNull();
  expect(typeof why).toBe('string');
  expect((why as string).length).toBeGreaterThan(10); // readable, not just "invalid"
  return why as string;
};

describe('billing.credit_packs', () => {
  test('accepts the shipped default and a valid bonus', () => {
    ok(K.CREDIT_PACKS, REGISTRY[K.CREDIT_PACKS].default);
    ok(K.CREDIT_PACKS, [{ id: 'starter', usd: 10 }, { id: 'pro', usd: 50, bonus_pct: 10 }]);
    ok(K.CREDIT_PACKS, []);                                    // empty list = no packs offered
    ok(K.CREDIT_PACKS, [{ id: 'a', usd: 0.5, bonus_pct: 0 }]);  // sub-dollar pack, 0% bonus
    ok(K.CREDIT_PACKS, [{ id: 'a', usd: 10, bonus_pct: 100 }]); // 100% is the top of the range
  });

  test('rejects a non-array (an object of packs was silently accepted before)', () => {
    bad(K.CREDIT_PACKS, { starter: { usd: 10 } });
    bad(K.CREDIT_PACKS, 'starter');
    bad(K.CREDIT_PACKS, null);
    bad(K.CREDIT_PACKS, 10);
  });

  test('rejects bonus_pct:"oops" — the proven charge-and-grant-nothing bug', () => {
    const why = bad(K.CREDIT_PACKS, [{ id: 'starter', usd: 10, bonus_pct: 'oops' }]);
    expect(why).toContain('bonus_pct');
    // The message has to say WHY, or the operator just retries the same value.
    expect(why.toLowerCase()).toContain('zero credit');
    // Prove the arithmetic this prevents (api/billing.ts packCreditMicros).
    expect(Math.round(10 * (1 + ('oops' as any) / 100) * 1_000_000)).toBeNaN();
  });

  test('rejects bonus_pct:-200 (grant less than paid) and 1e9 (grant a fortune)', () => {
    expect(bad(K.CREDIT_PACKS, [{ id: 'a', usd: 10, bonus_pct: -200 }])).toContain('[0, 100]');
    expect(bad(K.CREDIT_PACKS, [{ id: 'a', usd: 10, bonus_pct: 1e9 }])).toContain('[0, 100]');
    // What 1e9 used to buy: $10 charged, $100,000,010 credited.
    expect(Math.round(10 * (1 + 1e9 / 100) * 1_000_000) / 1e6).toBe(100_000_010);
  });

  test('rejects non-finite bonus_pct (NaN / Infinity round-trip via jsonb as null)', () => {
    bad(K.CREDIT_PACKS, [{ id: 'a', usd: 10, bonus_pct: null }]);
    bad(K.CREDIT_PACKS, [{ id: 'a', usd: 10, bonus_pct: true }]);
    bad(K.CREDIT_PACKS, [{ id: 'a', usd: 10, bonus_pct: [5] }]);
  });

  test('rejects a duplicate pack id (which pack was bought becomes ambiguous)', () => {
    expect(bad(K.CREDIT_PACKS, [{ id: 'pro', usd: 50 }, { id: 'pro', usd: 200 }])).toContain('DUPLICATE');
  });

  test('rejects a missing/empty/non-string id', () => {
    bad(K.CREDIT_PACKS, [{ usd: 10 }]);
    bad(K.CREDIT_PACKS, [{ id: '', usd: 10 }]);
    bad(K.CREDIT_PACKS, [{ id: '   ', usd: 10 }]);
    bad(K.CREDIT_PACKS, [{ id: 42, usd: 10 }]);
  });

  test('rejects a bad usd: string, zero, negative, NaN, missing', () => {
    bad(K.CREDIT_PACKS, [{ id: 'a', usd: '10' }]);
    bad(K.CREDIT_PACKS, [{ id: 'a', usd: 0 }]);
    bad(K.CREDIT_PACKS, [{ id: 'a', usd: -10 }]);
    bad(K.CREDIT_PACKS, [{ id: 'a', usd: NaN }]);
    bad(K.CREDIT_PACKS, [{ id: 'a' }]);
  });

  test('rejects a non-object entry, including a nested array', () => {
    bad(K.CREDIT_PACKS, [null]);
    bad(K.CREDIT_PACKS, ['starter']);
    bad(K.CREDIT_PACKS, [[{ id: 'a', usd: 10 }]]);
  });

  test('reports the FIRST bad entry by index (so the operator can find it)', () => {
    expect(bad(K.CREDIT_PACKS, [{ id: 'a', usd: 10 }, { id: 'b', usd: -1 }])).toContain('credit_packs[1]');
  });

  test('the validator is total — never throws on hostile input', () => {
    for (const v of [undefined, Symbol.iterator, () => 1, new Map(), 0n]) {
      expect(() => validateCreditPacks(v as any)).not.toThrow();
      expect(validateCreditPacks(v as any)).not.toBeNull();
    }
    const cyclic: any = [{ id: 'a', usd: 10 }]; cyclic.self = cyclic;
    expect(() => validateCreditPacks(cyclic)).not.toThrow();
  });
});

describe('billing.custom_amount', () => {
  test('accepts the shipped default and a disabled config', () => {
    ok(K.CUSTOM_AMOUNT, REGISTRY[K.CUSTOM_AMOUNT].default);
    ok(K.CUSTOM_AMOUNT, { enabled: false, min_usd: 5, max_usd: 1000 });
    ok(K.CUSTOM_AMOUNT, { enabled: true, min_usd: 5, max_usd: 5 }); // equal bounds = single amount
  });

  test('rejects a non-boolean enabled, a non-positive min, and max < min', () => {
    expect(bad(K.CUSTOM_AMOUNT, { enabled: 'true', min_usd: 5, max_usd: 10 })).toContain('enabled');
    expect(bad(K.CUSTOM_AMOUNT, { enabled: true, min_usd: 0, max_usd: 10 })).toContain('min_usd');
    expect(bad(K.CUSTOM_AMOUNT, { enabled: true, min_usd: -5, max_usd: 10 })).toContain('min_usd');
    expect(bad(K.CUSTOM_AMOUNT, { enabled: true, min_usd: 100, max_usd: 10 })).toContain('>=');
  });

  test('rejects non-finite / missing / string bounds and a non-object', () => {
    bad(K.CUSTOM_AMOUNT, { enabled: true, min_usd: '5', max_usd: 10 });
    bad(K.CUSTOM_AMOUNT, { enabled: true, min_usd: 5, max_usd: Infinity });
    bad(K.CUSTOM_AMOUNT, { enabled: true, min_usd: 5 });
    bad(K.CUSTOM_AMOUNT, [{ enabled: true, min_usd: 5, max_usd: 10 }]);
    bad(K.CUSTOM_AMOUNT, 'enabled');
  });

  test('the validator is total', () => {
    for (const v of [undefined, null, 0, () => 1]) expect(() => validateCustomAmount(v as any)).not.toThrow();
  });
});

describe('limits.org_overrides product grants', () => {
  test('requires explicit booleans for Shared and Local Volume grants', () => {
    ok(K.ORG_OVERRIDES, { org_a: { sharedVolumes: true, localVolumes: false } });
    for (const badValue of ['true', 1, null, {}, []]) {
      expect(bad(K.ORG_OVERRIDES, { org_a: { sharedVolumes: badValue } })).toContain('sharedVolumes');
      expect(bad(K.ORG_OVERRIDES, { org_a: { localVolumes: badValue } })).toContain('localVolumes');
    }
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
  const PRICE_KEYS = [K.CPU_PRICE, K.RAM_PRICE, K.STORAGE_PRICE];

  test('accepts the shipped defaults, 0 (free), and large integers', () => {
    for (const k of PRICE_KEYS) {
      ok(k, REGISTRY[k].default);
      ok(k, 0);      // 0 is a LEGITIMATE "this resource is free" policy — must not be min:1
      ok(k, 1);
      ok(k, 1000);
    }
  });

  test('rejects a fractional rate — Math.round() at emit makes 0.4 bill FREE', () => {
    for (const k of PRICE_KEYS) {
      const why = bad(k, 0.4);
      expect(why).toContain('µ$');            // the message names the unit explicitly
      expect(why).toContain('FREE');          // and the consequence
      expect(Math.round(0.4)).toBe(0);        // the truncation being prevented
    }
    // A fraction that rounds UP is still wrong (the operator's number isn't the
    // one in effect), just not free.
    const why = bad(K.CPU_PRICE, 10.6);
    expect(why).toContain('11');
    expect(why).not.toContain('FREE');
  });

  test('rejects non-numbers, non-finite, and negatives', () => {
    for (const k of PRICE_KEYS) {
      bad(k, '10');
      bad(k, NaN);
      bad(k, Infinity);
      bad(k, -1);
      bad(k, null);
      bad(k, true);
    }
  });

  test('the registry min stays 0 — a free resource must remain configurable', () => {
    for (const k of PRICE_KEYS) expect(REGISTRY[k].min).toBe(0);
  });

  test('the factory names the unit it was given', () => {
    const v = validateMicrosPrice('per GiB-second');
    expect(v(0.5)).toContain('per GiB-second');
    expect(v(4)).toBeNull();
  });
});

describe('newly bounded billing numbers', () => {
  test('billing.trial_credit_usd is bounded to [0, 1000]', () => {
    expect(REGISTRY[K.TRIAL_CREDIT_USD].min).toBe(0);
    expect(REGISTRY[K.TRIAL_CREDIT_USD].max).toBe(1000);
    ok(K.TRIAL_CREDIT_USD, 0);      // 0 disables the grant
    ok(K.TRIAL_CREDIT_USD, 10);
    ok(K.TRIAL_CREDIT_USD, 1000);
    bad(K.TRIAL_CREDIT_USD, 100000); // the fat-finger: $100k to every signup
    bad(K.TRIAL_CREDIT_USD, 1001);
    bad(K.TRIAL_CREDIT_USD, -1);
  });

  test('billing.low_balance_warn_usd is bounded to [0, 10000]', () => {
    ok(K.LOW_BALANCE_WARN_USD, 0);   // 0 = warn only at exhaustion
    ok(K.LOW_BALANCE_WARN_USD, 5);
    bad(K.LOW_BALANCE_WARN_USD, 10001);
    bad(K.LOW_BALANCE_WARN_USD, -5);
  });

  test('billing.negative_grace_minutes is bounded to [0, 10080]', () => {
    ok(K.NEGATIVE_GRACE_MINUTES, 0); // stop immediately once negative
    ok(K.NEGATIVE_GRACE_MINUTES, 60);
    ok(K.NEGATIVE_GRACE_MINUTES, 10080);
    bad(K.NEGATIVE_GRACE_MINUTES, 10081);
    bad(K.NEGATIVE_GRACE_MINUTES, -1);
  });
});

describe('the validation hook itself', () => {
  test('mounted Shared Volume RW switch is boolean and default-off', () => {
    expect(check(K.SHARED_VOLUME_RW_MOUNTS_ENABLED, false)).toBeNull();
    expect(check(K.SHARED_VOLUME_RW_MOUNTS_ENABLED, true)).toBeNull();
  });

  test('coarse type checks still run before the shape validator', () => {
    expect(check('flags.billing_enforced', 'true')).toContain('boolean');
    expect(check('github.app_id', 42)).toContain('string');
    expect(check(K.CREDIT_PACKS, 7)).toContain('JSON object or array');
  });

  test('a throwing validator is reported as invalid, never propagated', () => {
    // loadConfig() runs this on every refresh; a throw there would take the
    // whole config cache down and, with it, every accessor's live value.
    const def = { type: 'json', default: {}, category: 'x', description: 'x',
      validate: () => { throw new Error('boom'); } } as any;
    expect(configValidationError(def, {})).toContain('validator threw');
  });

  test('every key carrying a validator is one of the known money/policy keys', () => {
    const withValidator = Object.entries(REGISTRY).filter(([, d]) => typeof (d as any).validate === 'function').map(([k]) => k).sort();
    expect(withValidator).toEqual([
      // The coverage boundary between the per-minute rows and the compact
      // segments. An unparseable instant would make every usage reader drop one
      // side of the split with no error anywhere, so it is checked at write time.
      'billing.compact_read_from',
      'billing.credit_packs',
      'billing.custom_amount',
      'billing.enforce_org_allowlist',
      // Which SYSTEM is authoritative for metering and billing. A closed enum
      // whose acceptable values depend on what the running build can support,
      // so it is refused at write time with the reason rather than accepted and
      // then quietly ignored -- a stored value the fleet is not obeying would
      // show an operator "openmeter" over native billing.
      'billing.metering_source',
      // The internal resume epoch is a timestamp and must remain parseable for
      // every writer that floors a post-resume interval at it.
      'billing.resume_at',
      // Closed enum, and a money decision: it says what the spend-limit gate
      // answers once a cached verdict has expired. A typo coerced at read time
      // would silently pick a posture nobody chose, for every org with a hard
      // limit, in the window where the evaluator is already failing.
      'billing.spend_limit_stale_policy',
      'billing.tier_eligibility_started_at',
      'billing.tier_ladder',
      'billing.tier_upgrade_mode',
      // One rate for every Volume, and one for the snapshots they leave behind.
      // Both are money keys with an integer-microdollar validator, because a
      // fractional rate rounds to zero and would silently bill storage free.
      'billing.volume_gib_hour_micros',
      'billing.volume_snapshot_gib_hour_micros',
      // Closed enum. An unrecognised value must be refused at write time rather
      // than coerced at read time: this key decides whether usage is metered at
      // all, and a typo that silently fell back to a default would either meter
      // nothing or meter everything.
      'billing.write_mode',
      // The two limits blobs decide customer quotas and are admin-editable, so
      // they get the same write-time shape check the money keys have. Without
      // one, a typo fell through to the defaults and looked applied.
      'limits.org_overrides',
      'limits.tiers',
      'pricing.cpu_second_micros',
      'pricing.ram_gib_second_micros',
      // per request, not per second — the unit a runtime billed by traffic uses
      'pricing.requests_micros',
      'pricing.storage_gb_hour_micros',
    ]);
  });

  test('setConfig REFUSES bad values before it touches the database', () => {
    // Validation is the FIRST thing setConfig does, so a rejected write never
    // reaches app_config — no DB is needed for these to fail correctly, which is
    // also what makes them safe to assert here (this file writes nothing).
    const src = readFileSync(join(import.meta.dir, 'config.ts'), 'utf8');
    const fn = src.slice(src.indexOf('export async function setConfig'));
    // Match the write by SHAPE, not by client name. This asserted `db.insert`
    // and passed vacuously the moment the write moved to `dbGlobal.insert`:
    // indexOf returned -1, and every index is "less than" a missing one, so the
    // guard would have gone on reporting success with no write to guard.
    const firstWrite = fn.search(/\b(?:db|dbGlobal)\.(?:insert|transaction)\(/);
    expect(firstWrite).toBeGreaterThan(-1);
    expect(fn.indexOf('configValidationError')).toBeLessThan(firstWrite);
    // loadConfig applies the same function, so a bad row already in the table is
    // ignored in favour of the code default instead of being served live.
    const load = src.slice(src.indexOf('export async function loadConfig'), src.indexOf('export function startConfigRefresh'));
    expect(load).toContain('configValidationError');
  });

  test('setConfig rejects each proven-harmful value with a readable message', async () => {
    const cases: [string, unknown, RegExp][] = [
      [K.CPU_PRICE, 0.4, /WHOLE number of µ\$/],
      [K.CREDIT_PACKS, [{ id: 'a', usd: 10, bonus_pct: 'oops' }], /ZERO credit/],
      [K.CREDIT_PACKS, [{ id: 'a', usd: 10 }, { id: 'a', usd: 20 }], /DUPLICATE/],
      [K.TRIAL_CREDIT_USD, 100000, /must be <= 1000/],
      [K.ENFORCE_ORG_ALLOWLIST, ["org_a','org_b"], /org id matching/],
      [K.CUSTOM_AMOUNT, { enabled: true, min_usd: 100, max_usd: 10 }, /must be >=/],
      ['nonexistent.key', 1, /unknown config key/],
    ];
    for (const [key, value, re] of cases) {
      await expect(setConfig(key, value, 'test')).rejects.toThrow(re);
    }
  });

  test('every REGISTRY default passes its own validation', () => {
    // A default that fails validation would make the key permanently unsettable
    // and log a warning on every load.
    for (const [key, def] of Object.entries(REGISTRY)) {
      expect(configValidationError(def, def.default), `default for ${key}`).toBeNull();
    }
  });
});
