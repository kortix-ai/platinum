import { expect, test } from 'bun:test';
import { juicefsCompletionEvidence, safeJuicefsCompletionResult, safeJuicefsJoinResult } from './reconciler';

const id = 'vol_01HABCDEFGHJKMNPQRSTVWXYZ';
const attachment = 'vatt_01HABCDEFGHJKMNPQRSTVWXYZ';

test('host-shaped create, attach, detach, usage, and measured checkpoint results cross the strict CP boundary', () => {
  expect(safeJuicefsCompletionResult({ kind: 'create', volume_id: id, target_volume_id: null, attachment_id: null, snapshot_id: null, payload: { quotaBytes: 1073741824, inodeQuota: 1000, volumeGeneration: 1 }, result: { volumeId: id, organizationId: 'org_x', quotaBytes: 1073741824, inodeQuota: 1000, volumeGeneration: 1, namespaceFingerprint: 'x'.repeat(64) } })).toEqual({ volumeId: id, quotaBytes: 1073741824, inodeQuota: 1000, volumeGeneration: 1 });
  expect(safeJuicefsCompletionResult({ kind: 'attach', volume_id: id, target_volume_id: null, attachment_id: attachment, snapshot_id: null, expected: { volumeGeneration: 1, attachEpoch: 2 }, result: { attachmentId: attachment, volumeId: id, organizationId: 'org_x', volumeGeneration: '1', attachEpoch: 2, guestVerified: true } })).toEqual({ attachmentId: attachment, volumeId: id, attachEpoch: 2, guestVerified: true });
  expect(safeJuicefsCompletionResult({ kind: 'detach', volume_id: id, target_volume_id: null, attachment_id: attachment, snapshot_id: null, expected: { volumeGeneration: 1, attachEpoch: 2 }, result: { attachmentId: attachment, volumeId: id, volumeGeneration: 1, attachEpoch: 2, detached: true } })).toEqual({ attachmentId: attachment, volumeId: id, attachEpoch: 2, detached: true });
  expect(safeJuicefsCompletionResult({ kind: 'quiesce', volume_id: id, target_volume_id: null, attachment_id: attachment, snapshot_id: null, expected: { volumeGeneration: 1, attachEpoch: 2 }, result: { attachmentId: attachment, volumeId: id, volumeGeneration: 1, attachEpoch: 2, detached: true, quiesced: true } })).toEqual({ attachmentId: attachment, volumeId: id, attachEpoch: 2, detached: true, quiesced: true });
  expect(safeJuicefsCompletionResult({ kind: 'quiesce', volume_id: id, target_volume_id: null, attachment_id: attachment, snapshot_id: null, commandOp: 'volume.juicefs_checkpoint_quiesce', expected: { volumeGeneration: 1, attachEpoch: 2, checkpointLeaseId: 'lease_checkpoint' }, result: { attachmentId: attachment, volumeId: id, volumeGeneration: 1, attachEpoch: 2, checkpointLeaseId: 'lease_checkpoint', quiesced: true } })).toEqual({ attachmentId: attachment, volumeId: id, attachEpoch: 2, checkpointLeaseId: 'lease_checkpoint', quiesced: true });
  expect(safeJuicefsCompletionResult({ kind: 'quiesce', volume_id: id, target_volume_id: null, attachment_id: attachment, snapshot_id: null, commandOp: 'volume.juicefs_checkpoint_resume', expected: { volumeGeneration: 1, attachEpoch: 2, checkpointLeaseId: 'lease_checkpoint' }, result: { attachmentId: attachment, volumeId: id, volumeGeneration: 1, attachEpoch: 2, checkpointLeaseId: 'lease_checkpoint', resumed: true } })).toEqual({ attachmentId: attachment, volumeId: id, attachEpoch: 2, checkpointLeaseId: 'lease_checkpoint', resumed: true });
  expect(safeJuicefsCompletionResult({ kind: 'usage', volume_id: id, target_volume_id: null, attachment_id: null, snapshot_id: null, expected: { volumeGeneration: 1 }, result: { volumeId: id, volumeGeneration: 1, logicalBytes: 3, inodes: 2, quotaBytes: 10, inodeQuota: 100 } })).toEqual({ logicalBytes: 3, inodes: 2, quotaBytes: 10, inodeQuota: 100 });
  expect(safeJuicefsCompletionResult({ kind: 'checkpoint', volume_id: id, target_volume_id: null, attachment_id: null, snapshot_id: 'vsnap_x', payload: { sourceGeneration: 1, volumeGeneration: 1 }, result: { volumeId: id, snapshotId: 'vsnap_x', sourceGeneration: 1, volumeGeneration: 1, logicalBytes: 3, inodes: 2, published: true } })).toEqual({ volumeId: id, snapshotId: 'vsnap_x', sourceGeneration: 1, logicalBytes: 3, inodes: 2, published: true });
});

