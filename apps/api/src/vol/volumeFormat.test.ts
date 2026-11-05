// Volume format selection and mount policy for format 3 (packed blocks). No
// Postgres: loadConfig() is fed in-memory app_config rows.
import { test, expect, describe, mock, beforeAll, afterAll } from 'bun:test';

let cfgRows: Array<{ key: string; value: unknown }> = [];
mock.module('../db/client', () => {
  const chain: any = { from() { return Promise.resolve(cfgRows); } };
  return { db: { select: () => chain, execute: async () => [] }, sql: (s: any) => s, url: '' };
});

const { volumeFormat, newVolumeFormat, VOL_FORMAT_PACKED } = await import('./service');
const { mountPolicy, volMountPayload } = await import('./mounts');
const { VOL_V_CHUNK_BEHIND } = await import('./meta');
const { loadConfig, K } = await import('../config');

// Volumes v1 must be on for the org before volChunked is consulted.
const VOLS_ON = (): Array<{ key: string; value: unknown }> => [{ key: K.VOLUMES_ENABLED, value: true }, { key: K.VOL_V1_ENABLED, value: true }];
async function seed(rows: Array<{ key: string; value: unknown }>) { cfgRows = [...VOLS_ON(), ...rows]; await loadConfig(); }
const ORG = 'org_fmt3';
const ov = (volChunked?: unknown) => seed([{ key: K.ORG_OVERRIDES, value: { [ORG]: volChunked === undefined ? {} : { volChunked } } }]);

beforeAll(async () => { await seed([]); });
afterAll(async () => { cfgRows = []; await loadConfig(); });

describe('volumeFormat', () => {
  test('maps vol_format to 1, 2 or 3', () => {
    expect(VOL_FORMAT_PACKED).toBe(3);
    expect(volumeFormat({})).toBe(1);
    expect(volumeFormat({ volFormat: null })).toBe(1);
    expect(volumeFormat({ volFormat: 1 })).toBe(1);
    expect(volumeFormat({ volFormat: 2 })).toBe(2);
    expect(volumeFormat({ volFormat: 3 })).toBe(3);
    expect(volumeFormat({ volFormat: 7 })).toBe(3);
  });
});

describe('newVolumeFormat', () => {
  test('override 3 -> 3, true -> 2, false -> 1, absent -> flag (off: 1)', async () => {
    await ov(3); expect(newVolumeFormat(ORG)).toBe(3);
    await ov(true); expect(newVolumeFormat(ORG)).toBe(2);
    await ov(false); expect(newVolumeFormat(ORG)).toBe(1);
    await ov(); expect(newVolumeFormat(ORG)).toBe(1);
    await seed([]); expect(newVolumeFormat(ORG)).toBe(1);
  });
  test('a format 3 override still needs volumes v1 for the org', async () => {
    await seed([{ key: K.ORG_OVERRIDES, value: { [ORG]: { volChunked: 3, volV1: false } } }]);
    expect(newVolumeFormat(ORG)).toBe(1);
  });
  test('other orgs are unaffected; override beats the global flag only when set', async () => {
    await seed([{ key: K.ORG_OVERRIDES, value: { [ORG]: { volChunked: 3 } } }]);
    expect(newVolumeFormat('org_other')).toBe(1);
    await seed([{ key: K.VOL_CHUNKED, value: true }, { key: K.ORG_OVERRIDES, value: { [ORG]: { volChunked: false } } }]);
    expect(newVolumeFormat(ORG)).toBe(1);
    expect(newVolumeFormat('org_other')).toBe(2);
    await seed([{ key: K.VOL_CHUNKED, value: true }, { key: K.ORG_OVERRIDES, value: { [ORG]: { volChunked: 3 } } }]);
    expect(newVolumeFormat(ORG)).toBe(3);
    await seed([{ key: K.VOL_CHUNKED, value: true }]);
    expect(newVolumeFormat(ORG)).toBe(2);
  });
});

