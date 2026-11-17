// The storage-leak reapers' selection rules, stated as rows and listings
// rather than arranged in a database (the int file drives the SQL). Every
// predicate that can turn "keep" into "delete" has a case that proves it keeps.
import { test, expect, describe, afterEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  FOREIGN_OBJECT_KEY, GENERATION_FILES, KEYS, MODE_KEY, REAPERS, keyOwnedBy, tombstoneObjectsToReap,
  backupBehindTarballDecision, parseVmsKey, generationDirOf, generationReapDecision, buildContextDecision, CONTEXT_REF_PATTERN,
  templateDirDecision, ulidTimeMs, normEtag, reapMode, runListingSweep, newResult, storageLeakReapPass,
  __setPagePaceForTest, __resetMemoryCursorsForTest, type TombstoneRow, type GenRow, type SweepSpec, type GroupPlan,
} from './storageLeakReap';
import { REGISTRY, K } from './config';
import { FakeBucket } from './test/fakeBucket';
import { mintBuildContextKey } from './buildContextKey';

const HERE = import.meta.dir;
const H = 3_600_000;
const DAY = 24 * H;
const NOW = Date.UTC(2026, 10, 5, 12, 0, 0);

// ── shipped OFF ──────────────────────────────────────────────────────────────

describe('every reaper ships OFF', () => {
  test('each mode knob defaults to off, and only off | dry_run | apply validate', () => {
    for (const key of Object.values(MODE_KEY)) {
      const def = REGISTRY[key];
      expect(def, key).toBeDefined();
      expect(def.default, `${key} must default to off: merging must change no object`).toBe('off');
      expect(def.validate?.('apply')).toBeNull();
      expect(def.validate?.('dry_run')).toBeNull();
      expect(def.validate?.('off')).toBeNull();
      expect(def.validate?.('on')).not.toBeNull();
      expect(def.validate?.(true)).not.toBeNull();
    }
    expect(Object.keys(MODE_KEY).sort()).toEqual(Object.keys(REAPERS).sort());
  });

  test("the module's own key names are config.K's, and every one is registered", () => {
    for (const [name, key] of Object.entries(KEYS)) {
      expect((K as any)[name], name).toBe(key);
      expect(REGISTRY[key], key).toBeDefined();
    }
  });

  test('the per-pass cap is small by default', () => {
    expect(REGISTRY[K.LEAK_REAP_MAX_OBJECTS_PER_PASS].default).toBe(200);
    expect(REGISTRY[K.LEAK_REAP_MAX_OBJECTS_PER_PASS].min).toBeGreaterThanOrEqual(1);
  });

  test('with the shipped config the pass runs no reaper at all', async () => {
    const ran: string[] = [];
    const spy = (name: string) => async () => { ran.push(name); throw new Error('must not run'); };
    const reapers = Object.fromEntries(Object.keys(REAPERS).map((n) => [n, spy(n)]));
    const out = await storageLeakReapPass({ reapers: reapers as any });
    expect(ran).toEqual([]);
    expect(out).toEqual([]);
    for (const key of Object.values(MODE_KEY)) expect(reapMode(key)).toBe('off');
  });

  test('the knobs keep the floors the safety windows need', () => {
    expect(REGISTRY[K.UNRESTORABLE_BACKUP_GRACE_H].default).toBe(24);
    expect(REGISTRY[K.UNRESTORABLE_BACKUP_GRACE_H].min).toBeGreaterThanOrEqual(1);
    expect(REGISTRY[K.SNAPSHOT_GENERATION_MIN_AGE_H].default).toBe(48);
    expect(REGISTRY[K.SNAPSHOT_GENERATION_MIN_AGE_H].min).toBeGreaterThanOrEqual(24);
    expect(REGISTRY[K.BUILD_CONTEXT_MAX_AGE_DAYS].default).toBe(14);
    expect(REGISTRY[K.ORPHAN_TEMPLATE_DIR_MIN_AGE_DAYS].default).toBe(14);
  });
});