test('result substitution and path-bearing extras never produce accepted evidence', () => {
  expect(safeJuicefsCompletionResult({ kind: 'attach', volume_id: id, target_volume_id: null, attachment_id: attachment, snapshot_id: null, result: { attachmentId: attachment, volumeId: 'vol_other', guestVerified: true, path: '/var/lib/platinum/juicefs/dev' } })).toBeNull();
  expect(safeJuicefsCompletionResult({ kind: 'checkpoint', volume_id: id, target_volume_id: null, attachment_id: null, snapshot_id: 'vsnap_x', result: { volumeId: id, snapshotId: 'vsnap_other', sourceGeneration: 1, published: true } })).toBeNull();
  expect(safeJuicefsCompletionResult({ kind: 'checkpoint', volume_id: id, target_volume_id: null, attachment_id: null, snapshot_id: 'vsnap_x', payload: { sourceGeneration: 1 }, result: { volumeId: id, snapshotId: 'vsnap_x', sourceGeneration: 1, published: true } })).toBeNull();
});

test('attachment lifecycle receipts require and exactly match a positive desired-export epoch', () => {
  const base = { volume_id: id, target_volume_id: null, attachment_id: attachment, snapshot_id: null, expected: { volumeGeneration: 1, attachEpoch: 3 } };
  expect(safeJuicefsCompletionResult({ ...base, kind: 'attach', result: { attachmentId: attachment, volumeId: id, volumeGeneration: 1, attachEpoch: 2, guestVerified: true } })).toBeNull();
  expect(safeJuicefsCompletionResult({ ...base, kind: 'detach', result: { attachmentId: attachment, volumeId: id, volumeGeneration: 1, detached: true } })).toBeNull();
  expect(safeJuicefsCompletionResult({ ...base, kind: 'quiesce', result: { attachmentId: attachment, volumeId: id, volumeGeneration: 1, attachEpoch: 3, detached: true, quiesced: true } })).toMatchObject({ attachEpoch: 3 });
});

test('source-v0 and healthy-peer recovery attaches require the exact incident/lease receipt rather than falling through normal attach validation', () => {
  const baseRecovery = {
    kind: 'attach', volume_id: id, target_volume_id: null, attachment_id: attachment, snapshot_id: null,
    org_id: 'org_x',
    expected: { volumeGeneration: 1, attachEpoch: 3, quotaRepairIncidentId: 'incident_1', quotaRepairLeaseId: 'lease_1' },
  };
  for (const commandOp of ['volume.juicefs_root_recovery_attach', 'volume.juicefs_recovery_attach'] as const) {
    const recovery = { ...baseRecovery, commandOp };
    expect(safeJuicefsCompletionResult({ ...recovery, result: {
      attachmentId: attachment, volumeId: id, organizationId: 'org_x', volumeGeneration: 1, attachEpoch: 3,
      incidentId: 'incident_1', quotaRepairLeaseId: 'lease_1', guestVerified: true, recoveryAttached: true,
    } })).toMatchObject({ attachmentId: attachment, recoveryAttached: true });
    expect(safeJuicefsCompletionResult({ ...recovery, result: {
      attachmentId: attachment, volumeId: id, organizationId: 'org_x', volumeGeneration: 1, attachEpoch: 3,
      guestVerified: true,
    } })).toBeNull();
  }
});

