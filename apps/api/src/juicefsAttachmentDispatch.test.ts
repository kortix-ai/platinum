import { expect, test } from 'bun:test';
import { canRelocateJuicefsAttachment } from './juicefsAttachmentRelocationSafety';
import { juicefsGitWorkspaceAttachmentIdentity, parseManualAttachTransportIdentity } from './juicefsAttachmentDispatch';

const src = await Bun.file(new URL('./juicefsAttachmentDispatch.ts', import.meta.url)).text();
const schema = await Bun.file(new URL('./db/schema.ts', import.meta.url)).text();
const sandboxes = await Bun.file(new URL('./api/sandboxes.ts', import.meta.url)).text();
const reconciler = await Bun.file(new URL('./reconciler.ts', import.meta.url)).text();
const migration = await Bun.file(new URL('./migration.ts', import.meta.url)).text();

test('desired JuiceFS replay is host-fingerprint-gated and recovery reattach is separately v0/incident-gated', () => {
  expect(src).toContain("eq(volumeAttachments.driver, 'juicefs')");
  expect(src).toContain("eq(volumes.driver, 'juicefs')");
  expect(src).toContain('if (!recoveryReattach && !hostSupportsJuicefs(row.host, fingerprint)) return false;');
  expect(src).toContain("'volume.juicefs_root_recovery_attach'");
  expect(src).toContain("'volume.juicefs_recovery_attach'");
  expect(src).toContain('const sourceRecoveryHost');
  expect(src).toContain('const peerRecoveryHost');
  expect(src).toContain('const rwRecoveryReattach');
  expect(src).toContain('const roRecoveryReattach');
  expect(src).toContain('quotaRepairIncidentId: epoch!.incidentId');
  expect(src).toContain('recoveryAttach: true');
  expect(src).not.toContain('volume.shared_attach');
  expect(src).toContain('idempotencyKey: `desired:${a.id}:${v.generation}:${a.attachEpoch}`');
  expect(src).toContain('attachEpoch: a.attachEpoch');
  expect(src).toContain('attach_epoch = a.attach_epoch + 1');
  expect(src).toContain('(!recoveryReattach && v.writeLocked) || v.snapshottingAt');
  expect(src).toContain('getOrCreateJuicefsOperation');
});

test('emergency lock blocks new RW exports and uses a durable host quiesce for existing writers', () => {
  expect(src).toContain("if (a.mode === 'rw' && juicefsVolumeLimits(v.orgId).emergencyWriteLock) return false;");
  expect(src).toContain('export async function reconcileJuicefsEmergencyWriteLock');
  expect(src).toContain("kind: 'quiesce'");
  expect(src).toContain('const emergencyQuiesceEpoch = attachment.emergencyQuiesceEpoch + 1');
  expect(src).toContain('idempotencyKey: `emergency-quiesce:${attachment.id}:${volume.generation}:${attachment.attachEpoch}:${emergencyQuiesceEpoch}`');
  expect(src).toContain('attachEpoch: attachment.attachEpoch');
  expect(src).toContain('emergencyQuiesceEpoch');
  expect(src).toContain("op: 'volume.juicefs_quiesce'");
  expect(src).toContain('attachment.state !== \'attached\'');
  expect(src).toContain('only a\n * positive host receipt can transition an attachment to detached');
  expect(src).toContain('const manualResizeFence');
  expect(src).toContain('const manualResizeQuiesce');
  expect(src).toContain("resize_fence.kind = 'resize'");
  expect(src).toContain("resize_fence.state = 'uncertain'");
  expect(src).toContain('host-confirmed resize can have changed a hard quota');
});

test('emergency quiesce uses a new attachment-local retry epoch after a terminal failure', () => {
  expect(schema).toContain("emergencyQuiesceEpoch: integer('emergency_quiesce_epoch')");
  // The implementation serializes the DB claim on both the attach and
  // emergency epochs; an old failed receipt cannot consume the next retry.
  expect(src).toContain('eq(volumeAttachments.emergencyQuiesceEpoch, attachment.emergencyQuiesceEpoch)');
});

test('a successful stale attach receipt schedules an exact old-host quiesce without rewriting a newer desired epoch', () => {
  expect(src).toContain('export async function reconcileJuicefsManualAttachTransportFences');
  expect(src).toContain("eq(juicefsVolumeOperations.error, MANUAL_ATTACH_TRANSPORT_FENCE_ERROR)");
  expect(src).toContain('idempotencyKey: `manual-attach-quiesce:${parent.id}:${attachment.id}:${attachEpoch}`');
  expect(src).toContain('parentAttachOperationId: parent.id');
  expect(src).toContain('parentAttachCommandId: parentCommandId');
  expect(src).toContain("op: 'volume.juicefs_quiesce'");
  expect(src).toContain('manualFenceOperationId: parent.id');
  expect(src).toContain('eq(volumeAttachments.operationCommandId, parentCommandId)');
  expect(src).toContain('eq(volumeAttachments.attachEpoch, attachEpoch)');
  expect(src).toContain('If relocation/checkpoint has minted a later epoch or host');
  expect(src).toContain('the newer\n      // desired row is left wholly untouched');
  expect(reconciler).toContain('reconcileJuicefsManualAttachTransportFences');
  expect(reconciler).toContain('MANUAL_ATTACH_TRANSPORT_FENCE_ERROR');
});

