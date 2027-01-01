import { afterEach, describe, expect, test } from 'bun:test';
import {
  LAT_EDGES_MS, RING_MIN, __resetVolApiStatsForTests, histPercentile, latBucket, recordS3Answer, recordSfsCall, s3StatusIsError,
  sumWindow, volApiAlerts, volApiBuckets, volApiHealthCheck, type VolApiLimits, type VolApiTotals,
} from './volApiStats';
import { noteAnswer } from '../api/volumeS3';

const L: VolApiLimits = { windowMin: 10, s3ErrPct: 5, s3MinRequests: 20, s3P95Ms: 2000, s3MinLatency: 20, sfsFailPct: 5, sfsBusyPct: 10, sfsMinCalls: 20 };
const T0 = 1_700_000_000_000;
const keys = (a: { key: string; severity: string }[]) => a.map((x) => `${x.key}/${x.severity}`).sort();
const totals = (o: Partial<VolApiTotals> = {}): VolApiTotals => ({
  s3: 0, s3err: 0, lat: new Array(LAT_EDGES_MS.length + 1).fill(0), sfs: 0, sfsFail: 0, sfsBusy: 0, minutes: 10, ...o,
});
/** A histogram with n samples at `ms` and the rest (to `total`) at 25 ms. */
const lat = (total: number, n: number, ms: number) => {
  const h = new Array(LAT_EDGES_MS.length + 1).fill(0);
  h[latBucket(25)] += total - n;
  h[latBucket(ms)] += n;
  return h;
};

afterEach(() => __resetVolApiStatsForTests());

describe('vol_s3_5xx_rate', () => {
  test('a 5xx share at the threshold warns, 5x it is critical, under it is quiet', () => {
    expect(keys(volApiAlerts(totals({ s3: 100, s3err: 5 }), L))).toEqual(['vol_s3_5xx_rate/warning']);
    expect(keys(volApiAlerts(totals({ s3: 100, s3err: 25 }), L))).toEqual(['vol_s3_5xx_rate/critical']);
    expect(volApiAlerts(totals({ s3: 100, s3err: 4 }), L)).toEqual([]);
  });
  test('too few requests to mean anything is not a rate', () => {
    expect(volApiAlerts(totals({ s3: 10, s3err: 10 }), L)).toEqual([]);
  });
  test('a throttle and a 501 are the client\'s, not ours', () => {
    expect(s3StatusIsError(503, true)).toBe(false);
    expect(s3StatusIsError(501, false)).toBe(false);
    expect(s3StatusIsError(503, false)).toBe(true);
    expect(s3StatusIsError(500, false)).toBe(true);
    expect(s3StatusIsError(404, false)).toBe(false);
  });
});

describe('vol_s3_latency_p95', () => {
  test('p95 is the upper edge of the bucket the 95th sample is in', () => {
    expect(histPercentile(lat(100, 5, 3000), 0.95)).toBe(25);
    expect(histPercentile(lat(100, 6, 3000), 0.95)).toBe(5000);
    expect(histPercentile(lat(100, 6, 120_000), 0.95)).toBe(Infinity);
    expect(histPercentile(lat(0, 0, 0), 0.95)).toBeNull();
  });
  test('a slow p95 warns, 5x the threshold is critical, too few samples are quiet', () => {
    expect(keys(volApiAlerts(totals({ lat: lat(100, 10, 1500) }), L))).toEqual(['vol_s3_latency_p95/warning']);
    expect(keys(volApiAlerts(totals({ lat: lat(100, 10, 25_000) }), L))).toEqual(['vol_s3_latency_p95/critical']);
    expect(volApiAlerts(totals({ lat: lat(100, 4, 25_000) }), L)).toEqual([]);
    expect(volApiAlerts(totals({ lat: lat(10, 10, 25_000) }), L)).toEqual([]);
  });
});