test('a peer recovery-attach status receipt remains fenced to its exact public attach operation', () => {
  const evidence = juicefsCompletionEvidence({
    id: 'jfop_peer_recovery_attach', kind: 'attach', org_id: 'org_x', volume_id: id,
    target_volume_id: null, attachment_id: attachment, snapshot_id: null,
    expected: { volumeGeneration: 1, attachEpoch: 3, quotaRepairIncidentId: 'incident_1', quotaRepairLeaseId: 'lease_1' },
    payload: { operationId: 'jfop_peer_recovery_attach' }, command_op: 'volume.juicefs_status', command_status: 'done',
    result: {
      operationId: 'jfop_peer_recovery_attach', kind: 'recovery_attach', state: 'succeeded',
      commandOp: 'volume.juicefs_recovery_attach', organizationId: 'org_x', volumeId: id, attachmentId: attachment,
      volumeGeneration: 1,
      result: {
        attachmentId: attachment, volumeId: id, organizationId: 'org_x', volumeGeneration: 1, attachEpoch: 3,
        incidentId: 'incident_1', quotaRepairLeaseId: 'lease_1', guestVerified: true, recoveryAttached: true,
      },
    },
  });
  expect(evidence).toMatchObject({ done: true, commandOp: 'volume.juicefs_recovery_attach' });
  expect(safeJuicefsCompletionResult({
    kind: 'attach', volume_id: id, target_volume_id: null, attachment_id: attachment, snapshot_id: null,
    org_id: 'org_x', commandOp: evidence.commandOp,
    expected: { volumeGeneration: 1, attachEpoch: 3, quotaRepairIncidentId: 'incident_1', quotaRepairLeaseId: 'lease_1' },
    result: evidence.result,
  })).toMatchObject({ recoveryAttached: true, attachEpoch: 3 });
});

test('a retryable host completion is ambiguous until the same operation status proves the nested receipt', () => {
  const evidence = juicefsCompletionEvidence({
    id: 'jfop_attach', kind: 'attach', org_id: 'org_x', volume_id: id,
    target_volume_id: null, attachment_id: attachment, snapshot_id: null,
    expected: { volumeGeneration: 1, attachEpoch: 1 }, command_op: 'volume.juicefs_attach',
    command_status: 'retryable', result: null,
  });
  expect(evidence).toEqual({ done: false, ambiguous: true, manualRequired: false, manualResolution: null, commandOp: 'volume.juicefs_attach', result: null });
});

test('manual-required host status stays uncertain and fenced without accepting a nested result or retrying status', () => {
  const evidence = juicefsCompletionEvidence({
    id: 'jfop_attach', kind: 'attach', org_id: 'org_x', volume_id: id,
    target_volume_id: null, attachment_id: attachment, snapshot_id: null,
    expected: { volumeGeneration: 1, attachEpoch: 2 }, command_op: 'volume.juicefs_status', command_status: 'done',
    result: {
      operationId: 'jfop_attach', kind: 'attach', state: 'manual_required',
      commandOp: 'volume.juicefs_attach', resolution: 'attachment_transport',
      organizationId: 'org_x', volumeId: id, attachmentId: attachment, volumeGeneration: 1,
    },
  });
  expect(evidence).toEqual({
    done: false, ambiguous: false, manualRequired: true,
    manualResolution: 'attachment_transport', commandOp: 'volume.juicefs_attach', result: null,
  });
  const substituted = juicefsCompletionEvidence({
    id: 'jfop_attach', kind: 'attach', org_id: 'org_x', volume_id: id,
    target_volume_id: null, attachment_id: attachment, snapshot_id: null,
    expected: { volumeGeneration: 1, attachEpoch: 2 }, command_op: 'volume.juicefs_status', command_status: 'done',
    result: {
      operationId: 'jfop_attach', kind: 'attach', state: 'manual_required',
      commandOp: 'volume.juicefs_attach', resolution: 'attachment_transport', result: {},
      organizationId: 'org_x', volumeId: id, attachmentId: attachment, volumeGeneration: 1,
    },
  });
  expect(substituted.manualRequired).toBe(false);
  expect(substituted.ambiguous).toBe(true);
});