// ── wiring ───────────────────────────────────────────────────────────────────

describe('a reaper that nothing calls is a comment', () => {
  const src = (f: string) => readFileSync(join(HERE, f), 'utf8');

  test('the hourly storage-reclaim loop runs the leak pass', () => {
    const mod = src('storageReclaim.ts');
    const tick = mod.slice(mod.indexOf('export function startStorageReclaimLoop'));
    expect(tick).toContain('anyLeakReaperOn()');
    expect(tick).toContain('await storageLeakReapPass()');
  });

  test('the pass runs all five reapers', () => {
    expect(Object.keys(REAPERS).sort()).toEqual([
      'backups_behind_tarball', 'build_contexts', 'orphan_template_dirs', 'snapshot_generations', 'unrestorable_tombstones',
    ]);
  });

  test('an operator can dry-run each one', () => {
    expect(src('api/admin.ts')).toContain(".post('/storage-leaks/reap'");
  });

  test('the foreign-key read states the index predicate verbatim', () => {
    // Drift here turns a scan of a near-empty index into a heap scan of
    // sandboxes on every pass.
    const mig = readFileSync(join(HERE, '../migrations/2026-11-05-sandboxes-storage-reap-indexes.sql'), 'utf8');
    expect(mig).toContain(` WHERE ${FOREIGN_OBJECT_KEY};`);
  });
});

// ── 1. unrestorable tombstones ───────────────────────────────────────────────

const tomb = (o: Partial<TombstoneRow> = {}): TombstoneRow => ({
  id: 'sbx_A', deletedAtMs: NOW - 2 * DAY, hasError: false, ledgerHadError: false,
  backupKey: 'prod/backups/sbx_A.tar.zst', backupBucket: 'b', backupEtag: 'e1', backupSize: 10,
  archiveKey: 'prod/archives/sbx_A.tar.zst', archiveBucket: null, archiveEtag: null, archiveSize: 20,
  ...o,
});
const tctx = { bucket: 'b', foreign: new Set<string>(), nowMs: NOW, graceH: 24 };

describe('unrestorable tombstones', () => {
  test('a user-deleted row past the grace loses its backup and its archive', () => {
    const p = tombstoneObjectsToReap(tomb(), tctx);
    expect(p.reap.map((x) => x.kind)).toEqual(['backup', 'archive']);
    expect(p.keep).toEqual([]);
  });

  test('a RECOVERABLE tombstone keeps everything (row error, or ledger error)', () => {
    expect(tombstoneObjectsToReap(tomb({ hasError: true }), tctx).reap).toEqual([]);
    expect(tombstoneObjectsToReap(tomb({ ledgerHadError: true }), tctx).reap).toEqual([]);
    expect(tombstoneObjectsToReap(tomb({ hasError: true }), tctx).keep[0].why).toBe('recoverable-tombstone');
  });

  test('inside the grace window nothing goes', () => {
    const p = tombstoneObjectsToReap(tomb({ deletedAtMs: NOW - 23 * H }), tctx);
    expect(p.reap).toEqual([]);
    expect(p.keep.every((k) => k.why === 'in-grace')).toBe(true);
    expect(tombstoneObjectsToReap(tomb({ deletedAtMs: NaN }), tctx).reap).toEqual([]);
  });

  test("a key that is not the row's own object is kept", () => {
    const p = tombstoneObjectsToReap(tomb({ backupKey: 'prod/backups/sbx_OTHER.tar.zst' }), tctx);
    expect(p.reap.map((x) => x.kind)).toEqual(['archive']);
    expect(p.keep).toEqual([{ kind: 'backup', why: 'key-not-owned' }]);
  });

  test('another bucket is kept', () => {
    expect(tombstoneObjectsToReap(tomb({ backupBucket: 'us-bucket' }), tctx).keep).toEqual([{ kind: 'backup', why: 'bucket-mismatch' }]);
  });

  test('a key another row also names is kept', () => {
    const p = tombstoneObjectsToReap(tomb(), { ...tctx, foreign: new Set(['prod/backups/sbx_A.tar.zst']) });
    expect(p.keep).toEqual([{ kind: 'backup', why: 'key-shared' }]);
  });

  test('keyOwnedBy: the exact host shape only', () => {
    expect(keyOwnedBy('prod/backups/sbx_A.tar.zst', 'sbx_A', 'backups')).toBe(true);
    expect(keyOwnedBy('backups/sbx_A.tar.zst', 'sbx_A', 'backups')).toBe(true);
    expect(keyOwnedBy('prod/backups/xsbx_A.tar.zst', 'sbx_A', 'backups')).toBe(false);
    expect(keyOwnedBy('prod/archives/sbx_A.tar.zst', 'sbx_A', 'backups')).toBe(false);
    expect(keyOwnedBy('prod/backups/sbx_A.tar.zst.bak', 'sbx_A', 'backups')).toBe(false);
    expect(keyOwnedBy(null, 'sbx_A', 'backups')).toBe(false);
  });
});

