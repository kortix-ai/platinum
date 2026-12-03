import { test, expect, beforeEach } from 'bun:test';
import {
  runMetricsQueries, joinInFlight, metricsQueryDurationLines, noteMetricsQueryDuration,
  __resetMetricsQueryDurations, METRICS_QUERY_LIMIT,
} from './metricsQueries';

beforeEach(() => __resetMetricsQueryDurations());

const tick = () => new Promise((r) => setTimeout(r, 1));

test('reads run concurrently, never more than the limit at once', async () => {
  let inFlight = 0, peak = 0;
  const task = (v: number) => async () => {
    inFlight++; peak = Math.max(peak, inFlight);
    await tick();
    inFlight--;
    return v;
  };
  const tasks: Record<string, () => Promise<number>> = {};
  for (let i = 0; i < 18; i++) tasks[`q${i}`] = task(i);
  const out = await runMetricsQueries(tasks);
  expect(METRICS_QUERY_LIMIT).toBe(4);
  expect(peak).toBe(4);
  for (let i = 0; i < 18; i++) expect(out[`q${i}`]).toBe(i);
});

test('a failing read rejects the run and still records its duration', async () => {
  const run = runMetricsQueries({ ok: async () => 1, bad: async () => { throw new Error('db down'); } });
  await expect(run).rejects.toThrow('db down');
  const lines = metricsQueryDurationLines().join('\n');
  expect(lines).toContain('platinum_metrics_query_seconds{query="bad"}');
});

test('one series per read name, however many runs', async () => {
  for (let i = 0; i < 5; i++) await runMetricsQueries({ a: async () => 1, b: async () => 2 });
  noteMetricsQueryDuration('a', 1500);
  const series = metricsQueryDurationLines().filter((l) => !l.startsWith('#'));
  expect(series).toEqual([
    'platinum_metrics_query_seconds{query="a"} 1.500',
    expect.stringMatching(/^platinum_metrics_query_seconds\{query="b"\} \d+\.\d{3}$/),
  ]);
});

test('scrapes that overlap share one read; the next scrape reads afresh', async () => {
  let reads = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const read = async () => { reads++; await gate; return reads; };

  const a = joinInFlight('k', read);
  const b = joinInFlight('k', read);
  release();
  expect(await a).toBe(1);
  expect(await b).toBe(1);
  expect(reads).toBe(1);

  // Settled: nothing is kept, so a later caller triggers a new read.
  expect(await joinInFlight('k', async () => { reads++; return reads; })).toBe(2);
});

test('a failed shared read is not kept either', async () => {
  await expect(joinInFlight('f', async () => { throw new Error('x'); })).rejects.toThrow('x');
  expect(await joinInFlight('f', async () => 7)).toBe(7);
});