test('terminal failed status receipts require the same exact resource identity as success', () => {
  const receipt = { operationId: 'jfop_detach', kind: 'detach', state: 'failed', commandOp: 'volume.juicefs_detach',
    organizationId: 'org_x', volumeId: id, attachmentId: attachment, volumeGeneration: 1 };
  const row = { id: 'jfop_detach', kind: 'detach', org_id: 'org_x', volume_id: id,
    target_volume_id: null, attachment_id: attachment, snapshot_id: null,
    expected: { volumeGeneration: 1, attachEpoch: 2 }, command_op: 'volume.juicefs_status', command_status: 'done' };
  expect(juicefsCompletionEvidence({ ...row, result: receipt })).toMatchObject({ done: false, ambiguous: false, manualRequired: false });
  for (const patch of [
    { organizationId: 'org_other' }, { volumeId: 'vol_other' }, { attachmentId: 'vatt_other' },
    { volumeGeneration: 2 }, { commandOp: 'unknown' }, { result: { detached: true } },
  ]) {
    expect(juicefsCompletionEvidence({ ...row, result: { ...receipt, ...patch } }))
      .toMatchObject({ done: false, ambiguous: true, manualRequired: false, result: null });
  }
});

test('bootstrap accepts only the validated direct result or its matching nested status receipt', () => {
  const bootstrap = 'b'.repeat(64);
  const full = 'c'.repeat(64);
  const storage = 'd'.repeat(64);
  const uuid = '550e8400-e29b-41d4-a716-446655440000';
  expect(safeJuicefsCompletionResult({ kind: 'bootstrap', volume_id: null, target_volume_id: null, attachment_id: null, snapshot_id: null, result: { filesystemUuid: uuid, bootstrapConfigFingerprint: bootstrap, configFingerprint: full, storageIdentityHash: storage } })).toEqual({ filesystemUuid: uuid, bootstrapConfigFingerprint: bootstrap, configFingerprint: full, storageIdentityHash: storage });
  const lostResponse = juicefsCompletionEvidence({
    id: 'jfop_bootstrap', kind: 'bootstrap', org_id: 'org_x', volume_id: null,
    target_volume_id: null, attachment_id: null, snapshot_id: null, expected: null,
    command_op: 'volume.juicefs_status', command_status: 'done',
    result: {
      operationId: 'jfop_bootstrap', kind: 'bootstrap', state: 'succeeded',
      commandOp: 'volume.juicefs_bootstrap', result: { filesystemUuid: uuid, bootstrapConfigFingerprint: bootstrap, configFingerprint: full, storageIdentityHash: storage },
    },
  });
  expect(lostResponse).toEqual({ done: true, ambiguous: false, manualRequired: false, manualResolution: null, commandOp: 'volume.juicefs_bootstrap', result: { filesystemUuid: uuid, bootstrapConfigFingerprint: bootstrap, configFingerprint: full, storageIdentityHash: storage } });
  const substituted = juicefsCompletionEvidence({
    id: 'jfop_bootstrap', kind: 'bootstrap', org_id: 'org_x', volume_id: null,
    target_volume_id: null, attachment_id: null, snapshot_id: null, expected: null,
    command_op: 'volume.juicefs_status', command_status: 'done',
    result: { operationId: 'other', kind: 'bootstrap', state: 'succeeded', commandOp: 'volume.juicefs_bootstrap', result: { filesystemUuid: uuid, bootstrapConfigFingerprint: bootstrap, configFingerprint: full, storageIdentityHash: storage } },
  });
  expect(substituted.done).toBe(false);
  expect(substituted.ambiguous).toBe(true);
  expect(safeJuicefsCompletionResult({ kind: 'bootstrap', volume_id: null, target_volume_id: null, attachment_id: null, snapshot_id: null, result: { filesystemUuid: uuid, bootstrapConfigFingerprint: bootstrap, configFingerprint: full } })).toBeNull();
});

test('a host join must echo the exact redacted storage identity hash', () => {
  const uuid = '550e8400-e29b-41d4-a716-446655440000';
  const bootstrap = 'b'.repeat(64);
  const config = 'c'.repeat(64);
  const storage = 'd'.repeat(64);
  const receipt = { filesystemUuid: uuid, bootstrapConfigFingerprint: bootstrap, configFingerprint: config, storageIdentityHash: storage };
  expect(safeJuicefsJoinResult(receipt, uuid, bootstrap, config, storage)).toEqual(receipt);
  expect(safeJuicefsJoinResult({ ...receipt, storageIdentityHash: 'e'.repeat(64) }, uuid, bootstrap, config, storage)).toBeNull();
  expect(safeJuicefsJoinResult({ filesystemUuid: uuid, bootstrapConfigFingerprint: bootstrap, configFingerprint: config }, uuid, bootstrap, config, storage)).toBeNull();
});

