// vol/policy.ts: the two policy numbers and everything derived from them.
// At the shipped defaults every derived value is what the retired registry
// key defaulted to, so behaviour at defaults is unchanged; a retired key's
// stored row still wins. No Postgres: loadConfig() reads in-memory rows.
import { test, expect, describe, mock, beforeAll, afterAll } from 'bun:test';

let cfgRows: Array<{ key: string; value: unknown }> = [];
mock.module('../db/client', () => {
  const chain: any = { from() { return Promise.resolve(cfgRows); } };
  return { db: { select: () => chain, execute: async () => [] }, sql: (s: any) => s, url: '' };
});

const { loadConfig, K, REGISTRY, effectiveConfig, STORED_BYTES_FACTOR, SUBDIR_MAX_BYTES, platformSweepMode, rootSeedPolicy, volStoredBytesFactor } = await import('../config');
const { rpoPolicy, historyPolicy, maxTags, MAX_TAGS, RPO_TARGET_S, RETENTION_DAYS, RPO_BACKPRESSURE_BYTES, DRIVE_LOG_FLUSH_GAP_MS, GC_TRASH_HOURS, RETENTION_COMMITS } = await import('./policy');
const { SUBIMAGE_SETTLE_MS, SUBIMAGE_FALLBACK_MAX_AGE_S, SUBIMAGE_FAILED_FALLBACK } = await import('./mounts');
const { SHAREDFS_WRITERS_PER_VOLUME, sharedfsWriterCap } = await import('./sharedfs');
const { PREWARM_MAX_BYTES } = await import('./prewarm');
const { INTENT_LEASE_S, intentLeaseMs } = await import('./commits');
const { TEMP_VOLUME_TTL_S, PLATFORM_SWEEP_MAX_QUARANTINE } = await import('./gc');
const { SEED_IDLE_DAYS, seedGraceMs, seedIdleMs } = await import('./rootVolume');

async function seed(rows: Array<{ key: string; value: unknown }> = []) { cfgRows = rows; await loadConfig(); }
beforeAll(async () => { await seed(); });
afterAll(async () => { cfgRows = []; await loadConfig(); });

const HOUR = 3_600_000, DAY = 24 * HOUR;

describe('the admin page shows two volume settings', () => {
  test('the sweep pause and the one-sync-mode rollout switch; every other vol key is retired and hidden', () => {
    const shown = effectiveConfig().map((c) => c.key).filter((k) => k.startsWith('vol.') || k.startsWith('flags.vol_')).sort();
    expect(shown).toEqual(['flags.vol_one_sync_mode', 'vol.gc.block_sweep_paused']);
    expect(REGISTRY[K.VOL_SHAREDFS_WRITERS]!.internal).toBe(true);
    expect([REGISTRY[K.VOL_RPO_TARGET_S]!.internal, REGISTRY[K.VOL_RETENTION_DAYS]!.internal]).toEqual([true, true]);
    expect(REGISTRY['flags.vol_chunked_format']).toBeUndefined();
  });
});

