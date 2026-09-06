import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { bindJuicefsRootTransportDeclarations } from './juicefsRootTransportRecoveryDeclarations';

const suppliedArtifact = process.env.PT_JUICEFS_ROOT_TRANSPORT_DECLARATION_WIRE_ARTIFACT;
const artifactDirectory = process.env.PT_JUICEFS_ROOT_TRANSPORT_DECLARATION_WIRE_DIR;
const artifactPath = suppliedArtifact ? undefined : artifactDirectory ? join(artifactDirectory, 'go-root-transport-declaration-wire.json') : undefined;
const hostRoot = process.env.PT_ROOT_TRANSPORT_DECLARATION_HOST_ROOT ?? resolve(import.meta.dir, '../../..');

type Proof = {
  context: { executingHostId: string; localIncidentId: string };
  rootTransportDeclarationSchemaVersion: unknown;
  inventoryCounts: Record<string, unknown>;
  inventoryEntries: string[];
  inventoryDigest: string;
  declarations: unknown[];
  proofParts: string[];
  perHostProofDigest: string;
};
type Artifact = { sources: Record<string, string>; nonempty: Proof; empty: Proof };

const expectedSources = ['juicefs_recovery_absence.go', 'juicefs_recovery_absence_root_transport_declaration.go'];
const expectedHost = 'host_root_transport_wire';
const expectedIncident = 'incident_root_transport_wire';
const expected = {
  attachmentId: 'attachment_root_transport_wire', volumeId: 'volume_root_transport_wire',
  organizationId: 'org_root_transport_wire', namespaceFingerprint: 'a'.repeat(64),
  volumeGeneration: '2', incidentId: expectedIncident, agentGeneration: '1234567890123456789',
  previousRootGeneration: '66', rootGeneration: '77', attachEpoch: 4, state: 'transport_required',
};
const proofPrefix = [
  'round_root_transport_wire', 'b'.repeat(64), 'c'.repeat(64), 'd'.repeat(64),
  'operation_root_transport_wire', '1', 'boot_root_transport_wire', '1234567890123456789',
  '77', 'client_root_transport_wire',
];

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function inventoryDigest(entries: readonly string[]): string {
  return sha256([...entries].sort().join('\n'));
}

function proofDigest(parts: readonly string[]): string {
  return sha256(parts.join('\u0000'));
}

function assertSourceHashes(artifact: Artifact) {
  expect(Object.keys(artifact.sources).sort()).toEqual([...expectedSources].sort());
  for (const name of expectedSources) {
    const digest = sha256(readFileSync(join(hostRoot, 'hosts/host-agent/cmd/host-agent', name), 'utf8'));
    expect(artifact.sources[name]).toBe(digest);
  }
}

function assertProof(proof: Proof, prefix: readonly string[], expectedCount: number) {
  expect(proof.rootTransportDeclarationSchemaVersion).toBe(1);
  expect(proof.inventoryCounts).toEqual(expectedCount === 0 ? {} : { root_recovery: expectedCount });
  expect(proof.inventoryEntries).toHaveLength(expectedCount);
  expect(proof.inventoryDigest).toBe(inventoryDigest(proof.inventoryEntries));
  expect(proof.proofParts).toEqual([...prefix, proof.inventoryDigest]);
  expect(proof.proofParts).toHaveLength(11);
  expect(proof.perHostProofDigest).toBe(proofDigest(proof.proofParts));
}

function fixedObligation() {
  return {
    resourceKind: 'root_transport', resourceId: expected.attachmentId, organizationId: expected.organizationId,
    participantHostId: expectedHost, participantLocalIncidentId: expectedIncident,
    canonicalDeclaration: {
      volumeId: expected.volumeId, volumeGeneration: expected.volumeGeneration,
      namespaceFingerprint: expected.namespaceFingerprint, attachmentId: expected.attachmentId,
      attachmentHostId: expectedHost, mode: 'ro', attachEpoch: expected.attachEpoch,
    },
    localTuple: {
      incidentId: expectedIncident, previousRootGeneration: expected.previousRootGeneration,
      rootGeneration: expected.rootGeneration, agentGeneration: expected.agentGeneration,
      volumeId: expected.volumeId, reportedVolumeGeneration: expected.volumeGeneration,
      attachmentId: expected.attachmentId, attachEpoch: expected.attachEpoch,
    },
  };
}

