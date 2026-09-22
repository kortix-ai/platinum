import { expect, test } from 'bun:test';
import { bindJuicefsGitQuotaDeclarations } from './juicefsGitRecoveryDeclarations';

const ns = 'a'.repeat(64), source = 'b'.repeat(64);
const obligation = {
  resourceKind: 'git_project_quota', resourceId: 'project_1', organizationId: 'org_1', participantHostId: 'host_1', participantLocalIncidentId: 'incident_1',
  canonicalDeclaration: { projectQuotaBytes: 2 * 1073741824, projectInodeQuota: 100, namespaceFingerprint: ns },
  localTuple: { incidentId: 'incident_1', previousRootGeneration: '1000000000000000000', rootGeneration: '1000000000000000001', agentGeneration: '1234567890123456789', projectId: 'project_1', reportedProjectQuotaBytes: 2 * 1073741824, reportedProjectInodeQuota: 100, namespaceFingerprint: ns },
} as const;
const declaration = { version: 1, projectId: 'project_1', organizationId: 'org_1', namespaceFingerprint: ns, projectQuotaBytes: 2 * 1073741824, projectInodeQuota: 100, incidentId: 'incident_1', quotaRepairLeaseId: '', previousRootGeneration: '1000000000000000000', rootGeneration: '1000000000000000001', agentGeneration: '1234567890123456789', operationId: '', ackOperationId: '', state: 'required', logicalBytes: 0, logicalInodes: 0, sourceFingerprint: source } as const;
const context = { hostId: 'host_1', localIncidentId: 'incident_1', recoveryLeaseId: 'global', gitQuotaDeclarationSchemaVersion: 1, inventoryCounts: { git_recovery: 1 }, inventoryEntries: [`git_recovery/project_1.json/${source}`] } as const;
const claim = 'git_project_quota\u0000host_1\u0000incident_1\u0000org_1\u0000project_1';

test('binds exact project declaration and never completes filesystem recovery', () => {
  expect(bindJuicefsGitQuotaDeclarations(context, [declaration], [obligation])).toEqual({ gitCovered: [claim], missing: [], unsupported: [], conflicts: [], completeRecoveryCoverage: false });
  expect(bindJuicefsGitQuotaDeclarations({ ...context, hostId: 'other' }, [declaration], [obligation]).missing).toEqual([claim]);
});

test('supports required, repairing, ready and acknowledged; manual is not coverage', () => {
  const phases = [
    declaration,
    { ...declaration, state: 'repairing', quotaRepairLeaseId: 'child', operationId: 'repair' },
    { ...declaration, state: 'ready', quotaRepairLeaseId: 'child', operationId: 'repair', logicalBytes: 1, logicalInodes: 1 },
    { ...declaration, state: 'acknowledged', quotaRepairLeaseId: 'child', operationId: 'repair', ackOperationId: 'ack', logicalBytes: 1, logicalInodes: 1 },
  ];
  for (const value of phases) expect(bindJuicefsGitQuotaDeclarations(context, [value], [obligation]).gitCovered).toEqual([claim]);
  for (const value of [
    { ...declaration, state: 'manual_required' },
    { ...declaration, state: 'repairing', quotaRepairLeaseId: 'child', operationId: '' },
    { ...declaration, state: 'ready', quotaRepairLeaseId: 'child', operationId: 'repair', logicalBytes: 2 * 1073741824 + 1 },
    { ...declaration, state: 'acknowledged', quotaRepairLeaseId: 'child', operationId: 'repair', ackOperationId: 'repair' },
  ]) expect(bindJuicefsGitQuotaDeclarations(context, [value], [obligation]).gitCovered).toEqual([]);
});

test('pre-indexes duplicate full resource-kind keys before tuple matching', () => {
  const duplicate = bindJuicefsGitQuotaDeclarations(context, [declaration], [obligation, obligation]);
  expect(duplicate.gitCovered).toEqual([]); expect(duplicate.conflicts).toEqual([claim]); expect(duplicate.missing).toEqual([claim]);
  const other = { ...obligation, resourceKind: 'volume_quota' };
  expect(bindJuicefsGitQuotaDeclarations(context, [declaration], [obligation, other]).conflicts).toEqual([]);
});

test('requires exact inventory bijection, preserves root privacy, and fails closed on malformed values', () => {
  expect(bindJuicefsGitQuotaDeclarations({ ...context, inventoryCounts: {} }, [], []).gitCovered).toEqual([]);
  for (const bad of [
    { ...context, inventoryEntries: [] },
    { ...context, inventoryEntries: [`git_recovery/project_1.json/${'c'.repeat(64)}`] },
    { ...context, inventoryEntries: [`git_recovery/project_1.json/${source}`, `git_recovery/project_1.json/${source}`] },
  ]) expect(bindJuicefsGitQuotaDeclarations(bad, [declaration], [obligation]).gitCovered).toEqual([]);
  for (const value of [null, { ...declaration, previousRootGeneration: '1\u0000secret' }, { ...declaration, projectQuotaBytes: 1 }, { ...declaration, projectInodeQuota: 100000001 }, { ...declaration, agentGeneration: 9007199254740992 }]) {
    expect(() => bindJuicefsGitQuotaDeclarations(context, [value], [obligation])).not.toThrow();
    expect(bindJuicefsGitQuotaDeclarations(context, [value], [obligation]).gitCovered).toEqual([]);
  }
});

test('empty inventory omits count and invalid obligations are unsupported', () => {
  const empty = { hostId: 'host_1', localIncidentId: 'incident_1', gitQuotaDeclarationSchemaVersion: 1, inventoryCounts: {}, inventoryEntries: [] };
  expect(bindJuicefsGitQuotaDeclarations(empty, [], []).gitCovered).toEqual([]);
  expect(bindJuicefsGitQuotaDeclarations(empty, [declaration], []).unsupported).toEqual(['invalid-inventory']);
  expect(bindJuicefsGitQuotaDeclarations(context, [declaration], [null, obligation]).gitCovered).toEqual([claim]);
});

test('all Git phases reject malformed logical accounting and normal matching reports bad obligations', () => {
  for (const state of ['required', 'repairing', 'ready', 'acknowledged'] as const) {
    const phase = state === 'required' ? {} : { quotaRepairLeaseId: 'child', operationId: 'repair', ...(state === 'acknowledged' ? { ackOperationId: 'ack' } : {}) };
    for (const field of ['logicalBytes', 'logicalInodes'] as const) for (const value of [-1, 1.5, '1', null, undefined]) {
      expect(bindJuicefsGitQuotaDeclarations(context, [{ ...declaration, ...phase, state, [field]: value }], [obligation]).gitCovered).toEqual([]);
    }
  }
  expect(bindJuicefsGitQuotaDeclarations(context, [declaration], [null, obligation]).unsupported).toEqual(['invalid-obligation']);
});