describe('at the defaults, every derived value is the old default', () => {
  test('durability (vol.rpo_target_s = 60)', () => {
    const p = rpoPolicy();
    const old = (k: string) => REGISTRY[k]!.default as number;
    expect(p.targetS).toBe(REGISTRY[K.VOL_RPO_TARGET_S]!.default as number);  // 60
    expect(RPO_TARGET_S).toBe(60);
    expect(p.cutS).toBe(15);
    expect(p.slowS).toBe(30);
    expect(p.warnS).toBe(old(K.VOL_RPO_WARN_S));                       // 45
    expect(p.alertS).toBe(old(K.VOL_RPO_ALERT_S));                     // 60
    expect(p.backpressureS).toBe(old(K.VOL_RPO_BP_S));                 // 900
    expect(p.backpressureBytes).toBe(old(K.VOL_RPO_BP_BYTES));         // 4 GiB
    expect(p.backgroundMs).toBe(old(K.VOL_BACKGROUND_COMMIT_MS));      // 5000
    expect(p.rootMinIntervalMs).toBe(old(K.VOL_ROOT_MIN_INTERVAL_MS)); // 5000
    expect(p.driveLogFlushGapMinMs).toBe(old(K.VOL_DRIVE_LOG_FLUSH_GAP_MIN_MS)); // 0 = host default
    expect(p.driveLogFlushGapMaxMs).toBe(old(K.VOL_DRIVE_LOG_FLUSH_GAP_MAX_MS));
    expect([RPO_BACKPRESSURE_BYTES, DRIVE_LOG_FLUSH_GAP_MS.min, DRIVE_LOG_FLUSH_GAP_MS.max]).toEqual([4294967296, 0, 0]);
  });

  test('history (vol.retention_days = 7)', () => {
    const h = historyPolicy();
    expect(h.retentionDays).toBe(REGISTRY[K.VOL_RETENTION_DAYS]!.default as number);  // 7
    expect(RETENTION_DAYS).toBe(7);
    expect(h.retentionCommits).toBe(REGISTRY[K.VOL_RETENTION_COMMITS]!.default as number);
    expect(h.trashMs).toBe((REGISTRY[K.VOL_GC_TRASH_HOURS]!.default as number) * HOUR);
    expect(h.platformSweepEveryMs).toBe((REGISTRY[K.VOL_PLATFORM_SWEEP_DAYS]!.default as number) * DAY);
    expect(seedGraceMs()).toBe(48 * HOUR);
    expect([RETENTION_COMMITS, GC_TRASH_HOURS]).toEqual([50, 48]);
  });

  test('the constants equal the retired keys\' defaults', () => {
    const pairs: Array<[string, unknown]> = [
      [K.VOL_TEMP_TTL_S, TEMP_VOLUME_TTL_S], [K.VOL_INTENT_LEASE_S, INTENT_LEASE_S], [K.VOL_MAX_TAGS, MAX_TAGS],
      [K.VOL_PLATFORM_SWEEP_MAX_QUARANTINE, PLATFORM_SWEEP_MAX_QUARANTINE], [K.VOL_ROOT_SEED_IDLE_DAYS, SEED_IDLE_DAYS],
      [K.VOL_SHAREDFS_WRITERS, SHAREDFS_WRITERS_PER_VOLUME], [K.VOL_PREWARM_MAX_BYTES, PREWARM_MAX_BYTES],
      [K.VOL_SUBDIR_MAX_BYTES, SUBDIR_MAX_BYTES], [K.VOL_SUBIMAGE_SETTLE_MS, SUBIMAGE_SETTLE_MS],
      [K.VOL_SUBIMAGE_FALLBACK_MAX_AGE_S, SUBIMAGE_FALLBACK_MAX_AGE_S], [K.VOL_SUBIMAGE_FAILED_FALLBACK, SUBIMAGE_FAILED_FALLBACK],
      [K.VOL_STORED_BYTES_FACTOR, STORED_BYTES_FACTOR], [K.VOL_FORK_GROW, true], [K.VOL_RPO, true],
      [K.VOL_PLATFORM_SWEEP, 'off'], [K.VOL_ROOT_SEED_POLICY, 'eager'], [K.VOL_ONE_SYNC_MODE, false],
    ];
    for (const [k, v] of pairs) expect([k, REGISTRY[k]!.default] as unknown[]).toEqual([k, v]);
    expect([intentLeaseMs(), seedIdleMs(), sharedfsWriterCap(), maxTags(), volStoredBytesFactor(), platformSweepMode(), rootSeedPolicy()])
      .toEqual([7_200_000, 7 * DAY, 10_000, 100, 4, 'off', 'eager']);
  });
});

