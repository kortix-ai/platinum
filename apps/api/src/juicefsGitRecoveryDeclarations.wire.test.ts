import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { bindJuicefsGitQuotaDeclarations } from './juicefsGitRecoveryDeclarations';
import { GO_WIRE_EMITTER_AVAILABLE, goWireArtifact } from './test/goWireArtifact';

const hostRoot = process.env.PT_GIT_QUOTA_DECLARATION_HOST_ROOT ?? resolve(import.meta.dir, '../../..');
const hostAgent = join(hostRoot, 'hosts/host-agent');
const sourceFiles = ['juicefs_recovery_absence.go', 'juicefs_recovery_absence_git_quota_declaration.go'] as const;
const trusted = { executingHostId: 'host_git_quota_wire', localIncidentId: 'incident_git_quota_wire' };
const expected = { projectId: 'project_git_quota_wire', organizationId: 'org_git_quota_wire', namespaceFingerprint: 'a'.repeat(64), projectQuotaBytes: 2 * 1073741824, projectInodeQuota: 100, incidentId: trusted.localIncidentId, previousRootGeneration: '66', rootGeneration: '77', agentGeneration: '1234567890123456789' };
const proofPrefix = ['round_git_quota_wire', 'b'.repeat(64), 'c'.repeat(64), 'd'.repeat(64), 'operation_git_quota_wire', '1', 'boot_git_quota_wire', expected.agentGeneration, expected.rootGeneration, 'client_git_quota_wire'];

type Proof = { context: { executingHostId: string; localIncidentId: string }; gitQuotaDeclarationSchemaVersion: number; inventoryCounts: Record<string, unknown>; inventoryEntries: string[]; inventoryDigest: string; declarations: unknown[]; proofParts: string[]; perHostProofDigest: string };
type Artifact = { sources: Record<string, string>; nonempty: Proof; empty: Proof };

function assertGoProof(proof: Proof, prefix: readonly string[]) {
  expect(proof.proofParts).toEqual([...prefix, proof.inventoryDigest]);
  expect(proof.proofParts).toHaveLength(11);
  expect(proof.perHostProofDigest).toBe(createHash('sha256').update(proof.proofParts.join('\0')).digest('hex'));
  expect(proof.inventoryDigest).toMatch(/^[0-9a-f]{64}$/);
}

test.skipIf(!GO_WIRE_EMITTER_AVAILABLE)('actual Go Git quota artifact matches independent CP binder and proof expectations', () => {
  const wire = goWireArtifact<Artifact>({
    artifactEnv: 'PT_JUICEFS_GIT_QUOTA_DECLARATION_WIRE_ARTIFACT',
    goTest: '^TestJuiceFSGitQuotaDeclarationWireFixture$',
    dirEnv: 'PT_JUICEFS_GIT_QUOTA_DECLARATION_WIRE_DIR',
    file: 'go-git-quota-declaration-wire.json',
    hostAgent,
  });
  for (const file of sourceFiles) expect(wire.sources[file]).toBe(createHash('sha256').update(readFileSync(join(hostAgent, 'cmd', 'host-agent', file))).digest('hex'));
  expect(wire.nonempty.context).toEqual(trusted);
  assertGoProof(wire.nonempty, proofPrefix);
  expect(wire.empty.context).toEqual({ executingHostId: trusted.executingHostId, localIncidentId: 'incident_git_quota_empty_wire' });
  assertGoProof(wire.empty, [...proofPrefix.slice(0, 7), '0', '0', proofPrefix[9]]);
  expect(wire.nonempty.gitQuotaDeclarationSchemaVersion).toBe(1);
  expect(wire.nonempty.inventoryCounts).toEqual({ git_recovery: 1 });
  expect(wire.nonempty.declarations).toHaveLength(1);
  const declaration = wire.nonempty.declarations[0] as Record<string, unknown>;
  expect(declaration).toMatchObject({ version: 1, ...expected, quotaRepairLeaseId: '', state: 'required', logicalBytes: 0, logicalInodes: 0 });
  expect(declaration.operationId).toBeUndefined();
  expect(declaration.ackOperationId).toBeUndefined();
  expect(declaration.sourceFingerprint).toMatch(/^[0-9a-f]{64}$/);
  expect(wire.nonempty.inventoryEntries).toEqual([`git_recovery/${expected.projectId}.json/${declaration.sourceFingerprint}`]);

  const obligation = {
    resourceKind: 'git_project_quota', resourceId: expected.projectId, organizationId: expected.organizationId,
    participantHostId: trusted.executingHostId, participantLocalIncidentId: trusted.localIncidentId,
    canonicalDeclaration: { projectQuotaBytes: expected.projectQuotaBytes, projectInodeQuota: expected.projectInodeQuota, namespaceFingerprint: expected.namespaceFingerprint },
    localTuple: { incidentId: expected.incidentId, previousRootGeneration: expected.previousRootGeneration, rootGeneration: expected.rootGeneration, agentGeneration: expected.agentGeneration, projectId: expected.projectId, reportedProjectQuotaBytes: expected.projectQuotaBytes, reportedProjectInodeQuota: expected.projectInodeQuota, namespaceFingerprint: expected.namespaceFingerprint },
  };
  const context = { hostId: trusted.executingHostId, localIncidentId: trusted.localIncidentId, gitQuotaDeclarationSchemaVersion: 1, inventoryCounts: wire.nonempty.inventoryCounts, inventoryEntries: wire.nonempty.inventoryEntries };
  const claim = `git_project_quota\0${trusted.executingHostId}\0${trusted.localIncidentId}\0${expected.organizationId}\0${expected.projectId}`;
  expect(bindJuicefsGitQuotaDeclarations(context, wire.nonempty.declarations, [obligation]).gitCovered).toEqual([claim]);
  expect(bindJuicefsGitQuotaDeclarations(context, [{ ...declaration, projectQuotaBytes: expected.projectQuotaBytes + 1073741824 }], [obligation]).gitCovered).toEqual([]);
  expect(bindJuicefsGitQuotaDeclarations({ ...context, hostId: 'host_missing_wire' }, wire.nonempty.declarations, [obligation]).gitCovered).toEqual([]);

  expect(wire.empty.inventoryCounts).toEqual({});
  expect(wire.empty.inventoryEntries).toEqual([]);
  expect(wire.empty.declarations).toEqual([]);
  expect(bindJuicefsGitQuotaDeclarations({ hostId: trusted.executingHostId, localIncidentId: 'incident_git_quota_empty_wire', gitQuotaDeclarationSchemaVersion: 1, inventoryCounts: wire.empty.inventoryCounts, inventoryEntries: wire.empty.inventoryEntries }, wire.empty.declarations, []).gitCovered).toEqual([]);
});
