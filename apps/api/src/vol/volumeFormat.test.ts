// Volume format selection and mount policy. No
// Postgres: loadConfig() is fed in-memory app_config rows.
import { test, expect, describe, mock, beforeAll, afterAll } from 'bun:test';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

let cfgRows: Array<{ key: string; value: unknown }> = [];
mock.module('../db/client', () => {
  const chain: any = { from() { return Promise.resolve(cfgRows); } };
  return { db: { select: () => chain, execute: async () => [] }, sql: (s: any) => s, url: '' };
});

const { assertFormat2, assertNewVolumeFormat, NEW_VOLUME_FORMAT } = await import('./service');
const { mountPolicy, volMountPayload } = await import('./mounts');
const { VOL_V_CHUNK_BEHIND } = await import('./meta');
const { loadConfig, K } = await import('../config');

async function seed(rows: Array<{ key: string; value: unknown }>) { cfgRows = rows; await loadConfig(); }
const ORG = 'org_fmt';

beforeAll(async () => { await seed([]); });
afterAll(async () => { cfgRows = []; await loadConfig(); });

describe('assertFormat2', () => {
  test('passes a format 2 block volume and a shared volume; refuses format 1 and NULL', () => {
    expect(() => assertFormat2({ id: 'v2', volFormat: 2 })).not.toThrow();
    expect(() => assertFormat2({ id: 'vs', volFormat: null, fsType: 'sharedfs' })).not.toThrow();
    for (const volFormat of [null, undefined, 1]) {
      let err: any = null;
      try { assertFormat2({ id: 'v1', volFormat }); } catch (e) { err = e; }
      expect(err?.status).toBe(409);
      expect(err?.code).toBe('volume_format_retired');
    }
  });
});

describe('a new volume is format 2', () => {
  test('NEW_VOLUME_FORMAT is 2; every other format is refused as retired', () => {
    expect(NEW_VOLUME_FORMAT).toBe(2);
    expect(assertNewVolumeFormat(2)).toBe(2);
    for (const f of [0, 1, 3, 4]) {
      let err: any = null;
      try { assertNewVolumeFormat(f); } catch (e) { err = e; }
      expect(err?.status).toBe(409);
      expect(err?.code).toBe('volume_format_retired');
    }
  });
});

describe('mountPolicy', () => {
  test('fast ack follows the operator flag and the L2 for format 2', async () => {
    await seed([{ key: K.VOL_L2_ENABLED, value: true }, { key: K.VOL_FAST_COMMIT_ACK, value: true }]);
    const f2 = mountPolicy(ORG, 12, false);
    expect(f2.format).toBe(2);
    expect(f2.fastAck).toBe(true);
    expect(f2.writeBehind).toBe(false);
    await seed([{ key: K.VOL_FAST_COMMIT_ACK, value: true }]);
    expect(mountPolicy(ORG, 12, false).fastAck).toBe(false);
    await seed([]);
  });
  test('a format 2 mount is sent writeBehind false (staging and the behind-the-ack chunk write are host-side), a forked explicit-commit one keeps whole-block write-behind', async () => {
    await seed([{ key: K.VOL_L2_ENABLED, value: true }, { key: K.VOL_FAST_COMMIT_ACK, value: true }]);
    // Sent as false, not left off, on a host with or without the fast commit path.
    expect(mountPolicy(ORG, 12, false).writeBehind).toBe(false);
    expect(mountPolicy(ORG, 0, false).writeBehind).toBe(false);
    expect(mountPolicy(ORG, 12, false).inlineMeta).toBe(true);
    expect(mountPolicy(ORG, 12, false).fastAck).toBe(true);
    // A fork's explicit-commit mount is sent no format: whole blocks with write-behind, as format 1.
    const fork = mountPolicy(ORG, 12, false, false, true);
    expect(fork.format).toBeUndefined();
    expect(fork.writeBehind).toBe(true);
    await seed([]);
  });
  test('every mount is told format 2, a root disk too', async () => {
    await seed([]);
    expect(mountPolicy(ORG, 12, false).format).toBe(2);
    expect(mountPolicy(ORG, 12, true).format).toBe(2);
  });
  test('a root disk saves with fast ack, the root cadence, the async index and the RPO', async () => {
    await seed([
      { key: K.VOL_L2_ENABLED, value: true }, { key: K.VOL_FAST_COMMIT_ACK, value: true },
      { key: K.ORG_OVERRIDES, value: { [ORG]: { volAsyncIndex: true, volRpo: true } } },
    ]);
    const two = mountPolicy(ORG, 12, true);
    expect(two.fastAck).toBe(true);
    expect(two.asyncIndex).toBe(true);
    // It stages on the host instead of the whole-block write-behind (S3 ahead of the commit).
    expect(two.writeBehind).toBe(false);
    expect(two.minIntervalMs).toBe(5000);
    expect(two.syncBudgetMs).toBe(2000);
    expect(two.reportSave).toBe(true);
    // No prefetch of a root's blocks.
    expect(two.prewarm).toBeUndefined();
    // A host below the async-index version is sent neither.
    const old = mountPolicy(ORG, 11, true);
    expect(old.asyncIndex).toBeUndefined();
    expect(old.reportSave).toBeUndefined();
    // The flags that turn fast ack and the async index off do so for a root disk.
    await seed([{ key: K.VOL_L2_ENABLED, value: true }, { key: K.ORG_OVERRIDES, value: { [ORG]: { volAsyncIndex: false } } }]);
    expect(mountPolicy(ORG, 12, true).fastAck).toBe(false);
    expect(mountPolicy(ORG, 12, true).asyncIndex).toBeUndefined();
    await seed([]);
  });
  test('asyncIndex goes to a single-writer mount, never to a shared data mount', async () => {
    await seed([{ key: K.ORG_OVERRIDES, value: { [ORG]: { volAsyncIndex: true } } }]);
    expect(mountPolicy(ORG, 12, true).asyncIndex).toBe(true);
    expect(mountPolicy(ORG, 12, false).asyncIndex).toBeUndefined();
    expect(mountPolicy(ORG, 12, false, true).asyncIndex).toBe(true);
  });
  test('the RPO goes to every single-writer mount', async () => {
    await seed([{ key: K.ORG_OVERRIDES, value: { [ORG]: { volRpo: true } } }]);
    expect(mountPolicy(ORG, 12, true).reportSave).toBe(true);
    expect(mountPolicy(ORG, 12, false, true).reportSave).toBe(true);
    expect(mountPolicy(ORG, 11, true).reportSave).toBeUndefined();
  });
});

