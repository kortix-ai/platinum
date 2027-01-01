// The status probe with db.stall_overflow on (status.ts computeComponents): the SELECT 1 and its re-check stay on the
// request pool, outside any request, so a stall's pool timings keep reaching the stall record and the alert lines and
// their answers end the pool's stall (db/acquireDeadline.ts). When the pool is slow or failing, one more SELECT 1 goes
// the way a request's statement goes (requestsPathMs) and decides the public verdict: served there, users were served.
import { beforeEach, expect, test } from 'bun:test';
import { PoolStalledError } from './db/acquireDeadline';
import { API_SLOW_MS, apiCauseSuffix, apiStallEntry, requestsPathMs, sampleFindings, sampleOnce, __resetStatusSamplerForTests, type ApiStall, type Level, type StatusDiag } from './status';

beforeEach(() => __resetStatusSamplerForTests());

test('the requests\' path answered: its time', async () => {
  const ms = await requestsPathMs(async () => [{ '?column?': 1 }]);
  expect(ms).not.toBeNull();
  expect(ms!).toBeLessThan(API_SLOW_MS);
});

test('refused 53300 there too (the pool stalled and no overflow room): slow, not an outage', async () => {
  expect((await requestsPathMs(async () => { throw new PoolStalledError(5000); }))!).toBeGreaterThan(API_SLOW_MS);
  // The overflow's own connect refused by the server: PostgresError 53300 too many clients.
  const tooMany = Object.assign(new Error('sorry, too many clients already'), { code: '53300' });
  expect((await requestsPathMs(async () => { throw tooMany; }))!).toBeGreaterThan(API_SLOW_MS);
});

test('failed some other way: null, and the pool\'s verdict stands', async () => {
  expect(await requestsPathMs(async () => { throw Object.assign(new Error('syntax'), { code: '42601' }); })).toBeNull();
});

test('a stall users were served through keeps the pool\'s timings, with the requests\' path beside them', () => {
  const d: StatusDiag = { apiMs: 5556, apiRecheckMs: 5008, apiStatusPoolMs: 131, loopLagMs: 3, apiServedMs: 40 };
  expect(apiStallEntry('2026-12-25T10:50:03Z', 'operational', d)).toEqual({ at: '2026-12-25T10:50:03Z', status: 'operational',
    apiMs: 5556, recheckMs: 5008, statusPoolMs: 131, loopLagMs: 3, servedMs: 40 });
  expect(apiCauseSuffix(d)).toBe(', status pool 131 ms, event loop lag 3 ms, requests\' path (stall overflow) 40 ms');
  const comp = { key: 'api', name: 'api', status: 'degraded' as Level, detail: 'elevated latency' };
  expect(sampleFindings([comp], { ...d, apiServedMs: 1400 })[0].line)
    .toBe('api degraded: elevated latency (SELECT 1 5556 ms, re-check 5008 ms, status pool 131 ms, event loop lag 3 ms, requests\' path (stall overflow) 1400 ms)');
});

test('an operational sample whose pool stalled is never silent: it is recorded and warned', async () => {
  const warns: string[] = [];
  const stalls: ApiStall[] = [];
  await sampleOnce({
    compute: async (dg: StatusDiag) => {
      Object.assign(dg, { apiMs: 5556, apiRecheckMs: 5008, apiStatusPoolMs: 131, apiServedMs: 40 });
      return [{ key: 'api', name: 'api', status: 'operational', detail: 'operational' }];
    },
    store: async () => {},
    alert: () => {},
    warn: (l: string) => { warns.push(l); },
    recordStall: async (e: ApiStall) => { stalls.push(e); },
  } as any);
  expect(stalls).toEqual([expect.objectContaining({ status: 'operational', apiMs: 5556, recheckMs: 5008, servedMs: 40 })]);
  expect(warns).toEqual([expect.stringContaining('[status] request pool stalled: SELECT 1 5556 ms, re-check 5008 ms')]);
  expect(warns[0]).toContain('requests were served');
});
