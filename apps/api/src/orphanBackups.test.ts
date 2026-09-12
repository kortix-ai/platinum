// Fences for the orphan-backup inventory (2026-08-13).
//
// The population these guard is real: 99 objects under prod/backups/, 230.28
// GiB, with no sandboxes row at all — measured read-only against prod and
// identical, id for id, to Kortix's evidence list.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  backupPrefixesFor,
  classifyBackupObjects, sandboxIdFromBackupKey, selectReapable,
  specFromSizeClasses, ORPHAN_RETENTION_DAYS,
} from './orphanBackups';

const obj = (key: string, sizeBytes = 1) => ({ key, sizeBytes, modifiedAt: new Date('2026-06-19T01:16:54Z') });
const A = 'prod/backups/sbx_01KVEKR55DK1884QKTJJEKR4J6.tar.zst';
const B = 'prod/backups/sbx_01KWJ6FNCZPRM4BH8AD06F1QQ0.tar.zst';

test('an object whose sandbox row exists is never an orphan', () => {
  const r = classifyBackupObjects([obj(A)], new Set(['sbx_01KVEKR55DK1884QKTJJEKR4J6']), new Set());
  expect(r.orphans).toEqual([]);
  expect(r.claimed).toBe(1);
});

test('an object no row names, by id or by key, is an orphan', () => {
  const r = classifyBackupObjects([obj(A, 4_486_673_891)], new Set(['sbx_someoneelse']), new Set());
  expect(r.orphans.map(o => o.sandboxId)).toEqual(['sbx_01KVEKR55DK1884QKTJJEKR4J6']);
  expect(r.orphans[0].sizeBytes).toBe(4_486_673_891);
});

// Measured on prod: 2 objects under prod/backups/ are referenced by a row whose
// id is NOT the key's basename. Classifying on the basename alone would have
// called those 2 LIVE backups orphans and offered them to the reaper.
test('a row that points at the key protects it even when the basename is another id', () => {
  const r = classifyBackupObjects([obj(A)], new Set(['sbx_01KWJ6FNCZPRM4BH8AD06F1QQ0']), new Set([A]));
  expect(r.orphans).toEqual([]);
  expect(r.claimed).toBe(1);
});

// The catastrophe this whole file exists to make unrepresentable.
// infra/scripts/cleanup-orphans.sh built its live set from
// `sudo -u postgres psql -d platinum`, which on the prod CP fails with
// "sudo: unknown user postgres" (measured). An empty live set there means
// "delete everything": 2321 backups + 2333 archives, ~10.4 TB, from a bucket
// with versioning never enabled.
test('an empty live-id set classifies NOTHING as an orphan', () => {
  const r = classifyBackupObjects([obj(A), obj(B)], new Set(), new Set());
  expect(r.orphans).toEqual([]);
  expect(r.claimed).toBe(2);
});

test('a key that does not name a sandbox is never a candidate', () => {
  const r = classifyBackupObjects([obj('prod/backups/README.txt')], new Set(['sbx_x']), new Set());
  expect(r.orphans).toEqual([]);
  expect(r.unrecognized).toBe(1);
  expect(sandboxIdFromBackupKey('prod/backups/README.txt')).toBeNull();
  expect(sandboxIdFromBackupKey(A)).toBe('sbx_01KVEKR55DK1884QKTJJEKR4J6');
});

const now = Date.parse('2026-08-13T00:00:00Z');
const day = 86_400_000;
const row = (over: Partial<any> = {}) => ({
  s3Key: A, sandboxId: 'sbx_a', sizeBytes: 1, orgId: null,
  firstSeenAt: new Date(now - 31 * day), adoptedAt: null, reapedAt: null, ...over,
});

test('an orphan first seen inside the retention window is not reapable', () => {
  expect(selectReapable([row({ firstSeenAt: new Date(now - (ORPHAN_RETENTION_DAYS - 1) * day) })], now)).toEqual([]);
  expect(selectReapable([row({ firstSeenAt: new Date(now - (ORPHAN_RETENTION_DAYS + 1) * day) })], now)).toHaveLength(1);
});

// The clock has to be first-seen, not the object's age. Every one of the 99 is
// older than 30 days as an OBJECT (oldest LastModified 2026-06-19) while 32 of
// them were orphaned this week — ageing off LastModified would delete a June
// backup that lost its row on Tuesday.
test('a freshly recorded orphan is held even when the object itself is ancient', () => {
  expect(selectReapable([row({ firstSeenAt: new Date(now - 1 * day) })], now)).toEqual([]);
});

