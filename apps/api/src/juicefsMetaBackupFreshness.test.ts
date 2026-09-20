// The JuiceFS object bucket is unreadable without its metadata, so "is there a
// recent metadata dump" is the single question that decides whether this
// filesystem has a recovery point at all. These tests pin the four answers that
// matter (fresh / stale / missing / unreliable clock) and the two that have
// historically been got wrong: a re-uploaded old dump looking fresh, and an
// alert that keeps paging after the backup is fixed.
//
// Run: `bun test src/juicefsMetaBackupFreshness.test.ts`
import { test, expect, describe, beforeEach } from 'bun:test';
import {
  backupInstant, newestBackup, evaluateBackupFreshness,
  shouldEscalateBackupFreshness, resetJuicefsMetaBackupWatchForTest,
  metaBackupLocation, BACKUP_CLOCK_SKEW_TOLERANCE_MS, META_BACKUP_SUPPRESSION_MS,
  type BackupObject,
} from './juicefsMetaBackupFreshness';
import { REGISTRY, K, configValidationError } from './config';

const NOW = Date.parse('2026-09-19T12:00:00Z');
const H = 3_600_000;
const PREFIX = 'platinum-dev-juicefs-meta-backups/platinum-dev-juicefs';

const dump = (iso: string, over: Partial<BackupObject> = {}): BackupObject => {
  const stamp = iso.replace(/[-:]/g, '').replace(/\.\d+/, '');
  return {
    key: `${PREFIX}/${stamp}-allen-metal.dump.json.gz`,
    sizeBytes: 25_581,
    modifiedAt: new Date(iso),
    ...over,
  };
};

describe('backupInstant', () => {
  test('reads the UTC stamp the backup script writes into the key', () => {
    expect(backupInstant(dump('2026-09-19T06:30:00Z'))).toBe(Date.parse('2026-09-19T06:30:00Z'));
  });

  test('a dump re-uploaded today is dated by its CONTENT, not by LastModified', () => {
    // This is the case that makes min() rather than "prefer LastModified" the
    // right rule. A bucket migration, a replication rule or a plain copy
    // rewrites LastModified to now while the bytes describe a filesystem as it
    // was months ago. Reporting that as a fresh backup would be a lie of
    // exactly the kind this check exists to prevent.
    const migrated = dump('2026-03-01T00:00:00Z', { modifiedAt: new Date(NOW) });
    expect(backupInstant(migrated)).toBe(Date.parse('2026-03-01T00:00:00Z'));
  });

  test('an object whose key carries no stamp falls back to LastModified', () => {
    const odd: BackupObject = { key: `${PREFIX}/legacy.dump.json.gz`, sizeBytes: 10, modifiedAt: new Date(NOW - H) };
    expect(backupInstant(odd)).toBe(NOW - H);
  });

  test('an object with neither a stamp nor a LastModified has no instant at all', () => {
    expect(backupInstant({ key: `${PREFIX}/legacy.dump.json.gz`, sizeBytes: 10, modifiedAt: null })).toBeNull();
  });
});

describe('newestBackup', () => {
  test('picks the most recent dump and ignores the checksum sidecars', () => {
    const objects: BackupObject[] = [
      dump('2026-09-18T06:00:00Z'),
      dump('2026-09-19T06:00:00Z'),
      dump('2026-09-17T06:00:00Z'),
      // The sidecar is newer than every dump. Counting it would report the
      // backup as fresh whenever the checksum uploaded and the dump did not.
      { key: `${PREFIX}/20260919T110000Z-allen-metal.dump.json.gz.sha256`, sizeBytes: 70, modifiedAt: new Date(NOW) },
    ];
    expect(newestBackup(objects)?.key).toContain('20260919T060000Z');
  });

  test('a zero-byte object is not a backup', () => {
    const objects = [dump('2026-09-19T06:00:00Z', { sizeBytes: 0 }), dump('2026-09-18T06:00:00Z')];
    expect(newestBackup(objects)?.key).toContain('20260918T060000Z');
  });

  test('an empty prefix has no newest backup', () => {
    expect(newestBackup([])).toBeNull();
  });
});

