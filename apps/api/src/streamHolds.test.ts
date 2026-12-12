// streamHolds.ts: the drain waits for streamed responses as well as for
// requests in flight, and asks them to finish STREAM_FINISH_LEAD_MS before its
// deadline. Before it, gracefulShutdown waited only on server.ts's inFlight,
// which a streamed exec leaves when its handler returns the 200, and exited
// under the open body. The stream's own answer is pinned in
// src/api/exec-stream.test.ts.
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  STREAM_FINISH_LEAD_MS, _resetStreamHoldsForTests, drainRequestsAndStreams, finishStreams, holdStream, streamHolds, streamsFinishing,
} from './streamHolds';

afterEach(() => { _resetStreamHoldsForTests(); });

test('returns at once when nothing is open', async () => {
  const t0 = Date.now();
  expect(await drainRequestsAndStreams(t0 + 10_000, () => 0)).toEqual({ inFlight: 0, streams: 0 });
  expect(Date.now() - t0).toBeLessThan(50);
});

test('waits for requests in flight, as before', async () => {
  let inFlight = 1;
  setTimeout(() => { inFlight = 0; }, 250);
  const t0 = Date.now();
  expect(await drainRequestsAndStreams(t0 + 10_000, () => inFlight)).toEqual({ inFlight: 0, streams: 0 });
  expect(Date.now() - t0).toBeGreaterThanOrEqual(200);
});

test('waits for an open stream, asks it to finish STREAM_FINISH_LEAD_MS before the deadline, and returns once it has', async () => {
  let askedAt = 0;
  const release = holdStream(() => { askedAt = Date.now(); setTimeout(() => release(), 20); });
  const t0 = Date.now();
  const deadline = t0 + STREAM_FINISH_LEAD_MS + 400;
  const left = await drainRequestsAndStreams(deadline, () => 0);
  expect(left).toEqual({ inFlight: 0, streams: 0 });
  expect(askedAt).toBeGreaterThanOrEqual(deadline - STREAM_FINISH_LEAD_MS);
  expect(askedAt).toBeLessThan(deadline - STREAM_FINISH_LEAD_MS + 300);
  expect(Date.now()).toBeLessThan(deadline);   // the deadline is not lengthened, nor waited out
  expect(streamsFinishing()).toBe(true);
});

test('a stream that ends by itself first is never asked', async () => {
  let asked = false;
  const release = holdStream(() => { asked = true; });
  setTimeout(release, 150);
  expect(await drainRequestsAndStreams(Date.now() + STREAM_FINISH_LEAD_MS + 2_000, () => 0)).toEqual({ inFlight: 0, streams: 0 });
  expect(asked).toBe(false);
  expect(streamHolds()).toBe(0);
});

test('a stream that ignores the ask is reported at the deadline, which is not lengthened', async () => {
  holdStream(() => {});
  const deadline = Date.now() + STREAM_FINISH_LEAD_MS + 200;
  expect(await drainRequestsAndStreams(deadline, () => 0)).toEqual({ inFlight: 0, streams: 1 });
  expect(Date.now() - deadline).toBeLessThan(250);
});

test('a stream registered after the ask is asked at once, and each is asked once', async () => {
  finishStreams();
  let asked = 0;
  holdStream(() => { asked++; });
  await Promise.resolve();
  finishStreams();
  expect(asked).toBe(1);
});

test("gracefulShutdown drains through it, within DRAIN_TIMEOUT_MS's existing deadline", () => {
  const src = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
  const shutdown = src.slice(src.indexOf('async function gracefulShutdown('));
  const body = shutdown.slice(0, shutdown.indexOf('\n}\n'));
  expect(body).toContain('const deadline = drainDeadline;');
  expect(body).toContain('await drainRequestsAndStreams(deadline, () => inFlight)');
  // The old wait, on in-flight requests alone, is gone.
  expect(body).not.toMatch(/while \(Date\.now\(\) < deadline && inFlight > 0\)/);
  expect(src).toContain("const DRAIN_TIMEOUT_MS = parseInt(process.env.PT_DRAIN_TIMEOUT_MS ?? '30000');");
});
