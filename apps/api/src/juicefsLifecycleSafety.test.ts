import { expect, test } from 'bun:test';

const reconciler = await Bun.file(new URL('./reconciler.ts', import.meta.url)).text();
const dispatch = await Bun.file(new URL('./sharedVolumeAttachmentDispatch.ts', import.meta.url)).text();
const volumes = await Bun.file(new URL('./api/volumes.ts', import.meta.url)).text();
const sandboxes = await Bun.file(new URL('./api/sandboxes.ts', import.meta.url)).text();
const resizeMigration = await Bun.file(new URL('../drizzle/migrations/0066_juicefs_shared_volumes.sql', import.meta.url)).text();
const quota = await Bun.file(new URL('./juicefsVolumeQuota.ts', import.meta.url)).text();
const recovery = await Bun.file(new URL('./juicefsQuotaRecovery.ts', import.meta.url)).text();

test('ambiguous JuiceFS host completion never rolls back a potentially live mount or clone', () => {
  const body = reconciler.slice(reconciler.indexOf('export async function reconcileJuicefsVolumeOperations'), reconciler.indexOf('export async function reconcileSharedVolumeSnapshotOperations'));
  expect(body).toContain('const evidence = juicefsCompletionEvidence(row)');
  expect(body).toContain('const ambiguous = evidence.ambiguous');
  expect(body).toContain("state: 'uncertain'");
  expect(body).toContain('host completion is ambiguous; awaiting same-operation verification');
  expect(body).toContain("op: 'volume.juicefs_status'");
});

test('manual-required host status remains a durable fence and is excluded from automatic status replay', () => {
  const body = Bun.file(new URL('./reconciler.ts', import.meta.url)).text();
  expect(body).resolves.toContain("manualRequiredAt: new Date()");
  expect(body).resolves.toContain("manualResolution: evidence.manualResolution");
  expect(body).resolves.toContain("o.manual_required_at IS NULL");
  expect(body).resolves.toContain("host completion requires manual recovery");
});

test('completion locks the same JuiceFS resource order as admission before its operation row', async () => {
  const body = await Bun.file(new URL('./reconciler.ts', import.meta.url)).text();
  const completion = body.slice(body.indexOf('export async function reconcileJuicefsVolumeOperations'), body.indexOf('export async function replayUncertainJuicefsOperations'));
  const org = completion.indexOf('lockJuicefsVolumeOrgInTransaction(tx, row.org_id)');
  const volume = completion.indexOf("from(volumes)\n        .where(inArray(volumes.id, volumeIds))");
  const attachment = completion.indexOf('from(volumeAttachments)');
  const operation = completion.indexOf('from(juicefsVolumeOperations)');
  expect(org).toBeGreaterThan(-1);
  expect(volume).toBeGreaterThan(org);
  expect(attachment).toBeGreaterThan(volume);
  expect(operation).toBeGreaterThan(attachment);
});

test('expired bootstrap leases fence the prior operation before a same-identity takeover', () => {
  expect(volumes).toContain("const leaseExpired = bootstrap!.state === 'formatting'");
  expect(volumes).toContain("state: 'uncertain', error: 'bootstrap lease expired; awaiting idempotent verification'");
  expect(volumes).toContain("state: 'uninitialized', bootstrapOwnerHostId: null, leaseId: null");
  expect(volumes).toContain('juicefsBootstrapHostSqlGate(bootstrapConfigFingerprint)');
  expect(volumes).toContain('hostSupportsJuicefsBootstrap(candidate, bootstrapConfigFingerprint)');
  expect(volumes).not.toContain("const [candidate] = await db.select({ id: hosts.id }).from(hosts).where(and(eq(hosts.state, 'ready')");
  expect(reconciler).toContain("'volume.juicefs_bootstrap'");
  expect(reconciler).not.toContain("o.kind <> 'bootstrap'");
});

test('host completion results are allowlisted and object-FUSE dispatch never selects JuiceFS rows', () => {
  expect(reconciler).toContain('function safeJuicefsCompletionResult');
  expect(reconciler).toContain("v.driver = 'object_fuse'");
  expect(dispatch).toContain("v.driver = 'object_fuse'");
  expect(dispatch).not.toContain("AND v.type = 'shared'");
});

