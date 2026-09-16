// The deadline for an op that ends in an S3 upload must outlive the host's own
// upload budget, staging included. Two ops qualify — sandbox.backup and
// sandbox.archive — because both end in s3.Client.Upload and are therefore
// bounded by the same UploadBudget.
//
// THE BUG THIS FENCES: the host uploads a backup tarball under a size-derived
// deadline (UploadBudget, hosts/host-agent/internal/s3/s3.go). The control
// plane's reconciler (reconciler.ts §3.1) declares any in_progress command past
// visibility_timeout_s a host-agent crash. Those two numbers are written in
// different languages, in different repositories' worth of context, and nothing
// but this test makes them agree.
//
// WHAT THE DISAGREEMENT COSTS: a reaped backup is marked failed with attempts+1
// and re-enqueued while the host is STILL UPLOADING. The duplicate then blocks
// on the per-sandbox staging lock (backup_staging_lock.go) behind the original,
// and at three reaps max_attempts is exhausted — putting a running customer
// sandbox into a BACKUP_FAILURE_BACKOFF_MAX_MIN pause with no off-host copy,
// while every upload it made was succeeding. This is not speculative: the spawn
// deadline had exactly this shape on prod 2026-08-09 → 08-12, where 31
// consecutive restore_clone commands were reaped at 180-203 s while the host
// finished them at 112-512 s.
//
// So the property under test is a strict inequality, checked against an
// INDEPENDENT transcription of the host's formula rather than by calling the
// CP's own helper twice — plus a drift guard that reads s3.go and fails if the
// constants this test transcribes stop matching the Go source.
import { test, expect, describe } from 'bun:test';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  s3OffloadVisibilityTimeoutS,
  backupUploadBudgetS,
  BACKUP_STAGING_HEADROOM_S,
  S3_OFFLOAD_OPS,
} from './hostCommandPolicy';

const POLICY_TS = join(import.meta.dir, 'hostCommandPolicy.ts');

// Transcribed, like the host constants below: POLICIES is module-private, and
// exporting it only so a test can read it would widen the surface to say
// something the drift guard already says.
const BACKUP_FLAT_VISIBILITY_S = 1800;

const S3_GO = join(import.meta.dir, '../../../hosts/host-agent/internal/s3/s3.go');

const GiB = 1024 * 1024 * 1024;

// ── the reference: hosts/host-agent/internal/s3/s3.go ───────────────────────
// Transcribed by hand from UploadBudget. Independent on purpose: a test that
// called the CP's helper to predict the host's behaviour would pass no matter
// how far the two drifted apart.
const HOST_BYTES_PER_S = 10 * 1024 * 1024;
const HOST_BUDGET_MIN_S = 10 * 60;
const HOST_BUDGET_MAX_S = 40 * 60;

function hostUploadBudgetS(bytes: number): number {
  const d = bytes / HOST_BYTES_PER_S;
  if (d < HOST_BUDGET_MIN_S) return HOST_BUDGET_MIN_S;
  if (d > HOST_BUDGET_MAX_S) return HOST_BUDGET_MAX_S;
  return d;
}

// Sizes worth pinning, all of them real. The 9.07 GiB row is the object whose
// three failed uploads on 2026-09-15 started this; 19.8 GiB is the largest
// backup measured over 14 days of prod; 50 GiB is a disk_gb fallback for a
// sandbox that has never been backed up.
const CASES: Array<{ name: string; bytes: number }> = [
  { name: '1 GiB', bytes: 1 * GiB },
  { name: '9.07 GiB (the prod failure)', bytes: 9736955620 },
  { name: '13 GiB', bytes: 13 * GiB },
  { name: '19.8 GiB (largest measured)', bytes: 19814 * 1024 * 1024 },
  { name: '50 GiB (past the cap)', bytes: 50 * GiB },
];