test('adopted and already-reaped orphans are never reapable', () => {
  expect(selectReapable([row({ adoptedAt: new Date(now) })], now)).toEqual([]);
  expect(selectReapable([row({ reapedAt: new Date(now) })], now)).toEqual([]);
});

test('retention matches what a tombstoned row already buys its object', () => {
  // reconciler.ts purges soft-deleted rows (and reaps their S3 keys) at
  // deleted_at < NOW() - INTERVAL '30 days'. A destroyed row must not make its
  // backup more disposable than a tombstoned one.
  expect(ORPHAN_RETENTION_DAYS).toBe(30);
});

test('cpu/ram/disk are recovered from the surviving billing size_class', () => {
  // Exactly the classes prod returned for the 99 orphans.
  expect(specFromSizeClasses(['cpu', 'ram_gib', '6vcpu_12288mb_40gb'])).toEqual({ cpu: 6, ramMb: 12288, diskGb: 40 });
  expect(specFromSizeClasses(['2vcpu_4096mb_20gb'])).toEqual({ cpu: 2, ramMb: 4096, diskGb: 20 });
  expect(specFromSizeClasses(['cpu', 'ram_gib', 'storage', null])).toBeNull();
});

const code = (path: string, comment: RegExp) =>
  readFileSync(new URL(path, import.meta.url), 'utf8').split('\n').filter(l => !comment.test(l)).join('\n');

test('GUARD: nothing deletes an orphan on a timer — the reaper has no automatic caller', () => {
  for (const f of ['./reconciler.ts', './casGC.ts', './sweepFailed.ts']) {
    expect(code(f, /^\s*(\/\/|\*|\/\*)/).includes('reapOrphanBackups'), `${f} calls the orphan reaper`).toBe(false);
  }
});

test('GUARD: cleanup-orphans.sh no longer deletes S3 objects blind', () => {
  const sh = code('../../../infra/scripts/cleanup-orphans.sh', /^\s*#/);
  expect(/s3 rm|delete-object|s3api\s+delete/.test(sh), 'the unguarded S3 delete is back').toBe(false);
  // The empty-keep-list refusal is the whole reason the template stage is safe.
  expect(sh.includes('refusing:')).toBe(true);
});

test('GUARD: adopt proves the org and never takes one from the caller', () => {
  const src = code('./orphanBackups.ts', /^\s*(\/\/|\*|\/\*)/);
  const adopt = src.slice(src.indexOf('export async function adoptOrphanBackup'));
  expect(/orgId\s*[:?]/.test(adopt.slice(0, adopt.indexOf('}: {') + 400).split('Promise<AdoptResult>')[0]),
    'adopt accepts an orgId argument').toBe(false);
  expect(adopt.includes('FROM billing_events'), 'adopt no longer proves the org from billing_events').toBe(true);
  // state 'failed-start' would be hard-deleted again 24 h later by the very
  // purge that orphaned the object in the first place.
  expect(/'failed-start'/.test(adopt), "adopt writes a row the failed-start purge will destroy").toBe(false);
  expect(adopt.includes('deleted_at'), 'the adopted row must be a tombstone restore-from-backup accepts').toBe(true);
});

// THE SCAN LOOKS WHERE HOSTS WROTE, NOT ONLY WHERE THIS CONTROL PLANE WOULD.
// Dev measured 2026-09-05: PT_S3_PREFIX=dev on the CP, hosts writing prod/backups/
// on the same bucket — 196 objects, 117 GB, invisible to a scan of dev/backups/.
test('a prefix hosts reported in backup_s3_key is scanned alongside the control plane\'s own', () => {
  const got = backupPrefixesFor({ prefix: 'dev' }, ['prod/backups/sbx_01A.tar.zst', 'prod/backups/sbx_01B.tar.zst', null, undefined]);
  expect(got.sort()).toEqual(['dev/backups/', 'prod/backups/']);
});
test('when hosts and control plane agree there is exactly one prefix — nothing is scanned twice', () => {
  expect(backupPrefixesFor({ prefix: 'prod' }, ['prod/backups/sbx_01A.tar.zst'])).toEqual(['prod/backups/']);
  expect(backupPrefixesFor({ prefix: '' }, ['backups/sbx_01A.tar.zst'])).toEqual(['backups/']);
});
test('a reported key that is not a backups/ object adds no prefix — a stray column value cannot widen the sweep', () => {
  expect(backupPrefixesFor({ prefix: 'dev' }, ['snapshots/vms/sbx_01A/x', 'garbage', 'prod/backups/'])).toEqual(['dev/backups/']);
});