test('resize and usage each have one current volume fence, so late receipts cannot regress authority', () => {
  expect(resizeMigration).toContain('juicefs_resize_operation_id');
  expect(resizeMigration).toContain('juicefs_usage_operation_id');
  const resize = volumes.slice(volumes.indexOf(".post('/:id/resize'"), volumes.indexOf(".post('/:id/usage/reconcile'"));
  const usage = volumes.slice(volumes.indexOf(".post('/:id/usage/reconcile'"), volumes.indexOf(".get('/:id/compatible-hosts'"));
  expect(resize).toContain('locked.juicefsResizeOperationId');
  expect(resize).toContain('juicefsResizeOperationId: replay.row.id');
  expect(resize).toContain("'juicefs_resize_in_progress'");
  expect(resize).toContain('currentQuotaBytes: locked.sizeGb * JUICEFS_GIB');
  expect(usage).toContain('locked.juicefsUsageOperationId');
  expect(usage).toContain('juicefsUsageOperationId: replay.row.id');
  expect(usage).toContain("'juicefs_usage_reconcile_in_progress'");
  expect(reconciler).toContain('resize completion no longer matches its admitted quota fence');
  expect(reconciler).toContain('usage completion no longer matches its admitted reconciliation fence');
  expect(reconciler).toContain('eq(volumes.juicefsResizeOperationId, row.id)');
  expect(reconciler).toContain('eq(volumes.juicefsUsageOperationId, row.id)');
  expect(resize).toContain('currentQuotaBytes: locked.sizeGb * JUICEFS_GIB');
  expect(resize).toContain('currentInodeQuota: locked.inodeQuota');
  expect(reconciler).toContain('targetQuotaBytes: target.sizeGb * 1024 ** 3');
  expect(reconciler).toContain('targetInodeQuota: target.inodeQuota');
});

test('snapshot delete and retention hold the shared org fence while a fork restore references its immutable generation', () => {
  expect(volumes).toContain("code: 'juicefs_snapshot_restore_active'");
  expect(volumes).toContain("eq(juicefsVolumeOperations.kind, 'restore')");
  expect(volumes).toContain("inArray(juicefsVolumeOperations.state, ['pending', 'dispatched', 'uncertain'])");
  expect(reconciler).toContain('await lockJuicefsVolumeOrgInTransaction(tx, candidate.org_id);');
  expect(reconciler).toContain('if (activeRestore.length) return;');
});

test('checkpoint and delete admission serialize against create, restore, and delete lifecycle fences', () => {
  const checkpoint = volumes.slice(volumes.indexOf(".post('/:id/snapshots', async (c) =>"), volumes.indexOf(".post('/:id/snapshots/:snapshotId/restore'"));
  const remove = volumes.slice(volumes.indexOf(".delete('/:id', async (c) =>"));

  // A pending create, restoring fork target, or deletion tombstone is never a
  // live checkpoint source. This remains true even if an older writer did not
  // populate the newer barrier columns.
  expect(checkpoint).toContain("current.state !== 'available' || current.deletion_started_at");
  expect(checkpoint).toContain("inArray(juicefsVolumeOperations.kind, ['create', 'restore', 'delete'])");
  expect(checkpoint).toContain("'juicefs_checkpoint_lifecycle_active'");

  // Delete is the inverse side of the same race: it obtains the shared
  // advisory lock first, accepts only an available/explicitly failed cleanup
  // row, then compare-and-sets deletion before it queues the host mutation.
  expect(remove).toContain('await lockJuicefsVolumeOrgInTransaction(tx, v.orgId);');
  expect(remove).toContain("if (!['available', 'failed'].includes(locked.state) || locked.deletionStartedAt || locked.generation !== v.generation)");
  expect(remove).toContain("inArray(juicefsVolumeOperations.kind, ['create', 'restore', 'delete'])");
  expect(remove).toContain("state: 'deleting', deletionStartedAt: new Date(), deletionError: null");
  expect(remove).toContain("code: 'juicefs_volume_lifecycle_busy'");
});

