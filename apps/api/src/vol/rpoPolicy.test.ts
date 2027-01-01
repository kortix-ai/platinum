// M0, the bounded RPO (docs/internal/vol-rpo.md): which mounts carry the
// target, and what the sandbox response says about it. No Postgres:
// loadConfig() is fed in-memory app_config rows.
import { test, expect, describe, mock, beforeAll, afterAll } from 'bun:test';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

let cfgRows: Array<{ key: string; value: unknown }> = [];
mock.module('../db/client', () => {
  const chain: any = { from() { return Promise.resolve(cfgRows); } };
  return { db: { select: () => chain, execute: async () => [] }, sql: (s: any) => s, url: '' };
});

const { mountPolicy, volMountPayload } = await import('./mounts');
const { rootDiskView } = await import('./rootDisk');
const { loadConfig, K } = await import('../config');
const { rpoPolicy } = await import('./policy');

const ORG = 'org_rpo';
async function seed(rows: Array<{ key: string; value: unknown }> = []) { cfgRows = rows; await loadConfig(); }

beforeAll(async () => { await seed(); });
afterAll(async () => { cfgRows = []; await loadConfig(); });

const row = (o: Record<string, unknown>) => ({
  id: 'vm_1', orgId: ORG, volumeId: 'vol_1', sandboxId: 'sbx_1', generation: 1, mountPath: '/home/dev',
  readOnly: false, subPath: '', exclusive: false, ...o,
}) as any;
const ref = { commitId: 'c1', imageSha: 'a'.repeat(64), indexSha: 'b'.repeat(64), sizeBytes: 1 } as any;

describe('the commit body encoding is advertised', () => {
  test('every mount policy says the control plane takes a zstd commit body, whatever the host', () => {
    for (const hostVolV of [0, 2, 15]) expect(mountPolicy(ORG, hostVolV).zstdBody).toBe(true);
    expect(mountPolicy(ORG, 15, true).zstdBody).toBe(true);
  });
});

describe('the bounded RPO is on by default', () => {
  test('the defaults: 60 s target, alert at the target, warn before it', () => {
    const lim = rpoPolicy();
    expect(lim.targetS).toBe(60);
    expect(lim.alertS).toBe(60);
    expect(lim.warnS).toBeLessThan(lim.targetS);
  });

  test('a root disk and a work volume carry the target on a vol_v 12+ host', () => {
    for (const p of [mountPolicy(ORG, 14, true, 1), mountPolicy(ORG, 14, false, 1, true)]) {
      expect([p.rpoTargetS, p.rpoAlertS, p.reportSave]).toEqual([60, 60, true]);
      // The older hosts' cliff still goes, for hosts that predate the target.
      expect(p.backpressureS).toBeGreaterThan(0);
    }
  });

  test('so does a chunked work volume (the cut is below the filesystem)', () => {
    const p = mountPolicy(ORG, 14, false, 2, true);
    expect(p.rpoTargetS).toBe(60);
  });

  test('a format 2 single writer under the RPO gets the soft index, so a slow inline index cannot hold its saves past the target', async () => {
    // Chunked root disk and chunked work volume: on by default with the RPO.
    expect(mountPolicy(ORG, 14, true, 2).asyncIndex).toBe(true);
    expect(mountPolicy(ORG, 14, false, 2, true).asyncIndex).toBe(true);
    // Format 1 commits with no index at all under asyncIndex: unchanged, still the org flag's.
    expect(mountPolicy(ORG, 14, true, 1).asyncIndex).toBe(undefined);
    // A shared mount and an old host: never.
    expect(mountPolicy(ORG, 14, false, 2).asyncIndex).toBe(undefined);
    expect(mountPolicy(ORG, 11, true, 2).asyncIndex).toBe(undefined);
    // The org's switches still win: async index off, or the RPO off.
    for (const o of [{ volAsyncIndex: false }, { volRpo: false }]) {
      await seed([{ key: K.ORG_OVERRIDES, value: { [ORG]: o } }]);
      try { expect(mountPolicy(ORG, 14, true, 2).asyncIndex).toBe(undefined); } finally { await seed(); }
    }
    // So does the global flag, when stored off.
    await seed([{ key: K.VOL_ASYNC_INDEX, value: false }]);
    try { expect(mountPolicy(ORG, 14, true, 2).asyncIndex).toBe(undefined); } finally { await seed(); }
  });

  test('a writable home (drive) mount carries it, without the older cliff; a read-only view does not', () => {
    const home = volMountPayload(row({}), ref, 14, 'drive').policy;
    expect([home.rpoTargetS, home.rpoAlertS, home.reportSave, home.backpressureS]).toEqual([60, 60, true, undefined]);
    const view = volMountPayload(row({ readOnly: true }), ref, 14, 'drive').policy;
    expect([view.rpoTargetS, view.reportSave]).toEqual([undefined, undefined]);
  });

  test('a host older than vol_v 12 gets none of it', () => {
    expect(mountPolicy(ORG, 11, true, 1).rpoTargetS).toBe(undefined);
    expect(volMountPayload(row({}), ref, 11, 'drive').policy.rpoTargetS).toBe(undefined);
  });

  test("the org's off switch is said (-1): a host from M0 on would otherwise apply its default", async () => {
    await seed([{ key: K.ORG_OVERRIDES, value: { [ORG]: { volRpo: false } } }]);
    try {
      expect(volMountPayload(row({}), ref, 14, 'drive').policy.rpoTargetS).toBe(-1);
      expect(volMountPayload(row({ mountPath: '/' }), ref, 14, 'git').policy.rpoTargetS).toBe(-1);
      expect(mountPolicy(ORG, 14, true, 1).reportSave).toBe(undefined);
    } finally {
      await seed();
    }
  });
});

describe('root_disk / work_disk / home_disk', () => {
  const now = Date.parse('2026-11-04T12:00:00Z');
  const base = { id: 'vm_1', volumeId: 'vol_1', state: 'mounted', lastCommitAt: '2026-11-04T11:59:50Z', dirtyBytes: 1 << 20, error: null, hostVolV: 14 };
  test('carries the target and the live age; warns past warn_s', () => {
    const ok = rootDiskView({ ...base, unsavedSince: '2026-11-04T11:59:50Z' }, { warnS: 45, targetS: 60, now });
    expect([ok.rpo_target_s, ok.unsaved_age_s, ok.warning]).toEqual([60, 10, null]);
    const risk = rootDiskView({ ...base, unsavedSince: '2026-11-04T11:59:00Z', backpressure: true }, { warnS: 45, targetS: 60, now }, 'home volume');
    expect(risk.unsaved_age_s).toBe(60);
    expect(risk.warning?.code).toBe('unsaved_age');
    expect(risk.warning?.message).toContain('home volume');
    expect(risk.backpressure).toBe(true);
  });
  test('without the RPO for the org: no RPO fields at all', () => {
    const v = rootDiskView({ ...base, unsavedSince: '2026-11-04T11:00:00Z' }, null);
    expect([v.rpo_target_s, v.unsaved_age_s, v.backpressure]).toEqual([undefined, undefined, undefined]);
  });
});
