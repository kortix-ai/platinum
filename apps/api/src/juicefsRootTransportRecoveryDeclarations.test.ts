import { expect, test } from 'bun:test';
import { bindJuicefsRootTransportDeclarations } from './juicefsRootTransportRecoveryDeclarations';

const namespace = 'a'.repeat(64);
const source = 'b'.repeat(64);
const obligation = {
  resourceKind: 'root_transport', resourceId: 'attachment_1', organizationId: 'org_1',
  participantHostId: 'host_1', participantLocalIncidentId: 'incident_1',
  canonicalDeclaration: {
    volumeId: 'volume_1', volumeGeneration: '7', namespaceFingerprint: namespace,
    attachmentId: 'attachment_1', attachmentHostId: 'host_1', mode: 'ro', attachEpoch: 12,
  },
  localTuple: {
    incidentId: 'incident_1', previousRootGeneration: '100', rootGeneration: '101',
    agentGeneration: '1234567890123456789', volumeId: 'volume_1', reportedVolumeGeneration: '7',
    attachmentId: 'attachment_1', attachEpoch: 12,
  },
} as const;
const declaration = {
  version: 1, attachmentId: 'attachment_1', volumeId: 'volume_1', organizationId: 'org_1',
  namespaceFingerprint: namespace, volumeGeneration: '7', incidentId: 'incident_1',
  agentGeneration: '1234567890123456789', previousRootGeneration: '100', rootGeneration: '101',
  attachEpoch: 12, state: 'transport_required', sourceFingerprint: source,
} as const;
const context = {
  hostId: 'host_1', localIncidentId: 'incident_1', recoveryLeaseId: 'global_lease',
  rootTransportDeclarationSchemaVersion: 1, inventoryCounts: { root_recovery: 1 },
  inventoryEntries: [`root_recovery/attachment_1.json/${source}`],
} as const;
const claim = 'root_transport\u0000host_1\u0000incident_1\u0000org_1\u0000attachment_1';

test('binds the exact RO transport tuple and never completes filesystem recovery', () => {
  expect(bindJuicefsRootTransportDeclarations(context, [declaration], [obligation])).toEqual({
    rootTransportCovered: [claim], missing: [], unsupported: [], conflicts: [], completeRecoveryCoverage: false,
  });
  expect(bindJuicefsRootTransportDeclarations({ ...context, hostId: 'host_2' }, [declaration], [obligation]).missing).toEqual([claim]);
});

test('accepts the retained acknowledged tombstone only with a distinct safe next epoch', () => {
  const acknowledged = { ...declaration, state: 'acknowledged', ackOperationId: 'ack_1', newAttachEpoch: 13 };
  expect(bindJuicefsRootTransportDeclarations(context, [acknowledged], [obligation]).rootTransportCovered).toEqual([claim]);
  expect(bindJuicefsRootTransportDeclarations(context, [{ ...acknowledged, newAttachEpoch: 14 }], [obligation]).rootTransportCovered).toEqual([claim]);
  for (const bad of [
    { ...acknowledged, ackOperationId: '' },
    { ...acknowledged, newAttachEpoch: 12 },
    { ...acknowledged, newAttachEpoch: 9007199254740992 },
    { ...declaration, state: 'acknowledged' },
    { ...declaration, ackOperationId: 'ack_1' },
    { ...declaration, newAttachEpoch: 13 },
  ]) expect(bindJuicefsRootTransportDeclarations(context, [bad], [obligation]).rootTransportCovered).toEqual([]);
});

test('pre-indexes duplicate and conflicting obligation tuples before matching', () => {
  const duplicate = bindJuicefsRootTransportDeclarations(context, [declaration], [obligation, obligation]);
  expect(duplicate.rootTransportCovered).toEqual([]);
  expect(duplicate.conflicts).toEqual([claim]);
  expect(duplicate.missing).toEqual([claim]);

  const conflicting = { ...obligation, localTuple: { ...obligation.localTuple, rootGeneration: '102' } };
  const result = bindJuicefsRootTransportDeclarations(context, [declaration], [obligation, conflicting]);
  expect(result.rootTransportCovered).toEqual([]);
  expect(result.conflicts).toEqual([claim]);
  expect(result.missing).toEqual([claim]);
});