test('checkpoint replay is caller-stable and a ready immutable checkpoint survives a later source resize', () => {
  const routes = volumes.slice(volumes.indexOf(".post('/:id/snapshots'"), volumes.indexOf(".post('/:id/snapshots/:snapshotId/restore'"));
  const restore = volumes.slice(volumes.indexOf(".post('/:id/snapshots/:snapshotId/restore'"), volumes.indexOf(".post('/:id/snapshots/:snapshotId/delete'"));
  expect(routes).toContain('request: { volumeId: v.id }');
  expect(routes).toContain('expected: { volumeId: v.id, sourceGeneration: v.generation, volumeGeneration: v.generation, namespaceFingerprint, checkpointProtocolVersion: 2 }');
  expect(restore).not.toContain('eq(volumeSnapshots.sourceGeneration, v.generation)');
  expect(restore).toContain('sourceGeneration: snap.sourceGeneration');
  expect(restore).toContain('const prior = await findJuicefsOperationReplay');
  expect(restore).toContain('targetVolumeId: targetId, snapshotId, sourceGeneration: snap.sourceGeneration');
  expect(restore).not.toContain('expected: { ...(r.row.expected ?? {}), sourceGeneration: snap.sourceGeneration }');
  expect(reconciler).toContain('expectedSourceGeneration !== sourceSnapshot.sourceGeneration');
});

test('attach cannot cross a delete/create/restore lifecycle fence after its first read', () => {
  const attach = volumes.slice(volumes.indexOf(".post('/:id/attach'"), volumes.indexOf(".post('/:id/detach'"));
  // Attach locks the volume under the same org advisory before its sandbox
  // row, so a just-admitted delete wins and an already-pending/restoring row
  // cannot receive a new virtio-fs export.
  expect(attach.indexOf('await lockJuicefsVolumeOrgInTransaction(tx, v.orgId);')).toBeLessThan(attach.indexOf('SELECT id, driver, state, deleted_at, deletion_started_at'));
  expect(attach.indexOf('SELECT id, driver, state, deleted_at, deletion_started_at')).toBeLessThan(attach.indexOf('SELECT id, state, host_id, deleted_at FROM ${sandboxes}'));
  expect(attach).toContain("current.state !== 'available' || current.deletion_started_at");
  // Raw postgres bigint values are decimal strings; compare and dispatch only
  // the validated safe-number normalization used by the Drizzle route row.
  expect(attach).toContain('const currentInodeQuota = current.inode_quota === null ? null : Number(current.inode_quota);');
  expect(attach).toContain('currentInodeQuota !== v.inodeQuota');
  expect(attach).not.toContain('current.inode_quota !== v.inodeQuota');
  expect(attach).toContain("inArray(juicefsVolumeOperations.kind, ['create', 'restore', 'delete'])");
  expect(attach).toContain("code: 'juicefs_volume_lifecycle_busy'");
  // Host command facts must come from the locked row, never the stale route
  // read that was used solely to find the organization/idempotency namespace.
  expect(attach).toContain('quotaBytes: current.size_gb * JUICEFS_GIB');
  expect(attach).toContain('inodeQuota: currentInodeQuota');
  expect(attach).toContain('volumeGeneration: current.generation');
});

test('create, restore, and delete completion require their exact state/generation fence before reporting terminal success', () => {
  const completion = reconciler.slice(reconciler.indexOf('export async function reconcileJuicefsVolumeOperations'), reconciler.indexOf('export async function replayUncertainJuicefsOperations'));
  expect(reconciler).toContain('class JuicefsLifecycleCompletionFence extends Error');
  expect(completion).toContain('throw new JuicefsLifecycleCompletionFence(error, done)');
  expect(completion).toContain('if (!(error instanceof JuicefsLifecycleCompletionFence)) throw error');
  expect(completion).toContain("manualResolution: 'namespace_mutation'");
  expect(completion).toContain('create completion no longer matches its pending volume fence');
  expect(completion).toContain('restore completion no longer matches its target volume fence');
  expect(completion).toContain('delete completion no longer matches its active deletion fence');
  // `returning` makes the compare-and-set observable. A 0-row completion is
  // manual-required, not a false terminal result that releases a race fence.
  expect(completion).toContain('eq(volumes.generation, expectedGeneration)');
  expect(completion).toContain('eq(volumes.generation, expectedTargetGeneration)');
  expect(completion).toContain('.returning({ id: volumes.id })');
});