describe('the derivations follow the two numbers', () => {
  test('a 120 s target moves every durability point with it', () => {
    const p = rpoPolicy(120);
    expect([p.cutS, p.slowS, p.warnS, p.alertS, p.backpressureS, p.backgroundMs, p.rootMinIntervalMs]).toEqual([30, 60, 90, 120, 1800, 10_000, 10_000]);
  });
  test('the bounds hold at the ends of the target range', () => {
    expect(rpoPolicy(20).backgroundMs).toBe(1667);
    expect(rpoPolicy(3600).rootMinIntervalMs).toBe(60_000);
    expect(rpoPolicy(3600).backpressureS).toBe(54_000);
  });
  test('the trash window never drops below 48 h; the _platform sweep runs every retention window', () => {
    expect(historyPolicy(30).platformSweepEveryMs).toBe(30 * DAY);
    expect(historyPolicy(365).platformSweepEveryMs).toBe(90 * DAY);
    expect(historyPolicy(1).trashMs).toBe(48 * HOUR);
  });
});

describe('a retired key\'s stored row still wins, so a deploy changes nothing', () => {
  test('stored rows of retired keys override the derivation; unknown and invalid ones do not', async () => {
    await seed([
      { key: K.VOL_RPO_WARN_S, value: 30 }, { key: K.VOL_BACKGROUND_COMMIT_MS, value: 2000 },
      { key: K.VOL_DRIVE_LOG_FLUSH_GAP_MIN_MS, value: 150 }, { key: K.VOL_GC_TRASH_HOURS, value: 72 },
      { key: K.VOL_PLATFORM_SWEEP, value: 'dry_run' }, { key: K.VOL_RPO_ALERT_S, value: 'nope' },
      { key: K.VOL_SHAREDFS_WRITERS, value: 20 }, { key: K.VOL_MAX_TAGS, value: 5 },
    ]);
    try {
      const p = rpoPolicy();
      expect([p.warnS, p.backgroundMs, p.driveLogFlushGapMinMs, p.alertS]).toEqual([30, 2000, 150, 60]);
      expect(historyPolicy().trashMs).toBe(72 * HOUR);
      expect(platformSweepMode()).toBe('dry_run');
      expect([sharedfsWriterCap(), maxTags()]).toEqual([20, 5]);
    } finally { await seed(); }
  });
});

describe('PT_SHAREDFS_WRITERS_PER_VOLUME sets this control plane\'s shared-volume writer cap', () => {
  const ENV = 'PT_SHAREDFS_WRITERS_PER_VOLUME';
  const withEnv = (v: string | undefined, fn: () => void) => {
    const old = process.env[ENV];
    if (v === undefined) delete process.env[ENV]; else process.env[ENV] = v;
    try { fn(); } finally { if (old === undefined) delete process.env[ENV]; else process.env[ENV] = old; }
  };
  test('it wins over the global stored row; unset or invalid, the row (else the default) applies', async () => {
    await seed([{ key: K.VOL_SHAREDFS_WRITERS, value: 250 }]);
    try {
      await withEnv('5000', () => expect(sharedfsWriterCap()).toBe(5000));
      await withEnv(' 5000 ', () => expect(sharedfsWriterCap()).toBe(5000));
      await withEnv(undefined, () => expect(sharedfsWriterCap()).toBe(250));
      for (const bad of ['', '0', '-5', '1.5', 'lots', '100001']) await withEnv(bad, () => expect(sharedfsWriterCap()).toBe(250));
    } finally { await seed(); }
    await withEnv('7', () => expect(sharedfsWriterCap()).toBe(7));
    await withEnv(undefined, () => expect(sharedfsWriterCap()).toBe(SHAREDFS_WRITERS_PER_VOLUME));
  });
});

describe('a stored vol.rpo_target_s or vol.retention_days row still wins, and everything derives from it', () => {
  test('a stored 120 s target moves every durability point; a stored 30 days moves the sweep', async () => {
    await seed([{ key: K.VOL_RPO_TARGET_S, value: 120 }, { key: K.VOL_RETENTION_DAYS, value: 30 }]);
    try {
      const p = rpoPolicy();
      expect([p.targetS, p.cutS, p.slowS, p.warnS, p.alertS, p.backpressureS, p.backgroundMs, p.rootMinIntervalMs])
        .toEqual([120, 30, 60, 90, 120, 1800, 10_000, 10_000]);
      const h = historyPolicy();
      expect([h.retentionDays, h.platformSweepEveryMs]).toEqual([30, 30 * DAY]);
    } finally { await seed(); }
  });
});
