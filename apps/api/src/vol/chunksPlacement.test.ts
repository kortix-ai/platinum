// Placement and mount policy (vol/mounts.ts): a volume mounts only on a host
// that reads chunked blocks, and its mounts are told the format and get no
// write-behind.
import { describe, expect, test } from 'bun:test';
import { explicitCommitMount, hostChunkV, hostMeetsVol, mountPlacement, mountPolicy, volHostRefusal, volMountPayload, VOL_CHUNK_READ_V } from './mounts';
import { ChunkClaimBody, ChunkStoredBody } from './chunks';

const vol = (fp = 'f'.repeat(64)) => ({ vol: { storageConfigFingerprint: fp } as any });
const host = (volChunkV?: number, volV = 9) => ({ volV, volConfigFingerprint: 'f'.repeat(64), metadata: volChunkV === undefined ? {} : { volChunkV } });

describe('placement', () => {
  test('any mount needs a host that reads chunked blocks', () => {
    expect(mountPlacement([vol()])).toEqual({ minVolV: 1, volFingerprint: 'f'.repeat(64), minVolChunkV: VOL_CHUNK_READ_V });
    expect(mountPlacement([])).toEqual({ minVolV: 0, volFingerprint: null });
  });

  test('hostMeetsVol checks the host\'s volChunkV whenever a volume is mounted', () => {
    const needs = mountPlacement([vol()]);
    expect(hostMeetsVol(host(), needs)).toBe(false);
    expect(hostMeetsVol(host(1), needs)).toBe(true);
    expect(hostMeetsVol(host(2), needs)).toBe(true);
    expect(hostMeetsVol(host(2, 0), needs)).toBe(false);
    expect(hostMeetsVol(null, needs)).toBe(false);
    expect(hostChunkV({ metadata: { volChunkV: 'x' } })).toBe(0);
    expect(hostChunkV(undefined)).toBe(0);
  });

  test('a refusal is the plain capacity message', () => {
    expect(volHostRefusal()).toBe('no capacity on a host that can mount these volumes');
  });
});

describe('mount policy', () => {
  test('a mount is told its format, without write-behind; fast ack is the operator flag', () => {
    const p = mountPolicy('org_x', 9, false);
    expect(p.format).toBe(2);
    expect(p.writeBehind).toBe(false);
    // The flag (and the L2) is off here: nothing is acknowledged early.
    expect(p.fastAck).toBe(false);
  });

  test('a root disk is told its format too', () => {
    expect(mountPolicy('org_x', 9, true).format).toBe(2);
    expect(mountPolicy('org_x', 9, true).writeBehind).toBe(false);
    expect(mountPolicy('org_x', 9, true).prewarm).toBeUndefined();
  });

  test('an explicit-commit mount stores whole blocks on the fast path', () => {
    const p = mountPolicy('org_x', 9, false, false, true);
    expect(p.format).toBeUndefined();
    expect(p.writeBehind).toBe(true);
    expect(p.inlineMeta).toBe(true);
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

  test('the payload of a forked git-mode mount carries no format; a non-fork, drive-mode or exclusive one keeps it', () => {
    const base = { id: 'vm_1', orgId: 'org_x', volumeId: 'vol_1', mountPath: '/mnt/x', readOnly: false, subPath: '', generation: 1, baseCommitId: 'vc_1', exclusive: false, required: true } as any;
    const ref = { commitId: 'vc_1', imageSha: 'a'.repeat(64), indexSha: 'b'.repeat(64), sizeBytes: 1 };
    // fork (sticky disk): whole-block fast path
    expect(volMountPayload(base, ref, 9, 'git', undefined, true).policy.format).toBeUndefined();
    // non-fork (workspace): chunked commits
    expect(volMountPayload(base, ref, 9, 'git').policy.format).toBe(2);
    expect(volMountPayload(base, ref, 9, 'git', undefined, false).policy.format).toBe(2);
    expect(volMountPayload(base, ref, 9, 'drive', undefined, true).policy.format).toBe(2);
    expect(volMountPayload({ ...base, exclusive: true }, ref, 9, 'git', undefined, true).policy.format).toBe(2);
  });
});

describe('chunk catalog bodies', () => {
  const s = 'a'.repeat(64);
  test('claims are bounded and shas are hex', () => {
    expect(ChunkClaimBody.safeParse({ volumeId: 'v', upload: 'vc_1', chunks: [{ sha: s, raw: 10 }] }).success).toBe(true);
    expect(ChunkClaimBody.safeParse({ volumeId: 'v', upload: 'vc_1', chunks: [{ sha: 'A'.repeat(64), raw: 10 }] }).success).toBe(false);
    expect(ChunkClaimBody.safeParse({ volumeId: 'v', upload: 'vc_1', chunks: [{ sha: s, raw: 0 }] }).success).toBe(false);
    expect(ChunkClaimBody.safeParse({ volumeId: 'v', upload: 'vc_1', chunks: Array.from({ length: 4097 }, () => ({ sha: s, raw: 1 })) }).success).toBe(false);
  });

  test('a stored ref must lie inside its frame', () => {
    const ref = { sha: s, pack: s, off: 0, stored: 10, frameRaw: 100, at: 50, raw: 50 };
    expect(ChunkStoredBody.safeParse({ volumeId: 'v', upload: 'u', refs: [ref] }).success).toBe(true);
    expect(ChunkStoredBody.safeParse({ volumeId: 'v', upload: 'u', refs: [{ ...ref, at: 51 }] }).success).toBe(false);
  });
});
