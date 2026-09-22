import { expect, test } from 'bun:test';
import {
  existingJuicefsRwAttachmentsByVolume,
  incomingJuicefsRwAttachmentsByVolume,
  juicefsRwAttachmentCapExceededVolume,
} from './juicefsAttachmentLimits';

const sandboxes = await Bun.file(new URL('./api/sandboxes.ts', import.meta.url)).text();
const quota = await Bun.file(new URL('./juicefsVolumeQuota.ts', import.meta.url)).text();

const cloneAndFork = sandboxes.slice(sandboxes.indexOf(".post('/:id/clone'"), sandboxes.indexOf(".post('/:id/run-code'"));
const admission = sandboxes.slice(
  sandboxes.indexOf('async function lockedCloneOrForkReattachPlans'),
  sandboxes.indexOf('/**\n * Materialize a fresh attachment generation'),
);
const rwCaps = quota.slice(
  quota.indexOf('export async function assertJuicefsRwAttachmentCapsAfterOrgLock'),
  quota.indexOf('export async function assertJuicefsAttachLimitsInTransaction'),
);
const restoreAdmission = sandboxes.slice(
  sandboxes.indexOf('async function preAdmitSharedRestoreAttachments'),
  sandboxes.indexOf('function manifestsConflict'),
);

test('clone at the JuiceFS RW cap is transactionally denied before its child row is inserted', () => {
  const clone = cloneAndFork.slice(cloneAndFork.indexOf(".post('/:id/clone'"), cloneAndFork.indexOf(".post('/:id/fork'"));
  expect(clone).toContain('await lockedCloneOrForkReattachPlans(tx, sbx.orgId, cloneManifest)');
  expect(clone.indexOf('lockedCloneOrForkReattachPlans')).toBeLessThan(clone.indexOf('tx.insert(sandboxes)'));
  expect(clone).toContain('if (error instanceof JuicefsVolumeLimitError)');
  expect(rwCaps).toContain("'juicefs_rw_attachment_limit'");
  expect(juicefsRwAttachmentCapExceededVolume(new Map([['vol_clone', 1]]), incomingJuicefsRwAttachmentsByVolume([
    { volumeId: 'vol_clone', mode: 'rw' },
  ]), 1)).toBe('vol_clone');
});

test('fork at the JuiceFS RW cap is transactionally denied before its child row is inserted', () => {
  const fork = cloneAndFork.slice(cloneAndFork.indexOf(".post('/:id/fork'"));
  expect(fork).toContain('await lockedCloneOrForkReattachPlans(tx, sbx.orgId, sourceManifest)');
  expect(fork.indexOf('lockedCloneOrForkReattachPlans')).toBeLessThan(fork.indexOf('tx.insert(sandboxes)'));
  expect(fork).toContain('if (error instanceof JuicefsVolumeLimitError)');
  expect(rwCaps).toContain("'juicefs_rw_attachment_limit'");
  expect(juicefsRwAttachmentCapExceededVolume(new Map([['vol_fork', 2]]), incomingJuicefsRwAttachmentsByVolume([
    { volumeId: 'vol_fork', mode: 'rw' },
  ]), 2)).toBe('vol_fork');
});

test('read-only reattach does not consume an RW writer slot', () => {
  expect(incomingJuicefsRwAttachmentsByVolume([{ volumeId: 'vol_ro', mode: 'ro' }]).size).toBe(0);
  expect(rwCaps).toContain('if (!incomingByVolume.size) return;');
});

test('the full new manifest is counted per volume, including duplicate RW entries', () => {
  const incoming = incomingJuicefsRwAttachmentsByVolume([
    { volumeId: 'vol_multi', mode: 'rw' },
    { volumeId: 'vol_multi', mode: 'rw' },
    { volumeId: 'vol_multi', mode: 'ro' },
  ]);
  expect(incoming.get('vol_multi')).toBe(2);
  expect(juicefsRwAttachmentCapExceededVolume(new Map([['vol_multi', 1]]), incoming, 2)).toBe('vol_multi');
});

test('clone/fork admission serializes the active writer count under the canonical org then volume lock order', () => {
  expect(admission.indexOf('await lockJuicefsVolumeOrgInTransaction(tx, orgId)')).toBeLessThan(
    admission.indexOf('await lockedSharedReattachPlans(tx, orgId, manifest)'),
  );
  expect(admission.indexOf('await lockedSharedReattachPlans(tx, orgId, manifest)')).toBeLessThan(
    admission.indexOf('await assertReattachMountLimits(tx, orgId, null, plans)'),
  );
  expect(rwCaps).toContain("inArray(volumeAttachments.state, ['pending', 'attached', 'detaching'])");
});

