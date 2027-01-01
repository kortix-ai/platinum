// Format 2 placement and mount policy (vol/mounts.ts): a format 2 volume
// mounts only on a host that reads chunked blocks, and its mounts are told
// the format and get no write-behind.
import { describe, expect, test } from 'bun:test';
import { explicitCommitMount, hostChunkV, hostMeetsVol, mountPlacement, mountPlacementForRows, mountPolicy, SHAREDFS_HOST_V, volMountPayload, VOL_CHUNK_READ_V } from './mounts';
import { ChunkClaimBody, ChunkStoredBody } from './chunks';
import { capacityShortfall, noCapacityMessage } from '../scheduler';

const vol = (volFormat: number | null, fp = 'f'.repeat(64)) => ({ vol: { storageConfigFingerprint: fp, volFormat } as any });
const host = (volChunkV?: number, volV = 9) => ({ volV, volConfigFingerprint: 'f'.repeat(64), metadata: volChunkV === undefined ? {} : { volChunkV } });

describe('format 2 placement', () => {
  test('a format 2 volume among the mounts needs a host that reads chunked blocks', () => {
    expect(mountPlacement([vol(1), vol(null)])).toEqual({ minVolV: 1, volFingerprint: 'f'.repeat(64) });
    expect(mountPlacement([vol(1), vol(2)])).toEqual({ minVolV: 1, volFingerprint: 'f'.repeat(64), minVolChunkV: VOL_CHUNK_READ_V });
    expect(mountPlacement([])).toEqual({ minVolV: 0, volFingerprint: null });
  });

  test('a shared volume has no object store: it mounts beside block volumes of any', () => {
    const sfs = { vol: { fsType: 'sharedfs', storageConfigFingerprint: null, volFormat: null } as any };
    expect(mountPlacement([vol(1), sfs]).volFingerprint).toBe('f'.repeat(64));
    expect(() => mountPlacement([vol(1), vol(1, 'e'.repeat(64)), sfs])).toThrow(/different object stores/);
  });

  test('hostMeetsVol checks the host\'s volChunkV only when a format 2 volume is mounted', () => {
    const f1 = mountPlacement([vol(1)]);
    const f2 = mountPlacement([vol(2)]);
    expect(hostMeetsVol(host(), f1)).toBe(true);
    expect(hostMeetsVol(host(), f2)).toBe(false);
    expect(hostMeetsVol(host(1), f2)).toBe(true);
    expect(hostMeetsVol(host(2), f2)).toBe(true);
    expect(hostMeetsVol(host(2, 0), f2)).toBe(false);
    expect(hostMeetsVol(null, f2)).toBe(false);
    expect(hostChunkV({ metadata: { volChunkV: 'x' } })).toBe(0);
    expect(hostChunkV(undefined)).toBe(0);
  });

  test('volume hosts that exist but are out of RAM refuse as RAM, not as volumes', () => {
    const excluded = [{ reason: 'volume_host_unsupported' }, { reason: 'ram_allocation_limit' }, { reason: 'ram_allocation_limit' }, { reason: 'cordoned:edge_down' }];
    expect(capacityShortfall(excluded)).toBe('ram');
    expect(noCapacityMessage('ram')).toBe('no capacity: no host has enough free memory (RAM) for this sandbox');
  });

  test('only a region with no host able to mount the volumes refuses as volumes', () => {
    const excluded = [{ reason: 'volume_host_unsupported' }, { reason: 'pool_dedicated:fast' }];
    expect(capacityShortfall(excluded)).toBe('volume_hosts');
    expect(noCapacityMessage('volume_hosts')).toBe('no capacity on a host that can mount these volumes');
    expect(capacityShortfall([])).toBeNull();
    expect(noCapacityMessage(null)).toBe('no capacity');
    // A pinned create was judged on its one host: the message says so.
    expect(noCapacityMessage('ram', true)).toBe('no capacity: not enough free memory (RAM) on the host this template is pinned to');
    expect(noCapacityMessage(null, true)).toBe('no capacity');
  });
});

describe('shared-volume placement', () => {
  const sfs = (optional = false) => ({ vol: { storageConfigFingerprint: 'f'.repeat(64), volFormat: 2, fsType: 'sharedfs' } as any, sharedfs: true as const, optional });

  test('a required shared-volume mount needs a host that reports sharedfsV; an optional one does not', () => {
    expect(mountPlacement([sfs()]).minSharedfsV).toBe(SHAREDFS_HOST_V);
    expect(mountPlacement([sfs(true)]).minSharedfsV).toBeUndefined();
    expect(mountPlacement([vol(2)]).minSharedfsV).toBeUndefined();
    expect(mountPlacementForRows([{ fp: null, format: 2, sfs: true }]).minSharedfsV).toBe(SHAREDFS_HOST_V);
    expect(mountPlacementForRows([{ fp: null, format: 2, sfs: false }]).minSharedfsV).toBeUndefined();
  });

  test('hostMeetsVol refuses a host without the shared-volume client for a required mount', () => {
    const need = mountPlacement([sfs()]);
    expect(hostMeetsVol(host(1), need)).toBe(false);
    expect(hostMeetsVol({ ...host(1), metadata: { volChunkV: 1, sharedfsV: 1 } }, need)).toBe(true);
    expect(hostMeetsVol(host(1), mountPlacement([sfs(true)]))).toBe(true);
  });
});

