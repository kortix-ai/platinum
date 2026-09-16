import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  JUICEFS_RECOVERY_ABSENCE_MAX_RECEIPT_BYTES,
  parseJuicefsRecoveryAbsenceEvidence,
  type JuicefsRecoveryAbsenceReceipt,
  type JuicefsRecoveryAbsenceRequest,
} from './juicefsRecoveryAbsenceEvidence';

const emptyDigest = createHash('sha256').update('').digest('hex');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

const request: JuicefsRecoveryAbsenceRequest = {
  action: 'prove', operationId: 'absence_operation_1', attempt: '1', roundId: 'round_1',
  fleetDigest: 'a'.repeat(64), participantDigest: 'b'.repeat(64), obligationDigest: 'c'.repeat(64),
  globalIncidentId: 'global_incident_1', localIncidentId: 'local_incident_1', sourceHostId: 'host_1',
  recoveryLeaseId: 'lease_1', executingHostId: 'host_1', previousRootGeneration: '10', rootGeneration: '11',
  agentGeneration: '12', namespaceFingerprint: 'd'.repeat(64), filesystemUuid: 'filesystem_uuid_1',
};

const proofDigest = (r: Pick<JuicefsRecoveryAbsenceReceipt, 'roundId' | 'fleetDigest' | 'participantDigest' | 'obligationDigest' | 'operationId' | 'attempt' | 'bootId' | 'currentAgentGeneration' | 'currentRootGeneration' | 'currentClientGeneration' | 'inventoryDigest'>) =>
  hash([r.roundId, r.fleetDigest, r.participantDigest, r.obligationDigest, r.operationId, r.attempt, r.bootId, r.currentAgentGeneration, r.currentRootGeneration, r.currentClientGeneration, r.inventoryDigest].join('\0'));

function receipt(overrides: Partial<JuicefsRecoveryAbsenceReceipt> = {}): JuicefsRecoveryAbsenceReceipt {
  const base = {
    kind: 'juicefs_recovery_absence' as const, state: 'proved' as const,
    operationId: request.operationId, attempt: request.attempt, roundId: request.roundId,
    fleetDigest: request.fleetDigest, participantDigest: request.participantDigest, obligationDigest: request.obligationDigest,
    frozenAggregateDigest: '' as const,
    globalIncidentId: request.globalIncidentId, localIncidentId: request.localIncidentId, sourceHostId: request.sourceHostId,
    recoveryLeaseId: request.recoveryLeaseId, executingHostId: request.executingHostId,
    previousRootGeneration: request.previousRootGeneration, rootGeneration: request.rootGeneration, agentGeneration: request.agentGeneration,
    namespaceFingerprint: request.namespaceFingerprint, filesystemUuid: request.filesystemUuid,
    bootId: 'boot_1', currentAgentGeneration: 'agent_1', currentRootGeneration: 'root_1', currentClientGeneration: 'client_1',
    inventoryDigest: emptyDigest, inventoryCounts: {}, inventoryEntries: [],
    checkpointDeclarationSchemaVersion: 1 as const, checkpointDeclarations: [],
    perHostProofDigest: '', activeFence: true as const,
  };
  const merged = { ...base, ...overrides } as JuicefsRecoveryAbsenceReceipt;
  if (overrides.perHostProofDigest === undefined) merged.perHostProofDigest = proofDigest(merged);
  return merged;
}

const options = {
  expectedRequest: request,
  authenticatedDestination: { hostId: request.executingHostId, operationId: request.operationId, commandOp: 'volume.juicefs_recovery_absence' },
};

test('accepts an exact Go prove receipt and computes the eleven-part proof independently', () => {
  const result = parseJuicefsRecoveryAbsenceEvidence(receipt(), options);
  expect(result.accepted).toBe(true);
  expect(result.responseHash).toMatch(/^[0-9a-f]{64}$/);
  expect(result.proofParts).toEqual([
    request.roundId, request.fleetDigest, request.participantDigest, request.obligationDigest,
    request.operationId, request.attempt, 'boot_1', 'agent_1', 'root_1', 'client_1', emptyDigest,
  ]);
  expect(result.completeRecoveryCoverage).toBe(false);
  expect(result.unsupportedResidualKinds).toContain('attachments');
  expect(result.unsupportedResidualKinds).toContain('incidents');
});

