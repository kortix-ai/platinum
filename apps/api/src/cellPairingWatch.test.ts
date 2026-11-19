// The escalation policy, without a database or a live alert sink.
import { test, expect, describe, beforeEach } from 'bun:test';
import {
  escalateUnpairedCells, unpairedKey, __resetCellPairingWatchForTests,
  CELL_UNPAIRED_SUPPRESSION_MS, CELL_UNPAIRED_AFTER_MS,
} from './cellPairingWatch';

const row = (hostId: string, orgId: string, worker: string | null = 'w') =>
  ({ hostId, orgId, worker, sandboxId: 'sbx_1', startedAt: null });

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

  test('suppression is per (host, org, Worker), not global', () => {
    const t0 = 3_000_000;
    expect(escalateUnpairedCells([row('h1', 'o1')], t0)).toHaveLength(1);
    const second = escalateUnpairedCells([row('h1', 'o1'), row('h2', 'o1'), row('h1', 'o2'), row('h1', 'o1', 'w2')], t0 + 10);
    expect(second.map(unpairedKey).sort()).toEqual(['h1:o1:w2', 'h1:o2:w', 'h2:o1:w']);
  });

  test('the grace period is long enough for a partner to boot and form an ensemble', () => {
    // Measured on dev: a cell reaches running in ~1 min and the ensemble
    // re-forms across an epoch or two after that. Anything under ~3 min would
    // alert on healthy provisioning.
    expect(CELL_UNPAIRED_AFTER_MS).toBeGreaterThanOrEqual(3 * 60_000);
  });
});

// The alert says WHEN a cell is unpaired; the metric says HOW MANY, and a
// dashboard needs the second. Both must read the same population or the graph
// and the page disagree about the same fleet.
describe('cell metrics agree with the pairing watch', () => {
  const src = () => {
    const { readFileSync } = require('node:fs');
    const { join } = require('node:path');
    return readFileSync(join(import.meta.dir, 'server.ts'), 'utf8') as string;
  };

  test('/metrics exposes a cell count and an unpaired count', () => {
    const s = src();
    expect(s).toContain('aec_cells_running');
    expect(s).toContain('aec_cells_unpaired');
  });

  test('the unpaired metric uses the same predicate as the watch', () => {
    const s = src();
    const at = s.indexOf('AS cells_unpaired');
    expect(at, 'the cells_unpaired subquery moved').toBeGreaterThan(0);
    const q = s.slice(Math.max(0, at - 1400), at);
    // Same four conditions the watch and peerGroups.ts use. A drift here means
    // the graph counts a different fleet than the page.
    // The grace is part of the population, not a detail: without it the gauge
    // counts a cell whose partner is still provisioning and disagrees with the
    // alert about the same fleet at the same instant.
    for (const cond of ["runtime = 'cell'", "state = 'running'", 'deleted_at IS NULL',
                        'HAVING count(*) = 1', "INTERVAL '10 minutes'"]) {
      expect(q, `cells_unpaired must filter on ${cond}`).toContain(cond);
    }
    expect(q).toContain('GROUP BY host_id, org_id, worker');
  });
});
