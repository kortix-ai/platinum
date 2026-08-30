// The escalation policy, without a database or a live alert sink.
import { test, expect, describe, beforeEach } from 'bun:test';
import {
  escalateUnpairedCells, unpairedKey, __resetCellPairingWatchForTests,
  CELL_UNPAIRED_SUPPRESSION_MS, CELL_UNPAIRED_AFTER_MS,
} from './cellPairingWatch';

const row = (hostId: string, orgId: string, sandboxId = 'sbx_1') =>
  ({ hostId, orgId, sandboxId, startedAt: null });

beforeEach(() => __resetCellPairingWatchForTests());

describe('unpaired-cell escalation', () => {
  test('escalates once, then suppresses for the hour', () => {
    const t0 = 1_000_000;
    expect(escalateUnpairedCells([row('h1', 'o1')], t0)).toHaveLength(1);
    expect(escalateUnpairedCells([row('h1', 'o1')], t0 + 60_000)).toHaveLength(0);
    expect(escalateUnpairedCells([row('h1', 'o1')], t0 + CELL_UNPAIRED_SUPPRESSION_MS + 1)).toHaveLength(1);
  });

  // The whole point of clearing on recovery: an org that pairs, loses its peer,
  // and is alone again is a NEW durability regression, not a continuation.
  test('pairing clears the suppression, so the next loss alerts again', () => {
    const t0 = 2_000_000;
    expect(escalateUnpairedCells([row('h1', 'o1')], t0)).toHaveLength(1);
    expect(escalateUnpairedCells([], t0 + 1_000)).toHaveLength(0);      // paired
    expect(escalateUnpairedCells([row('h1', 'o1')], t0 + 2_000)).toHaveLength(1);
  });

  test('suppression is per (host, org), not global', () => {
    const t0 = 3_000_000;
    expect(escalateUnpairedCells([row('h1', 'o1')], t0)).toHaveLength(1);
    const second = escalateUnpairedCells([row('h1', 'o1'), row('h2', 'o1'), row('h1', 'o2')], t0 + 10);
    expect(second.map(unpairedKey).sort()).toEqual(['h1:o2', 'h2:o1']);
  });

  test('the grace period is long enough for a partner to boot and form an ensemble', () => {
    // Measured on dev: a cell reaches running in ~1 min and the ensemble
    // re-forms across an epoch or two after that. Anything under ~3 min would
    // alert on healthy provisioning.
    expect(CELL_UNPAIRED_AFTER_MS).toBeGreaterThanOrEqual(3 * 60_000);
  });
});