test('requires explicit authenticated destination and the complete expected request tuple', () => {
  for (const changed of [
    { ...options, authenticatedDestination: { ...options.authenticatedDestination, hostId: 'host_other' } },
    { ...options, expectedRequest: { ...request, localIncidentId: 'incident_other' } },
    { ...options, expectedRequest: { ...request, operationId: 'operation_other' } },
  ]) {
    const result = parseJuicefsRecoveryAbsenceEvidence(receipt(), changed);
    expect(result.accepted).toBe(false);
    expect(result.diagnostics).toContain('proof_identity_mismatch');
    expect(result.responseHash).toMatch(/^[0-9a-f]{64}$/);
  }
  expect(parseJuicefsRecoveryAbsenceEvidence(receipt(), { ...options, authenticatedDestination: { hostId: request.executingHostId, operationId: request.operationId, commandOp: 'volume.other' } }).accepted).toBe(false);
});

test('recomputes sorted-newline inventory SHA and rejects wrong digest, counts, or duplicate entries', () => {
  const first = `operations/z.json/${'a'.repeat(64)}`;
  const second = `attachments/a.json/${'b'.repeat(64)}`;
  const digest = hash([first, second].sort().join('\n'));
  const valid = receipt({ inventoryDigest: digest, inventoryCounts: { operations: 1, attachments: 1 }, inventoryEntries: [first, second] });
  expect(parseJuicefsRecoveryAbsenceEvidence(valid, options).accepted).toBe(true);
  expect(parseJuicefsRecoveryAbsenceEvidence({ ...valid, inventoryDigest: 'e'.repeat(64) }, options).diagnostics).toContain('inventory_digest_mismatch');
  expect(parseJuicefsRecoveryAbsenceEvidence({ ...valid, perHostProofDigest: 'f'.repeat(64) }, options).diagnostics).toContain('proof_digest_mismatch');
  expect(parseJuicefsRecoveryAbsenceEvidence({ ...valid, inventoryCounts: { operations: 2, attachments: 1 } }, options).diagnostics).toContain('inventory_count_mismatch');
  const malformed = parseJuicefsRecoveryAbsenceEvidence({ ...valid, inventoryCounts: { operations: 1 }, inventoryEntries: ['operations/not-a-proof'], inventoryDigest: hash('operations/not-a-proof') }, options);
  expect(malformed.accepted).toBe(false);
  expect(malformed.diagnostics).toContain('inventory_entry_invalid');
  const duplicate = `operations/z.json/${'a'.repeat(64)}`;
  const duplicateResult = parseJuicefsRecoveryAbsenceEvidence({ ...valid, inventoryCounts: { operations: 2 }, inventoryEntries: [duplicate, duplicate], inventoryDigest: hash([duplicate, duplicate].join('\n')) }, options);
  expect(duplicateResult.accepted).toBe(false);
  expect(duplicateResult.diagnostics).toContain('inventory_duplicate_entry');
});

test('accepts Go prove empty frozen aggregate but rejects private fields, frozen receipts, and malformed identities', () => {
  for (const changed of [
    { ...receipt(), privateBaseline: 'secret' },
    { ...receipt(), frozenAggregateDigest: 'f'.repeat(64) },
    { ...receipt(), state: 'frozen' as const },
    { ...receipt(), activeFence: false as const },
    { ...receipt(), operationId: 'bad id' },
  ]) {
    const result = parseJuicefsRecoveryAbsenceEvidence(changed, options);
    expect(result.accepted).toBe(false);
    expect(result.responseHash).toMatch(/^[0-9a-f]{64}$/);
  }
  expect(parseJuicefsRecoveryAbsenceEvidence(receipt({ frozenAggregateDigest: '' }), options).accepted).toBe(true);
});

test('keeps envelope validity separate and never throws for replayed nil or malformed arrays', () => {
  for (const changed of [
    { ...receipt(), inventoryEntries: null },
    { ...receipt(), inventoryEntries: 'not-an-array' },
    { ...receipt(), checkpointDeclarations: [{}] },
  ]) {
    const result = parseJuicefsRecoveryAbsenceEvidence(changed, options);
    expect(result.envelopeValid).toBe(false);
    expect(result.accepted).toBe(false);
  }
  const normalizedNil = parseJuicefsRecoveryAbsenceEvidence(receipt({ checkpointDeclarations: null as never }), options);
  expect(normalizedNil.envelopeValid).toBe(true);
  expect(normalizedNil.accepted).toBe(true);
  const nilWithCheckpointInventory = parseJuicefsRecoveryAbsenceEvidence(receipt({
    checkpointDeclarations: null as never, inventoryCounts: { runtime_checkpoints: 1 },
  }), options);
  expect(nilWithCheckpointInventory.envelopeValid).toBe(false);
  const empty = parseJuicefsRecoveryAbsenceEvidence(receipt({ inventoryEntries: [], checkpointDeclarations: [] }), options);
  expect(empty.envelopeValid).toBe(true);
  expect(empty.semanticAccepted).toBe(true);
});