test('a zero-row paired completion rolls back every resource transition before fencing the operation', () => {
  const completion = reconciler.slice(reconciler.indexOf('export async function reconcileJuicefsVolumeOperations'), reconciler.indexOf('export async function replayUncertainJuicefsOperations'));
  // All multi-row lifecycle paths use the same throwing fencer. Throwing from
  // the DB transaction is intentional: it prevents A=1/B=0 from committing A
  // before the second exact compare-and-set detects the stale row.
  for (const fence of [
    'git checkpoint completion no longer matches its checkpoint/workspace fences',
    'git restore completion no longer matches its workspace/checkpoint fences',
    'git merge completion no longer matches its merge/project fences',
    'checkpoint clone completion no longer matches its parent command fence',
    'restore completion no longer matches its source checkpoint fence',
  ]) expect(completion).toContain(`fenceLifecycleCompletion('${fence}')`);
  expect(completion.indexOf('throw new JuicefsLifecycleCompletionFence(error, done)')).toBeLessThan(
    completion.indexOf("state: 'uncertain', error: error.fenceError"),
  );
});

test('successful host effects with a zero-row CP CAS quarantine the resource instead of becoming ordinary failures', () => {
  const completion = reconciler.slice(reconciler.indexOf('export async function reconcileJuicefsVolumeOperations'), reconciler.indexOf('export async function replayUncertainJuicefsOperations'));
  for (const fence of [
    'bootstrap completion did not match the active lease owner/identity',
    'resize completion no longer matches its admitted quota fence; reconcile usage before retrying',
    'git project delete completion no longer matches its deletion fence',
  ]) expect(completion).toContain(`fenceLifecycleCompletion('${fence}')`);
  expect(completion).toContain('fenceLifecycleCompletion(MANUAL_ATTACH_TRANSPORT_FENCE_ERROR)');
  expect(completion).toContain("row.kind === 'resize'");
  expect(completion).toContain("row.kind === 'attach'");
  expect(completion).toContain("row.kind === 'git_project_delete'");
  expect(completion).toContain("row.kind === 'bootstrap'");
  expect(completion).toContain("manualResolution: row.kind === 'attach' ? 'attachment_transport' : 'namespace_mutation'");
  expect(completion).toContain('hostEffectApplied');
});

test('filesystem-wide recovery completes both volume and Git repair parents before releasing the epoch', () => {
  const finalizer = recovery.slice(recovery.indexOf('export async function finalizeJuicefsFilesystemRecoveryEpoch'), recovery.indexOf('export async function dispatchPendingJuicefsFilesystemRecoveryIncidentAcks'));
  expect(finalizer).toContain("eq(juicefsVolumeOperations.kind, 'quota_repair')");
  expect(finalizer).toContain("eq(juicefsVolumeOperations.kind, 'git_project_quota_repair')");
  expect(finalizer).toContain('filesystem recovery Git project parent completion fence changed');
  expect(finalizer.indexOf('filesystem recovery Git project parent completion fence changed')).toBeLessThan(
    finalizer.indexOf("state: 'completed', completedAt: new Date()"),
  );
});

test('root recovery reattaches only through the v0 incident stage before the sole global unfence ACK', async () => {
  const attachmentDispatch = await Bun.file(new URL('./juicefsAttachmentDispatch.ts', import.meta.url)).text();
  const advance = recovery.slice(recovery.indexOf('export async function advanceJuicefsFilesystemRecoveryReattach'), recovery.indexOf('export async function finalizeJuicefsFilesystemRecoveryEpoch'));
  const incidentAck = recovery.slice(recovery.indexOf('export async function dispatchPendingJuicefsFilesystemRecoveryIncidentAcks'), recovery.indexOf('async function fenceManual'));
  expect(attachmentDispatch).toContain("'volume.juicefs_root_recovery_attach'");
  expect(attachmentDispatch).toContain("'volume.juicefs_recovery_attach'");
  expect(attachmentDispatch).toContain('const peerRecoveryHost');
  expect(attachmentDispatch).toContain('quotaRepairIncidentId: epoch!.incidentId');
  expect(advance).not.toContain('if (!epoch.incidentAcknowledgedAt)');
  expect(incidentAck).toContain("eq(juicefsFilesystemRecoveryEpochs.state, 'reattaching')");
  expect(incidentAck).toContain("attachment.state !== 'attached' || attachment.detachedAt");
  expect(reconciler).toContain("receipt.commandOp === 'volume.juicefs_root_recovery_attach'");
  expect(reconciler).toContain("receipt.commandOp === 'volume.juicefs_recovery_attach'");
});

