// The `share` attach option, kept for compatibility: accepted, recorded, and
// on a block volume always private. Pure: no database.
import { describe, expect, test } from 'bun:test';
import { parseShare, parseShareFallback, requestedShare, shareColumns } from './nodeShare';
import { parseSandboxVolumes } from './mounts';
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

describe('a block mount is always private', () => {
  test('a node request runs private and says why; private and absent record what they asked', () => {
    expect(shareColumns('node')).toEqual({ shareRequested: 'node', shareEffective: 'private', shareFallbackReason: 'block_private' });
    expect(shareColumns('private')).toEqual({ shareRequested: 'private', shareEffective: 'private', shareFallbackReason: null });
    expect(shareColumns(undefined)).toEqual({ shareRequested: null, shareEffective: null, shareFallbackReason: null });
  });
  test('an exclusive mount may name share "node": it is ignored', () => {
    const [s] = parseSandboxVolumes({ '/w': { volume: 'v', exclusive: true, share: 'node' } });
    expect([s!.exclusive, s!.share]).toEqual([true, 'node']);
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