function fixedContext(proof: Proof) {
  return {
    hostId: expectedHost, localIncidentId: expectedIncident,
    rootTransportDeclarationSchemaVersion: proof.rootTransportDeclarationSchemaVersion,
    inventoryCounts: proof.inventoryCounts, inventoryEntries: proof.inventoryEntries,
  };
}

test.skipIf(!suppliedArtifact && !artifactPath)('actual Go root-transport artifact binds through the independent CP projection', () => {
  const artifact = (suppliedArtifact
    ? JSON.parse(suppliedArtifact)
    : JSON.parse(readFileSync(artifactPath!, 'utf8'))) as Artifact;
  assertSourceHashes(artifact);

  expect(artifact.nonempty.context).toEqual({ executingHostId: expectedHost, localIncidentId: expectedIncident });
  assertProof(artifact.nonempty, proofPrefix, 1);
  expect(artifact.nonempty.inventoryEntries[0]).toMatch(new RegExp(`^root_recovery/${expected.attachmentId}\\.json/[0-9a-f]{64}$`));
  expect(artifact.nonempty.declarations).toHaveLength(1);
  const declaration = artifact.nonempty.declarations[0] as Record<string, unknown>;
  expect(Object.keys(declaration).sort()).toEqual([
    'agentGeneration', 'attachEpoch', 'attachmentId', 'incidentId', 'namespaceFingerprint',
    'organizationId', 'previousRootGeneration', 'rootGeneration', 'sourceFingerprint',
    'state', 'version', 'volumeGeneration', 'volumeId',
  ].sort());
  expect(declaration).toEqual({ version: 1, ...expected, sourceFingerprint: artifact.nonempty.inventoryEntries[0].split('/').at(-1) });
  expect(declaration.ackOperationId).toBeUndefined();
  expect(declaration.newAttachEpoch).toBeUndefined();

  const obligation = fixedObligation();
  const context = fixedContext(artifact.nonempty);
  const claim = `root_transport\u0000${expectedHost}\u0000${expectedIncident}\u0000${expected.organizationId}\u0000${expected.attachmentId}`;
  expect(bindJuicefsRootTransportDeclarations(context, artifact.nonempty.declarations, [obligation]).rootTransportCovered).toEqual([claim]);

  for (const changed of [
    { ...declaration, namespaceFingerprint: 'c'.repeat(64) },
    { ...declaration, attachmentId: 'attachment_other' },
    { ...declaration, volumeId: 'volume_other' },
    { ...declaration, attachEpoch: 5 },
  ]) expect(bindJuicefsRootTransportDeclarations(context, [changed], [obligation]).rootTransportCovered).toEqual([]);
  expect(bindJuicefsRootTransportDeclarations({ ...context, hostId: 'host_other' }, artifact.nonempty.declarations, [obligation]).rootTransportCovered).toEqual([]);
  expect(bindJuicefsRootTransportDeclarations({ ...context, localIncidentId: 'incident_other' }, artifact.nonempty.declarations, [obligation]).rootTransportCovered).toEqual([]);

  const emptyPrefix = [...proofPrefix.slice(0, 7), '0', '0', proofPrefix[9]];
  expect(artifact.empty.context).toEqual({ executingHostId: expectedHost, localIncidentId: 'incident_root_transport_empty_wire' });
  assertProof(artifact.empty, emptyPrefix, 0);
  expect(artifact.empty.inventoryCounts).toEqual({});
  expect(artifact.empty.inventoryEntries).toEqual([]);
  expect(artifact.empty.declarations).toEqual([]);
  expect(bindJuicefsRootTransportDeclarations({
    hostId: artifact.empty.context.executingHostId,
    localIncidentId: artifact.empty.context.localIncidentId,
    rootTransportDeclarationSchemaVersion: artifact.empty.rootTransportDeclarationSchemaVersion,
    inventoryCounts: artifact.empty.inventoryCounts,
    inventoryEntries: artifact.empty.inventoryEntries,
  }, artifact.empty.declarations, []).rootTransportCovered).toEqual([]);
});