// ── 2. backups behind a tarball ──────────────────────────────────────────────

const arch = {
  id: 'sbx_B', backupKey: 'prod/backups/sbx_B.tar.zst', backupBucket: null, backupSize: 5,
  archiveKey: 'prod/archives/sbx_B.tar.zst', archiveBucket: 'b', archiveEtag: '"t1"', lastBackupAtMs: NOW - 3 * DAY,
};
const tarball = { state: 'present' as const, size: 99, etag: 't1', lastModifiedMs: NOW - 2 * DAY };
const actx = { bucket: 'b', foreign: new Set<string>() };

describe('the backup of an archived box behind its tarball', () => {
  test('a tarball written after the last backup, matching its ETag, frees the backup', () => {
    expect(backupBehindTarballDecision(arch, tarball, actx)).toEqual({ reap: true });
    // No recorded ETag: the HEAD proof stands on presence, size and age.
    expect(backupBehindTarballDecision({ ...arch, archiveEtag: null }, tarball, actx)).toEqual({ reap: true });
  });

  test('an OLDER tarball (a stale key from an earlier archive) keeps the backup', () => {
    expect(backupBehindTarballDecision(arch, { ...tarball, lastModifiedMs: NOW - 4 * DAY }, actx))
      .toEqual({ reap: false, why: 'tarball-older-than-backup' });
    expect(backupBehindTarballDecision(arch, { ...tarball, lastModifiedMs: arch.lastBackupAtMs }, actx).reap).toBe(false);
  });

  test('a tarball that is missing, unverifiable, empty, different or undated keeps the backup', () => {
    expect(backupBehindTarballDecision(arch, { state: 'missing' }, actx)).toEqual({ reap: false, why: 'tarball-missing' });
    expect(backupBehindTarballDecision(arch, { state: 'error', error: 'x' }, actx)).toEqual({ reap: false, why: 'tarball-unverifiable' });
    expect(backupBehindTarballDecision(arch, { ...tarball, size: 0 }, actx)).toEqual({ reap: false, why: 'tarball-empty' });
    expect(backupBehindTarballDecision(arch, { ...tarball, etag: 't2' }, actx)).toEqual({ reap: false, why: 'tarball-etag-mismatch' });
    expect(backupBehindTarballDecision(arch, { ...tarball, lastModifiedMs: NaN }, actx)).toEqual({ reap: false, why: 'tarball-age-unknown' });
  });

  test('keys, buckets, sharing and an unknown backup time keep it too', () => {
    expect(backupBehindTarballDecision({ ...arch, backupKey: 'prod/backups/sbx_X.tar.zst' }, tarball, actx).reap).toBe(false);
    expect(backupBehindTarballDecision({ ...arch, archiveKey: 'prod/archives/sbx_X.tar.zst' }, tarball, actx).reap).toBe(false);
    expect(backupBehindTarballDecision({ ...arch, backupBucket: 'other' }, tarball, actx)).toEqual({ reap: false, why: 'bucket-mismatch' });
    expect(backupBehindTarballDecision({ ...arch, archiveBucket: 'other' }, tarball, actx)).toEqual({ reap: false, why: 'bucket-mismatch' });
    expect(backupBehindTarballDecision(arch, tarball, { ...actx, foreign: new Set([arch.backupKey]) }).reap).toBe(false);
    expect(backupBehindTarballDecision({ ...arch, lastBackupAtMs: NaN }, tarball, actx)).toEqual({ reap: false, why: 'no-backup-time' });
  });

  test('normEtag: quotes and XML escapes do not make two equal tags differ', () => {
    expect(normEtag('"abc"')).toBe('abc');
    expect(normEtag('&#34;abc&#34;')).toBe('abc');
    expect(normEtag('&quot;abc-3&quot;')).toBe('abc-3');
    expect(normEtag('')).toBeNull();
    expect(normEtag(null)).toBeNull();
  });
});

