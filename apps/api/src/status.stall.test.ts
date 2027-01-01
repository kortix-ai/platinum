// A slow API probe's cause, kept where the database can be read (status.ts apiStallEntry, sampleOnce recordStall).
// Prod 2026-12-21..24: 16 public "api degraded" samples on the EU control plane, each a SELECT 1 over 1 s on the
// probe and its re-check, and nothing but that journal line to say whether the request pool or the database waited.
import { beforeEach, expect, test } from 'bun:test';
import { apiCauseSuffix, apiStallEntry, sampleFindings, sampleOnce, __resetStatusSamplerForTests, API_SLOW_MS, type ApiStall, type Level, type StatusDiag } from './status';

const comp = (key: string, status: Level, detail = status === 'operational' ? 'operational' : 'elevated latency') =>
  ({ key, name: key, status, detail });

beforeEach(() => __resetStatusSamplerForTests());

test('a fast probe leaves no stall entry', () => {
  expect(apiStallEntry('t', 'operational', { apiMs: 12 })).toBeNull();
  expect(apiStallEntry('t', 'operational', { apiMs: API_SLOW_MS })).toBeNull();
  expect(apiStallEntry('t', 'operational', {})).toBeNull();
});

test('a slow probe keeps every measurement it took', () => {
  const d: StatusDiag = { apiMs: 1800, apiRecheckMs: 1400, apiStatusPoolMs: 9, loopLagMs: 3 };
  expect(apiStallEntry('2026-12-24T07:54:57Z', 'degraded', d)).toEqual(
    { at: '2026-12-24T07:54:57Z', status: 'degraded', apiMs: 1800, recheckMs: 1400, statusPoolMs: 9, loopLagMs: 3 });
  expect(apiStallEntry('t', 'operational', { apiMs: 1500, apiRecheckMs: 20 })).toEqual(
    { at: 't', status: 'operational', apiMs: 1500, recheckMs: 20, statusPoolMs: null, loopLagMs: null });
});

test('the alert line names the status pool and the loop lag only when measured', () => {
  expect(apiCauseSuffix({})).toBe('');
  expect(apiCauseSuffix({ apiStatusPoolMs: 9, loopLagMs: 3 })).toBe(', status pool 9 ms, event loop lag 3 ms');
  const f = sampleFindings([comp('api', 'degraded')], { apiMs: 1800, apiRecheckMs: 1400, apiStatusPoolMs: 2100 });
  expect(f[0].line).toBe('api degraded: elevated latency (SELECT 1 1800 ms, re-check 1400 ms, status pool 2100 ms)');
});

function deps(api: Level, diag: StatusDiag, recordFails = false) {
  const events: string[] = [];
  const stalls: ApiStall[] = [];
  return {
    events, stalls,
    d: {
      compute: async (dg: StatusDiag) => { Object.assign(dg, diag); events.push('compute'); return [comp('api', api), comp('compute', 'operational')]; },
      store: async () => { events.push('store'); },
      alert: (key: string, _l: string, _c: string, status: Level) => { events.push(`alert ${key} ${status}`); },
      warn: () => {},
      recordStall: async (e: ApiStall) => { events.push('stall'); stalls.push(e); if (recordFails) throw new Error('read-only'); },
    },
  };
}

test('a degraded sample records its stall after it is stored', async () => {
  const { events, stalls, d } = deps('degraded', { apiMs: 1800, apiRecheckMs: 1400, apiStatusPoolMs: 9 });
  expect(await sampleOnce(d)).toBe('stored');
  expect(events).toEqual(['compute', 'store', 'stall', 'alert api degraded']);
  expect(stalls[0]).toMatchObject({ status: 'degraded', apiMs: 1800, recheckMs: 1400, statusPoolMs: 9 });
});

test('a stall the re-check cleared is recorded too, as operational', async () => {
  const { stalls, d } = deps('operational', { apiMs: 1300, apiRecheckMs: 15 });
  await sampleOnce(d);
  expect(stalls).toHaveLength(1);
  expect(stalls[0].status).toBe('operational');
});

test('a fast sample records nothing', async () => {
  const { events, d } = deps('operational', { apiMs: 8 });
  await sampleOnce(d);
  expect(events).toEqual(['compute', 'store']);
});

test('a stall that cannot be recorded never fails the sample or its alert', async () => {
  const { events, d } = deps('degraded', { apiMs: 1800, apiRecheckMs: 1400 }, true);
  expect(await sampleOnce(d)).toBe('stored');
  expect(events).toEqual(['compute', 'store', 'stall', 'alert api degraded']);
});