describe('a fork saves chunked behind the ack where its host can, whole blocks where it cannot', () => {
  const FAST = () => seed([{ key: K.VOL_L2_ENABLED, value: true }, { key: K.VOL_FAST_COMMIT_ACK, value: true }]);
  const base = { id: 'vm_1', orgId: ORG, volumeId: 'vol_1', mountPath: '/mnt/x', readOnly: false, subPath: '', generation: 1, baseCommitId: 'vc_1', exclusive: false, required: true } as any;
  const ref = { commitId: 'vc_1', imageSha: 'a'.repeat(64), indexSha: 'b'.repeat(64), sizeBytes: 1 };

  test('a host at the capability with fast ack on is sent format 2, fast ack and no write-behind', async () => {
    await FAST();
    const p = mountPolicy(ORG, VOL_V_CHUNK_BEHIND, false, false, true);
    expect(p.format).toBe(2);
    expect(p.fastAck).toBe(true);
    expect(p.writeBehind).toBe(false);
    expect(p.inlineMeta).toBe(true);
    // Exactly what a mount that is not an explicit-commit one is sent.
    expect(p).toEqual(mountPolicy(ORG, VOL_V_CHUNK_BEHIND, false));
  });
  test('a host below it keeps the whole-block shortcut, fast ack on or off', async () => {
    await FAST();
    const old = mountPolicy(ORG, VOL_V_CHUNK_BEHIND - 1, false, false, true);
    expect(old.format).toBeUndefined();
    expect(old.writeBehind).toBe(true);
    expect(old.inlineMeta).toBe(true);
    await seed([]);
    expect(mountPolicy(ORG, VOL_V_CHUNK_BEHIND - 1, false, false, true).format).toBeUndefined();
  });
  test('fast ack off, or no L2 (so no fast ack), keeps the shortcut on a host at the capability', async () => {
    await seed([]);
    const off = mountPolicy(ORG, VOL_V_CHUNK_BEHIND, false, false, true);
    expect(off.fastAck).toBe(false);
    expect(off.format).toBeUndefined();
    expect(off.writeBehind).toBe(true);
    await seed([{ key: K.VOL_FAST_COMMIT_ACK, value: true }]);
    expect(mountPolicy(ORG, VOL_V_CHUNK_BEHIND, false, false, true).format).toBeUndefined();
    await seed([{ key: K.VOL_L2_ENABLED, value: true }]);
    expect(mountPolicy(ORG, VOL_V_CHUNK_BEHIND, false, false, true).format).toBeUndefined();
    await seed([]);
  });
  test('the mount payload of a fork follows the host the command is for', async () => {
    await FAST();
    expect(volMountPayload(base, ref, VOL_V_CHUNK_BEHIND, 'git', undefined, true).policy.format).toBe(2);
    expect(volMountPayload(base, ref, VOL_V_CHUNK_BEHIND - 1, 'git', undefined, true).policy.format).toBeUndefined();
    // Not a fork, drive mode and an exclusive mount were chunked on every host.
    expect(volMountPayload(base, ref, VOL_V_CHUNK_BEHIND - 1, 'git', undefined, false).policy.format).toBe(2);
    expect(volMountPayload(base, ref, VOL_V_CHUNK_BEHIND - 1, 'drive', undefined, true).policy.format).toBe(2);
    expect(volMountPayload({ ...base, exclusive: true }, ref, VOL_V_CHUNK_BEHIND - 1, 'git', undefined, true).policy.format).toBe(2);
    await seed([]);
  });
});