test('rejects unknown nested declaration fields and reports bounded nested overflow', () => {
  const nestedExtra = parseJuicefsRecoveryAbsenceEvidence(receipt({ checkpointDeclarations: [{ privateField: 'nope' }] }), options);
  expect(nestedExtra.accepted).toBe(false);
  expect(nestedExtra.diagnostics).toContain('checkpoint_declaration_invalid');

  const oversized = parseJuicefsRecoveryAbsenceEvidence(receipt({
    checkpointDeclarations: Array.from({ length: 1025 }, () => ({})),
  }), options);
  expect(oversized.accepted).toBe(false);
  expect(oversized.overflowed).toBe(true);
  expect(oversized.diagnostics).toContain('checkpoint_declaration_invalid');

  const oversizedSupplement = parseJuicefsRecoveryAbsenceEvidence(receipt({
    quotaDeclarationSchemaVersion: 1, quotaDeclarations: Array.from({ length: 1025 }, () => ({})),
  }), options);
  expect(oversizedSupplement.accepted).toBe(false);
  expect(oversizedSupplement.overflowed).toBe(true);
  expect(oversizedSupplement.diagnostics).toContain('declaration_input_overflow');
});

test('does not let omitted declaration schemas suppress supplied obligations', () => {
  const obligation = { resourceKind: 'volume_quota', resourceId: 'volume_1' };
  const result = parseJuicefsRecoveryAbsenceEvidence(receipt(), { ...options, quotaObligations: [obligation] });
  expect(result.envelopeValid).toBe(true);
  expect(result.semanticAccepted).toBe(false);
  expect(result.accepted).toBe(false);
  expect(result.missing).toContain('quota_declarations');
  expect(result.unsupported).toContain('quota_declaration_schema_omitted');
});

test('rejects oversized responses before unbounded canonical serialization', () => {
  const oversized = { ...receipt(), diagnosticPadding: 'x'.repeat(JUICEFS_RECOVERY_ABSENCE_MAX_RECEIPT_BYTES) };
  const result = parseJuicefsRecoveryAbsenceEvidence(oversized, options);
  expect(result.accepted).toBe(false);
  expect(result.responseHash).toBeNull();
  expect(result.overflowed).toBe(true);
  expect(result.diagnostics).toEqual(['receipt_too_large']);
});

test('bounds canonical traversal before serialization', () => {
  let deep: Record<string, unknown> = {};
  for (let index = 0; index < 70; index++) deep = { nested: deep };
  const result = parseJuicefsRecoveryAbsenceEvidence({ ...receipt(), deep }, options);
  expect(result.accepted).toBe(false);
  expect(result.responseHash).toBeNull();
  expect(result.overflowed).toBe(true);
  expect(result.diagnostics).toEqual(['receipt_too_large']);
});

test('accepts omitted checkpoint children and null omitempty projections', () => {
  const declaration = {
    protocol: 'platinum-checkpoint-v1', checkpointLeaseId: 'checkpoint-lease', volumeId: 'volume_1', organizationId: 'org_1',
    namespaceFingerprint: request.namespaceFingerprint, volumeGeneration: '1', rootGeneration: '2', clientGeneration: '3',
    localIdentityDigest: 'e'.repeat(64), members: [{ attachmentId: 'attachment_1', quiesceOperationId: 'quiesce_1' }],
  };
  expect(parseJuicefsRecoveryAbsenceEvidence(receipt({ checkpointDeclarations: [declaration] }), options).accepted).toBe(true);
  expect(parseJuicefsRecoveryAbsenceEvidence(receipt({ checkpointDeclarations: [{ ...declaration, clone: null, published: null, abort: null }] }), options).accepted).toBe(true);
});

