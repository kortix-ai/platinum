import { describe, expect, test } from 'bun:test';
import { pollTimingWorthLogging, pollTimingLine } from './hostPollTiming';

describe('pollTimingLine', () => {
  test('names every phase, the answer size, the ops and the sandboxes of one poll', () => {
    const line = pollTimingLine('host_A', [
      { op: 'sandbox.start', sandbox_id: 'sbx_1' }, { op: 'sandbox.start', sandbox_id: 'sbx_2' }, { op: 'sandbox.create', sandbox_id: 'sbx_3' },
    ], { claim: 14.4, archive: 0.2, env: 61.6 }, 3.49, 183456, true);
    expect(line).toBe('[poll-timing] host=host_A n=3 waited=1 claim=14 archive=0 env=62 json=3 bytes=183456 ops=start:2,create:1 sbx=sbx_1,sbx_2,sbx_3');
  });

  test('a command with no sandbox still prints', () => {
    expect(pollTimingLine('h', [{ op: 'template.build' }], { claim: 1, archive: 0, env: 0 }, 0, 10, false))
      .toContain('ops=template.build:1 sbx=-');
  });
});

// Background volume work that went fast is not printed; a lifecycle op or a slow poll is.
test('pollTimingWorthLogging: fast background-only polls are quiet, everything else prints', () => {
  const fast = { claim: 5, archive: 0, env: 0 };
  const bg = [{ op: 'volume.sync', sandbox_id: 'sbx_1' }, { op: 'volume.gateway.merge', sandbox_id: null }];
  expect(pollTimingWorthLogging(bg, fast, 1)).toBe(false);
  expect(pollTimingWorthLogging(bg, { claim: 40, archive: 0, env: 5 }, 5)).toBe(true);      // 50 ms: slow enough
  for (const op of ['sandbox.create', 'sandbox.start', 'sandbox.stop', 'volume.mount', 'template.materialize']) {
    expect(pollTimingWorthLogging([...bg, { op, sandbox_id: 'sbx_2' }], fast, 1)).toBe(true);
  }
});