test('root-loss incident ACK rejects an incomplete or subset RO transport manifest', () => {
  const finalizer = recovery.slice(recovery.indexOf('export async function finalizeJuicefsFilesystemRecoveryEpoch'), recovery.indexOf('export async function dispatchPendingJuicefsFilesystemRecoveryIncidentAcks'));
  const incidentAck = recovery.slice(recovery.indexOf('export async function dispatchPendingJuicefsFilesystemRecoveryIncidentAcks'), recovery.indexOf('async function fenceManual'));
  for (const phase of [finalizer, incidentAck]) {
    expect(phase).toContain('epoch.rootTransportRecoveryManifestComplete !== true');
    expect(phase).toContain('transportAcks.length !== epoch.rootTransportRecoveryCount');
    expect(phase).toContain('expected.sourceHostId !== epoch.sourceHostId');
  }
  expect(finalizer).toContain('await markFilesystemEpochManual(tx, epoch.incidentId)');
});

test('a root-generation loss converts every staged checkpoint into a visible manual fence instead of waiting forever for v0 host stages', () => {
  const incident = recovery.slice(recovery.indexOf('export async function recordJuicefsFilesystemRecoveryIncident'), recovery.indexOf('/** Old lifecycle operations'));
  const checkpointFence = recovery.slice(recovery.indexOf('async function fenceStagedCheckpointsForFilesystemRecovery'), recovery.indexOf('/** Old lifecycle operations'));
  expect(incident).toContain('await fenceStagedCheckpointsForFilesystemRecovery(tx, epoch.incidentId)');
  expect(checkpointFence).toContain("eq(juicefsVolumeOperations.kind, 'checkpoint')");
  expect(checkpointFence).toContain("inArray(juicefsVolumeOperations.state, ['pending', 'dispatched'])");
  expect(checkpointFence).toContain('await lockAllFilesystemRecoveryOrgs(tx)');
  expect(checkpointFence.indexOf('const [volume]')).toBeLessThan(checkpointFence.indexOf('const [operation]'));
  expect(checkpointFence).toContain("state: 'uncertain'");
  expect(checkpointFence).toContain('root-loss incident interrupted staged checkpoint; host barrier requires manual recovery');
  expect(checkpointFence).toContain("manualResolution: 'attachment_transport'");
  // No destructive cleanup is guessed: the lease and write barrier remain for
  // an operator/root-recovery acknowledgement to settle.
  expect(checkpointFence).not.toContain('releaseCheckpointAttachmentLeases');
});

test('a due snapshot-retention cleanup cannot starve the root-loss recovery phase', () => {
  expect(reconciler).toContain('const [recoveryEpoch] = await db.select({ state: juicefsFilesystemRecoveryEpochs.state })');
  expect(reconciler).toContain("if (recoveryEpoch && recoveryEpoch.state !== 'completed') return;");
  expect(reconciler).toContain('if (error instanceof JuicefsFilesystemRecoveryFenceError) continue;');
  expect(reconciler.indexOf('await reconcileJuicefsSnapshotRetention();')).toBeLessThan(
    reconciler.indexOf('await advanceJuicefsFilesystemRecoveryRootFencing();'),
  );
});

test('online quota lowering keeps live mounts valid while blocking only new exports/workspaces and unstable usage samples', async () => {
  const routes = await Bun.file(new URL('./api/volumes.ts', import.meta.url)).text();
  const git = await Bun.file(new URL('./api/juicefsGitWorkspaces.ts', import.meta.url)).text();
  const attach = routes.slice(routes.indexOf(".post('/:id/attach'"), routes.indexOf(".post('/:id/detach'"));
  const resize = routes.slice(routes.indexOf(".post('/:id/resize'"), routes.indexOf(".post('/:id/usage/reconcile'"));
  const usage = routes.slice(routes.indexOf(".post('/:id/usage/reconcile'"), routes.indexOf(".get('/:id/compatible-hosts'"));
  expect(resize).not.toContain('juicefs_resize_attachments_active');
  expect(attach).toContain('current.juicefs_resize_operation_id');
  expect(git).toContain('lockedVolume.juicefsResizeOperationId');
  expect(usage).toContain("locked.state !== 'available' || locked.deletionStartedAt || locked.snapshottingAt || locked.writeLocked || locked.juicefsResizeOperationId");
  expect(usage).toContain("inArray(juicefsVolumeOperations.kind, ['create', 'restore', 'delete'])");
  expect(reconciler).toContain('usage completion no longer matches its admitted reconciliation fence');
  // Match the SENTENCE, not its indentation. The rule is that a completion
  // clears only its own fence and never a newer operation's claim; where that
  // code physically sits -- inline, or in the helper the batched path shares --
  // is not what this test is protecting.
  expect(reconciler.replace(/\s+/g, ' ')).toContain('Clear only // this exact fence');
});