test('does not return nested declarations with unchecked leaf values', () => {
  const source = 'e'.repeat(64);
  const declaration = {
    version: 1, volumeId: 'volume_1', organizationId: 'org_1', namespaceFingerprint: request.namespaceFingerprint,
    volumeGeneration: '1', quotaBytes: 1_073_741_824, inodeQuota: 100, incidentId: request.localIncidentId,
    quotaRepairLeaseId: '', previousRootGeneration: '10', rootGeneration: '11', agentGeneration: '12',
    operationId: '', ackOperationId: '', state: { privateBaseline: 'secret' }, logicalBytes: 0, logicalInodes: 0, sourceFingerprint: source,
  };
  const line = `quota_recovery/volume_1.json/${source}`;
  const result = parseJuicefsRecoveryAbsenceEvidence(receipt({
    inventoryDigest: hash(line), inventoryCounts: { quota_recovery: 1 }, inventoryEntries: [line],
    quotaDeclarationSchemaVersion: 1, quotaDeclarations: [declaration],
  }), options);
  expect(result.envelopeValid).toBe(false);
  expect(result.receipt).toBeNull();
  expect(result.diagnostics).toContain('declaration_field_invalid');

  const rootSource = 'f'.repeat(64);
  const rootLine = `root_recovery/attachment_1.json/${rootSource}`;
  const rootResult = parseJuicefsRecoveryAbsenceEvidence(receipt({
    inventoryDigest: hash(rootLine), inventoryCounts: { root_recovery: 1 }, inventoryEntries: [rootLine],
    rootTransportDeclarationSchemaVersion: 1,
    rootTransportDeclarations: [{
      version: 1, attachmentId: 'attachment_1', volumeId: 'volume_1', organizationId: 'org_1', namespaceFingerprint: request.namespaceFingerprint,
      volumeGeneration: '1', incidentId: request.localIncidentId, agentGeneration: '12', previousRootGeneration: '10', rootGeneration: '11', attachEpoch: 1,
      ackOperationId: { privateBaseline: 'secret' }, state: 'transport_required', sourceFingerprint: rootSource,
    }],
  }), options);
  expect(rootResult.envelopeValid).toBe(false);
  expect(rootResult.receipt).toBeNull();
  expect(rootResult.diagnostics).toContain('declaration_field_invalid');
});

test('invokes the existing quota binder without making supplementary coverage global authority', () => {
  const source = 'e'.repeat(64);
  const declaration = {
    version: 1, volumeId: 'volume_1', organizationId: 'org_1', namespaceFingerprint: request.namespaceFingerprint,
    volumeGeneration: '1', quotaBytes: 1_073_741_824, inodeQuota: 100, incidentId: request.localIncidentId,
    quotaRepairLeaseId: '', previousRootGeneration: '10', rootGeneration: '11', agentGeneration: '12',
    operationId: '', ackOperationId: '', state: 'required', logicalBytes: 0, logicalInodes: 0, sourceFingerprint: source,
  };
  const obligation = {
    resourceKind: 'volume_quota', resourceId: 'volume_1', organizationId: 'org_1', participantHostId: request.executingHostId,
    participantLocalIncidentId: request.localIncidentId,
    canonicalDeclaration: { volumeGeneration: '1', quotaBytes: 1_073_741_824, inodeQuota: 100, namespaceFingerprint: request.namespaceFingerprint },
    localTuple: { incidentId: request.localIncidentId, previousRootGeneration: '10', rootGeneration: '11', agentGeneration: '12', reportedVolumeGeneration: '1', reportedQuotaBytes: 1_073_741_824, reportedInodeQuota: 100 },
  };
  const line = `quota_recovery/volume_1.json/${source}`;
  const result = parseJuicefsRecoveryAbsenceEvidence(receipt({
    inventoryDigest: hash(line), inventoryCounts: { quota_recovery: 1 }, inventoryEntries: [line],
    quotaDeclarationSchemaVersion: 1, quotaDeclarations: [declaration],
  }), { ...options, quotaObligations: [obligation] });
  expect(result.accepted).toBe(true);
  expect(result.missing).toEqual([]);
  expect(result.completeRecoveryCoverage).toBe(false);
});