test('inventory is an exact root-recovery bijection and an empty old inventory stays empty', () => {
  const empty = {
    hostId: 'host_1', localIncidentId: 'incident_1', rootTransportDeclarationSchemaVersion: 1,
    inventoryCounts: {}, inventoryEntries: [],
  };
  expect(bindJuicefsRootTransportDeclarations(empty, [], []).rootTransportCovered).toEqual([]);
  expect(bindJuicefsRootTransportDeclarations(empty, [declaration], []).unsupported).toEqual(['invalid-inventory']);

  for (const bad of [
    { ...context, inventoryEntries: [] },
    { ...context, inventoryCounts: { root_recovery: 0 } },
    { ...context, inventoryEntries: [`root_recovery/attachment_1.json/${'c'.repeat(64)}`] },
    { ...context, inventoryEntries: [...context.inventoryEntries, context.inventoryEntries[0]] },
    { ...context, inventoryEntries: [`root_recovery/other.json/${source}`] },
  ]) expect(bindJuicefsRootTransportDeclarations(bad, [declaration], [obligation]).rootTransportCovered).toEqual([]);
});

test('rejects missing or private roots, unknown states, bad host/mode, and malformed epochs', () => {
  for (const value of [
    { ...declaration, previousRootGeneration: '0' },
    { ...declaration, rootGeneration: '' },
    { ...declaration, rootGeneration: '101\u0000private' },
    { ...declaration, state: 'required' },
    { ...declaration, attachEpoch: 0 },
    { ...declaration, attachEpoch: 1.5 },
    { ...declaration, agentGeneration: 9007199254740992 },
  ]) {
    expect(() => bindJuicefsRootTransportDeclarations(context, [value], [obligation])).not.toThrow();
    expect(bindJuicefsRootTransportDeclarations(context, [value], [obligation]).rootTransportCovered).toEqual([]);
  }
  expect(bindJuicefsRootTransportDeclarations(context, [declaration], [{ ...obligation, canonicalDeclaration: { ...obligation.canonicalDeclaration, mode: 'rw' } }]).unsupported).toEqual(['attachment_1', 'invalid-obligation']);
  expect(bindJuicefsRootTransportDeclarations(context, [declaration], [{ ...obligation, canonicalDeclaration: { ...obligation.canonicalDeclaration, attachmentHostId: 'host_2' } }]).unsupported).toEqual(['attachment_1', 'invalid-obligation']);
  expect(bindJuicefsRootTransportDeclarations(context, [declaration], [null, obligation]).rootTransportCovered).toEqual([claim]);
});

test('requires exact canonical and local identities, including namespace and old epoch', () => {
  for (const changed of [
    { ...declaration, namespaceFingerprint: 'c'.repeat(64) },
    { ...declaration, volumeGeneration: '8' },
    { ...declaration, attachmentId: 'attachment_2' },
    { ...declaration, volumeId: 'volume_2' },
    { ...declaration, incidentId: 'incident_2' },
    { ...declaration, attachEpoch: 13 },
  ]) expect(bindJuicefsRootTransportDeclarations(context, [changed], [obligation]).rootTransportCovered).toEqual([]);
});

test('invalid contexts and malformed obligations fail closed with fresh results', () => {
  expect(bindJuicefsRootTransportDeclarations(null, [], null)).toEqual({
    rootTransportCovered: [], missing: [], unsupported: ['invalid-context', 'invalid-obligation'], conflicts: [], completeRecoveryCoverage: false,
  });
  const first = bindJuicefsRootTransportDeclarations(null, [], [obligation]);
  first.rootTransportCovered.push('poison');
  expect(bindJuicefsRootTransportDeclarations(null, [], [obligation])).toEqual({
    rootTransportCovered: [], missing: [claim], unsupported: ['invalid-context'], conflicts: [], completeRecoveryCoverage: false,
  });
  expect(bindJuicefsRootTransportDeclarations(context, [declaration], [null, obligation]).unsupported).toEqual(['invalid-obligation']);
  expect(bindJuicefsRootTransportDeclarations(context, [declaration], null).unsupported).toEqual(['attachment_1', 'invalid-obligation']);
  expect(bindJuicefsRootTransportDeclarations(context, [declaration], {}).unsupported).toEqual(['attachment_1', 'invalid-obligation']);
});
