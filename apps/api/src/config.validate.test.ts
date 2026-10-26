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
//
// Run: `bun test src/config.validate.test.ts`
import { test, expect, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  REGISTRY, K, configValidationError, setConfig, cfgJson, cfgNumber, cfgString, isBillingPolicyKey,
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
  expect((why as string).length).toBeGreaterThan(10); // readable, not just "invalid"
  return why as string;
};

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
    const why = bad(PACKS, [{ id: 'starter', usd: 10, bonus_pct: 'oops' }]);
    expect(why).toContain('bonus_pct');
    // The message has to say WHY, or the operator just retries the same value.
    expect(why.toLowerCase()).toContain('zero credit');
    // Prove the arithmetic this prevents (api/billing.ts packCreditMicros).
    expect(Math.round(10 * (1 + ('oops' as any) / 100) * 1_000_000)).toBeNaN();
  });

  test('rejects bonus_pct:-200 (grant less than paid) and 1e9 (grant a fortune)', () => {
    expect(bad(PACKS, [{ id: 'a', usd: 10, bonus_pct: -200 }])).toContain('[0, 100]');
    expect(bad(PACKS, [{ id: 'a', usd: 10, bonus_pct: 1e9 }])).toContain('[0, 100]');
    // What 1e9 used to buy: $10 charged, $100,000,010 credited.
    expect(Math.round(10 * (1 + 1e9 / 100) * 1_000_000) / 1e6).toBe(100_000_010);
  });

  test('rejects non-finite bonus_pct (NaN / Infinity round-trip via jsonb as null)', () => {
    bad(PACKS, [{ id: 'a', usd: 10, bonus_pct: null }]);
    bad(PACKS, [{ id: 'a', usd: 10, bonus_pct: true }]);
    bad(PACKS, [{ id: 'a', usd: 10, bonus_pct: [5] }]);
  });

  test('rejects a duplicate pack id (which pack was bought becomes ambiguous)', () => {
    expect(bad(PACKS, [{ id: 'pro', usd: 50 }, { id: 'pro', usd: 200 }])).toContain('DUPLICATE');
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

  test('reports the FIRST bad entry by index (so the operator can find it)', () => {
    expect(bad(PACKS, [{ id: 'a', usd: 10 }, { id: 'b', usd: -1 }])).toContain('credit_packs[1]');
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
    ok(CUSTOM, cfgJson(K.CUSTOM_AMOUNT));
    ok(CUSTOM, { enabled: false, min_usd: 5, max_usd: 1000 });
    ok(CUSTOM, { enabled: true, min_usd: 5, max_usd: 5 }); // equal bounds = single amount
  });

  test('rejects a non-boolean enabled, a non-positive min, and max < min', () => {
    expect(bad(CUSTOM, { enabled: 'true', min_usd: 5, max_usd: 10 })).toContain('enabled');
    expect(bad(CUSTOM, { enabled: true, min_usd: 0, max_usd: 10 })).toContain('min_usd');
    expect(bad(CUSTOM, { enabled: true, min_usd: -5, max_usd: 10 })).toContain('min_usd');
    expect(bad(CUSTOM, { enabled: true, min_usd: 100, max_usd: 10 })).toContain('>=');
  });

  test('rejects non-finite / missing / string bounds and a non-object', () => {
    bad(CUSTOM, { enabled: true, min_usd: '5', max_usd: 10 });
    bad(CUSTOM, { enabled: true, min_usd: 5, max_usd: Infinity });
    bad(CUSTOM, { enabled: true, min_usd: 5 });
    bad(CUSTOM, [{ enabled: true, min_usd: 5, max_usd: 10 }]);
    bad(CUSTOM, 'enabled');
  });

  test('the validator is total', () => {
    for (const v of [undefined, null, 0, () => 1]) expect(() => validateCustomAmount(v as any)).not.toThrow();
  });
});

