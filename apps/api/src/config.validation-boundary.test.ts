// Module mocks are process-global; run this file in its own Bun process.
// These exercise the real cache/write entry points, not their source spelling.
import { expect, mock, test } from 'bun:test';
import { appConfig } from './db/schema';

let databaseAccesses = 0;
let rows: Array<{ key: string; value: unknown; updatedAt: Date }> = [];
const database = new Proxy({}, {
  get(_target, member) {
    databaseAccesses++;
    if (member === 'select') {
      return () => ({ from: async (table: unknown) => table === appConfig ? structuredClone(rows) : [] });
    }
    throw new Error('unexpected database access in config validation fixture');
  },
});
mock.module('./db/client', () => ({ db: database }));
mock.module('./db/global', () => ({ dbGlobal: database, GLOBAL_DB_IS_SEPARATE: false }));

const { K, cfgNumber, cfgJson, cfgString, loadConfig, rejectedConfigKeys, setConfig } = await import('./config');

const cachedPolicy = () => [
  cfgNumber(K.TRIAL_CREDIT_USD), cfgJson(K.ENFORCE_ORG_ALLOWLIST), cfgString(K.BILLING_MODE),
  cfgNumber(K.VOLUME_PRICE), cfgNumber(K.CPU_PRICE), cfgJson(K.CREDIT_PACKS), cfgJson(K.CUSTOM_AMOUNT),
];

test('invalid and immutable configuration writes cannot touch either database or change cached policy', async () => {
  rows = [{ key: K.TRIAL_CREDIT_USD, value: 25, updatedAt: new Date() }];
  await loadConfig();
  expect(cfgNumber(K.TRIAL_CREDIT_USD)).toBe(25);
  const previous = structuredClone(cachedPolicy());
  databaseAccesses = 0;
  const cases: Array<[string, unknown]> = [
    [K.TRIAL_CREDIT_USD, 100000],
    [K.ENFORCE_ORG_ALLOWLIST, ["org_a','org_b"]],
    [K.BILLING_MODE, 'on'],
    [K.VOLUME_PRICE, 0.4],
    [K.CPU_PRICE, 9],
    [K.CREDIT_PACKS, [{ id: 'a', usd: 10 }]],
    [K.CUSTOM_AMOUNT, { enabled: true, min_usd: 5, max_usd: 1000 }],
    ['nonexistent.key', 1],
  ];
  for (const [key, value] of cases) {
    await expect(setConfig(key, value, 'test')).rejects.toThrow();
    expect(databaseAccesses, key).toBe(0);
    expect(cachedPolicy(), key).toEqual(previous);
  }
});

test('invalid stored rows use the cold default or retain the last good value, then recover when repaired', async () => {
  const key = K.START_ADMISSION_SLOTS;
  const fallback = cfgNumber(key);
  const put = async (value: number) => {
    rows = [{ key, value, updatedAt: new Date() }];
    await loadConfig();
  };
  await put(0);
  expect(cfgNumber(key)).toBe(fallback);
  expect(rejectedConfigKeys()).toContain(key);

  await put(fallback + 1);
  expect(cfgNumber(key)).toBe(fallback + 1);
  expect(rejectedConfigKeys()).not.toContain(key);

  await put(0);
  expect(cfgNumber(key)).toBe(fallback + 1);
  expect(rejectedConfigKeys()).toContain(key);

  await put(fallback + 2);
  expect(cfgNumber(key)).toBe(fallback + 2);
  expect(rejectedConfigKeys()).not.toContain(key);
});
