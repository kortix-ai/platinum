// Pure contract tests: no DB, no transaction, no fixtures. Every assertion is on
// an exact quantity or identity — never merely "it didn't throw" — because this
// file is the regression guard for a contract other code (the outbox writer,
// the exporter, the external aggregator) trusts byte-for-byte.
import { expect, test } from 'bun:test';
import os from 'node:os';
import {
  buildUsageEvent,
  exportEnvironment,
  exportEventType,
  exportSource,
  exportSubject,
  usageEventId,
  usageUnit,
  USAGE_CONTRACT_VERSION,
  type UsageEventInput,
} from './contract';

function baseInput(overrides: Partial<UsageEventInput> = {}): UsageEventInput {
  return {
    meter: 'requests',
    orgId: 'org_test',
    sandboxId: 'sbx_test',
    userId: null,
    usageTs: '2026-01-01T00:00:00.000Z',
    quantity: 5,
    settlementRef: 'req_test',
    settlementFrom: 0,
    settlementTo: 5,
    ...overrides,
  };
}

// ── 1. id identity + retry stability ───────────────────────────────────────

test('id is `requests:<ref>:<from>:<to>`, and changing from/to changes it', () => {
  const a = buildUsageEvent(baseInput());
  expect(a.id).toBe('requests:req_test:0:5');
  const b = buildUsageEvent(baseInput({ settlementFrom: 5, settlementTo: 10, quantity: 5 }));
  expect(b.id).toBe('requests:req_test:5:10');
  expect(b.id).not.toBe(a.id);
  // usageEventId itself, directly.
  expect(usageEventId('requests', 'req_test', 0, 5)).toBe(a.id);
  expect(usageEventId('requests', 'req_test', 5, 10)).toBe(b.id);
});

test('the SAME inputs produce byte-identical JSON across calls (stable across retries)', () => {
  const input = baseInput();
  const first = buildUsageEvent(input);
  const second = buildUsageEvent(input);
  expect(JSON.stringify(second)).toBe(JSON.stringify(first));
});

// ── 2. source: env-only, no host/pid/random ────────────────────────────────

test('source is platinum/<env> and depends ONLY on the environment', () => {
  const savedPtEnv = process.env.PT_ENV;
  try {
    process.env.PT_ENV = 'staging';
    expect(exportSource()).toBe('platinum/staging');
    process.env.PT_ENV = 'prod';
    expect(exportSource()).toBe('platinum/prod');
    // Same env in, same source out, called twice.
    expect(exportSource('prod')).toBe(exportSource('prod'));
  } finally {
    if (savedPtEnv === undefined) delete process.env.PT_ENV; else process.env.PT_ENV = savedPtEnv;
  }
});

test('source contains no hostname, pid, or random component', () => {
  const s = exportSource('staging');
  expect(s).toBe('platinum/staging');
  expect(s).not.toContain(String(process.pid));
  expect(s).not.toContain(os.hostname());
  // Deterministic: calling it 50 times in a row never varies.
  const repeats = new Set(Array.from({ length: 50 }, () => exportSource('staging')));
  expect(repeats.size).toBe(1);
});