// ── 3. snapshot generations ──────────────────────────────────────────────────

const LP = 'prod/vms/';
const gen = (ms: number, n = 'a') => `${ms}-${n.repeat(32)}`;
const G1 = gen(NOW - 10 * DAY, 'a'), G2 = gen(NOW - 9 * DAY, 'b'), G3 = gen(NOW - 8 * DAY, 'c'), G4 = gen(NOW - 5 * DAY, 'd');
const live = (o: Partial<GenRow> = {}): GenRow => ({
  id: 'sbx_C', deletedAtMs: null, hasError: false, snapGeneration: G3, snapBucket: 'b',
  refKeys: [`prod/vms/sbx_C/generations/${G3}/rootfs.manifest`], ...o,
});
const gctx = { bucket: 'b', inflight: new Set<string>(), nowMs: NOW, graceH: 24 };

describe('snapshot generations', () => {
  test('parseVmsKey: the host layout, and nothing else', () => {
    expect(parseVmsKey(`${LP}sbx_C/generations/${G1}/rootfs.manifest`, LP)).toEqual({ sbx: 'sbx_C', gen: G1, genMs: NOW - 10 * DAY, file: 'rootfs.manifest' });
    expect(parseVmsKey(`${LP}sbx_C/rootfs.manifest`, LP)).toBeNull();                 // legacy flat key
    expect(parseVmsKey(`${LP}sbx_C/generations/notagen/rootfs.manifest`, LP)).toBeNull();
    expect(parseVmsKey(`${LP}sbx_C/generations/${G1}/sub/x`, LP)).toBeNull();
    expect(parseVmsKey(`${LP}../generations/${G1}/x`, LP)).toBeNull();
    expect(parseVmsKey(`other/vms/sbx_C/generations/${G1}/x`, LP)).toBeNull();
    expect([...GENERATION_FILES].sort()).toEqual(['memory.manifest', 'resume-v2.json', 'rootfs.manifest', 'sidecar.tar']);
  });

  test('generationDirOf groups EVERY key under a generation, known or not', () => {
    expect(generationDirOf(`${LP}sbx_C/generations/${G1}/rootfs.manifest`, LP)).toBe(`sbx_C/generations/${G1}`);
    expect(generationDirOf(`${LP}sbx_C/generations/${G1}/sub/junk`, LP)).toBe(`sbx_C/generations/${G1}`);
    expect(generationDirOf(`${LP}sbx_C/rootfs.manifest`, LP)).toBeNull();
  });

  test('live row: an OLDER generation goes; the current one and a newer one stay', () => {
    expect(generationReapDecision({ sbx: 'sbx_C', gen: G1 }, live(), undefined, gctx)).toEqual({ reap: true, why: 'superseded' });
    expect(generationReapDecision({ sbx: 'sbx_C', gen: G2 }, live(), undefined, gctx)).toEqual({ reap: true, why: 'superseded' });
    expect(generationReapDecision({ sbx: 'sbx_C', gen: G3 }, live(), undefined, gctx)).toEqual({ reap: false, why: 'current' });
    expect(generationReapDecision({ sbx: 'sbx_C', gen: G4 }, live(), undefined, gctx)).toEqual({ reap: false, why: 'newer-than-current' });
  });

  test('live row: a ref key under the generation protects it even if the generation column disagrees', () => {
    const row = live({ snapGeneration: G3, refKeys: [`prod/vms/sbx_C/generations/${G1}/memory.manifest`] });
    expect(generationReapDecision({ sbx: 'sbx_C', gen: G1 }, row, undefined, gctx)).toEqual({ reap: false, why: 'current' });
  });

  test('live row with no parseable current generation keeps everything', () => {
    expect(generationReapDecision({ sbx: 'sbx_C', gen: G1 }, live({ snapGeneration: null, refKeys: [] }), undefined, gctx).reap).toBe(false);
    expect(generationReapDecision({ sbx: 'sbx_C', gen: G1 }, live({ snapGeneration: 'legacy' }), undefined, gctx).reap).toBe(false);
  });

  test('a generation an unfinished host command names is kept, whatever else holds', () => {
    const inflight = new Set([`sbx_C/${G1}`]);
    expect(generationReapDecision({ sbx: 'sbx_C', gen: G1 }, live(), undefined, { ...gctx, inflight })).toEqual({ reap: false, why: 'in-flight' });
    expect(generationReapDecision({ sbx: 'sbx_C', gen: G1 }, undefined, { exists: true, hadError: false }, { ...gctx, inflight }).reap).toBe(false);
  });

  test('another bucket keeps the row whole', () => {
    expect(generationReapDecision({ sbx: 'sbx_C', gen: G1 }, live({ snapBucket: 'us' }), undefined, gctx)).toEqual({ reap: false, why: 'bucket-mismatch' });
  });

  test('deleted row: unrecoverable past the grace loses every generation, current included', () => {
    const del = live({ deletedAtMs: NOW - 2 * DAY });
    expect(generationReapDecision({ sbx: 'sbx_C', gen: G3 }, del, undefined, gctx)).toEqual({ reap: true, why: 'deleted' });
    expect(generationReapDecision({ sbx: 'sbx_C', gen: G4 }, del, undefined, gctx)).toEqual({ reap: true, why: 'deleted' });
  });

  test('deleted row: in grace, or recoverable (row or ledger), keeps everything', () => {
    expect(generationReapDecision({ sbx: 'sbx_C', gen: G1 }, live({ deletedAtMs: NOW - 2 * H }), undefined, gctx).reap).toBe(false);
    expect(generationReapDecision({ sbx: 'sbx_C', gen: G1 }, live({ deletedAtMs: NOW - 2 * DAY, hasError: true }), undefined, gctx))
      .toEqual({ reap: false, why: 'recoverable-tombstone' });
    expect(generationReapDecision({ sbx: 'sbx_C', gen: G1 }, live({ deletedAtMs: NOW - 2 * DAY }), { exists: true, hadError: true }, gctx))
      .toEqual({ reap: false, why: 'recoverable-tombstone' });
  });

  test('no row: reaped only on the deletion ledger\'s proof that THIS database deleted it', () => {
    expect(generationReapDecision({ sbx: 'sbx_C', gen: G1 }, undefined, { exists: true, hadError: false }, gctx)).toEqual({ reap: true, why: 'hard-deleted' });
    expect(generationReapDecision({ sbx: 'sbx_C', gen: G1 }, undefined, undefined, gctx)).toEqual({ reap: false, why: 'no-row-no-ledger' });
  });
});

