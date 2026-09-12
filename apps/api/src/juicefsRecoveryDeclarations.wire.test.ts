import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { bindJuicefsQuotaDeclarations } from './juicefsRecoveryDeclarations';
import { GO_WIRE_EMITTER_AVAILABLE, goWireArtifact } from './test/goWireArtifact';

const hostRoot = process.env.PT_QUOTA_DECLARATION_HOST_ROOT ?? resolve(import.meta.dir, '../../..');
const hostAgent = join(hostRoot, 'hosts/host-agent');
const sourceFiles = ['juicefs_recovery_absence.go', 'juicefs_recovery_absence_quota_declaration.go'] as const;
const trusted = { executingHostId: 'host_quota_wire', localIncidentId: 'incident_quota_wire' };
const expected = { volumeId: 'vol_quota_wire', organizationId: 'org_quota_wire', namespaceFingerprint: 'a'.repeat(64), volumeGeneration: '2', quotaBytes: 1_073_741_824, inodeQuota: 100, previousRootGeneration: '66', rootGeneration: '77', agentGeneration: '1234567890123456789', incidentId: 'incident_quota_wire' };
const proofPrefix = ['round_quota_wire', 'b'.repeat(64), 'c'.repeat(64), 'd'.repeat(64), 'operation_quota_wire', '1', 'boot_quota_wire', expected.agentGeneration, expected.rootGeneration, 'client_quota_wire'];

type Proof = { context: { executingHostId: string; localIncidentId: string }; quotaDeclarationSchemaVersion: number; inventoryCounts: Record<string, unknown>; inventoryEntries: string[]; inventoryDigest: string; declarations: unknown[]; proofParts: string[]; perHostProofDigest: string };
type Artifact = { sources: Record<string, string>; nonempty: Proof; empty: Proof };

function assertGoProof(proof: Proof, prefix: readonly string[]) {
  // This independently checks Go's production helper format only. It is not
  // CP whole-proof authorization, which remains a caller prerequisite.
  expect(proof.proofParts).toEqual([...prefix, proof.inventoryDigest]);
  expect(proof.perHostProofDigest).toBe(createHash('sha256').update(proof.proofParts.join('\0')).digest('hex'));
  expect(proof.inventoryDigest).toMatch(/^[0-9a-f]{64}$/);
}

test.skipIf(!GO_WIRE_EMITTER_AVAILABLE)('actual Go quota declaration wire artifact matches independent CP capture expectations', () => {
  const wire = goWireArtifact<Artifact>({
    artifactEnv: 'PT_JUICEFS_QUOTA_DECLARATION_WIRE_ARTIFACT',
    goTest: '^TestJuiceFSQuotaDeclarationWireFixture$',
    dirEnv: 'PT_JUICEFS_QUOTA_DECLARATION_WIRE_DIR',
    file: 'go-quota-declaration-wire.json',
    hostAgent,
  });
  for (const file of sourceFiles) expect(wire.sources[file]).toBe(createHash('sha256').update(readFileSync(join(hostAgent, 'cmd', 'host-agent', file))).digest('hex'));
  expect(wire.nonempty.context).toEqual(trusted);
  assertGoProof(wire.nonempty, proofPrefix);
  expect(wire.empty.context).toEqual({ executingHostId: trusted.executingHostId, localIncidentId: 'incident_quota_empty_wire' });
  assertGoProof(wire.empty, [...proofPrefix.slice(0, 7), '0', '0', proofPrefix[9]]);
  expect(wire.nonempty.quotaDeclarationSchemaVersion).toBe(1);
  expect(wire.nonempty.inventoryCounts).toEqual({ quota_recovery: 1 });
  expect(wire.nonempty.declarations).toHaveLength(1);
  const declaration = wire.nonempty.declarations[0] as Record<string, unknown>;
  expect(declaration).toMatchObject({ ...expected, version: 1, state: 'required', quotaRepairLeaseId: '' });
  // Go's optional operation IDs use omitempty. A required declaration has no
  // repair or acknowledgement operation yet, so those fields are absent.
  expect(declaration.operationId).toBeUndefined();
  expect(declaration.ackOperationId).toBeUndefined();
  expect(declaration.sourceFingerprint).toMatch(/^[0-9a-f]{64}$/);
  expect(wire.nonempty.inventoryEntries).toEqual([`quota_recovery/${expected.volumeId}.json/${declaration.sourceFingerprint}`]);
  const obligation = {
    resourceKind: 'volume_quota', resourceId: expected.volumeId, organizationId: expected.organizationId,
    participantHostId: trusted.executingHostId, participantLocalIncidentId: trusted.localIncidentId,
    canonicalDeclaration: { volumeGeneration: expected.volumeGeneration, quotaBytes: expected.quotaBytes, inodeQuota: expected.inodeQuota, namespaceFingerprint: expected.namespaceFingerprint },
    localTuple: { incidentId: expected.incidentId, previousRootGeneration: expected.previousRootGeneration, rootGeneration: expected.rootGeneration, agentGeneration: expected.agentGeneration, reportedVolumeGeneration: expected.volumeGeneration, reportedQuotaBytes: expected.quotaBytes, reportedInodeQuota: expected.inodeQuota },
  };
  const context = { hostId: trusted.executingHostId, localIncidentId: trusted.localIncidentId, quotaDeclarationSchemaVersion: 1, inventoryCounts: wire.nonempty.inventoryCounts, inventoryEntries: wire.nonempty.inventoryEntries };
  expect(bindJuicefsQuotaDeclarations(context, wire.nonempty.declarations, [obligation]).quotaCovered).toEqual([`${trusted.executingHostId}\0${trusted.localIncidentId}\0${expected.organizationId}\0${expected.volumeId}`]);
  expect(bindJuicefsQuotaDeclarations(context, [{ ...declaration, quotaBytes: expected.quotaBytes + 1 }], [obligation]).quotaCovered).toEqual([]);
  expect(bindJuicefsQuotaDeclarations({ ...context, hostId: 'host_missing_wire' }, wire.nonempty.declarations, [obligation]).quotaCovered).toEqual([]);
  expect(wire.empty.inventoryCounts).toEqual({});
  expect(wire.empty.inventoryEntries).toEqual([]);
  expect(wire.empty.declarations).toEqual([]);
  expect(bindJuicefsQuotaDeclarations({ hostId: trusted.executingHostId, localIncidentId: 'incident_quota_empty_wire', quotaDeclarationSchemaVersion: 1, inventoryCounts: wire.empty.inventoryCounts, inventoryEntries: wire.empty.inventoryEntries }, wire.empty.declarations, []).quotaCovered).toEqual([]);
});