test('exportEnvironment falls back through PT_ENV -> NODE_ENV -> "dev"', () => {
  const savedPtEnv = process.env.PT_ENV;
  const savedNodeEnv = process.env.NODE_ENV;
  try {
    delete process.env.PT_ENV;
    process.env.NODE_ENV = 'staging-ci';
    expect(exportEnvironment()).toBe('staging-ci');
    process.env.PT_ENV = 'explicit-env';
    expect(exportEnvironment()).toBe('explicit-env');
    delete process.env.PT_ENV;
    delete process.env.NODE_ENV;
    expect(exportEnvironment()).toBe('dev');
  } finally {
    if (savedPtEnv === undefined) delete process.env.PT_ENV; else process.env.PT_ENV = savedPtEnv;
    if (savedNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = savedNodeEnv;
  }
});

// ── 3. subject ──────────────────────────────────────────────────────────────

test('subject is <env>:<orgId>', () => {
  expect(exportSubject('staging', 'org_x')).toBe('staging:org_x');
  expect(exportSubject('prod', 'org_abc123')).toBe('prod:org_abc123');
});

// ── 4. type carries the version ────────────────────────────────────────────

test('type is platinum.usage.<meter>.v<version>', () => {
  expect(exportEventType('requests')).toBe(`platinum.usage.requests.v${USAGE_CONTRACT_VERSION}`);
  expect(exportEventType('requests')).toBe('platinum.usage.requests.v1');
});

// ── 5. time is the usage hour, not now() ───────────────────────────────────

test('time is the usage hour passed in, NOT now()', () => {
  const usageTs = '2020-06-15T09:00:00.000Z'; // far from "now" by construction
  const event = buildUsageEvent(baseInput({ usageTs }));
  expect(event.time).toBe(usageTs);
  expect(new Date(event.time).getTime()).toBeLessThan(Date.now() - 365 * 24 * 3600 * 1000);
});

// ── 6. user_id omitted (not null) when userId is null ──────────────────────

test('user_id key is OMITTED, not null, when userId is null', () => {
  const event = buildUsageEvent(baseInput({ userId: null }));
  expect('user_id' in event.data).toBe(false);
  expect(event.data.user_id).toBeUndefined();
});

test('user_id key IS present when userId is non-null', () => {
  const event = buildUsageEvent(baseInput({ userId: 'usr_abc' }));
  expect('user_id' in event.data).toBe(true);
  expect(event.data.user_id).toBe('usr_abc');
});

// ── 7. forbidden-key scan: no money, no secrets, no PII, no billing knobs ──

const FORBIDDEN_SUBSTRINGS = [
  'price', 'micros', 'wallet', 'credit', 'ledger', 'balance', 'stripe',
  'secret', 'token', 'apikey', 'api_key', 'password', 'email', 'header',
  'cookie', 'body',
];

test('the exported event carries none of price/micros/wallet/credit/ledger/balance/stripe/secret/token/apikey/password/email/header/cookie/body', () => {
  const event = buildUsageEvent(baseInput({ userId: 'usr_abc' }));
  const json = JSON.stringify(event).toLowerCase();
  for (const word of FORBIDDEN_SUBSTRINGS) {
    expect(json.includes(word), `event payload must not contain forbidden term "${word}" — full event: ${json}`).toBe(false);
  }
});

test('the exported event has no unit_price_micros, enforced, rows_enabled, or accumulators key', () => {
  const event = buildUsageEvent(baseInput({ userId: 'usr_abc' }));
  for (const key of ['unit_price_micros', 'enforced', 'rows_enabled', 'accumulators']) {
    expect(key in event.data, `event.data must not carry "${key}"`).toBe(false);
  }
});

// ── 8. buildUsageEvent throws on invalid input ─────────────────────────────

test('throws when quantity <= 0', () => {
  expect(() => buildUsageEvent(baseInput({ quantity: 0, settlementFrom: 5, settlementTo: 5 })))
    .toThrow('usage quantity must be a positive integer');
  expect(() => buildUsageEvent(baseInput({ quantity: -1, settlementFrom: 5, settlementTo: 4 })))
    .toThrow('usage quantity must be a positive integer');
});

test('throws when quantity !== settlementTo - settlementFrom', () => {
  expect(() => buildUsageEvent(baseInput({ quantity: 5, settlementFrom: 0, settlementTo: 6 })))
    .toThrow('usage quantity must equal the settlement advance');
});

test('throws when usageTs is not a normalized ISO instant', () => {
  expect(() => buildUsageEvent(baseInput({ usageTs: '2026-01-01T00:00:00' })))
    .toThrow('usage timestamp must be a normalized ISO instant');
  expect(() => buildUsageEvent(baseInput({ usageTs: '2026-01-01T00:00:00.000+00:00' })))
    .toThrow('usage timestamp must be a normalized ISO instant');
  // A wholly unparsable string still throws, but from `new Date(...).toISOString()`
  // itself (RangeError "Invalid time value") rather than the contract's own
  // message — the guard only catches a VALID date that isn't normalized form.
  expect(() => buildUsageEvent(baseInput({ usageTs: 'not-a-date' }))).toThrow();
});

// ── 9. golden payload ───────────────────────────────────────────────────────

test('golden payload: fixed inputs produce the exact expected event, byte for byte', () => {
  const event = buildUsageEvent({
    meter: 'requests',
    orgId: 'org_golden',
    sandboxId: 'sbx_golden',
    userId: 'usr_golden',
    usageTs: '2026-03-04T05:00:00.000Z',
    quantity: 42,
    settlementRef: 'req_golden',
    settlementFrom: 100,
    settlementTo: 142,
    environment: 'golden-env',
  });
  expect(event).toEqual({
    specversion: '1.0',
    id: 'requests:req_golden:100:142',
    source: 'platinum/golden-env',
    type: 'platinum.usage.requests.v1',
    subject: 'golden-env:org_golden',
    time: '2026-03-04T05:00:00.000Z',
    datacontenttype: 'application/json',
    data: {
      schema_version: 1,
      quantity: 42,
      unit: 'request',
      environment: 'golden-env',
      org_id: 'org_golden',
      sandbox_id: 'sbx_golden',
      user_id: 'usr_golden',
      settlement_ref: 'req_golden',
      settlement_from: 100,
      settlement_to: 142,
    },
  });
});

test('golden payload with a null user: user_id is absent, rest is unchanged', () => {
  const event = buildUsageEvent({
    meter: 'requests',
    orgId: 'org_golden',
    sandboxId: 'sbx_golden',
    userId: null,
    usageTs: '2026-03-04T05:00:00.000Z',
    quantity: 42,
    settlementRef: 'req_golden',
    settlementFrom: 100,
    settlementTo: 142,
    environment: 'golden-env',
  });
  expect(event).toEqual({
    specversion: '1.0',
    id: 'requests:req_golden:100:142',
    source: 'platinum/golden-env',
    type: 'platinum.usage.requests.v1',
    subject: 'golden-env:org_golden',
    time: '2026-03-04T05:00:00.000Z',
    datacontenttype: 'application/json',
    data: {
      schema_version: 1,
      quantity: 42,
      unit: 'request',
      environment: 'golden-env',
      org_id: 'org_golden',
      sandbox_id: 'sbx_golden',
      settlement_ref: 'req_golden',
      settlement_from: 100,
      settlement_to: 142,
    },
  });
});

test('usageUnit maps requests to "request"', () => {
  expect(usageUnit('requests')).toBe('request');
});
