// The policy.* a host is sent for a mount, pinned byte for byte (key order
// included) at the shipped defaults and with flags.vol_l2_enabled +
// flags.vol_fast_commit_ack stored on. Where the numbers come from may move
// (vol/policy.ts); what reaches the host must not, unless on purpose.
// No Postgres: loadConfig() reads in-memory app_config rows.
import { test, expect, describe, mock, afterAll } from 'bun:test';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

let cfgRows: Array<{ key: string; value: unknown }> = [];
mock.module('../db/client', () => {
  const chain: any = { from() { return Promise.resolve(cfgRows); } };
  return { db: { select: () => chain, execute: async () => [] }, sql: (s: any) => s, url: '' };
});

const { mountPolicy, volMountPayload } = await import('./mounts');
const { loadConfig, K } = await import('../config');

const ORG = 'org_payload';
async function seed(rows: Array<{ key: string; value: unknown }> = []) { cfgRows = rows; await loadConfig(); }
afterAll(async () => { await seed(); });

const RPO = '"reportSave":true,"rpoTargetS":60,"rpoAlertS":60,"backpressureS":900,"backpressureBytes":4294967296';
const ROOT_TAIL = '"syncBudgetMs":2000,"maxDeferMs":30000';
// A format 2 single writer under the RPO indexes softly (vold softIndexOK).
const SOFT_INDEX = '"asyncIndex":true';
const pinned = (l2: boolean) => {
  const head = `"l2":${l2},"fastAck":${l2},"zstdBody":true,"inlineMeta":true`;
  return [
    // A root disk on a current host.
    [[16, true, 1, true, false], `{"backgroundMs":10000,"minIntervalMs":5000,${head},"writeBehind":true,"flushDebounceMs":1000,${ROOT_TAIL},${RPO}}`],
    // A format-2 single-writer (work) mount.
    [[16, false, 2, true, false], `{"backgroundMs":10000,"minIntervalMs":5000,${head},"writeBehind":false,"flushDebounceMs":1000,"format":2,${ROOT_TAIL},${SOFT_INDEX},${RPO}}`],
    // The same with explicit commits: whole blocks unless the fast ack is on.
    [[16, false, 2, true, true], l2
      ? `{"backgroundMs":10000,"minIntervalMs":5000,${head},"writeBehind":false,"flushDebounceMs":1000,"format":2,${ROOT_TAIL},${SOFT_INDEX},${RPO}}`
      : `{"backgroundMs":10000,"minIntervalMs":5000,${head},"writeBehind":true,"flushDebounceMs":1000,${ROOT_TAIL},${RPO}}`],
    // A shared format-2 mount.
    [[16, false, 2, false, false], `{"backgroundMs":5000,"minIntervalMs":2000,${head},"writeBehind":false,"flushDebounceMs":25,"format":2}`],
    // An older host (before the bounded RPO).
    [[11, false, 1, false, false], `{"backgroundMs":5000,"minIntervalMs":2000,${head},"writeBehind":true,"flushDebounceMs":25}`],
  ] as const;
};

for (const [name, rows, l2] of [
  ['shipped defaults', [], false],
  ['l2 and fast ack stored on', [{ key: K.VOL_L2_ENABLED, value: true }, { key: K.VOL_FAST_COMMIT_ACK, value: true }], true],
] as const) {
  describe(`the host policy payload at ${name}`, () => {
    test('mountPolicy', async () => {
      await seed(rows as any);
      for (const [[v, root, format, single, explicit], want] of pinned(l2)) {
        expect(JSON.stringify(mountPolicy(ORG, v, root, format, single, explicit))).toBe(want);
      }
    });
  });
}

describe('a folder mount payload', () => {
  test('a sub_path mount on a current host carries the RPO target and alert only', async () => {
    await seed();
    const row = { id: 'vm_1', orgId: ORG, volumeId: 'vol_1', sandboxId: 'sbx_1', generation: 2, state: 'pending', mountPath: '/data', readOnly: false, subPath: 'sub', exclusive: false, rpoTargetOverrideS: null } as any;
    const ref = { commitId: 'c1', imageSha: 'a'.repeat(64), indexSha: 'b'.repeat(64), sizeBytes: 1 } as any;
    expect(JSON.stringify(volMountPayload(row, ref, 16, null, 2, null, false).policy)).toBe(
      '{"backgroundMs":5000,"minIntervalMs":2000,"l2":false,"fastAck":false,"zstdBody":true,"inlineMeta":true,"writeBehind":false,"flushDebounceMs":25,"format":2,"reportSave":true,"rpoTargetS":60,"rpoAlertS":60}');
  });
});
