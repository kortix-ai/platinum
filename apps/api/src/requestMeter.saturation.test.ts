// The request meter refuses admissions in PROCESS MEMORY. Nothing lands in
// Postgres when it does, so scripts/alert-cron.ts — which is entirely database
// queries — cannot see this outage at any threshold. Before this watch the only
// trace was a console.warn on the 1st and every 1000th rejection, in a journal
// nobody reads until someone already knows to look.
import { expect, test, mock, beforeEach } from 'bun:test';

const captured: Array<{ message: string; level: string; context: any }> = [];
mock.module('./observability', () => ({
  captureMessage: (message: string, level: string, context: any) => { captured.push({ message, level, context }); },
  observabilityEnabled: () => true,
}));

const {
  checkRequestMeterSaturation, resetRequestMeterSaturationWatch,
  SATURATION_ALERT_AFTER_MS, SATURATION_REPEAT_MS, SATURATION_CLEAR_MS,
} = await import('./requestMeter');

const snap = (rejected: number, over: Record<string, number> = {}) => ({
  streams: 10_000, idle: 0, active: 40_000, pending: 0, batches: 0, reserved: 0,
  oldestMs: 0, failingStreams: 0, attempts: 0, rejected, reclaimed: 0, ...over,
});

beforeEach(() => { captured.length = 0; resetRequestMeterSaturationWatch(); });

test('a short refusal burst is absorbed without paging', () => {
  let t = 1_000_000, rejected = 0;
  for (; t < 1_000_000 + SATURATION_ALERT_AFTER_MS; t += 1_000) {
    expect(checkRequestMeterSaturation(t, snap((rejected += 600)))).toBe('refusing');
  }
  expect(captured).toHaveLength(0);
});

test('refusals that persist past the grace window page once, then repeat on a bounded interval', () => {
  let t = 1_000_000, rejected = 0;
  const verdicts: string[] = [];
  // 40 minutes of continuous refusal at 600 req/s.
  for (let i = 0; i < 40 * 60; i++) {
    t += 1_000;
    verdicts.push(checkRequestMeterSaturation(t, snap((rejected += 600), { idle: 9_000 })));
  }
  expect(verdicts.filter(v => v === 'alert')).toHaveLength(1 + Math.floor((40 * 60_000 - SATURATION_ALERT_AFTER_MS) / SATURATION_REPEAT_MS));
  expect(captured[0].level).toBe('error');
  expect(captured[0].message).toContain('refusing admissions');
  expect(captured[0].context).toMatchObject({ alertKey: 'request_meter.saturated', refusedSinceLastCheck: 600 });
  expect(captured[0].context.refusingForMs).toBe(SATURATION_ALERT_AFTER_MS);
  // The payload carries the number that separates backpressure from a stuck
  // reclaim: a full buffer whose streams are idle is not shedding load.
  expect(captured[0].context).toMatchObject({ streams: 10_000, idleStreams: 9_000 });
});

test('one quiet tick is not recovery — the episode holds open across a sweep sawtooth', () => {
  let t = 1_000_000, rejected = 0;
  for (let i = 0; i < 120; i++) checkRequestMeterSaturation((t += 1_000), snap((rejected += 600)));
  expect(captured).toHaveLength(1);
  // A timed sweep frees the map, a burst is admitted, and it jams again.
  expect(checkRequestMeterSaturation((t += 1_000), snap(rejected))).toBe('refusing');
  expect(checkRequestMeterSaturation((t += 1_000), snap((rejected += 600)))).toBe('refusing');
  // Only a quiet window wider than that sawtooth clears it.
  let verdict = '';
  for (let i = 0; i < SATURATION_CLEAR_MS / 1_000 + 1; i++) verdict = checkRequestMeterSaturation((t += 1_000), snap(rejected));
  expect(verdict).toBe('recovered');
  expect(captured).toHaveLength(2);
  expect(captured[1]).toMatchObject({ level: 'warning', message: 'request meter admissions recovered' });
  expect(captured[1].context.alertKey).toBe('request_meter.saturated');
});

test('a burst that clears before the grace window resolves silently', () => {
  let t = 1_000_000;
  checkRequestMeterSaturation(t, snap(600));
  let verdict = '';
  for (let i = 0; i < SATURATION_CLEAR_MS / 1_000 + 1; i++) verdict = checkRequestMeterSaturation((t += 1_000), snap(600));
  expect(verdict).toBe('recovered');
  expect(captured).toHaveLength(0);
  expect(checkRequestMeterSaturation((t += 1_000), snap(600))).toBe('ok');
});