// ── 4. build contexts ────────────────────────────────────────────────────────

const ulidAt = (ms: number) => {
  const A = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let t = ms, s = '';
  for (let i = 0; i < 10; i++) { s = A[t % 32] + s; t = Math.floor(t / 32); }
  return s + 'ABCDEFGHJKMNPQRS';
};

describe('build contexts', () => {
  test('ulidTimeMs decodes a ULID and refuses anything else', () => {
    expect(ulidTimeMs(ulidAt(NOW))).toBe(NOW);
    expect(Number.isNaN(ulidTimeMs('not-a-ulid'))).toBe(true);
  });

  const old = { key: `build-contexts/${ulidAt(NOW - 20 * DAY)}.tar.gz`, size: 80e6, lastModifiedMs: NOW - 20 * DAY };
  const c = { nowMs: NOW, maxAgeDays: 14 };
  test('an old, unreferenced context goes', () => {
    expect(buildContextDecision(old, new Set(), c)).toEqual({ reap: true });
  });
  test('young by its ULID or by its LastModified stays', () => {
    expect(buildContextDecision({ ...old, key: `build-contexts/${ulidAt(NOW - 2 * DAY)}.tar.gz` }, new Set(), c).reap).toBe(false);
    expect(buildContextDecision({ ...old, lastModifiedMs: NOW - DAY }, new Set(), c).reap).toBe(false);
    expect(buildContextDecision({ ...old, lastModifiedMs: NaN }, new Set(), c).reap).toBe(false);
  });
  test('a referenced or unparseable context stays', () => {
    expect(buildContextDecision(old, new Set([old.key]), c)).toEqual({ reap: false, why: 'referenced' });
    expect(buildContextDecision({ ...old, key: 'build-contexts/custom-name.tar.gz' }, new Set(), c)).toEqual({ reap: false, why: 'unparseable' });
    expect(buildContextDecision({ ...old, key: 'build-contexts/sub/x.tar.gz' }, new Set(), c).reap).toBe(false);
  });

  // Presign mints build-contexts/<ulid>-<16 hex>.tar.gz now (buildContextKey.ts).
  const tagged = { ...old, key: mintBuildContextKey('org_a', ulidAt(NOW - 20 * DAY)) };
  test('an org-tagged key is read like an untagged one: old and unreferenced goes, young or referenced stays', () => {
    expect(tagged.key).toMatch(/^build-contexts\/[0-9A-HJKMNP-TV-Z]{26}-[0-9a-f]{16}\.tar\.gz$/);
    expect(buildContextDecision(tagged, new Set(), c)).toEqual({ reap: true });
    expect(buildContextDecision(tagged, new Set([tagged.key]), c)).toEqual({ reap: false, why: 'referenced' });
    const young = mintBuildContextKey('org_a', ulidAt(NOW - 2 * DAY));
    expect(buildContextDecision({ ...tagged, key: young }, new Set(), c)).toEqual({ reap: false, why: 'young' });
    expect(buildContextDecision({ ...tagged, lastModifiedMs: NOW - DAY }, new Set(), c)).toEqual({ reap: false, why: 'young' });
  });
  test('only the exact tag shape parses: 16 lowercase hex after one dash', () => {
    const id = ulidAt(NOW - 20 * DAY);
    for (const key of [
      `build-contexts/${id}-0123456789ABCDEF.tar.gz`, `build-contexts/${id}-0123456789abcde.tar.gz`,
      `build-contexts/${id}-0123456789abcdef0.tar.gz`, `build-contexts/${id}--0123456789abcdef.tar.gz`,
      `build-contexts/${id}-0123456789abcdef.tar`,
    ]) expect(buildContextDecision({ ...old, key }, new Set(), c)).toEqual({ reap: false, why: 'unparseable' });
  });
  test('the reference scan pulls a tagged key whole out of a host command payload and an app source', () => {
    const scan = (text: string) => [...text.matchAll(new RegExp(CONTEXT_REF_PATTERN, 'g'))].map((m) => m[1]);
    const legacy = `build-contexts/${ulidAt(NOW - 20 * DAY)}.tar.gz`;
    const build = JSON.stringify({ templateId: 'tpl_x', contextS3Key: tagged.key, dockerfile: 'Dockerfile' });
    expect(scan(build)).toEqual([tagged.key]);
    const patch = JSON.stringify({ files: [{ s3Key: tagged.key, guestPath: '/opt/a' }, { s3Key: legacy, guestPath: '/opt/b' }] });
    expect(scan(patch)).toEqual([tagged.key, legacy]);
    // The scan feeds refs; a key it found keeps its object.
    expect(buildContextDecision(tagged, new Set(scan(build)), c)).toEqual({ reap: false, why: 'referenced' });
  });
});