test('manual stale-attach cleanup preserves the original root subpath and either exact export mode', () => {
  const base = {
    volumeGeneration: 7, attachEpoch: 3, quotaBytes: 1024, inodeQuota: 99,
    namespaceFingerprint: 'a'.repeat(64), sandboxId: 'sbx_1', mountPath: '/mnt/volume', subpath: '',
  };
  for (const mode of ['rw', 'ro'] as const) {
    expect(parseManualAttachTransportIdentity({ ...base, mode }, 'a'.repeat(64))).toEqual({
      generation: 7, attachEpoch: 3, quotaBytes: 1024, inodeQuota: 99,
      namespaceFingerprint: 'a'.repeat(64), sandboxId: 'sbx_1', mountPath: '/mnt/volume', subpath: '', mode,
    });
  }
  expect(parseManualAttachTransportIdentity({ ...base, mode: 'rw' }, 'b'.repeat(64))).toBeNull();
  expect(parseManualAttachTransportIdentity({ ...base, mode: 'rw', subpath: undefined }, 'a'.repeat(64))).toBeNull();
  expect(parseManualAttachTransportIdentity({ ...base, mode: 'readwrite' }, 'a'.repeat(64))).toBeNull();
});

test('manual stale-attach cleanup never overwrites a newer desired attachment session', () => {
  const claim = src.slice(src.indexOf('Only consume CP attachment state when it still describes the original'));
  // These are the exact old-session CAS fields. A relocation or reattach that
  // changes host, command, epoch, state, or detaches cannot be rewritten by
  // the cleanup after it has dispatched the old-host quiesce.
  for (const predicate of [
    'eq(volumeAttachments.hostId, host.id)',
    "eq(volumeAttachments.state, 'pending')",
    'eq(volumeAttachments.operationCommandId, parentCommandId)',
    'eq(volumeAttachments.attachEpoch, attachEpoch)',
    'isNull(volumeAttachments.detachedAt)',
  ]) expect(claim).toContain(predicate);
});

test('desired attach and emergency quiesce take the canonical org, volume, attachment lock order', () => {
  const desired = src.slice(src.indexOf('export async function dispatchPendingJuicefsAttachments'), src.indexOf('export async function reconcileJuicefsEmergencyWriteLock'));
  const emergency = src.slice(src.indexOf('export async function reconcileJuicefsEmergencyWriteLock'));
  for (const body of [desired, emergency]) {
    const claim = body.slice(body.indexOf('const committed = await db.transaction'));
    expect(claim.indexOf('lockJuicefsVolumeOrgInTransaction')).toBeLessThan(claim.indexOf('from(volumes)'));
    expect(claim.indexOf('from(volumes)')).toBeLessThan(claim.indexOf('from(volumeAttachments)'));
  }
});

test('relocation cannot revive a detach or move an uncertain source export', () => {
  expect(canRelocateJuicefsAttachment({ state: 'attached', operationCommandId: 'cmd_done', operationState: 'succeeded' })).toBe(true);
  expect(canRelocateJuicefsAttachment({ state: 'pending', operationCommandId: null, operationState: null })).toBe(true);
  for (const row of [
    { state: 'detaching', operationCommandId: 'cmd_detach', operationState: 'dispatched' },
    { state: 'pending', operationCommandId: 'cmd_attach', operationState: 'dispatched' },
    { state: 'attached', operationCommandId: 'cmd_uncertain', operationState: 'uncertain' },
    { state: 'failed', operationCommandId: 'cmd_failed', operationState: 'failed' },
  ]) expect(canRelocateJuicefsAttachment(row)).toBe(false);
  expect(src).toContain('LEFT JOIN ${juicefsVolumeOperations} o ON o.command_id = a.operation_command_id');
  expect(src).toContain('FOR UPDATE OF a');
  expect(src).toContain('cannot relocate a JuiceFS attachment with a pending, uncertain, or detach lifecycle operation');
});

