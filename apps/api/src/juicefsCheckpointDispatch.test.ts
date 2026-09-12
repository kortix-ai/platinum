import { expect, test } from 'bun:test';

const route = await Bun.file(new URL('./api/volumes.ts', import.meta.url)).text();
const dispatch = await Bun.file(new URL('./juicefsCheckpointDispatch.ts', import.meta.url)).text();
const reconciler = await Bun.file(new URL('./reconciler.ts', import.meta.url)).text();
const attachmentDispatch = await Bun.file(new URL('./juicefsAttachmentDispatch.ts', import.meta.url)).text();
const migration = await Bun.file(new URL('../drizzle/migrations/0066_juicefs_shared_volumes.sql', import.meta.url)).text();
const epochMigration = await Bun.file(new URL('../drizzle/migrations/0066_juicefs_shared_volumes.sql', import.meta.url)).text();

test('checkpoint admission leases existing RW exports instead of requiring manual detachment', () => {
  const checkpoint = route.slice(route.indexOf(".post('/:id/snapshots'"), route.indexOf(".post('/:id/snapshots/:snapshotId/restore'"));
  expect(checkpoint).toContain('let checkpointLeaseId: string | undefined');
  expect(checkpoint).toContain('checkpointLeaseId, updatedAt: new Date()');
  expect(checkpoint).toContain('snapshotOperationRunId: checkpointLeaseId');
  expect(checkpoint).toContain("inArray(volumeAttachments.state, ['pending', 'attached'])");
  expect(checkpoint).not.toContain('juicefs_checkpoint_rw_detach_required');
  expect(checkpoint).toContain('dispatchPendingJuicefsCheckpoints');
  // A public attachment mutation cannot take ownership away from the clone
  // barrier after it locks the volume row.
  const detach = route.slice(route.indexOf(".post('/:id/detach'"));
  expect(detach).toContain('await lockJuicefsVolumeOrgInTransaction(tx, v.orgId)');
  expect(detach).toContain("if (lockedVolume.writeLocked || lockedVolume.snapshottingAt)");
});

test('checkpoint clone waits for lease-bound fsfreeze/RO receipts and exact thaws', () => {
  expect(migration).toContain('"checkpoint_lease_id"');
  expect(dispatch).toContain("kind: 'quiesce'");
  expect(dispatch).toContain('checkpoint-quiesce:${operation.id}:${next.id}:${next.attachEpoch}');
  expect(dispatch).toContain('checkpoint-resume:${operation.id}:${next.id}:${next.attachEpoch}');
  expect(dispatch).toContain("op: 'volume.juicefs_checkpoint_quiesce'");
  expect(dispatch).toContain("op: 'volume.juicefs_checkpoint_resume'");
  expect(dispatch).toContain("checkpointStage: 'quiesce'");
  expect(dispatch).toContain("checkpointStage: 'resume'");
  expect(dispatch).toContain("subpath: next.subpath, mode: 'rw'");
  expect(dispatch).toContain('const inFlight = active.some');
  expect(dispatch).toContain('attachment.state === \'pending\' && Boolean(attachment.operationCommandId)');
  expect(dispatch).toContain('const unexpectedPending = active.some');
  expect(dispatch).toContain("op: 'volume.juicefs_snapshot'");
  expect(dispatch).toContain('checkpointLeaseId: operation.id');
  expect(dispatch).toContain('releaseCheckpointAttachmentLeases');
  expect(dispatch).toContain('SET checkpoint_lease_id = NULL');
  expect(dispatch).not.toContain("attach_epoch = CASE WHEN state = 'detached'");
  expect(dispatch).toContain('checkpointCloneOutcome');
  expect(dispatch).toContain('finalizeCheckpointAfterResume');
  expect(dispatch).toContain('checkpoint_quiesce_failed');
  expect(reconciler).toContain('await dispatchPendingJuicefsCheckpoints();');
  expect(reconciler).toContain("commandOp === 'volume.juicefs_checkpoint_quiesce'");
  expect(reconciler).toContain("commandOp === 'volume.juicefs_checkpoint_resume'");
});