test('a lost restore target-create receipt is fenced to the target quota before the clone stage advances', () => {
  const target = 'vol_01HTARGETGHJKMNPQRSTVWXYZ';
  const expected = {
    sourceVolumeId: id, targetVolumeId: target, snapshotId: 'vsnap_restore',
    volumeGeneration: 7, targetGeneration: 7,
    targetQuotaBytes: 1_073_741_824, targetInodeQuota: 10_000,
  };
  const receipt = {
    operationId: 'jfop_restore-create', kind: 'create', state: 'succeeded',
    commandOp: 'volume.juicefs_create', organizationId: 'org_x', volumeId: target,
    volumeGeneration: 7,
    result: { volumeId: target, quotaBytes: 1_073_741_824, inodeQuota: 10_000, volumeGeneration: 7 },
  };
  const row = {
    id: 'jfop_restore', kind: 'restore', org_id: 'org_x', volume_id: id,
    target_volume_id: target, attachment_id: null, snapshot_id: 'vsnap_restore',
    expected, payload: { operationId: 'jfop_restore-create' },
    command_op: 'volume.juicefs_status', command_status: 'done', result: receipt,
  };
  const evidence = juicefsCompletionEvidence(row);
  expect(evidence).toMatchObject({ done: true, ambiguous: false, commandOp: 'volume.juicefs_create' });
  expect(safeJuicefsCompletionResult({ ...row, commandOp: evidence.commandOp, result: evidence.result }))
    .toEqual({ volumeId: target, quotaBytes: 1_073_741_824, inodeQuota: 10_000, volumeGeneration: 7 });

  // A source ID, wrong target quota, or stale target generation is not a
  // harmless result substitution: keep the parent fenced and do not clone.
  for (const mutated of [
    { ...receipt, volumeId: id },
    { ...receipt, volumeGeneration: 6 },
    { ...receipt, result: { ...receipt.result, quotaBytes: 1 } },
  ]) {
    const candidate = juicefsCompletionEvidence({ ...row, result: mutated });
    if (mutated.result.quotaBytes === 1) {
      expect(candidate.done).toBe(true);
      expect(safeJuicefsCompletionResult({ ...row, commandOp: candidate.commandOp, result: candidate.result })).toBeNull();
    } else {
      expect(candidate.done).toBe(false);
      expect(candidate.ambiguous).toBe(true);
    }
  }
});

