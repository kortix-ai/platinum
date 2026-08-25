import { describe, expect, test } from 'bun:test';
import {
  classifyStartupCommand,
  renderStartupHistogram,
  STARTUP_OVERFLOW_BUCKET_MS,
  startupBucketFor,
  startupObservation,
  type StartupHistogramRow,
} from './sandboxStartupMetrics';

describe('sandbox startup command classification', () => {
  test('separates cold creates, warm clones, starts, and resume aliases', () => {
    expect(classifyStartupCommand({ op: 'sandbox.create' })).toEqual({ operation: 'create', path: 'cold_boot' });
    expect(classifyStartupCommand({ op: 'sandbox.restore_clone' })).toEqual({ operation: 'create', path: 'warm_clone' });
    expect(classifyStartupCommand({ op: 'sandbox.start', payload: { startupOperation: 'start' } }))
      .toEqual({ operation: 'start', path: 'stateful' });
    expect(classifyStartupCommand({ op: 'sandbox.start', payload: { startupOperation: 'resume' } }))
      .toEqual({ operation: 'resume', path: 'stateful' });
    expect(classifyStartupCommand({ op: 'sandbox.resume' }))
      .toEqual({ operation: 'resume', path: 'stateful' });
  });

  test('keeps rolling-upgrade starts in the denominator and rejects unrelated commands', () => {
    expect(classifyStartupCommand({ op: 'sandbox.start', payload: { sandboxId: 'sbx_old' } }))
      .toEqual({ operation: 'start', path: 'stateful' });
    expect(classifyStartupCommand({ op: 'sandbox.exec' })).toBeNull();
  });
});

test('observation separates queue, host-to-ready, and enqueue-to-ready wall time', () => {
  const createdAt = new Date('2026-08-26T00:00:00.000Z');
  const pickedAt = new Date('2026-08-26T00:00:00.125Z');
  const finishedAt = new Date('2026-08-26T00:00:01.875Z');
  expect(startupObservation({ op: 'sandbox.create', createdAt, pickedAt }, 'done', finishedAt)).toEqual({
    operation: 'create',
    path: 'cold_boot',
    outcome: 'success',
    durationsMs: { queue: 125, host_to_ready: 1_750, enqueue_to_ready: 1_875 },
  });
});

test('invalid/missing timestamps are ignored and negative clock deltas clamp to zero', () => {
  expect(startupObservation({ op: 'sandbox.create', createdAt: new Date() }, 'done', new Date())).toBeNull();
  const finishedAt = new Date('2026-08-26T00:00:00.000Z');
  const got = startupObservation({
    op: 'sandbox.start', createdAt: new Date(finishedAt.getTime() + 2_000),
    pickedAt: new Date(finishedAt.getTime() + 1_000),
  }, 'failed', finishedAt);
  expect(got?.durationsMs).toEqual({ queue: 0, host_to_ready: 0, enqueue_to_ready: 0 });
  expect(got?.outcome).toBe('failure');
});

test('bucket boundaries are inclusive and preserve an overflow bin', () => {
  expect(startupBucketFor(100)).toBe(100);
  expect(startupBucketFor(101)).toBe(250);
  expect(startupBucketFor(1_800_000)).toBe(1_800_000);
  expect(startupBucketFor(1_800_001)).toBe(STARTUP_OVERFLOW_BUCKET_MS);
});

test('Prometheus renderer makes non-cumulative bins cumulative and emits zero series', () => {
  const base = {
    operation: 'create', path: 'cold_boot', phase: 'host_to_ready', outcome: 'success',
  };
  const rows: StartupHistogramRow[] = [
    { ...base, bucket_upper_ms: 500, bin_count: 2, sample_sum_ms: 750 },
    { ...base, bucket_upper_ms: 8_000, bin_count: 1, sample_sum_ms: 6_000 },
    { ...base, bucket_upper_ms: -1, bin_count: 1, sample_sum_ms: 2_000_250 },
  ];
  const rendered = renderStartupHistogram(rows).join('\n');
  const labels = 'operation="create",path="cold_boot",phase="host_to_ready",outcome="success"';
  expect(rendered).toContain(`platinum_sandbox_startup_duration_seconds_bucket{${labels},le="0.5"} 2`);
  expect(rendered).toContain(`platinum_sandbox_startup_duration_seconds_bucket{${labels},le="8"} 3`);
  expect(rendered).toContain(`platinum_sandbox_startup_duration_seconds_bucket{${labels},le="+Inf"} 4`);
  expect(rendered).toContain(`platinum_sandbox_startup_duration_seconds_sum{${labels}} 2007`);
  expect(rendered).toContain(`platinum_sandbox_startup_duration_seconds_count{${labels}} 4`);
  expect(rendered).toContain('platinum_sandbox_startup_duration_seconds_count{operation="resume",path="stateful",phase="enqueue_to_ready",outcome="failure"} 0');
});
