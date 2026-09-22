import { expect, test } from 'bun:test';
import { bindJuicefsQuotaDeclarations } from './juicefsRecoveryDeclarations';

const hash = 'a'.repeat(64), source = 'b'.repeat(64);
const obligation = {
  resourceKind: 'volume_quota', resourceId: 'vol_1', organizationId: 'org_1', participantHostId: 'host_1', participantLocalIncidentId: 'incident_1',
  canonicalDeclaration: { volumeGeneration: '1', quotaBytes: 1073741824, inodeQuota: 1, namespaceFingerprint: hash },
  localTuple: { incidentId: 'incident_1', previousRootGeneration: '1', rootGeneration: '2', agentGeneration: '1234567890123456789', reportedVolumeGeneration: '1', reportedQuotaBytes: 1073741824, reportedInodeQuota: 1 },
} as const;
// Exact public wire shape emitted by the Go fixture: 19-digit agent generation
// and roots stripped of their private NUL-delimited mountinfo suffixes.
const declaration = { version: 1, volumeId: 'vol_1', organizationId: 'org_1', namespaceFingerprint: hash, volumeGeneration: '1', quotaBytes: 1073741824, inodeQuota: 1, incidentId: 'incident_1', quotaRepairLeaseId: 'lease_1', previousRootGeneration: '1', rootGeneration: '2', agentGeneration: '1234567890123456789', operationId: '', ackOperationId: '', state: 'required', logicalBytes: 0, logicalInodes: 0, sourceFingerprint: source } as const;
const context = { hostId: 'host_1', localIncidentId: 'incident_1', recoveryLeaseId: 'global_lease_which_is_not_the_child_lease', quotaDeclarationSchemaVersion: 1, inventoryCounts: { quota_recovery: 1 }, inventoryEntries: [`quota_recovery/vol_1.json/${source}`] } as const;
const claim = 'host_1\u0000incident_1\u0000org_1\u0000vol_1';

test('producer-shaped required declaration binds only exact participant and never completes recovery', () => {
  const result = bindJuicefsQuotaDeclarations(context, [declaration], [obligation]);
  expect(result.quotaCovered).toEqual([claim]);
  expect(result.completeRecoveryCoverage).toBe(false);
  expect(bindJuicefsQuotaDeclarations({ ...context, hostId: 'host_2' }, [declaration], [obligation]).missing).toEqual([claim]);
});

test('one trusted host cannot cover another host and duplicate exact obligation conflicts only that key', () => {
  const second = { ...obligation, participantHostId: 'host_2', participantLocalIncidentId: 'incident_2' };
  expect(bindJuicefsQuotaDeclarations(context, [declaration], [obligation, second]).missing).toEqual(['host_2\u0000incident_2\u0000org_1\u0000vol_1']);
  const duplicate = bindJuicefsQuotaDeclarations(context, [declaration], [obligation, obligation, second]);
  expect(duplicate.quotaCovered).toEqual([]);
  expect(duplicate.conflicts).toEqual([claim]);
  expect(duplicate.missing).toEqual([claim, 'host_2\u0000incident_2\u0000org_1\u0000vol_1']);
});

test('different valid obligations sharing one participant resource key conflict before declaration matching', () => {
  const other = { ...obligation, participantHostId: 'host_2', participantLocalIncidentId: 'incident_2' };
  const different = {
    ...obligation,
    canonicalDeclaration: { ...obligation.canonicalDeclaration, inodeQuota: 2 },
    localTuple: { ...obligation.localTuple, reportedInodeQuota: 2 },
  };
  const result = bindJuicefsQuotaDeclarations(context, [declaration], [obligation, different, other]);
  expect(result.quotaCovered).toEqual([]);
  expect(result.conflicts).toEqual([claim]);
  expect(result.missing).toEqual([claim, 'host_2\u0000incident_2\u0000org_1\u0000vol_1']);
  expect(result.unsupported).toEqual([]);
});

test('all five producer phases preserve identity without claiming global operation binding', () => {
  const valid = [
    { ...declaration, quotaRepairLeaseId: '' }, // producer's pre-CP required fence
    { ...declaration, state: 'repairing', operationId: 'repair_1' },
    { ...declaration, state: 'ready', operationId: 'repair_1', logicalBytes: 1073741824, logicalInodes: 1 },
    { ...declaration, state: 'acknowledged', operationId: 'repair_1', ackOperationId: 'ack_1', logicalBytes: 1073741824, logicalInodes: 1 },
  ];
  for (const value of valid) expect(bindJuicefsQuotaDeclarations(context, [value], [obligation]).quotaCovered).toEqual([claim]);
  for (const value of [
    { ...declaration, quotaRepairLeaseId: 'bad lease' },
    { ...declaration, state: 'repairing', operationId: '' },
    { ...declaration, state: 'ready', operationId: 'repair_1', logicalBytes: 1073741825, logicalInodes: 1 },
    { ...declaration, state: 'acknowledged', operationId: 'repair_1', ackOperationId: 'repair_1', logicalBytes: 0, logicalInodes: 0 },
    { ...declaration, state: 'manual_required' },
  ]) expect(bindJuicefsQuotaDeclarations(context, [value], [obligation]).quotaCovered).toEqual([]);
});