test('Git workspace completion receipts are ID-fenced and only admit commit/tree evidence', () => {
  const workspace = 'jfgw_01HABCDEFGHJKMNPQRSTVWXYZ';
  const project = 'jfgp_01HABCDEFGHJKMNPQRSTVWXYZ';
  const checkpoint = 'jfgcp_01HABCDEFGHJKMNPQRSTVWXYZ';
  const commit = 'a'.repeat(40); const tree = 'b'.repeat(40);
  const base = { volume_id: id, target_volume_id: null, attachment_id: null, snapshot_id: null, git_workspace_id: workspace, git_project_id: project };
  expect(safeJuicefsCompletionResult({ ...base, kind: 'git_workspace_create', expected: { workspaceId: workspace, projectId: project, sandboxId: 'sbx_1', branch: 'git_branch' }, result: { workspaceId: workspace, projectId: project, volumeId: id, sandboxId: 'sbx_1', branch: 'git_branch', baseCommit: null, headCommit: '' } })).toMatchObject({ workspaceId: workspace, projectId: project });
  expect(safeJuicefsCompletionResult({ ...base, kind: 'git_checkpoint', expected: { workspaceId: workspace, projectId: project, checkpointId: checkpoint, branch: 'git_branch' }, result: { workspaceId: workspace, projectId: project, checkpointId: checkpoint, branch: 'git_branch', commit, tree } })).toEqual({ workspaceId: workspace, projectId: project, checkpointId: checkpoint, branch: 'git_branch', commit, tree });
  expect(safeJuicefsCompletionResult({ ...base, kind: 'git_restore', expected: { workspaceId: workspace, projectId: project, checkpointId: checkpoint, branch: 'git_branch' }, result: { workspaceId: workspace, projectId: project, checkpointId: checkpoint, branch: 'git_branch', commit, tree, restored: true } })).toMatchObject({ workspaceId: workspace, projectId: project, restored: true });
  expect(safeJuicefsCompletionResult({ ...base, kind: 'git_workspace_delete', expected: { workspaceId: workspace, projectId: project, purge: false }, result: { workspaceId: workspace, projectId: project, retained: true } })).toEqual({ workspaceId: workspace, projectId: project, retained: true });
  expect(safeJuicefsCompletionResult({ ...base, kind: 'git_workspace_delete', expected: { workspaceId: workspace, projectId: project, purge: true }, result: { workspaceId: workspace, projectId: project, deleted: true } })).toEqual({ workspaceId: workspace, projectId: project, deleted: true });
  expect(safeJuicefsCompletionResult({ ...base, kind: 'git_workspace_delete', expected: { workspaceId: workspace, projectId: project, purge: true }, result: { workspaceId: workspace, projectId: project, retained: true } })).toBeNull();
  expect(safeJuicefsCompletionResult({ ...base, kind: 'git_merge', expected: { projectId: project, mergeId: 'jfgm_1', sourceBranch: 'git_branch', targetBranch: 'main' }, result: { projectId: project, mergeId: 'jfgm_1', sourceBranch: 'git_branch', targetBranch: 'main', commit, tree, merged: true } })).toMatchObject({ projectId: project, merged: true });
  // A result cannot substitute another project/workspace or carry a bare path.
  expect(safeJuicefsCompletionResult({ ...base, kind: 'git_checkpoint', expected: { workspaceId: workspace, projectId: project, checkpointId: checkpoint, branch: 'git_branch' }, result: { workspaceId: workspace, projectId: 'jfgp_other', checkpointId: checkpoint, branch: 'git_branch', commit, tree, path: '/var/lib/platinum/juicefs/dev/system/git' } })).toBeNull();
});

test('Git project usage accepts only exact canonical bare quota readback evidence', () => {
  const project = 'jfgp_01HABCDEFGHJKMNPQRSTVWXYZ';
  const base = {
    kind: 'git_project_usage', volume_id: null, target_volume_id: null, attachment_id: null, snapshot_id: null,
    git_project_id: project, expected: { projectId: project, projectQuotaBytes: 1_073_741_824, projectInodeQuota: 10_000 },
  };
  expect(safeJuicefsCompletionResult({ ...base, result: {
    projectId: project, projectLogicalBytes: 41, projectLogicalInodes: 9,
    projectQuotaBytes: 1_073_741_824, projectInodeQuota: 10_000,
  } })).toEqual({
    projectId: project, projectLogicalBytes: 41, projectLogicalInodes: 9,
    projectQuotaBytes: 1_073_741_824, projectInodeQuota: 10_000,
  });
  // Another project, a quota mismatch, or a path-bearing host payload is not
  // usable evidence—even when the byte counters themselves look harmless.
  expect(safeJuicefsCompletionResult({ ...base, result: {
    projectId: 'jfgp_other', projectLogicalBytes: 41, projectLogicalInodes: 9,
    projectQuotaBytes: 1_073_741_824, projectInodeQuota: 10_000,
  } })).toBeNull();
  expect(safeJuicefsCompletionResult({ ...base, result: {
    projectId: project, projectLogicalBytes: 41, projectLogicalInodes: 9,
    projectQuotaBytes: 2, projectInodeQuota: 10_000, path: '/system/git/project.git',
  } })).toBeNull();
});