test('checkpoint distinguishes undispatched pending, in-flight attach, and manual detach barriers', () => {
  // A leased pending attachment with no command never reached virtio-fs; it is
  // deliberately safe to leave pending through clone. A pending command or a
  // manual detaching row remains a hard receipt barrier.
  expect(dispatch).toContain("attachment.state === 'detaching'");
  expect(dispatch).toContain("attachment.state === 'pending' && Boolean(attachment.operationCommandId)");
  expect(dispatch).toContain("attachment.checkpointLeaseId !== operation.id");
  expect(dispatch).toContain('if (inFlight || unexpectedPending) return null');
});

test('checkpoint promotes a leased pre-existing attach or detach terminal state instead of waiting forever', () => {
  // These rows predate the checkpoint and therefore do not carry the
  // checkpointStage marker. Their command id must be joined to the exact
  // attachment lifecycle operation under the same locks before the dispatcher
  // decides whether a pending/detaching row is a live writer barrier.
  expect(dispatch).toContain('const lifecycleCommandIds = active');
  expect(dispatch).toContain('const lifecycleChildren = lifecycleCommandIds.length');
  expect(dispatch).toContain('entry.commandId === attachment.operationCommandId');
  expect(dispatch).toContain('const externalLifecycleFailure = active.find');
  expect(dispatch).toContain("error: 'checkpoint attachment lifecycle barrier is no longer live'");
  expect(dispatch).toContain("manualResolution: child?.manualResolution ?? 'attachment_transport'");
  const externalBranch = dispatch.slice(dispatch.indexOf('const externalLifecycleFailure'), dispatch.indexOf('const children ='));
  expect(externalBranch).not.toContain('releaseCheckpointAttachmentLeases');
});

test('checkpoint keeps the mounted attachment epoch stable and stale attach receipts remain fenced', () => {
  expect(epochMigration).toContain('"attach_epoch" integer NOT NULL DEFAULT 1');
  expect(dispatch).not.toContain('attach_epoch =');
  expect(attachmentDispatch).toContain('idempotencyKey: `desired:${a.id}:${v.generation}:${a.attachEpoch}`');
  expect(attachmentDispatch).toContain('attachEpoch: a.attachEpoch');
  expect(reconciler).toContain('MANUAL_ATTACH_TRANSPORT_FENCE_ERROR');
  expect(reconciler).toContain('eq(volumeAttachments.attachEpoch, expectedAttachEpoch)');
});

test('checkpoint blocks pending attachment/recovery races and leaves ambiguous freeze/thaw fenced', () => {
  expect(attachmentDispatch).toContain('(!recoveryReattach && v.writeLocked) || v.snapshottingAt');
  expect(reconciler).toContain('host completion is ambiguous; awaiting same-operation verification');
  expect(reconciler).toContain("op: 'volume.juicefs_status'");
});

test('checkpoint promotes an internal quiesce/resume manual receipt to its public parent', () => {
  // A caller only knows the checkpoint operation. If the host crossed the
  // quiesce side-effect boundary but cannot prove completion, that public
  // operation must become the durable manual-recovery boundary; it must not
  // spin pending while the guest remains frozen/RO.
  expect(dispatch).toContain('manualRequiredAt: juicefsVolumeOperations.manualRequiredAt');
  expect(dispatch).toContain('manualResolution: juicefsVolumeOperations.manualResolution');
  expect(dispatch).toContain('const manualChild = children.find');
  expect(dispatch).toContain("state: 'uncertain'");
  expect(dispatch).toContain("error: 'checkpoint writer barrier requires manual recovery'");
  expect(dispatch).toContain('manualRequiredAt: manualChild.manualRequiredAt');
  expect(dispatch).toContain('manualResolution: manualChild.manualResolution');
  // No release is issued from the manual branch; release happens only after a
  // proven clone completion or an explicitly validated terminal failure.
  const manualBranch = dispatch.slice(dispatch.indexOf('const manualChild'), dispatch.indexOf('let outcome'));
  expect(manualBranch).not.toContain('releaseCheckpointAttachmentLeases');
});

test('checkpoint finalization does not clear a root-recovery writer fence committed during clone/thaw', () => {
  expect(dispatch).toContain('FROM ${juicefsFilesystemRecoveryEpochs} AS recovery_epoch');
  expect(dispatch).toContain("recovery_epoch.state IN ('quiescing', 'repairing', 'reattaching', 'manual_required')");
  expect(dispatch).toContain('THEN TRUE ELSE FALSE END');
});