// ── 5. template dirs ─────────────────────────────────────────────────────────

describe('template dirs with no template', () => {
  const dir = `tpl_${ulidAt(NOW - 30 * DAY)}`;
  const objs = [{ key: `prod/templates/${dir}/manifest.json`, size: 1e6, lastModifiedMs: NOW - 30 * DAY }];
  const none = { rows: new Set<string>(), referencedDirs: new Set<string>() };
  const c = { nowMs: NOW, minAgeDays: 14 };
  test('an old dir with no row goes', () => {
    expect(templateDirDecision(dir, objs, none, c)).toEqual({ reap: true });
  });
  test('a dir with a row, a referenced dir, a young dir, a non-template name stay', () => {
    expect(templateDirDecision(dir, objs, { ...none, rows: new Set([dir]) }, c)).toEqual({ reap: false, why: 'template-exists' });
    expect(templateDirDecision(dir, objs, { ...none, referencedDirs: new Set([dir]) }, c)).toEqual({ reap: false, why: 'referenced' });
    expect(templateDirDecision(dir, [...objs, { ...objs[0], key: 'x', lastModifiedMs: NOW - DAY }], none, c).reap).toBe(false);
    expect(templateDirDecision(`tpl_${ulidAt(NOW - DAY)}`, objs, none, c)).toEqual({ reap: false, why: 'young' });
    expect(templateDirDecision('_kernel', objs, none, c)).toEqual({ reap: false, why: 'unparseable' });
  });
});

