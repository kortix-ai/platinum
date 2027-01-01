// Start trace spans past TRACE_KEEP_DAYS are all deleted by one run of the
// trace-retention task, in batches, on a real Postgres.
import { afterAll, beforeEach, expect } from 'bun:test';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { runOnce } from './maintenance';
import { pruneSpans, TRACE_KEEP_DAYS } from './trace';

const pg = intPg();
const T = `job-prune-${crypto.randomUUID()}`;
const left = async () => (await pg`SELECT span FROM runner_trace_spans WHERE trace_id = ${T} ORDER BY span`).map((r) => r.span as string);
const add = (prefix: string, n: number, days: number) => pg`
  INSERT INTO runner_trace_spans (trace_id, span, at, source, clock, recorded_at)
  SELECT ${T}, ${prefix} || g, now(), 'cp', 'cp', now() - make_interval(days => ${days}) FROM generate_series(1, ${n}::int) g`;

beforeEach(async () => { if (DB_READY) await pg`DELETE FROM runner_trace_spans WHERE trace_id = ${T}`; });
afterAll(async () => {
  if (DB_READY) await pg`DELETE FROM runner_trace_spans WHERE trace_id = ${T}`;
  await pg.end();
});

dbTest('one run deletes every span past the window, over several batches, and none inside it', async () => {
  await add('old', 12_000, TRACE_KEEP_DAYS + 1);
  await add('new', 2, TRACE_KEEP_DAYS - 1);
  expect(((await runOnce('trace-retention')) as { spans: number }).spans).toBeGreaterThanOrEqual(12_000);
  expect(await left()).toEqual(['new1', 'new2']);
});

dbTest('a run stops when leadership is lost and when its budget is spent', async () => {
  await add('old', 9, TRACE_KEEP_DAYS + 1);
  expect(await pruneSpans(AbortSignal.abort())).toBe(0);
  expect(await pruneSpans(undefined, { budgetMs: 0 })).toBe(0);
  const ac = new AbortController();
  const run = pruneSpans(ac.signal, { batch: 3, pauseMs: 1_000 });
  setTimeout(() => ac.abort(), 500);
  expect(await run).toBe(3);
  expect((await left()).length).toBe(6);
});
