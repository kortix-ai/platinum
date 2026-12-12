import { describe, expect, test } from 'bun:test';
import { createFsType, fsTypeOf, guestSharesFromCaps, isGuestLacksShare, parseFsType, sharedfsAttachPayload, sharedfsBootEntry, sharedfsSpecProblem } from './sharedfs';

describe('a guest that cannot mount shares', () => {
  test('known caps without vol1.nodefs say no; unknown caps do not', () => {
    expect(guestSharesFromCaps(['proc', 'vol1', 'vol1.sync'])).toBe(false);
    expect(guestSharesFromCaps(['vol1', 'vol1.nodefs'])).toBe(true);
    expect(guestSharesFromCaps(null)).toBeNull();
  });
  test('an agent that takes agent_upgrade shares once every host moves it onto its own', () => {
    const old = ['proc', 'upgrade', 'vol1', 'vol1.sync'];
    expect(guestSharesFromCaps(old)).toBe(false);
    expect(guestSharesFromCaps(old, true)).toBe(true);
    expect(guestSharesFromCaps(['proc', 'vol1'], true)).toBe(false);
    expect(guestSharesFromCaps(null, true)).toBeNull();
  });
  test('its failed attach reads the same from a host with the code and one without', () => {
    expect(isGuestLacksShare('template_lacks_shared_volume_support', null)).toBe(true);
    expect(isGuestLacksShare(undefined, 'guest vol_share_mount: unknown op: vol_share_mount ')).toBe(true);
    expect(isGuestLacksShare(undefined, 'guest vol_share_mount: mount_failed')).toBe(false);
  });
});

describe('shared volume type', () => {
  test('absent type: sharedfs, whatever the fleet serves', () => {
    expect(parseFsType({ name: 'a' })).toBe('sharedfs');
    expect(parseFsType({ name: 'a', temporary: true })).toBe('sharedfs');
    expect(parseFsType(null)).toBe('sharedfs');
  });
  test('sync_mode without a type is block; with sharedfs it is refused', () => {
    expect(parseFsType({ name: 'a', sync_mode: 'git' })).toBe('block');
    // A retention, like a sync_mode, asks for a block volume: a shared volume takes none.
    expect(parseFsType({ name: 'a', retention: { mode: 'never_expire' } })).toBe('block');
    expect(parseFsType({ name: 'a', retention: null })).toBe('sharedfs');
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

describe('createFsType: the type a POST makes on a fleet with or without shared volumes', () => {
  const on = async () => true;
  const off = async () => false;
  test('a create that names no type is sharedfs while a host serves it, block otherwise', async () => {
    expect(await createFsType({ name: 'a' }, on)).toBe('sharedfs');
    expect(await createFsType({ name: 'a' }, off)).toBe('block');
    expect(await createFsType({ name: 'a', type: null }, off)).toBe('block');
    expect(await createFsType({ name: 'a', type: '' }, off)).toBe('block');
    expect(await createFsType({ temporary: true }, off)).toBe('block');
  });
  test('an explicit sharedfs where no host serves it is refused, never made block', async () => {
    expect(await createFsType({ name: 'a', type: 'sharedfs' }, off)).toEqual({ unavailable: true });
    expect(await createFsType({ name: 'a', type: 'sharedfs' }, on)).toBe('sharedfs');
  });
  test('block and sync_mode creates never ask the fleet', async () => {
    let asked = 0;
    const count = async () => { asked++; return false; };
    expect(await createFsType({ name: 'a', type: 'block' }, count)).toBe('block');
    expect(await createFsType({ name: 'a', sync_mode: 'drive' }, count)).toBe('block');
    expect(asked).toBe(0);
  });
  test('a bad type is a 400 problem whatever the fleet', async () => {
    expect(await createFsType({ name: 'a', type: 'nfs' }, off)).toEqual({ problem: 'type must be "sharedfs" or "block"' });
  });
});
