// THE METER IS FLUSHED ON SHUTDOWN. Its durable journal now survives a failed
// drain, but a successful drain still minimizes outstanding usage. gracefulShutdown
// ends in process.exit, so its ORDER is pinned in source: the meter flush sits
// after the drain loop and before the pools close — the same slot as the audit
// flush, for the same reason.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
const fn = src.slice(src.indexOf('async function gracefulShutdown('), src.indexOf("process.on('SIGTERM'"));

test('gracefulShutdown flushes the request meter after the drain and before the pools close', () => {
  const drain = fn.indexOf('while (Date.now() < deadline && inFlight > 0)');
  const meter = fn.indexOf('await flushRequestUsage()');
  const pools = fn.indexOf('sql.end(');
  expect(drain).toBeGreaterThan(-1);
  expect(meter, 'the meter flush is missing from gracefulShutdown').toBeGreaterThan(drain);
  expect(pools).toBeGreaterThan(meter);
});

test('and the flush is imported from the meter, not re-implemented', () => {
  expect(src).toMatch(/import \{[^}]*flushRequestUsage[^}]*\} from '\.\/requestMeter';/);
});
