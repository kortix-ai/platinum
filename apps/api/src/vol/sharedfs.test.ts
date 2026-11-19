import { describe, expect, test } from 'bun:test';
import { fsTypeOf, parseFsType, sharedfsAttachPayload, sharedfsBootEntry, sharedfsSpecProblem } from './sharedfs';

describe('shared volume type', () => {
  test('absent type: sharedfs, whatever the fleet serves', () => {
    expect(parseFsType({ name: 'a' })).toBe('sharedfs');
    expect(parseFsType({ name: 'a', temporary: true })).toBe('sharedfs');
    expect(parseFsType(null)).toBe('sharedfs');
  });
  test('sync_mode without a type is block; with sharedfs it is refused', () => {
    expect(parseFsType({ name: 'a', sync_mode: 'git' })).toBe('block');
    expect(parseFsType({ name: 'a', type: 'sharedfs', sync_mode: 'git' })).toEqual({ problem: expect.any(String) });
  });
  test('explicit types', () => {
    expect(parseFsType({ type: 'block' })).toBe('block');
    expect(parseFsType({ type: 'block', sync_mode: 'drive' })).toBe('block');
    expect(parseFsType({ type: 'sharedfs' })).toBe('sharedfs');
    expect(parseFsType({ type: 'nfs' })).toEqual({ problem: 'type must be "sharedfs" or "block"' });
  });
  test('stored rows: anything but sharedfs reads as block', () => {
    expect(fsTypeOf({ fsType: 'sharedfs' })).toBe('sharedfs');
    expect(fsTypeOf({ fsType: 'block' })).toBe('block');
    expect(fsTypeOf({})).toBe('block');
    expect(fsTypeOf(null)).toBe('block');
  });
  test('mount specs a shared volume refuses', () => {
    expect(sharedfsSpecProblem({ mountPath: '/mnt/data' })).toBeNull();
    expect(sharedfsSpecProblem({ mountPath: '/mnt/data', share: 'node' })).toBeNull();
    expect(sharedfsSpecProblem({ mountPath: '/' })).not.toBeNull();
    expect(sharedfsSpecProblem({ mountPath: '/mnt/data', exclusive: true })).not.toBeNull();
    expect(sharedfsSpecProblem({ mountPath: '/mnt/data', ref: 'v1' })).not.toBeNull();
    expect(sharedfsSpecProblem({ mountPath: '/mnt/data', share: 'private' })).not.toBeNull();
  });
  test('boot entry and attach payload name the kind and no replica', () => {
    const row = { id: 'mnt_1', sandboxId: 'sbx_1', volumeId: 'vol_1', orgId: 'org_1', mountPath: '/mnt/data', subPath: '', readOnly: false, generation: 1, required: false };
    expect(sharedfsBootEntry(row)).toEqual({ share: 'node', kind: 'sharedfs', mountId: 'mnt_1', attachmentId: 'mnt_1', volumeId: 'vol_1', orgId: 'org_1', mountPath: '/mnt/data', subPath: '', readOnly: false, generation: 1, optional: true });
    const p = sharedfsAttachPayload(row);
    expect(p.kind).toBe('sharedfs');
    expect('replicaId' in p).toBe(false);
  });
});
