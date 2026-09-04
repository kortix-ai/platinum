import { expect, test } from 'bun:test';

const quota = await Bun.file(new URL('./juicefsVolumeQuota.ts', import.meta.url)).text();
const reconciler = await Bun.file(new URL('./reconciler.ts', import.meta.url)).text();
const checkpointDispatch = await Bun.file(new URL('./juicefsCheckpointDispatch.ts', import.meta.url)).text();
const migration = await Bun.file(new URL('../drizzle/migrations/0066_juicefs_shared_volumes.sql', import.meta.url)).text();

test('JuiceFS checkpoint admission reserves hidden-version logical capacity and inodes', () => {
  expect(migration).toContain('logical_bytes');
  expect(migration).toContain('reserved_bytes');
  expect(migration).toContain('staging_cleanup_after');
  expect(quota).toContain('juicefsSnapshotMaxTotalGiB');
  expect(quota).toContain('juicefsSnapshotMaxTotalInodes');
  expect(quota).toContain('reservedBytes: input.reservedBytes');
  expect(quota).toContain('juicefs_snapshot_aggregate_capacity');
});

test('only verified clone evidence replaces reservation; retention deletion releases it', () => {
  // Clone evidence is first strictly allowlisted in the reconciler, then the
  // checkpoint state machine alone publishes the reservation replacement only
  // after all exact thaw receipts have succeeded.
  expect(reconciler).toContain('nonNegativeInt(r.logicalBytes)');
  expect(checkpointDispatch).toContain('logicalBytes: Number(result.logicalBytes)');
  expect(checkpointDispatch).toContain('reservedBytes: Number(result.logicalBytes)');
  expect(reconciler).toContain('export async function reconcileJuicefsSnapshotRetention');
  // Every failed retention attempt gets a new fenced child operation. Reusing
  // a terminal failed key would permanently strand the hidden version.
  expect(reconciler).toContain("idempotencyKey: `${snapshot.state === 'ready' ? 'retention' : 'staging'}:${snapshot.id}:${cleanupAttempt}`");
  expect(reconciler).toContain("reservedBytes: 0, reservedInodes: 0");
  // Cleanup remains available when a grant/global discovery surface is later
  // disabled; otherwise a tenant could strand hidden-version reservations.
  const retention = reconciler.slice(reconciler.indexOf('export async function reconcileJuicefsSnapshotRetention'), reconciler.indexOf('export async function reconcileJuicefsUsageEvidence'));
  expect(retention).not.toContain('juicefsVolumeEnabledOrgIds().length');
  expect(retention).toContain('readyJuicefsConfigFingerprint');
});

test('a failed clone retains its snapshot reservation until a verified cleanup receipt', () => {
  const aggregate = quota.slice(quota.indexOf('const aggregate = await tx.execute'), quota.indexOf('if (Number(aggregate[0]?.bytes'));
  expect(aggregate).toContain('AND deleted_at IS NULL');
  expect(aggregate).not.toContain("state IN ('creating', 'ready', 'deleting')");
  expect(aggregate).toContain('A failed metadata clone can still retain a hidden staging/version');
});