test('a target-only RW restore is denied at cap, while a stable replay consumes no extra slot', () => {
  expect(juicefsRwAttachmentCapExceededVolume(new Map([['vol_restore', 1]]), incomingJuicefsRwAttachmentsByVolume([
    { volumeId: 'vol_restore', mode: 'rw' },
  ]), 1)).toBe('vol_restore');
  expect(juicefsRwAttachmentCapExceededVolume(new Map([['vol_restore', 1]]), incomingJuicefsRwAttachmentsByVolume([]), 1)).toBeNull();
  expect(restoreAdmission).toContain('const missing: Array<');
  expect(restoreAdmission.indexOf('if (current) {')).toBeLessThan(restoreAdmission.indexOf('missing.push({ entry, driver })'));
  // Only the target-only entries are new mounts; the entitlement check counts
  // them against the sandbox's existing mounts and each volume's live writers.
  expect(restoreAdmission.indexOf('await assertReattachMountLimits(tx, orgId, sandboxId, missing.map(({ entry }) => entry))')).toBeGreaterThan(-1);
  expect(restoreAdmission.indexOf('await assertReattachMountLimits(tx, orgId, sandboxId, missing.map(({ entry }) => entry))')).toBeLessThan(
    restoreAdmission.indexOf('for (const { entry, driver } of missing)'),
  );
});

test('both restore transactions take the JuiceFS organization fence before their sandbox rows', () => {
  const backupRestore = sandboxes.slice(sandboxes.indexOf(".post('/:id/restore-from-backup'"), sandboxes.indexOf(".post('/:id/restore'"));
  const snapshotRestore = sandboxes.slice(sandboxes.indexOf(".post('/:id/restore'"), sandboxes.indexOf(".post('/:id/clone'"));
  for (const restore of [backupRestore, snapshotRestore]) {
    expect(restore.indexOf('await lockJuicefsVolumeOrgInTransaction(tx, sbx.orgId)')).toBeLessThan(
      restore.indexOf('from(sandboxes)'),
    );
  }
});

test('a re-stated export is the writer that already exists, not a second one', () => {
  const live = [{ volumeId: 'vol_1', sandboxId: 'sbx_1', mountPath: '/mnt/data' }];
  const identical = [{ volumeId: 'vol_1', mode: 'rw' as const, sandboxId: 'sbx_1', mountPath: '/mnt/data' }];
  // The caller's own row drops out of the live count, so one writer plus a
  // retry of that same writer is still one writer.
  expect(existingJuicefsRwAttachmentsByVolume(live, identical).get('vol_1')).toBeUndefined();
  expect(juicefsRwAttachmentCapExceededVolume(
    existingJuicefsRwAttachmentsByVolume(live, identical),
    incomingJuicefsRwAttachmentsByVolume(identical),
    1,
  )).toBeNull();
});

test('only an exact identity is forgiven: another sandbox or another path still counts', () => {
  const live = [{ volumeId: 'vol_1', sandboxId: 'sbx_1', mountPath: '/mnt/data' }];
  for (const incoming of [
    [{ volumeId: 'vol_1', mode: 'rw' as const, sandboxId: 'sbx_2', mountPath: '/mnt/data' }],
    [{ volumeId: 'vol_1', mode: 'rw' as const, sandboxId: 'sbx_1', mountPath: '/mnt/other' }],
    // A batch that cannot name the export it will occupy (clone/fork mints its
    // sandbox after admission) keeps the unchanged, conservative count.
    [{ volumeId: 'vol_1', mode: 'rw' as const }],
  ]) {
    expect(existingJuicefsRwAttachmentsByVolume(live, incoming).get('vol_1')).toBe(1);
    expect(juicefsRwAttachmentCapExceededVolume(
      existingJuicefsRwAttachmentsByVolume(live, incoming),
      incomingJuicefsRwAttachmentsByVolume(incoming),
      1,
    )).toBe('vol_1');
  }
  // An RO entry never claims a writer slot, so it forgives nothing either.
  const readOnly = [{ volumeId: 'vol_1', mode: 'ro' as const, sandboxId: 'sbx_1', mountPath: '/mnt/data' }];
  expect(existingJuicefsRwAttachmentsByVolume(live, readOnly).get('vol_1')).toBe(1);
});

test('exclusion is per volume: a re-stated export does not discount a different volume', () => {
  const live = [
    { volumeId: 'vol_1', sandboxId: 'sbx_1', mountPath: '/mnt/data' },
    { volumeId: 'vol_2', sandboxId: 'sbx_1', mountPath: '/mnt/data' },
  ];
  const existing = existingJuicefsRwAttachmentsByVolume(live, [
    { volumeId: 'vol_1', mode: 'rw', sandboxId: 'sbx_1', mountPath: '/mnt/data' },
  ]);
  expect(existing.get('vol_1')).toBeUndefined();
  expect(existing.get('vol_2')).toBe(1);
});

test('the hot-attach route hands the guard the identity that makes a retry a retry', async () => {
  const volumes = await Bun.file(new URL('./api/volumes.ts', import.meta.url)).text();
  expect(volumes).toContain('sandboxId: body.sandbox_id, mode: body.mode, mountPath: body.mount_path');
  expect(quota).toContain('existingJuicefsRwAttachmentsByVolume(writers, input.attachments)');
});