test('failed checkpoint reservations and failed-volume delete cleanup remain accounted/fenced until positive absence proof', () => {
  expect(quota).toContain('AND deleted_at IS NULL');
  expect(quota).toContain('A failed metadata clone can still retain a hidden staging/version');
  const deleteRoute = volumes.slice(volumes.indexOf(".delete('/:id', async (c) =>"));
  expect(deleteRoute).toContain('expected: { ...deleteRequest, priorState: locked.state }');
  expect(reconciler).toContain("const priorState = row.expected?.priorState === 'failed' ? 'failed' : 'available'");
});

test('a terminal snapshot-delete failure becomes retryable and retention mints a fresh cleanup receipt', () => {
  expect(volumes).toContain("inArray(volumeSnapshots.state, ['ready', 'failed'])");
  expect(volumes).toContain("code: 'juicefs_snapshot_delete_active'");
  expect(reconciler).toContain("state: 'failed', error: failure, stagingCleanupAfter: new Date()");
  expect(reconciler).toContain('const cleanupAttempt = Number(retryRows[0]?.count ?? 0) + 1');
  expect(reconciler).toContain("idempotencyKey: `${snapshot.state === 'ready' ? 'retention' : 'staging'}:${snapshot.id}:${cleanupAttempt}`");
});

test('emergency write lock reports only receipt-proven quiescence for existing RW guests', () => {
  expect(reconciler).toContain("row.kind === 'quiesce'");
  expect(reconciler).toContain('r.quiesced === true');
  expect(reconciler).toContain("op: 'volume.juicefs_status'");
  expect(reconciler).toContain('await reconcileJuicefsEmergencyWriteLock();');
});

test('heartbeat-only host loss never re-homes an RW JuiceFS writer without a source fence', () => {
  // The host-loss pass moved OUT of cycle() into reconcileLostHostSandboxes so
  // it could be driven from a test at all -- slicing between the section markers
  // in cycle() now yields the one-line call, not the logic. Slice the function
  // body instead: the property being guarded is that the JuiceFS RW source fence
  // lives in the host-loss path, not that the path happens to be inlined.
  const hlStart = reconciler.indexOf('export async function reconcileLostHostSandboxes');
  expect(hlStart, 'the host-loss pass must exist as its own function').toBeGreaterThan(-1);
  const hostLoss = reconciler.slice(hlStart, reconciler.indexOf('\nexport ', hlStart + 1));
  expect(hostLoss).toContain("entry.driver === 'juicefs' && entry.mode === 'rw'");
  expect(hostLoss).toContain('a live JuiceFS RW attachment has no source power/storage fence');
  expect(hostLoss.indexOf('heartbeatOnlyJuicefsRw')).toBeLessThan(hostLoss.indexOf('if (hasBackup)'));
  expect(hostLoss).toContain('automatic host-loss recovery is unsafe');
});

test('sandbox create takes every storage-driver org advisory before locking requested volume rows', () => {
  const admission = sandboxes.slice(sandboxes.indexOf('if (body.volume_ids.length > 0 || requestedMounts.length > 0)'), sandboxes.indexOf('const rowsById ='));
  expect(admission.indexOf('lockSharedVolumeOrgInTransaction')).toBeLessThan(admission.indexOf('lockJuicefsVolumeOrgInTransaction'));
  expect(admission.indexOf('lockJuicefsVolumeOrgInTransaction')).toBeLessThan(admission.indexOf('.for(\'update\')'));
});

test('a JuiceFS volume delete carries the exclusive lease minted by its own admission', () => {
  const dispatch = volumes.indexOf("op: 'volume.juicefs_delete'");
  expect(dispatch).toBeGreaterThan(-1);
  const enqueue = volumes.slice(volumes.lastIndexOf('enqueueHostCommand', dispatch), volumes.indexOf('}, tx);', dispatch));
  // The lease is the durable delete-operation row, minted only after the org
  // advisory lock, the volume-row claim and the emptiness fences.
  expect(enqueue).toContain('deleteLeaseId: replay.row.id');
  expect(enqueue).toContain('operationId: replay.row.id');
  const claim = volumes.indexOf("state: 'deleting', deletionStartedAt: new Date()");
  expect(claim).toBeGreaterThan(-1);
  expect(dispatch).toBeGreaterThan(claim);
});