describe('vol_sharedfs_api_failing / vol_sharedfs_busy', () => {
  test('failed and timed-out calls warn at 5%, page at 25%', () => {
    expect(keys(volApiAlerts(totals({ sfs: 100, sfsFail: 5 }), L))).toEqual(['vol_sharedfs_api_failing/warning']);
    expect(keys(volApiAlerts(totals({ sfs: 100, sfsFail: 30 }), L))).toEqual(['vol_sharedfs_api_failing/critical']);
    expect(volApiAlerts(totals({ sfs: 10, sfsFail: 10 }), L)).toEqual([]);
  });
  test('"volume is busy" answers warn at 10%, page at 50%', () => {
    expect(keys(volApiAlerts(totals({ sfs: 100, sfsBusy: 10 }), L))).toEqual(['vol_sharedfs_busy/warning']);
    expect(keys(volApiAlerts(totals({ sfs: 100, sfsBusy: 60 }), L))).toEqual(['vol_sharedfs_busy/critical']);
    expect(volApiAlerts(totals({ sfs: 100, sfsBusy: 9 }), L)).toEqual([]);
  });
});

describe('the counters', () => {
  test('recorded answers land in per-minute buckets the window sums across instances', () => {
    for (let i = 0; i < 30; i++) recordS3Answer(i < 3 ? 500 : 200, false, 40, T0);
    recordS3Answer(503, true, 10, T0); // a throttle: counted, not an error, no latency
    recordSfsCall('ok', T0 + 60_000);
    recordSfsCall('unreachable', T0 + 60_000);
    recordSfsCall('busy', T0 + 60_000);
    recordSfsCall('stopped', T0 + 60_000);
    const b = volApiBuckets(T0 + 60_000);
    expect(b.length).toBe(2);
    const row = { a: { at: T0, b }, b: { at: T0, b } };
    const t = sumWindow(row, 10, T0 + 60_000);
    expect([t.s3, t.s3err, t.sfs, t.sfsFail, t.sfsBusy]).toEqual([62, 6, 6, 2, 2]);
    expect(t.lat.reduce((x, y) => x + y, 0)).toBe(60);
  });
  test('buckets older than the window, and older than the ring, are not read', () => {
    recordS3Answer(500, false, null, T0);
    expect(sumWindow({ a: { at: T0, b: volApiBuckets(T0) } }, 10, T0 + 10 * 60_000).s3).toBe(0);
    expect(sumWindow({ a: { at: T0, b: volApiBuckets(T0) } }, 10, T0 + 9 * 60_000).s3).toBe(1);
    expect(volApiBuckets(T0 + RING_MIN * 60_000)).toEqual([]);
    expect(sumWindow(null, 10, T0).s3).toBe(0);
    expect(sumWindow({ junk: 1, bad: { b: [{ m: 'x' }] } }, 10, T0).s3).toBe(0);
  });
  test('the check reads the shared row and pages', async () => {
    for (let i = 0; i < 40; i++) recordS3Answer(i < 20 ? 502 : 200, false, null, T0);
    const sql: any = async () => [{ value: { cp1: { at: T0, b: volApiBuckets(T0) } } }];
    expect(keys(await volApiHealthCheck(sql, L, T0))).toEqual(['vol_s3_5xx_rate/critical']);
    const broken: any = async () => { throw new Error('db down'); };
    expect(await volApiHealthCheck(broken, L, T0)).toEqual([]);
  });
});

describe('the S3 front counts its answers', () => {
  const req = (method: string, h: Record<string, string> = {}) => new Request('http://s3.test/b/k', { method, headers: h });
  const res = (status: number, h: Record<string, string> = {}) => new Response(null, { status, headers: h });
  test('a 500 is an error; a small GET, HEAD and PUT and an error answer are timed, a big one is not', () => {
    noteAnswer(req('GET'), res(500, { 'content-length': '10' }), 3000, T0);
    noteAnswer(req('HEAD'), res(200), 3000, T0);
    noteAnswer(req('PUT', { 'content-length': '100' }), res(200), 3000, T0);
    noteAnswer(req('PUT', { 'content-length': String(1 << 30) }), res(200), 3000, T0);
    noteAnswer(req('GET'), res(200, { 'content-length': String(1 << 30) }), 3000, T0);
    noteAnswer(req('POST'), res(200), 3000, T0);
    noteAnswer(req('GET'), res(403), 3000, T0); // an error body: small, timed
    noteAnswer(req('GET'), res(200), 3000, T0); // a streamed body of no known length: not timed
    const [b] = volApiBuckets(T0);
    expect(b!.s3).toBe(8);
    expect(b!.s3err).toBe(1);
    expect(b!.lat[latBucket(3000)]).toBe(4);
  });
});