test('never accepts a binder conflict as semantic proof', () => {
  const source = 'e'.repeat(64);
  const declaration = {
    version: 1, volumeId: 'volume_1', organizationId: 'org_1', namespaceFingerprint: request.namespaceFingerprint,
    volumeGeneration: '1', quotaBytes: 1_073_741_824, inodeQuota: 100, incidentId: request.localIncidentId,
    quotaRepairLeaseId: '', previousRootGeneration: '10', rootGeneration: '11', agentGeneration: '12',
    operationId: '', ackOperationId: '', state: 'required', logicalBytes: 0, logicalInodes: 0, sourceFingerprint: source,
  };
  const obligation = {
    resourceKind: 'volume_quota', resourceId: 'volume_1', organizationId: 'org_1', participantHostId: request.executingHostId,
    participantLocalIncidentId: request.localIncidentId,
    canonicalDeclaration: { volumeGeneration: '1', quotaBytes: 1_073_741_824, inodeQuota: 100, namespaceFingerprint: request.namespaceFingerprint },
    localTuple: { incidentId: request.localIncidentId, previousRootGeneration: '10', rootGeneration: '11', agentGeneration: '12', reportedVolumeGeneration: '1', reportedQuotaBytes: 1_073_741_824, reportedInodeQuota: 100 },
  };
  const line = `quota_recovery/volume_1.json/${source}`;
  const result = parseJuicefsRecoveryAbsenceEvidence(receipt({
    inventoryDigest: hash(line), inventoryCounts: { quota_recovery: 1 }, inventoryEntries: [line],
    quotaDeclarationSchemaVersion: 1, quotaDeclarations: [declaration],
  }), { ...options, quotaObligations: [obligation, obligation] });
  expect(result.envelopeValid).toBe(true);
  expect(result.conflicts.length).toBeGreaterThan(0);
  expect(result.semanticAccepted).toBe(false);
  expect(result.accepted).toBe(false);
});

const wireDir = process.env.PT_JUICEFS_RECOVERY_ABSENCE_EVIDENCE_WIRE_DIR;
const wireTest = wireDir ? test : test.skip;
wireTest('accepts the complete unchanged Go public prove fixture with an independent tuple', () => {
  const artifact = JSON.parse(readFileSync(join(wireDir!, 'go-juicefs-recovery-absence-evidence-wire.json'), 'utf8')) as {
    request: JuicefsRecoveryAbsenceRequest;
    sources: Record<string, string>;
    receipt: JuicefsRecoveryAbsenceReceipt;
    persistedReplay: JuicefsRecoveryAbsenceReceipt;
    optionalCheckpoint: JuicefsRecoveryAbsenceReceipt;
    productionV1: JuicefsRecoveryAbsenceReceipt;
    authenticatedDestination: { hostId: string; operationId: string; commandOp: string };
  };
  const expected: JuicefsRecoveryAbsenceRequest = {
    action: 'prove', operationId: 'absence-op', attempt: 'attempt-2', roundId: 'round-7',
    fleetDigest: 'fleet-digest', participantDigest: 'participant-digest', obligationDigest: 'obligation-digest',
    globalIncidentId: 'global-incident', localIncidentId: 'local-incident', sourceHostId: 'host-a', recoveryLeaseId: 'lease-1', executingHostId: 'host-b',
    previousRootGeneration: 'root-old', rootGeneration: 'root-new', agentGeneration: 'agent-1', namespaceFingerprint: 'namespace-fingerprint', filesystemUuid: 'filesystem-uuid',
  };
  expect(artifact.request).toEqual(expected);
  for (const [name, expectedHash] of Object.entries(artifact.sources)) {
    const sourcePath = join(import.meta.dir, '../../../hosts/host-agent/cmd/host-agent', name);
    expect(createHash('sha256').update(readFileSync(sourcePath)).digest('hex')).toBe(expectedHash);
  }
  const result = parseJuicefsRecoveryAbsenceEvidence(artifact.receipt, {
    expectedRequest: expected,
    authenticatedDestination: { hostId: 'host-b', operationId: 'absence-op', commandOp: 'volume.juicefs_recovery_absence' },
  });
  expect(result.accepted).toBe(true);
  expect(result.receipt?.frozenAggregateDigest).toBe('');
  for (const variant of [artifact.persistedReplay, artifact.optionalCheckpoint, artifact.productionV1]) {
    const variantResult = parseJuicefsRecoveryAbsenceEvidence(variant, {
      expectedRequest: expected,
      authenticatedDestination: { hostId: 'host-b', operationId: 'absence-op', commandOp: 'volume.juicefs_recovery_absence' },
    });
    expect(variantResult.accepted).toBe(true);
  }
});