test('Git project quota repair receipts bind the opaque project, quota, incident, and lease before CP can ACK', () => {
  const project = 'jfgp_01HABCDEFGHJKMNPQRSTVWXYZ';
  const base = {
    kind: 'git_project_quota_repair', org_id: 'org_x', volume_id: null, target_volume_id: null,
    attachment_id: null, snapshot_id: null, git_project_id: project,
    expected: {
      projectId: project, projectQuotaBytes: 1_073_741_824, projectInodeQuota: 10_000,
      quotaRepairIncidentId: 'incident_1', quotaRepairLeaseId: 'lease_1',
    },
  };
  const repaired = {
    projectId: project, organizationId: 'org_x', projectQuotaBytes: 1_073_741_824, projectInodeQuota: 10_000,
    projectLogicalBytes: 41, projectLogicalInodes: 9, repaired: true,
    quotaRepairIncidentId: 'incident_1', quotaRepairLeaseId: 'lease_1',
  };
  expect(safeJuicefsCompletionResult({ ...base, commandOp: 'volume.juicefs_git_project_quota_repair', result: repaired }))
    .toMatchObject({ projectId: project, repaired: true, acknowledged: false });
  expect(safeJuicefsCompletionResult({ ...base, commandOp: 'volume.juicefs_git_project_quota_repair_ack', result: { ...repaired, acknowledged: true } }))
    .toMatchObject({ projectId: project, acknowledged: true });
  expect(safeJuicefsCompletionResult({ ...base, commandOp: 'volume.juicefs_git_project_quota_repair_ack', result: repaired })).toBeNull();
  expect(safeJuicefsCompletionResult({ ...base, commandOp: 'volume.juicefs_git_project_quota_repair', result: { ...repaired, quotaRepairLeaseId: 'other' } })).toBeNull();
});

test('conservative root-recovery initialization is a mandatory exact pre-repair stage for volume and Git quota roots', () => {
  const volumeRepair = {
    kind: 'quota_repair', org_id: 'org_x', volume_id: id, target_volume_id: null,
    attachment_id: null, snapshot_id: null,
    expected: { quotaRepairIncidentId: 'incident_1', quotaRepairLeaseId: 'lease_1' },
    commandOp: 'volume.juicefs_root_recovery_conservative_init',
  };
  expect(safeJuicefsCompletionResult({ ...volumeRepair, result: {
    resourceId: id, incidentId: 'incident_1', quotaRepairLeaseId: 'lease_1', initialized: true,
  } })).toEqual({ resourceId: id, incidentId: 'incident_1', quotaRepairLeaseId: 'lease_1', initialized: true });
  expect(safeJuicefsCompletionResult({ ...volumeRepair, result: {
    resourceId: id, incidentId: 'incident_1', quotaRepairLeaseId: 'other', initialized: true,
  } })).toBeNull();

  const project = 'jfgp_01HABCDEFGHJKMNPQRSTVWXYZ';
  const gitRepair = {
    kind: 'git_project_quota_repair', org_id: 'org_x', volume_id: null, target_volume_id: null,
    attachment_id: null, snapshot_id: null, git_project_id: project,
    expected: { quotaRepairIncidentId: 'incident_1', quotaRepairLeaseId: 'lease_1' },
    commandOp: 'volume.juicefs_root_recovery_conservative_init',
  };
  expect(safeJuicefsCompletionResult({ ...gitRepair, result: {
    resourceId: project, incidentId: 'incident_1', quotaRepairLeaseId: 'lease_1', initialized: true,
  } })).toEqual({ resourceId: project, incidentId: 'incident_1', quotaRepairLeaseId: 'lease_1', initialized: true });

  const status = juicefsCompletionEvidence({
    id: 'jfop_repair', kind: 'quota_repair', org_id: 'org_x', volume_id: id,
    target_volume_id: null, attachment_id: null, snapshot_id: null,
    expected: { volumeGeneration: 1, quotaRepairIncidentId: 'incident_1', quotaRepairLeaseId: 'lease_1' },
    payload: { operationId: 'jfop_repair-conservative-init' }, command_op: 'volume.juicefs_status', command_status: 'done',
    result: {
      operationId: 'jfop_repair-conservative-init', kind: 'root_recovery_conservative_init', state: 'succeeded',
      commandOp: 'volume.juicefs_root_recovery_conservative_init', organizationId: 'org_x', volumeId: id,
      volumeGeneration: 1, quotaRepairIncidentId: 'incident_1', quotaRepairLeaseId: 'lease_1',
      result: { resourceId: id, incidentId: 'incident_1', quotaRepairLeaseId: 'lease_1', initialized: true },
    },
  });
  expect(status).toMatchObject({ done: true, commandOp: 'volume.juicefs_root_recovery_conservative_init' });
});
