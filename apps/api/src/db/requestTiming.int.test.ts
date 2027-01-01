// Real patched driver: no wrapper or mocked query lifecycle. No application schema needed.
import { afterEach, expect, test } from 'bun:test';
import postgres from 'postgres';
import { requestScope } from './backgroundStatements';
import { dbPhaseSeconds, requestQueryObserver, syncReliabilityMetrics } from '../reliabilityMetrics';

const url = process.env.DATABASE_URL;
afterEach(() => { syncReliabilityMetrics(false); dbPhaseSeconds.reset(); });
const labels = (phase: string, outcome = 'ok') => ({ pool: 'request', phase, outcome });
const sum = (phase: string) => Number(dbPhaseSeconds.render().find((s) => s.startsWith('platinum_request_db_phase_seconds_sum') && s.includes(`phase="${phase}"`))?.split(' ').at(-1));
function client() {
  return postgres(url!, { max: 1, max_pipeline: 20, prepare: false, fetch_types: false,
    ...{ queryObserver: requestQueryObserver('request', () => requestScope.getStore() === true) } });
}

test.skipIf(!url)('driver queue wait and assigned round trip are separate, lazy queries are not observations', async () => {
  const pg = client();
  try {
    await pg`select 1`;
    syncReliabilityMetrics(true);
    const lazy = pg`select 3`;
    expect(dbPhaseSeconds.count(labels('driver_wait'))).toBe(0);
    await requestScope.run(true, async () => {
      const held = await pg.reserve();
      const tail = Promise.resolve(pg`select 2`);
      await Bun.sleep(150);
      held.release();
      await tail;
      await pg.unsafe('select pg_sleep(0.15)');
    });
    expect(dbPhaseSeconds.count(labels('driver_wait'))).toBe(2);
    expect(dbPhaseSeconds.count(labels('assigned_round_trip'))).toBe(2);
    expect(sum('driver_wait')).toBeGreaterThan(0.08);
    expect(sum('assigned_round_trip')).toBeGreaterThan(0.12);
    await lazy;
    expect(dbPhaseSeconds.count(labels('driver_wait'))).toBe(2);
  } finally { await pg.end({ timeout: 1 }); }
});

test.skipIf(!url)('transaction, savepoint, reserved and pipelined statements keep their answers and fixed observations', async () => {
  const pg = client();
  try {
    await pg`select 1`;
    syncReliabilityMetrics(true);
    await requestScope.run(true, async () => {
      expect(await pg.begin(async (tx) => {
        expect(await tx`select 7 as n`).toMatchObject([{ n: 7 }]);
        return tx.savepoint(async (sp) => (await sp`select 8 as n`)[0]!.n);
      })).toBe(8);
      const reserved = await pg.reserve();
      try { expect(await reserved`select 9 as n`).toMatchObject([{ n: 9 }]); } finally { reserved.release(); }
      expect(await Promise.all([pg`select 10 as n`, pg`select 11 as n`])).toMatchObject([[{ n: 10 }], [{ n: 11 }]]);
      await expect(Promise.resolve(pg.unsafe('select no_such_column'))).rejects.toMatchObject({ code: '42703' });
    });
    expect(dbPhaseSeconds.count(labels('driver_wait'))).toBeGreaterThanOrEqual(8);
    expect(dbPhaseSeconds.count(labels('assigned_round_trip', 'error'))).toBe(1);
    expect(dbPhaseSeconds.render().join('\n')).not.toMatch(/no_such_column|select |postgres:\/\/|platinum_test/);
    dbPhaseSeconds.reset();
    syncReliabilityMetrics(false);
    await requestScope.run(true, () => pg`select 12`);
    expect(dbPhaseSeconds.count(labels('driver_wait'))).toBe(0);
  } finally { await pg.end({ timeout: 1 }); }
});

test.skipIf(!url)('pipelining wait remains in assigned round trip, never labelled server execution', async () => {
  const pg = postgres(url!, { max: 1, max_pipeline: 20, prepare: false, fetch_types: false,
    ...{ queryObserver: requestQueryObserver('request', () => true) } });
  try {
    await pg`select 1`;
    syncReliabilityMetrics(true);
    await Promise.all([pg.unsafe('select pg_sleep(0.1)'), pg.unsafe('select 42 as n')]);
    expect(dbPhaseSeconds.count(labels('assigned_round_trip'))).toBe(2);
    expect(sum('assigned_round_trip')).toBeGreaterThan(0.17);
    expect(sum('driver_wait')).toBeLessThan(0.08);
  } finally { await pg.end({ timeout: 1 }); }
});

test.skipIf(!url)('a connection refusal records only driver wait, and an observer failure never changes results', async () => {
  syncReliabilityMetrics(true);
  const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const u = new URL(url!); u.port = String(listener.port); listener.stop(true);
  const pg = postgres(u.toString(), { max: 1, connect_timeout: 1,
    ...{ queryObserver: requestQueryObserver('request', () => true) } });
  try { await expect(Promise.resolve(pg`select 1`)).rejects.toBeDefined(); }
  finally { await pg.end({ timeout: 1 }); }
  expect(dbPhaseSeconds.count(labels('driver_wait', 'error'))).toBe(1);
  expect(dbPhaseSeconds.count(labels('assigned_round_trip', 'error'))).toBe(0);
  const healthy = postgres(url!, { max: 1, ...{ queryObserver: () => ({ assigned() { throw new Error('observer'); }, done() { throw new Error('observer'); } }) } });
  try { expect(await healthy`select 13 as n`).toMatchObject([{ n: 13 }]); }
  finally { await healthy.end({ timeout: 1 }); }
});

test.skipIf(!url)('internal prepared-plan retry stays one logical query; switch-off invalidates observations even after re-enable', async () => {
  const pg = postgres(url!, { max: 1, fetch_types: false, ...{ queryObserver: requestQueryObserver('request', () => true) } });
  try {
    await pg.unsafe('create temporary table reliability_plan (n int)');
    const read = () => pg`select * from reliability_plan where n = ${1}`;
    await read();
    await pg.unsafe('alter table reliability_plan add column extra int');
    syncReliabilityMetrics(true);
    expect(await read()).toHaveLength(0);
    expect(dbPhaseSeconds.count(labels('assigned_round_trip'))).toBe(1);
    expect(dbPhaseSeconds.count(labels('assigned_round_trip', 'error'))).toBe(0);
    dbPhaseSeconds.reset();
    const held = Promise.resolve(pg.unsafe('select pg_sleep(0.1)'));
    await Bun.sleep(20); syncReliabilityMetrics(false);
    await Bun.sleep(20); syncReliabilityMetrics(true);
    await held;
    expect(dbPhaseSeconds.count(labels('assigned_round_trip'))).toBe(0);
  } finally { await pg.end({ timeout: 1 }); }
});

test('disabled hook never checks request context or allocates an observer', () => {
  syncReliabilityMetrics(false);
  let calls = 0;
  expect(requestQueryObserver('request', () => { calls++; return true; })()).toBeNull();
  expect(calls).toBe(0);
});
