// Node share: the `share` attach option and the effective-mode rule
// (docs/internal/volume-node-share-plan.md, P1c). Pure: no database.
import { describe, expect, test } from 'bun:test';
import { decideShare, defaultShareFallback, nodefsFromCaps, parseShare, parseShareFallback, requestedShare, shareRule, shareUnavailable, NODE_SHARE_RUNTIME, type ShareInputs } from './nodeShare';
import { parseSandboxVolumes, GUEST_NODEFS_CAP, GUEST_VOL_CAP } from './mounts';
import { VOL_V_NODE_REPLICA } from './meta';
import { sameMountSpec } from '../api/volumes';

describe('parseShare', () => {
  test('absent is undefined, the two modes pass, anything else is refused', () => {
    expect(parseShare(undefined)).toBeUndefined();
    expect(parseShare(null)).toBeUndefined();
    expect(parseShare('node')).toBe('node');
    expect(parseShare('private')).toBe('private');
    for (const bad of ['', 'NODE', 'shared', 'cluster', 1, true, {}, []]) {
      expect(() => parseShare(bad, 'share')).toThrow(/share must be "node" or "private"/);
    }
  });
  test('an absent request reads as private', () => {
    expect(requestedShare(null)).toBe('private');
    expect(requestedShare(undefined)).toBe('private');
    expect(requestedShare('private')).toBe('private');
    expect(requestedShare('node')).toBe('node');
  });
});

describe('share_fallback', () => {
  test('absent is undefined, the two policies pass, anything else is refused', () => {
    expect(parseShareFallback(undefined)).toBeUndefined();
    expect(parseShareFallback(null)).toBeUndefined();
    expect(parseShareFallback('refuse')).toBe('refuse');
    expect(parseShareFallback('private')).toBe('private');
    for (const bad of ['', 'node', 'REFUSE', 'fail', 1, true, {}, []]) {
      expect(() => parseShareFallback(bad)).toThrow(/share_fallback must be "refuse" or "private"/);
    }
  });
  test('the default refuses on a volume node-shared now, else falls back private', () => {
    expect(defaultShareFallback({ nodeShared: true })).toBe('refuse');
    expect(defaultShareFallback({ nodeShared: false })).toBe('private');
    expect(defaultShareFallback({ nodeShared: true }, 'replica_elsewhere')).toBe('refuse');
  });
  test('node share switched off platform-wide never refuses by default, even on a node-shared volume', () => {
    for (const r of ['flag_off', 'draining', 'not_implemented'] as const) expect(defaultShareFallback({ nodeShared: true }, r)).toBe('private');
  });
  test('the refusal is a 409 share_unavailable that names the reason and the policy', () => {
    const e = shareUnavailable('replica_elsewhere', { id: 'vol_1', name: 'work' }, true);
    expect([e.status, e.code, e.extra.reason, e.extra.share_fallback, e.extra.volume_id]).toEqual([409, 'share_unavailable', 'replica_elsewhere', 'refuse', 'vol_1']);
    expect(e.message).toContain('replica_elsewhere');
    expect(e.message).toContain('share_fallback is "refuse"');
    expect(shareUnavailable('flag_off', { id: 'vol_1', name: 'work' }, false).message).toContain('volume work is node-shared elsewhere');
  });
  test('parseSandboxVolumes carries it in both forms, and a bad one names its field', () => {
    const specs = parseSandboxVolumes({ '/a': { volume: 'v', share: 'node', share_fallback: 'refuse' }, '/b': { volume: 'v', share: 'node' } });
    expect(specs.map((s) => s.shareFallback)).toEqual(['refuse', undefined]);
    expect('shareFallback' in specs[1]!).toBe(false);
    expect(parseSandboxVolumes([{ volume_id: 'v', mount_path: '/a', share: 'node', share_fallback: 'private' }])[0]!.shareFallback).toBe('private');
    expect(() => parseSandboxVolumes({ '/a': { volume: 'v', share: 'node', share_fallback: 'x' } })).toThrow(/volumes\["\/a"\]\.share_fallback/);
    expect(() => parseSandboxVolumes([{ volume_id: 'v', mount_path: '/a', share_fallback: 3 }])).toThrow(/volumes\[\]\.share_fallback/);
  });
});

describe('parseSandboxVolumes carries share', () => {
  test('map form', () => {
    const specs = parseSandboxVolumes({ '/a': { volume: 'v', share: 'node' }, '/b': { volume: 'v', share: 'private' }, '/c': { volume: 'v' }, '/d': 'v' });
    expect(specs.map((s) => s.share)).toEqual(['node', 'private', undefined, undefined]);
    // A spec without share is the spec it always was: no key at all.
    expect('share' in specs[2]!).toBe(false);
  });
  test('legacy array form', () => {
    const specs = parseSandboxVolumes([{ volume_id: 'v', mount_path: '/a', share: 'node' }, { volume_id: 'v', mount_path: '/b' }]);
    expect(specs.map((s) => s.share)).toEqual(['node', undefined]);
  });
  test('a bad share names its field', () => {
    expect(() => parseSandboxVolumes({ '/a': { volume: 'v', share: 'shared' } })).toThrow(/volumes\["\/a"\]\.share/);
    expect(() => parseSandboxVolumes([{ volume_id: 'v', mount_path: '/a', share: 3 }])).toThrow(/volumes\[\]\.share/);
  });
});