describe('limits.org_overrides product grants', () => {
  test('the apps grant is a boolean or a non-negative number', () => {
    ok(K.ORG_OVERRIDES, { org_a: { apps: true } });
    ok(K.ORG_OVERRIDES, { org_a: { apps: 3 } });
    for (const badValue of ['true', -1, null, {}, []]) {
      expect(bad(K.ORG_OVERRIDES, { org_a: { apps: badValue } })).toContain('apps');
    }
  });

  test('fields a retired product left behind are still accepted as stored', () => {
    ok(K.ORG_OVERRIDES, { org_a: { sharedVolumes: true, localVolumeMaxCount: 3 } });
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
      const why = bad(v, 0.4);
      expect(why).toContain('µ$');            // the message names the unit explicitly
      expect(why).toContain('FREE');          // and the consequence
      expect(Math.round(0.4)).toBe(0);        // the truncation being prevented
    }
    // A fraction that rounds UP is still wrong (the number written isn't the
    // one in effect), just not free.
    const why = bad(PRICES[0][1], 10.6);
    expect(why).toContain('11');
    expect(why).not.toContain('FREE');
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
});

describe('the validation hook itself', () => {
  test('coarse type checks still run before the shape validator', () => {
    expect(check('flags.billing_enforced', 'true')).toContain('boolean');
    expect(check('github.app_id', 42)).toContain('string');
    expect(check(K.TIERS, 7)).toContain('JSON object or array');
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
      // Internal: only the cutover writes it.
      'billing.compact_read_from',
      // Internal, projected by billing.mode. Interpolated into SQL array
      // literals, so a comma or quote must never be storable.
      'billing.enforce_org_allowlist',
      // The one billing switch. Closed enum: off | shadow | live.
      'billing.mode',
      // The internal resume epoch is a timestamp and must remain parseable for
      // every writer that floors a post-resume interval at it.
      'billing.resume_at',
      'billing.tier_eligibility_started_at',
      // The Volume storage rates. Internal rows projected by billing.mode (the
      // volume-billing trigger reads them), with an integer-microdollar
      // validator because a fractional rate rounds to zero and bills free.
      'billing.volume_gib_hour_micros',
      'billing.volume_snapshot_gib_hour_micros',
      // Closed enum. Decides whether usage is metered at all; a typo that
      // silently fell back to a default would meter nothing or everything.
      // Internal: billing.mode is its only writer.
      'billing.write_mode',
      // The two limits blobs decide customer quotas and are admin-editable, so
      // they get the same write-time shape check the money keys have. Without
      // one, a typo fell through to the defaults and looked applied.
      'limits.org_overrides',
      'limits.tiers',
      // Per-pool RAM allocation ratio. Interpolated into the placement SQL of
      // every host in the pool, so a non-number, an out-of-range ratio or a
      // 'general' entry (which would fork the shared fleet's knob) is refused.
      'overcommit.ram_alloc_ratio_by_pool',
      // A placement predicate input: the kernel an unreported host or unstamped
      // template is taken to stage. Anything that is not a kernel version would
      // fence every host off from every legacy template.
      'placement.unreported_guest_kernel',
      // The egress, template build, snapshot and worker-storage prices: operator
      // settings with the whole-µ$ validator every price carries.
      'pricing.egress_gib_micros',
      'pricing.snapshot_gib_hour_micros',
      'pricing.template_build_minute_micros',
      'pricing.worker_storage_gib_micros',
      // The other prices, packs, the custom amount, the tier ladder/mode, the metering
      // source and the stale-gate policy are BILLING_POLICY constants now: not
      // in the registry, and checked against their validators below instead.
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
    // (loadConfig serializes reloads; loadConfigOnce is the reload itself.)
    const start = src.indexOf('async function loadConfigOnce');
    expect(start).toBeGreaterThan(-1);
    const load = src.slice(start, src.indexOf('export function startConfigRefresh'));
    expect(load).toContain('configValidationError');
  });

  test('setConfig rejects each proven-harmful value with a readable message', async () => {
    const cases: [string, unknown, RegExp][] = [
      [K.TRIAL_CREDIT_USD, 100000, /must be <= 1000/],
      [K.ENFORCE_ORG_ALLOWLIST, ["org_a','org_b"], /org id matching/],
      [K.BILLING_MODE, 'on', /off \| shadow \| live/],
      [K.VOLUME_PRICE, 0.4, /WHOLE number of µ\$/],
      // A code constant is not a setting: no value for it is storable, valid
      // or not, so a stored row can never shadow the shipped price or packs.
      [K.CPU_PRICE, 9, /unknown config key/],
      [K.CREDIT_PACKS, [{ id: 'a', usd: 10 }], /unknown config key/],
      [K.CUSTOM_AMOUNT, { enabled: true, min_usd: 5, max_usd: 1000 }, /unknown config key/],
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

  test('the website quotes the prices that are metered', () => {
    // Published and metered prices used to live in two places and drifted (prod
    // metered above the advertised rate). Prices are code now, so a price change
    // that forgets the site fails here instead of in an invoice.
    const usd = (n: number) => '$' + n.toFixed(4);
    const cpuHr = usd(cfgNumber(K.CPU_PRICE) * 3600 / 1e6);
    const ramHr = usd(cfgNumber(K.RAM_PRICE) * 3600 / 1e6);
    const diskMo = usd(cfgNumber(K.STORAGE_PRICE) * 730 / 1e6);
    const web = (f: string) => readFileSync(join(import.meta.dir, '../../web/app', f), 'utf8');
    for (const f of ['_landing/economics.tsx', '_landing/faq.tsx']) {
      const src = web(f);
      for (const price of [cpuHr, ramHr, diskMo]) expect(src, `${f} quotes ${price}`).toContain(price.slice(1));
    }
    expect(web('page.tsx'), 'JSON-LD offer').toContain(`${cpuHr} per vCPU-hour + ${ramHr} per GB RAM-hour`);
  });
});