describe('evaluateBackupFreshness', () => {
  test('FRESH: a dump inside the ceiling is healthy and reports its age', () => {
    const v = evaluateBackupFreshness(newestBackup([dump('2026-09-19T06:00:00Z')]), NOW, 26);
    expect(v.status).toBe('healthy');
    expect(v.age_hours).toBe(6);
    expect(v.newest_at).toBe('2026-09-19T06:00:00.000Z');
  });

  test('FRESH: exactly at the ceiling is still healthy — the boundary is not an outage', () => {
    const v = evaluateBackupFreshness(newestBackup([dump('2026-09-18T10:00:00Z')]), NOW, 26);
    expect(v.status).toBe('healthy');
    expect(v.age_hours).toBe(26);
  });

  test('STALE: one second past the ceiling is stale, and says so in hours', () => {
    const v = evaluateBackupFreshness(newestBackup([dump('2026-09-18T09:00:00Z')]), NOW, 26);
    expect(v.status).toBe('stale');
    expect(v.age_hours).toBe(27);
    expect(v.detail).toContain('27.0h old');
    expect(v.detail).toContain('26h ceiling');
  });

  test('MISSING: an empty backup prefix is not "healthy, age unknown"', () => {
    const v = evaluateBackupFreshness(null, NOW, 26);
    expect(v.status).toBe('missing');
    expect(v.age_hours).toBeNull();
    // The consequence has to be in the message. "No backups found" reads like
    // housekeeping; this is the sentence that gets someone out of bed.
    expect(v.detail).toContain('not recoverable');
  });

  test('CLOCK SKEW: a dump stamped in the future is unproven, never healthy', () => {
    // A backup host whose clock runs ahead produces a negative age, which every
    // naive `age > max` comparison reports as perfectly fresh. A stopped backup
    // could then hide behind a broken clock indefinitely.
    const ahead = new Date(NOW + BACKUP_CLOCK_SKEW_TOLERANCE_MS + 60_000).toISOString();
    const v = evaluateBackupFreshness(newestBackup([dump(ahead)]), NOW, 26);
    expect(v.status).toBe('skewed');
    expect(v.age_hours).toBeLessThan(0);
    expect(v.detail).toContain('cannot be trusted');
  });

  test('CLOCK SKEW: ordinary NTP drift inside the tolerance is still healthy', () => {
    const slightlyAhead = new Date(NOW + 60_000).toISOString();
    expect(evaluateBackupFreshness(newestBackup([dump(slightlyAhead)]), NOW, 26).status).toBe('healthy');
  });

  test('a ceiling of 0 reports the age without ever calling it stale', () => {
    const v = evaluateBackupFreshness(newestBackup([dump('2026-01-01T00:00:00Z')]), NOW, 0);
    expect(v.status).toBe('unconfigured');
    expect(v.age_hours).toBeGreaterThan(6000);
  });
});

describe('the alert does not outlive the problem', () => {
  beforeEach(() => resetJuicefsMetaBackupWatchForTest());

  const stale = evaluateBackupFreshness(newestBackup([dump('2026-09-01T00:00:00Z')]), NOW, 26);
  const healthy = evaluateBackupFreshness(newestBackup([dump('2026-09-19T06:00:00Z')]), NOW, 26);
  const missing = evaluateBackupFreshness(null, NOW, 26);

  test('pages once, then suppresses for an hour', () => {
    expect(shouldEscalateBackupFreshness(stale, NOW)).toBe(true);
    expect(shouldEscalateBackupFreshness(stale, NOW + 60_000)).toBe(false);
    expect(shouldEscalateBackupFreshness(stale, NOW + META_BACKUP_SUPPRESSION_MS + 1)).toBe(true);
  });

  test('THE REGRESSION THIS EXISTS FOR: a fixed backup stops paging immediately', () => {
    // `backup_stale` in this repo keeps firing for up to a full backoff
    // interval after the fix, because it reads a stored verdict. Here the
    // verdict is recomputed from the bucket every pass, and a healthy answer
    // drops the suppression rather than waiting for it to expire — so the next
    // failure is a fresh page and the fix is silent at once.
    expect(shouldEscalateBackupFreshness(stale, NOW)).toBe(true);
    expect(shouldEscalateBackupFreshness(healthy, NOW + 60_000)).toBe(false);
    expect(shouldEscalateBackupFreshness(stale, NOW + 120_000)).toBe(true);
  });

  test('missing and stale are different facts and each gets its own page', () => {
    expect(shouldEscalateBackupFreshness(stale, NOW)).toBe(true);
    expect(shouldEscalateBackupFreshness(missing, NOW + 1_000)).toBe(true);
  });

  test('"we could not look" never pages — an unreadable prefix is not a missing backup', () => {
    const unknown = evaluateBackupFreshness(null, NOW, 0);
    expect(unknown.status).toBe('unconfigured');
    expect(shouldEscalateBackupFreshness(unknown, NOW)).toBe(false);
  });
});