describe('backup visibility timeout vs the host upload budget', () => {
  test('the CP deadline strictly outlives the host budget at every size', () => {
    for (const { name, bytes } of CASES) {
      const cp = s3OffloadVisibilityTimeoutS(bytes, null);
      const host = hostUploadBudgetS(bytes);
      expect(
        cp,
        `${name}: CP would reap at ${cp}s while the host is allowed to upload for ${host}s`,
      ).toBeGreaterThan(host);
      // Not merely greater: greater by enough to cover clone + tar + zstd, which
      // run inside the command and outside the host's upload budget.
      expect(
        cp - host,
        `${name}: only ${cp - host}s of slack over the host budget, less than the ${BACKUP_STAGING_HEADROOM_S}s staging takes`,
      ).toBeGreaterThanOrEqual(BACKUP_STAGING_HEADROOM_S);
    }
  });

  test('it never returns less than the op table already gave a backup', () => {
    const flat = BACKUP_FLAT_VISIBILITY_S;
    for (const { name, bytes } of CASES) {
      expect(s3OffloadVisibilityTimeoutS(bytes, null), name).toBeGreaterThanOrEqual(flat);
    }
    // No size information at all — the case spawnVisibilityTimeoutS answers with
    // the table value, and this must too rather than with a computed floor.
    expect(s3OffloadVisibilityTimeoutS(null, null)).toBe(flat);
    expect(s3OffloadVisibilityTimeoutS(0, 0)).toBe(flat);
    expect(s3OffloadVisibilityTimeoutS(undefined, undefined)).toBe(flat);
  });

  test('a sandbox with no backup yet is sized from its disk, not dropped to the floor', () => {
    // disk_gb is an over-estimate of a compressed tarball, deliberately: the
    // first backup of a large sandbox is the case with no history to be right
    // about, and being late to reap is the cheap error.
    const firstBackupOf80Gb = s3OffloadVisibilityTimeoutS(null, 80);
    expect(firstBackupOf80Gb).toBeGreaterThan(BACKUP_FLAT_VISIBILITY_S);
    expect(firstBackupOf80Gb).toBeGreaterThan(hostUploadBudgetS(80 * GiB));
  });

  test('it stays inside the backup interval so one stuck upload cannot starve a host', () => {
    // A backup holds one of archiveGate's two host-wide slots and one of
    // BACKUP_INFLIGHT_PER_HOST for its whole life. A deadline past
    // backup_interval_min (3600 s by default) would let one sandbox's stuck
    // upload push the host's others past the staleBackups window.
    const DEFAULT_BACKUP_INTERVAL_S = 60 * 60;
    for (const { name, bytes } of [...CASES, { name: '1 TiB', bytes: 1024 * GiB }]) {
      expect(s3OffloadVisibilityTimeoutS(bytes, null), name).toBeLessThan(DEFAULT_BACKUP_INTERVAL_S);
    }
    expect(s3OffloadVisibilityTimeoutS(null, 100_000)).toBeLessThan(DEFAULT_BACKUP_INTERVAL_S);
  });

  test('the measured backup size wins over the disk when both are present', () => {
    // The upload moves the COMPRESSED tarball. Sizing a 9.07 GiB backup as if it
    // were its 50 GiB rootfs would mint a deadline for bytes nobody sends.
    const measured = s3OffloadVisibilityTimeoutS(9736955620, 50);
    expect(measured).toBe(Math.max(
      BACKUP_FLAT_VISIBILITY_S,
      BACKUP_STAGING_HEADROOM_S + backupUploadBudgetS(9736955620),
    ));
    expect(measured).toBeLessThan(s3OffloadVisibilityTimeoutS(null, 50));
  });

  test('bigger backups never get less time than smaller ones', () => {
    let prev = 0;
    for (let mib = 1; mib <= 64 * 1024; mib *= 2) {
      const got = s3OffloadVisibilityTimeoutS(mib * 1024 * 1024, null);
      expect(got, `${mib} MiB`).toBeGreaterThanOrEqual(prev);
      prev = got;
    }
  });
});

// ── drift guard ─────────────────────────────────────────────────────────────
// The inequality above is only meaningful while the transcribed constants still
// match the Go source. If someone retunes the host and not the CP, this is what
// says so.
describe('the host constants this test transcribes', () => {
  test('s3.go is where we think it is', () => {
    expect(existsSync(S3_GO), `${S3_GO} not found — the drift guard below proves nothing`).toBe(true);
  });

  test('the sandbox.backup op-table floor is still what is transcribed here', () => {
    const src = readFileSync(POLICY_TS, 'utf8');
    expect(src, `sandbox.backup's flat visibility timeout is no longer ${BACKUP_FLAT_VISIBILITY_S}`)
      .toContain(`'sandbox.backup':               { visibilityTimeoutS: ${BACKUP_FLAT_VISIBILITY_S},`);
  });

  test('UploadBudget still uses the rate and bounds transcribed here', () => {
    if (!existsSync(S3_GO)) return;
    const src = readFileSync(S3_GO, 'utf8');
    expect(src, 'UploadBytesPerSecond changed in s3.go').toContain('UploadBytesPerSecond = 10 << 20');
    expect(src, 'UploadBudgetMin changed in s3.go').toContain('UploadBudgetMin = 10 * time.Minute');
    expect(src, 'UploadBudgetMax changed in s3.go').toContain('UploadBudgetMax = 40 * time.Minute');
  });
});

// Archive shares the upload path with backup, so it must share the deadline.
// It has four enqueue sites of its own and none of them were the one that
// failed — which is exactly how it would have been missed. A 15.4 GiB archive
// (the largest measured over 30 days of prod) gets a 1577 s upload allowance
// under the new budget, and the flat 1800 s deadline leaves staging no room.
describe('archive is covered by the same contract', () => {
  test('both upload ops are routed to the size-derived deadline', () => {
    expect(S3_OFFLOAD_OPS.has('sandbox.backup')).toBe(true);
    expect(S3_OFFLOAD_OPS.has('sandbox.archive')).toBe(true);
  });

  test('the largest measured archive still clears the host budget with staging to spare', () => {
    const bytes = Math.round(15.4 * GiB);
    const cp = s3OffloadVisibilityTimeoutS(bytes, null);
    expect(cp).toBeGreaterThan(hostUploadBudgetS(bytes));
    expect(cp - hostUploadBudgetS(bytes)).toBeGreaterThanOrEqual(BACKUP_STAGING_HEADROOM_S);
    expect(cp).toBeGreaterThan(BACKUP_FLAT_VISIBILITY_S);
  });
});