// ── the listing walk ─────────────────────────────────────────────────────────

describe('the listing walk', () => {
  afterEach(() => { __setPagePaceForTest(null); __resetMemoryCursorsForTest(); });

  // Groups by directory; plans to delete every object of a dir named del-*.
  const spec = (decided: string[][] = []): SweepSpec => ({
    name: 'test', listPrefix: 'p/', restMs: DAY,
    groupOf: (k) => k.split('/')[1],
    decide: async (groups) => {
      const m = new Map<string, GroupPlan>();
      for (const g of groups) {
        decided.push(g.objects.map((o) => o.key));
        if (g.id.startsWith('del-')) m.set(g.id, { del: g.objects });
      }
      return m;
    },
  });
  const fill = (b: FakeBucket, dirs: Record<string, number>) => {
    for (const [d, n] of Object.entries(dirs)) for (let i = 0; i < n; i++) b.put(`p/${d}/${String(i).padStart(4, '0')}`);
  };

  test('a group split across two pages is decided once, whole', async () => {
    __setPagePaceForTest(0);
    const b = new FakeBucket('b', '');
    fill(b, { 'del-a': 600, 'del-b': 600, 'keep-c': 10 });
    const decided: string[][] = [];
    const r = newResult('build_contexts', 'apply');
    await runListingSweep(b.env(), spec(decided), { mode: 'apply', maxObjects: 10_000, budgetMs: 60_000, cursor: 'none' }, r);
    const delB = decided.filter((g) => g[0].startsWith('p/del-b/'));
    expect(delB.length).toBe(1);
    expect(delB[0].length).toBe(600);
    expect(r.reaped).toBe(1200);
    expect(r.sweepDone).toBe(true);
    expect(b.has('p/keep-c/0000')).toBe(true);
  });

  test('DRY RUN: counts everything, deletes nothing, writes nothing', async () => {
    __setPagePaceForTest(0);
    const b = new FakeBucket('b', '');
    fill(b, { 'del-a': 5, 'keep-b': 5 });
    const r = newResult('build_contexts', 'dry_run');
    await runListingSweep(b.env(), spec(), { mode: 'dry_run', maxObjects: 1, budgetMs: 60_000 }, r);
    expect(r.reaped).toBe(5);
    expect(r.capped).toBe(false);          // the cap bounds deletions, and a dry run makes none
    expect(r.samples.length).toBe(5);
    expect(b.mutations()).toBe(0);         // not even a cursor object
  });

  test('APPLY stops at the per-pass cap, on a group boundary, and resumes there next pass', async () => {
    __setPagePaceForTest(0);
    const b = new FakeBucket('b', '');
    fill(b, { 'del-a': 3, 'del-b': 3, 'del-c': 3 });
    const r1 = newResult('build_contexts', 'apply');
    await runListingSweep(b.env(), spec(), { mode: 'apply', maxObjects: 4, budgetMs: 60_000 }, r1);
    expect(r1.reaped).toBe(3);             // del-b would cross 4: never half a group
    expect(r1.capped).toBe(true);
    expect(b.has('p/del-b/0000')).toBe(true);
    const r2 = newResult('build_contexts', 'apply');
    await runListingSweep(b.env(), spec(), { mode: 'apply', maxObjects: 4, budgetMs: 60_000 }, r2);
    expect(r2.reaped).toBe(3);
    expect(b.has('p/del-b/0000')).toBe(false);
    expect(b.has('p/del-c/0000')).toBe(true);
  });

  test('a completed walk rests before it starts again', async () => {
    __setPagePaceForTest(0);
    const b = new FakeBucket('b', '');
    fill(b, { 'keep-a': 2 });
    let clock = NOW;
    const o = { mode: 'apply' as const, maxObjects: 10, budgetMs: 60_000, now: () => clock };
    const r1 = newResult('build_contexts', 'apply');
    await runListingSweep(b.env(), spec(), o, r1);
    expect(r1.sweepDone).toBe(true);
    const lists = b.lists;
    clock += H;
    await runListingSweep(b.env(), spec(), o, newResult('build_contexts', 'apply'));
    expect(b.lists).toBe(lists);           // resting: no LIST at all
    clock += DAY;
    await runListingSweep(b.env(), spec(), o, newResult('build_contexts', 'apply'));
    expect(b.lists).toBeGreaterThan(lists);
  });

  test('a group larger than a page is kept, head and tail', async () => {
    __setPagePaceForTest(0);
    const b = new FakeBucket('b', '');
    fill(b, { 'del-big': 1500, 'del-small': 2 });
    const r = newResult('build_contexts', 'apply');
    await runListingSweep(b.env(), spec(), { mode: 'apply', maxObjects: 10_000, budgetMs: 60_000, cursor: 'none' }, r);
    expect(b.has('p/del-big/0000')).toBe(true);
    expect(b.has('p/del-big/1499')).toBe(true);
    expect(r.kept['oversized-group']).toBe(1500);
    expect(b.has('p/del-small/0000')).toBe(false);
  });

  test("a failed delete counts as failed and skips the group's follow-up", async () => {
    __setPagePaceForTest(0);
    const b = new FakeBucket('b', '');
    fill(b, { 'del-a': 2 });
    b.batchFails.add('p/del-a/0001');
    let followed = 0;
    const s: SweepSpec = { ...spec(), decide: async (groups) => new Map(groups.map((g) => [g.id, { del: g.objects, after: async () => { followed++; } }])) };
    const r = newResult('build_contexts', 'apply');
    await runListingSweep(b.env(), s, { mode: 'apply', maxObjects: 10, budgetMs: 60_000, cursor: 'none' }, r);
    expect(r.failed).toBe(1);
    expect(r.reaped).toBe(1);
    expect(followed).toBe(0);
  });
});