describe('where the backups are read from', () => {
  const KEYS = [
    'PT_JUICEFS_META_BACKUP_BUCKET', 'PT_JUICEFS_META_BACKUP_S3_ENDPOINT',
    'PT_JUICEFS_META_BACKUP_S3_ACCESS_KEY', 'PT_JUICEFS_META_BACKUP_S3_SECRET_KEY',
    'PT_JUICEFS_META_BACKUP_PREFIX', 'PT_JUICEFS_META_BACKUP_S3_REGION',
  ] as const;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  });

  const restore = () => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]!; } };

  test('unconfigured is null, not a guess at the CAS bucket', () => {
    // Falling back to PT_S3_* would list the template/backup bucket, find no
    // dumps there, and report `missing` about a filesystem whose backups are
    // fine — while also handing one credential reach over both namespaces.
    process.env.PT_S3_BUCKET = 'platinum-local-storage';
    process.env.PT_S3_ENDPOINT = 's3.fr-par.scw.cloud';
    process.env.PT_S3_ACCESS_KEY = 'a';
    process.env.PT_S3_SECRET_KEY = 'b';
    expect(metaBackupLocation()).toBeNull();
    restore();
  });

  test('a full configuration normalises the endpoint and strips prefix slashes', () => {
    process.env.PT_JUICEFS_META_BACKUP_BUCKET = 'platinum-storage-bench-disposable';
    process.env.PT_JUICEFS_META_BACKUP_S3_ENDPOINT = 's3.fr-par.scw.cloud';
    process.env.PT_JUICEFS_META_BACKUP_S3_ACCESS_KEY = 'a';
    process.env.PT_JUICEFS_META_BACKUP_S3_SECRET_KEY = 'b';
    process.env.PT_JUICEFS_META_BACKUP_S3_REGION = 'fr-par';
    process.env.PT_JUICEFS_META_BACKUP_PREFIX = '/platinum-dev-juicefs-meta-backups/';
    const where = metaBackupLocation()!;
    expect(where.cfg.endpoint).toBe('https://s3.fr-par.scw.cloud');
    expect(where.cfg.region).toBe('fr-par');
    expect(where.prefix).toBe('platinum-dev-juicefs-meta-backups');
    restore();
  });
});

describe('limits.juicefs_meta_backup_max_age_hours', () => {
  test('is registered, numeric, and reachable through the K constant', () => {
    expect(K.JUICEFS_META_BACKUP_MAX_AGE_HOURS).toBe('limits.juicefs_meta_backup_max_age_hours');
    const def = REGISTRY[K.JUICEFS_META_BACKUP_MAX_AGE_HOURS];
    expect(def).toBeDefined();
    expect(def.type).toBe('number');
    expect(def.category).toBe('limits');
  });

  test('the default leaves room for one missed 6h run and pages on two', () => {
    // The timer is OnUnitActiveSec=6h with RandomizedDelaySec=10min. A ceiling
    // at or below 12h would page every time a single run was skipped by a
    // reboot; 26h means two consecutive misses, which is a real fault.
    const def = REGISTRY[K.JUICEFS_META_BACKUP_MAX_AGE_HOURS];
    expect(def.default).toBeGreaterThan(12);
    expect(def.default).toBeLessThanOrEqual(48);
  });

  test('rejects values outside its bounds and accepts the disable sentinel', () => {
    const key = K.JUICEFS_META_BACKUP_MAX_AGE_HOURS;
    expect(configValidationError(REGISTRY[key], 26)).toBeNull();
    expect(configValidationError(REGISTRY[key], 0)).toBeNull();
    expect(configValidationError(REGISTRY[key], -1)).not.toBeNull();
    expect(configValidationError(REGISTRY[key], 100_000)).not.toBeNull();
    expect(configValidationError(REGISTRY[key], 'soon')).not.toBeNull();
  });
});
