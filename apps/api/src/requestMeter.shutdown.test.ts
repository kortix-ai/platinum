// THE METER IS FLUSHED ON SHUTDOWN. It lives in memory and the sampler writes it
// every 60 s; a blue-green swap that skipped it threw away up to a minute of
// billable requests, per deploy, silently (found 2026-09-05). gracefulShutdown
// ends in process.exit, so its ORDER is pinned in source: the meter flush sits
// after the drain loop and before the pools close — the same slot as the audit
// flush, for the same reason.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
const fn = src.slice(src.indexOf('async function gracefulShutdown('), src.indexOf("process.on('SIGTERM'"));

test('gracefulShutdown flushes the request meter after the drain and before the pools close', () => {
  // The drain waits for requests and open streamed responses together (streamHolds.ts).
  const drain = fn.indexOf('await drainRequestsAndStreams(deadline');
  const meter = fn.indexOf('await drainRequestUsage(5_000)');
  const pools = fn.indexOf('sql.end(');
  expect(drain).toBeGreaterThan(-1);
  expect(meter, 'the meter flush is missing from gracefulShutdown').toBeGreaterThan(drain);
  expect(pools).toBeGreaterThan(meter);
});

test('and the flush is imported from the meter, not re-implemented', () => {
  expect(src).toMatch(/import \{[^}]*drainRequestUsage[^}]*\} from '\.\/requestMeter';/);
});
