// Restoring a checkpoint that does not exist answered 503
// `juicefs_snapshot_host_incompatible`, because the host-capability gate ran
// before the checkpoint was ever looked up. A caller could not tell a typo from
// an unrolled fleet, and the fleet was blamed for the caller's mistake.
//
// A source-order test, deliberately: the bug IS the order of two statements
// inside one route, and the authoritative `FOR UPDATE` re-read that actually
// admits the restore is unchanged and sits further down the same handler.
//
// Run: `bun test src/api/volumes.checkpointRestoreNotFound.test.ts`
import { test, expect, describe } from 'bun:test';

const source = await Bun.file(new URL('./volumes.ts', import.meta.url)).text();

/** The body of the `/:id/snapshots/:snapshotId/restore` handler. */
const restoreRoute = (() => {
  const start = source.indexOf(".post('/:id/snapshots/:snapshotId/restore'");
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf("\n  .", start + 10);
  return source.slice(start, end > 0 ? end : undefined);
})();

describe('a checkpoint that does not exist is a 404', () => {
  test('the checkpoint lookup precedes the host-capability gate', () => {
    const lookup = restoreRoute.indexOf('juicefs_snapshot_not_found');
    const capability = restoreRoute.indexOf('juicefs_snapshot_host_incompatible');
    expect(lookup).toBeGreaterThan(-1);
    expect(capability).toBeGreaterThan(-1);
    expect(lookup).toBeLessThan(capability);
  });

  test('the refusal is a 404 and names the checkpoint the caller asked for', () => {
    expect(restoreRoute).toContain(
      "return c.json({ error: 'checkpoint not found', code: 'juicefs_snapshot_not_found', snapshot_id: snapshotId }, 404)",
    );
  });

  test('the lookup is scoped to this volume and this driver', () => {
    const i = restoreRoute.indexOf('candidateSnapshot');
    const clause = restoreRoute.slice(i, restoreRoute.indexOf('juicefs_snapshot_not_found', i));
    for (const scope of ['volumeSnapshots.id, snapshotId', 'volumeSnapshots.volumeId, v.id', "volumeSnapshots.driver, 'juicefs'"]) {
      expect(clause).toContain(scope);
    }
  });

  test('the authoritative admission fence is untouched', () => {
    // The FOR UPDATE re-read inside insertPending is what admits the restore;
    // the pre-check above it is a courtesy, never the gate.
    expect(restoreRoute).toContain("eq(volumeSnapshots.state, 'ready')");
    expect(restoreRoute).toContain('juicefs_snapshot_not_ready');
    expect(restoreRoute).toContain(".limit(1).for('update')");
  });
});