test('every relocation takes sorted JuiceFS organization fences before its sandbox row', () => {
  expect(src).toContain('export async function lockJuicefsAttachmentOrgsForSandbox');
  expect(src).toContain('ORDER BY v.org_id');
  for (const caller of [sandboxes, reconciler, migration]) {
    expect(caller).toContain('lockJuicefsAttachmentOrgsForSandbox');
  }
  // A public attach is org -> sandbox. Every re-home caller must take the
  // same prefix before `FOR UPDATE sandboxes`, otherwise the two transactions
  // can wait on each other while a mount moves across hosts.
  for (const caller of [sandboxes, reconciler, migration]) {
    const firstMove = caller.indexOf('moveJuicefsVolumeAttachmentsToHost');
    const firstLock = caller.indexOf('lockJuicefsAttachmentOrgsForSandbox', firstMove + 1);
    expect(firstLock).toBeGreaterThan(firstMove);
  }
});

// A Git worktree is an ordinary RW JuiceFS attachment whose subpath directory
// nothing has created yet, because the host only bootstraps a workspace once
// the control plane can prove a live guest export. The attach therefore has to
// name the workspace it exports, and it may only do so for an exact pairing.
function gitWorkspaceTx(workspace: Record<string, unknown> | null) {
  const rows = workspace ? [workspace] : [];
  const chain: any = {
    from: () => chain, where: () => chain, limit: () => chain, for: () => Promise.resolve(rows),
  };
  return { select: () => chain };
}

const gitAttachment = {
  id: 'vatt_git', mode: 'rw' as const, subpath: 'workspaces/jfgw_1',
  volumeId: 'vol_1', sandboxId: 'sbx_1',
};
const gitWorkspaceRow = {
  id: 'jfgw_1', volumeId: 'vol_1', sandboxId: 'sbx_1', hostId: 'host_1', state: 'creating',
};

test('an attach naming a Git workspace must match the locked workspace row exactly', async () => {
  await expect(juicefsGitWorkspaceAttachmentIdentity(gitWorkspaceTx(gitWorkspaceRow), gitAttachment, 'org_1', 'host_1'))
    .resolves.toBe('jfgw_1');
  // Every live post-create state still needs its worktree back after a guest
  // restart; a deleting/retained/deleted one is having that directory purged.
  for (const state of ['ready', 'checkpointing', 'restoring', 'conflicted']) {
    await expect(juicefsGitWorkspaceAttachmentIdentity(gitWorkspaceTx({ ...gitWorkspaceRow, state }), gitAttachment, 'org_1', 'host_1'))
      .resolves.toBe('jfgw_1');
  }
  for (const state of ['deleting', 'retained', 'deleted', 'failed']) {
    await expect(juicefsGitWorkspaceAttachmentIdentity(gitWorkspaceTx({ ...gitWorkspaceRow, state }), gitAttachment, 'org_1', 'host_1'))
      .resolves.toBeNull();
  }
});

test('no Git workspace is declared for an ordinary attachment or a corrupted pairing', async () => {
  // An ordinary attachment that happens to use a `workspaces/...` subpath has
  // no workspace row and stays an ordinary attachment.
  await expect(juicefsGitWorkspaceAttachmentIdentity(gitWorkspaceTx(null), gitAttachment, 'org_1', 'host_1'))
    .resolves.toBeNull();
  // A read-only export can never be a worktree, and is never even looked up.
  await expect(juicefsGitWorkspaceAttachmentIdentity(gitWorkspaceTx(gitWorkspaceRow), { ...gitAttachment, mode: 'ro' as const }, 'org_1', 'host_1'))
    .resolves.toBeNull();
  await expect(juicefsGitWorkspaceAttachmentIdentity(gitWorkspaceTx(gitWorkspaceRow), { ...gitAttachment, subpath: '' }, 'org_1', 'host_1'))
    .resolves.toBeNull();
  // The subpath has to be the one the control plane derives from the ID.
  await expect(juicefsGitWorkspaceAttachmentIdentity(gitWorkspaceTx(gitWorkspaceRow), { ...gitAttachment, subpath: 'workspaces/jfgw_other' }, 'org_1', 'host_1'))
    .resolves.toBeNull();
  for (const drift of [{ volumeId: 'vol_other' }, { sandboxId: 'sbx_other' }, { hostId: 'host_other' }]) {
    await expect(juicefsGitWorkspaceAttachmentIdentity(gitWorkspaceTx({ ...gitWorkspaceRow, ...drift }), gitAttachment, 'org_1', 'host_1'))
      .resolves.toBeNull();
  }
});

test('the workspace declaration reaches the host only as an extra attach field', () => {
  expect(src).toContain('const gitWorkspaceId = await juicefsGitWorkspaceAttachmentIdentity(tx, a, v.orgId, row.host.id);');
  expect(src).toContain('...(gitWorkspaceId ? { gitWorkspaceId } : {})');
  // The workspace row is authority, never the caller-supplied subpath.
  expect(src).toContain('eq(juicefsGitWorkspaces.attachmentId, attachment.id)');
  expect(src).toContain('isNull(juicefsGitWorkspaces.deletedAt)');
});