describe('format 2 mount policy', () => {
  test('a format 2 mount is told its format, without write-behind; fast ack is the operator flag as for format 1', () => {
    const p = mountPolicy('org_x', 9, false, 2);
    expect(p.format).toBe(2);
    expect(p.writeBehind).toBe(false);
    // The flag (and the L2) is off here: nothing is acknowledged early.
    expect(p.fastAck).toBe(false);
    const p1 = mountPolicy('org_x', 9, false, 1);
    expect(p1.format).toBeUndefined();
    expect(p1.writeBehind).toBe(true);
  });

  test('a root disk is told its format too; a format 1 root is unchanged', () => {
    expect(mountPolicy('org_x', 9, true, 2).format).toBe(2);
    expect(mountPolicy('org_x', 9, true, 2).writeBehind).toBe(false);
    expect(mountPolicy('org_x', 9, true, 2).prewarm).toBeUndefined();
    expect(mountPolicy('org_x', 9, true, 1).format).toBeUndefined();
    expect(mountPolicy('org_x', 9, true, 1).writeBehind).toBe(true);
  });

  test('an explicit-commit mount of a format 2 volume stores whole blocks on the fast path', () => {
    const p = mountPolicy('org_x', 9, false, 2, false, true);
    expect(p.format).toBeUndefined();
    expect(p.writeBehind).toBe(true);
    expect(p.inlineMeta).toBe(true);
    expect(mountPolicy('org_x', 9, false, 1, false, true).format).toBeUndefined();
  });

  test('only a writable whole-volume git mount that is not a single writer is explicit-commit', () => {
    const row = { mountPath: '/mnt/x', readOnly: false, subPath: '' };
    expect(explicitCommitMount(row, 'git', false, true)).toBe(true);
    // A volume that is not a fork (a workspace) keeps chunked commits.
    expect(explicitCommitMount(row, 'git', false, false)).toBe(false);
    expect(explicitCommitMount(row, 'git', false)).toBe(false);
    expect(explicitCommitMount(row, 'drive', false, true)).toBe(false);
    expect(explicitCommitMount(row, 'git', true, true)).toBe(false);
    expect(explicitCommitMount({ ...row, readOnly: true }, 'git', false, true)).toBe(false);
    expect(explicitCommitMount({ ...row, subPath: 'a' }, 'git', false, true)).toBe(false);
    expect(explicitCommitMount({ ...row, mountPath: '/' }, 'git', false, true)).toBe(false);
  });

  test('the payload of a forked git-mode f2 mount carries no format; a non-fork, drive-mode or exclusive one keeps it', () => {
    const base = { id: 'vm_1', orgId: 'org_x', volumeId: 'vol_1', mountPath: '/mnt/x', readOnly: false, subPath: '', generation: 1, baseCommitId: 'vc_1', exclusive: false, required: true } as any;
    const ref = { commitId: 'vc_1', imageSha: 'a'.repeat(64), indexSha: 'b'.repeat(64), sizeBytes: 1 };
    // fork (sticky disk): whole-block fast path
    expect(volMountPayload(base, ref, 9, 'git', 2, undefined, true).policy.format).toBeUndefined();
    // non-fork (workspace): chunked commits
    expect(volMountPayload(base, ref, 9, 'git', 2).policy.format).toBe(2);
    expect(volMountPayload(base, ref, 9, 'git', 2, undefined, false).policy.format).toBe(2);
    expect(volMountPayload(base, ref, 9, 'drive', 2, undefined, true).policy.format).toBe(2);
    expect(volMountPayload({ ...base, exclusive: true }, ref, 9, 'git', 2, undefined, true).policy.format).toBe(2);
  });
});

describe('chunk catalog bodies', () => {
  const s = 'a'.repeat(64);
  test('claims are bounded and shas are hex', () => {
    expect(ChunkClaimBody.safeParse({ volumeId: 'v', upload: 'vc_1', chunks: [{ sha: s, raw: 10 }] }).success).toBe(true);
    expect(ChunkClaimBody.parse({ volumeId: 'v', upload: 'vc_1', chunks: [{ sha: 'A'.repeat(64), raw: 10 }] }).chunks).toEqual([]);
    expect(ChunkClaimBody.parse({ volumeId: 'v', upload: 'vc_1', chunks: [{ sha: s, raw: 0 }] }).chunks).toEqual([]);
    expect(ChunkClaimBody.safeParse({ volumeId: 'v', upload: 'vc_1', chunks: Array.from({ length: 4097 }, () => ({ sha: s, raw: 1 })) }).success).toBe(false);
  });

  test('a bad chunk is left out of its claim, never refuses the rest', () => {
    const b = 'b'.repeat(64);
    const got = ChunkClaimBody.parse({
      volumeId: 'v', upload: 'vc_1',
      chunks: [{ sha: s, raw: 10 }, { sha: b, raw: 0 }, { sha: 'A'.repeat(64), raw: 5 }, { sha: b, raw: 1e9 }, null, { sha: b, raw: 7 }],
    });
    expect(got.chunks).toEqual([{ sha: s, raw: 10 }, { sha: b, raw: 7 }]);
  });

  test('a stored ref must lie inside its frame', () => {
    const ref = { sha: s, pack: s, off: 0, stored: 10, frameRaw: 100, at: 50, raw: 50 };
    expect(ChunkStoredBody.safeParse({ volumeId: 'v', upload: 'u', refs: [ref] }).success).toBe(true);
    expect(ChunkStoredBody.safeParse({ volumeId: 'v', upload: 'u', refs: [{ ...ref, at: 51 }] }).success).toBe(false);
  });
});