test('an omitted zero quota count is the actual Go empty inventory shape', () => {
  const emptyContext = { hostId: 'host_1', localIncidentId: 'incident_1', quotaDeclarationSchemaVersion: 1, inventoryCounts: {}, inventoryEntries: [] };
  expect(bindJuicefsQuotaDeclarations(emptyContext, [], []).quotaCovered).toEqual([]);
  expect(bindJuicefsQuotaDeclarations(emptyContext, [declaration], []).unsupported).toEqual(['invalid-inventory']);
  expect(bindJuicefsQuotaDeclarations({ ...emptyContext, inventoryCounts: { quota_recovery: '0' } }, [], []).unsupported).toEqual(['invalid-context']);
});

test('inventory gate rejects every malformed declaration-to-file proof case', () => {
  const cases = [
    { ...context, inventoryCounts: { quota_recovery: 0 } },
    { ...context, inventoryEntries: [] },
    { ...context, inventoryEntries: [...context.inventoryEntries, context.inventoryEntries[0]] },
    { ...context, inventoryEntries: [`quota_recovery/other.json/${source}`] },
    { ...context, inventoryEntries: [`quota_recovery/vol_1.json/${'c'.repeat(64)}`] },
  ];
  for (const malformed of cases) {
    const result = bindJuicefsQuotaDeclarations(malformed, [declaration], [obligation]);
    expect(result.quotaCovered).toEqual([]);
    expect(result.missing).toEqual([claim]);
  }
  expect(bindJuicefsQuotaDeclarations(context, [{ ...declaration, sourceFingerprint: 'c'.repeat(64) }], [obligation]).quotaCovered).toEqual([]);
  expect(bindJuicefsQuotaDeclarations(context, [declaration, declaration], [obligation]).quotaCovered).toEqual([]);
});

test('conflicting incidents, raw roots, bad numeric identity, and malformed values fail closed without throwing', () => {
  for (const value of [
    { ...declaration, incidentId: 'incident_old' },
    { ...declaration, previousRootGeneration: '1\u0000private' },
    { ...declaration, rootGeneration: '0' },
    { ...declaration, volumeGeneration: '01' },
    { ...declaration, quotaBytes: 1 },
    { ...declaration, inodeQuota: 0 },
    null, [], { version: 1, volumeId: 'vol_1', sourceFingerprint: source },
  ]) expect(() => expect(bindJuicefsQuotaDeclarations(context, [value], [obligation]).quotaCovered).toEqual([])).not.toThrow();
  expect(bindJuicefsQuotaDeclarations(null, [], null)).toEqual({ quotaCovered: [], missing: [], unsupported: ['invalid-context'], conflicts: [], completeRecoveryCoverage: false });
  expect(bindJuicefsQuotaDeclarations(context, [declaration], [null, obligation]).quotaCovered).toEqual([claim]);
});

test('failed results are fresh and Go shared-ID bounds reject NUL and oversized identifiers', () => {
  const first = bindJuicefsQuotaDeclarations(null, [], [obligation]);
  first.quotaCovered.push('poison'); first.unsupported.push('poison');
  expect(bindJuicefsQuotaDeclarations(null, [], [obligation])).toEqual({ quotaCovered: [], missing: [claim], unsupported: ['invalid-context'], conflicts: [], completeRecoveryCoverage: false });
  for (const value of [
    { ...declaration, volumeId: `vol\0bad` },
    { ...declaration, volumeId: `v${'x'.repeat(128)}` },
    { ...declaration, organizationId: '-org' },
  ]) expect(bindJuicefsQuotaDeclarations(context, [value], [obligation]).quotaCovered).toEqual([]);
});

test('all volume phases reject malformed logical accounting before phase-specific checks', () => {
  for (const state of ['required', 'repairing', 'ready', 'acknowledged'] as const) {
    const phase = state === 'required' ? {} : { quotaRepairLeaseId: 'lease_1', operationId: 'repair_1', ...(state === 'acknowledged' ? { ackOperationId: 'ack_1' } : {}) };
    for (const field of ['logicalBytes', 'logicalInodes'] as const) {
      for (const value of [-1, 1.5, '1', null, undefined]) {
        const candidate = { ...declaration, ...phase, state, [field]: value };
        expect(bindJuicefsQuotaDeclarations(context, [candidate], [obligation]).quotaCovered).toEqual([]);
      }
    }
  }
  expect(bindJuicefsQuotaDeclarations(context, [{ ...declaration, logicalBytes: 'bad' }], [obligation]).unsupported).toEqual(['vol_1']);
  expect(bindJuicefsQuotaDeclarations(context, [declaration], [null, obligation]).unsupported).toEqual(['invalid-obligation']);
});