const ok: Omit<ShareInputs, 'requested'> = {
  enabled: true, draining: false, hostVolV: VOL_V_NODE_REPLICA, guestNodefs: true, syncMode: 'drive', mountPath: '/data',
};

describe('the effective-mode rule', () => {
  const table: Array<[string, Partial<ShareInputs>, string | null]> = [
    ['everything allows it', {}, null],
    ['flag off', { enabled: false }, 'flag_off'],
    ['draining', { draining: true }, 'draining'],
    ['the root disk', { mountPath: '/' }, 'root'],
    ['a git volume', { syncMode: 'git' }, 'not_drive'],
    ['an unknown sync mode', { syncMode: null }, 'not_drive'],
    ['a host one version short', { hostVolV: VOL_V_NODE_REPLICA - 1 }, 'host_too_old'],
    ['a host with no vol_v', { hostVolV: 0 }, 'host_too_old'],
    ['a newer host', { hostVolV: VOL_V_NODE_REPLICA + 3 }, null],
    ['a guest without nodefs', { guestNodefs: false }, 'guest_lacks_nodefs'],
    ['a guest whose caps are unknown', { guestNodefs: null }, 'guest_lacks_nodefs'],
    // The first failing condition names the reason.
    ['flag off beats everything', { enabled: false, draining: true, mountPath: '/', syncMode: 'git', hostVolV: 0, guestNodefs: null }, 'flag_off'],
    ['draining beats the mount', { draining: true, mountPath: '/', hostVolV: 0 }, 'draining'],
    ['a git volume on an old host', { syncMode: 'git', hostVolV: 1 }, 'not_drive'],
  ];
  for (const [name, over, reason] of table) {
    test(name, () => {
      const d = shareRule({ ...ok, ...over });
      expect(d).toEqual(reason ? { effective: 'private', reason: reason as any } : { effective: 'node', reason: null });
    });
  }

  test('a private or absent request is never a fallback, whatever the inputs', () => {
    for (const requested of ['private', undefined] as const) {
      expect(decideShare({ ...ok, requested }, true)).toEqual({ effective: 'private', reason: null });
      expect(decideShare({ ...ok, enabled: false, requested }, true)).toEqual({ effective: 'private', reason: null });
    }
  });

  test('the runtime has shipped: a node request that is allowed runs node; with the gate shut it is not_implemented', () => {
    expect(NODE_SHARE_RUNTIME).toBe(true);
    expect(decideShare({ ...ok, requested: 'node' })).toEqual({ effective: 'node', reason: null });
    expect(decideShare({ ...ok, requested: 'node' }, false)).toEqual({ effective: 'private', reason: 'not_implemented' });
    // A real fallback keeps its own reason either way.
    expect(decideShare({ ...ok, enabled: false, requested: 'node' })).toEqual({ effective: 'private', reason: 'flag_off' });
  });
});

describe('guest caps', () => {
  test('nodefs is its own cap next to vol1', () => {
    expect(GUEST_NODEFS_CAP).toBe('vol1.nodefs');
    expect(nodefsFromCaps([GUEST_VOL_CAP, GUEST_NODEFS_CAP])).toBe(true);
    expect(nodefsFromCaps([GUEST_VOL_CAP])).toBe(false);
    expect(nodefsFromCaps(null)).toBeNull();
    expect(nodefsFromCaps(undefined)).toBeNull();
  });
});

describe('attach replay compares the requested share', () => {
  const row = { volumeId: 'vol_1', mountPath: '/d', subPath: '', readOnly: false, pinnedCommitId: null, state: 'mounted' };
  const want = { volumeId: 'vol_1', mountPath: '/d', subPath: '', readOnly: false, pinnedCommitId: null };
  test('absent and private are the same request', () => {
    expect(sameMountSpec({ ...row, shareRequested: null }, want)).toBe(true);
    expect(sameMountSpec({ ...row, shareRequested: null }, { ...want, share: 'private' })).toBe(true);
    expect(sameMountSpec({ ...row, shareRequested: 'private' }, want)).toBe(true);
    expect(sameMountSpec(row, want)).toBe(true);
  });
  test('node against private is a different attach', () => {
    expect(sameMountSpec({ ...row, shareRequested: 'node' }, want)).toBe(false);
    expect(sameMountSpec({ ...row, shareRequested: null }, { ...want, share: 'node' })).toBe(false);
    expect(sameMountSpec({ ...row, shareRequested: 'node' }, { ...want, share: 'node' })).toBe(true);
  });
});