describe('mountPolicy and format 3', () => {
  test('a format 3 data volume is told format 3, no write-behind, no fast ack', async () => {
    await seed([]);
    const p = mountPolicy(ORG, 12, false, 3);
    expect(p.format).toBe(3);
    expect(p.writeBehind).toBe(false);
    expect(p.fastAck).toBe(false);
  });
  test('fast ack follows the operator flag and the L2 for format 2, never for format 3', async () => {
    await seed([{ key: K.VOL_L2_ENABLED, value: true }, { key: K.VOL_FAST_COMMIT_ACK, value: true }]);
    const f2 = mountPolicy(ORG, 12, false, 2);
    expect(f2.format).toBe(2);
    expect(f2.fastAck).toBe(true);
    expect(f2.writeBehind).toBe(false);
    expect(mountPolicy(ORG, 12, false, 1).fastAck).toBe(true);
    expect(mountPolicy(ORG, 12, false, 3).fastAck).toBe(false);
    await seed([{ key: K.VOL_FAST_COMMIT_ACK, value: true }]);
    expect(mountPolicy(ORG, 12, false, 2).fastAck).toBe(false);
    await seed([]);
  });
  test('a format 2 mount is sent writeBehind false (staging and the behind-the-ack chunk write are host-side), a forked explicit-commit one keeps whole-block write-behind', async () => {
    await seed([{ key: K.VOL_L2_ENABLED, value: true }, { key: K.VOL_FAST_COMMIT_ACK, value: true }]);
    // Sent as false, not left off, on a host with or without the fast commit path.
    expect(mountPolicy(ORG, 12, false, 2).writeBehind).toBe(false);
    expect(mountPolicy(ORG, 0, false, 2).writeBehind).toBe(false);
    expect(mountPolicy(ORG, 12, false, 2).inlineMeta).toBe(true);
    // Fast ack is on for format 2 and off for format 3, which stores whole blocks in packs.
    expect(mountPolicy(ORG, 12, false, 2).fastAck).toBe(true);
    expect(mountPolicy(ORG, 12, false, 3).fastAck).toBe(false);
    // A fork's explicit-commit mount is sent no format: whole blocks with write-behind, as format 1.
    const fork = mountPolicy(ORG, 12, false, 2, false, true);
    expect(fork.format).toBeUndefined();
    expect(fork.writeBehind).toBe(true);
    await seed([]);
  });
  test('format 2 stays 2; a format 2 root disk is told its format too', async () => {
    await seed([]);
    expect(mountPolicy(ORG, 12, false, 2).format).toBe(2);
    expect(mountPolicy(ORG, 12, true, 2).format).toBe(2);
    expect(mountPolicy(ORG, 12, true, 3).format).toBe(3);
    expect(mountPolicy(ORG, 12, true, 1).format).toBeUndefined();
    expect(mountPolicy(ORG, 12, false, 1).format).toBeUndefined();
  });
  test('a format 2 root disk saves like a format 1 one: fast ack, the root cadence, the async index and the RPO', async () => {
    await seed([
      { key: K.VOL_L2_ENABLED, value: true }, { key: K.VOL_FAST_COMMIT_ACK, value: true },
      { key: K.ORG_OVERRIDES, value: { [ORG]: { volAsyncIndex: true, volRpo: true } } },
    ]);
    const one = mountPolicy(ORG, 12, true, 1);
    const two = mountPolicy(ORG, 12, true, 2);
    expect(two.fastAck).toBe(true);
    expect(two.fastAck).toBe(one.fastAck);
    expect(two.asyncIndex).toBe(true);
    expect(two.asyncIndex).toBe(one.asyncIndex);
    // The whole-block write-behind (S3 ahead of the commit) is format 1's: a format 2 mount stages on the host instead.
    expect(one.writeBehind).toBe(true);
    expect(two.writeBehind).toBe(false);
    for (const k of ['backgroundMs', 'minIntervalMs', 'flushDebounceMs', 'syncBudgetMs', 'maxDeferMs', 'reportSave', 'rpoTargetS', 'rpoAlertS', 'backpressureS', 'backpressureBytes', 'inlineMeta', 'l2', 'zstdBody'] as const) {
      expect(two[k]).toEqual(one[k]);
    }
    expect(two.reportSave).toBe(true);
    // No prefetch of a root's blocks, in either format.
    expect(two.prewarm).toBeUndefined();
    // A host below the async-index version is sent neither.
    const old = mountPolicy(ORG, 11, true, 2);
    expect(old.asyncIndex).toBeUndefined();
    expect(old.reportSave).toBeUndefined();
    // The flags that turn fast ack and the async index off do so for a format 2 root as for a format 1 one.
    await seed([{ key: K.VOL_L2_ENABLED, value: true }, { key: K.ORG_OVERRIDES, value: { [ORG]: { volAsyncIndex: false } } }]);
    expect(mountPolicy(ORG, 12, true, 2).fastAck).toBe(false);
    expect(mountPolicy(ORG, 12, true, 2).asyncIndex).toBeUndefined();
    await seed([]);
  });
  test('asyncIndex goes to a single-writer mount with no format, and to a format 2 root disk, never to a chunked data mount', async () => {
    await seed([{ key: K.ORG_OVERRIDES, value: { [ORG]: { volAsyncIndex: true } } }]);
    expect(mountPolicy(ORG, 12, true, 1).asyncIndex).toBe(true);
    expect(mountPolicy(ORG, 12, true, 2).asyncIndex).toBe(true);
    // A format 3 mount never takes it (a root disk is never format 3).
    expect(mountPolicy(ORG, 12, true, 3).asyncIndex).toBeUndefined();
    for (const f of [2, 3]) {
      expect(mountPolicy(ORG, 12, false, f).asyncIndex).toBeUndefined();
      expect(mountPolicy(ORG, 12, false, f, true).asyncIndex).toBeUndefined();
    }
    expect(mountPolicy(ORG, 12, false, 1, true).asyncIndex).toBe(true);
  });
  test('the RPO goes to every single-writer mount, whatever its format', async () => {
    await seed([{ key: K.ORG_OVERRIDES, value: { [ORG]: { volRpo: true } } }]);
    for (const f of [1, 2, 3]) {
      expect(mountPolicy(ORG, 12, true, f).reportSave).toBe(true);
      expect(mountPolicy(ORG, 12, false, f, true).reportSave).toBe(true);
    }
    expect(mountPolicy(ORG, 11, true, 2).reportSave).toBeUndefined();
  });
});

describe('a fork of a format 2 volume saves chunked behind the ack where its host can, whole blocks where it cannot', () => {
  const FAST = () => seed([{ key: K.VOL_L2_ENABLED, value: true }, { key: K.VOL_FAST_COMMIT_ACK, value: true }]);
  const base = { id: 'vm_1', orgId: ORG, volumeId: 'vol_1', mountPath: '/mnt/x', readOnly: false, subPath: '', generation: 1, baseCommitId: 'vc_1', exclusive: false, required: true } as any;
  const ref = { commitId: 'vc_1', imageSha: 'a'.repeat(64), indexSha: 'b'.repeat(64), sizeBytes: 1 };

  test('a host at the capability with fast ack on is sent format 2, fast ack and no write-behind', async () => {
    await FAST();
    const p = mountPolicy(ORG, VOL_V_CHUNK_BEHIND, false, 2, false, true);
    expect(p.format).toBe(2);
    expect(p.fastAck).toBe(true);
    expect(p.writeBehind).toBe(false);
    expect(p.inlineMeta).toBe(true);
    // Exactly what a mount that is not an explicit-commit one is sent.
    expect(p).toEqual(mountPolicy(ORG, VOL_V_CHUNK_BEHIND, false, 2));
  });
  test('a host below it keeps the whole-block shortcut, fast ack on or off', async () => {
    await FAST();
    const old = mountPolicy(ORG, VOL_V_CHUNK_BEHIND - 1, false, 2, false, true);
    expect(old.format).toBeUndefined();
    expect(old.writeBehind).toBe(true);
    expect(old.inlineMeta).toBe(true);
    await seed([]);
    expect(mountPolicy(ORG, VOL_V_CHUNK_BEHIND - 1, false, 2, false, true).format).toBeUndefined();
  });
  test('fast ack off, or no L2 (so no fast ack), keeps the shortcut on a host at the capability', async () => {
    await seed([]);
    const off = mountPolicy(ORG, VOL_V_CHUNK_BEHIND, false, 2, false, true);
    expect(off.fastAck).toBe(false);
    expect(off.format).toBeUndefined();
    expect(off.writeBehind).toBe(true);
    await seed([{ key: K.VOL_FAST_COMMIT_ACK, value: true }]);
    expect(mountPolicy(ORG, VOL_V_CHUNK_BEHIND, false, 2, false, true).format).toBeUndefined();
    await seed([{ key: K.VOL_L2_ENABLED, value: true }]);
    expect(mountPolicy(ORG, VOL_V_CHUNK_BEHIND, false, 2, false, true).format).toBeUndefined();
    await seed([]);
  });
  test('only a fork mount is affected; format 1 and format 3 are unchanged', async () => {
    await FAST();
    expect(mountPolicy(ORG, VOL_V_CHUNK_BEHIND, false, 1, false, true).format).toBeUndefined();
    expect(mountPolicy(ORG, VOL_V_CHUNK_BEHIND, false, 3, false, true).format).toBe(3);
    expect(mountPolicy(ORG, VOL_V_CHUNK_BEHIND, false, 3, false, true).fastAck).toBe(false);
    await seed([]);
  });
  test('the mount payload of a fork follows the host the command is for', async () => {
    await FAST();
    expect(volMountPayload(base, ref, VOL_V_CHUNK_BEHIND, 'git', 2, undefined, true).policy.format).toBe(2);
    expect(volMountPayload(base, ref, VOL_V_CHUNK_BEHIND - 1, 'git', 2, undefined, true).policy.format).toBeUndefined();
    // Not a fork, drive mode and an exclusive mount were chunked on every host.
    expect(volMountPayload(base, ref, VOL_V_CHUNK_BEHIND - 1, 'git', 2, undefined, false).policy.format).toBe(2);
    expect(volMountPayload(base, ref, VOL_V_CHUNK_BEHIND - 1, 'drive', 2, undefined, true).policy.format).toBe(2);
    expect(volMountPayload({ ...base, exclusive: true }, ref, VOL_V_CHUNK_BEHIND - 1, 'git', 2, undefined, true).policy.format).toBe(2);
    await seed([]);
  });
});
