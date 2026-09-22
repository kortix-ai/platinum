// A scheduled backup whose sandbox is already gone is a RACE, not an incident.
//
// The backup scheduler only picks rows that are `state='running' AND deleted_at
// IS NULL` (reconciler.ts), but the host runs the command moments later and the
// box may have stopped or been deleted in between. The host correctly answers
// "not running on this host". Nothing is broken — there is simply nothing to
// copy, and the next cycle skips the row because it is no longer running.
//
// Measured on prod over 7 days: 26 such failures. Of the sandboxes involved, 20
// were `deleted` and 5 `stopped` by the time the command ran — so 25 of 26 were
// this race, each raising a Better Stack error. That is the same disease as the
// always-on "stuck" badge: alerting on healthy behaviour trains people to ignore
// the channel.
//
// The classifier is deliberately NARROW, and these tests exist mostly to pin
// down what it must NEVER silence.

import { test, expect, describe } from 'bun:test';
import { isBenignCommandFailure, isDeferredDeleteFailure } from './buildRetry';

describe('benign command failures', () => {
  test('the prod message is classified benign', () => {
    expect(isBenignCommandFailure('sandbox.backup',
      'sandbox sbx_01KYKFT1P8ACJJ2ZGJ3HHP0BWJ not running on this host')).toBe(true);
  });

  test('the no-api.sock shape of the same race is benign', () => {
    expect(isBenignCommandFailure('sandbox.backup', 'no api.sock for sandbox')).toBe(true);
  });

  test('a delete deferral is severity-only, never the no-retry benign class', () => {
    const deferred = 'sandbox.delete deferred: another command is still executing on sbx_x';
    expect(isDeferredDeleteFailure('sandbox.delete', deferred)).toBe(true);
    expect(isBenignCommandFailure('sandbox.delete', deferred)).toBe(false);
    expect(isDeferredDeleteFailure('sandbox.backup', deferred)).toBe(false);
  });

  // ── everything below MUST still page ──────────────────────────────────────

  test('a real backup failure is NOT silenced', () => {
    expect(isBenignCommandFailure('sandbox.backup',
      'backup s3 upload: context deadline exceeded')).toBe(false);
    expect(isBenignCommandFailure('sandbox.backup',
      'tar: Cannot stat: No such file or directory')).toBe(false);
    expect(isBenignCommandFailure('sandbox.backup', 'no space left on device')).toBe(false);
  });

  test('other ops are NEVER silenced, even with the same wording', () => {
    // A user waits on these. "not running" here means their request did not
    // happen, which is exactly what an operator needs to hear about.
    for (const op of ['sandbox.exec', 'sandbox.archive', 'sandbox.start',
                      'sandbox.stop', 'template.build_from_context']) {
      expect(isBenignCommandFailure(op, 'sandbox sbx_x not running on this host')).toBe(false);
    }
  });

  test('the build failures seen in prod today still page', () => {
    expect(isBenignCommandFailure('template.build_from_context',
      'podman build: exit status 1')).toBe(false);
  });

  test('missing op or message is never benign (fail-closed)', () => {
    expect(isBenignCommandFailure(null, 'not running on this host')).toBe(false);
    expect(isBenignCommandFailure('sandbox.backup', null)).toBe(false);
    expect(isBenignCommandFailure('sandbox.backup', '')).toBe(false);
    expect(isBenignCommandFailure(undefined, undefined)).toBe(false);
  });
});

// ── create cancelled mid-flight (prod 2026-08-05) ───────────────────────────
//
// create is asynchronous on the host: clone rootfs, grow it, boot CH. A DELETE
// inside that window removes the jail directory, so the next step fails on a
// path that no longer exists. Three creates deleted within ONE SECOND each
// raised a failed_start plus a cmd_failed page, for sandboxes that were
// deliberately destroyed.
describe('a create whose sandbox was deleted while it was still building', () => {
  const REAL = 'grow rootfs resize2fs 40G: exit status 1: resize2fs 1.47.0 (5-Feb-2023)\n'
    + 'open: No such file or directory while opening '
    + '/var/platinum/data/vms/sbx_01KZ7JEQNHNNZ3D0NGPN7R1NTD/rootfs.ext4';

  test('the verbatim production error is benign', () => {
    expect(isBenignCommandFailure('sandbox.create', REAL)).toBe(true);
  });

  test('the clone and fork paths race the same way', () => {
    expect(isBenignCommandFailure('sandbox.restore_clone', REAL)).toBe(true);
    expect(isBenignCommandFailure('sandbox.fork', REAL)).toBe(true);
  });

  test('a resize2fs failure that is NOT a vanished jail stays an ERROR', () => {
    // The line this must not cross. ENOSPC or a corrupt filesystem cost a user
    // their sandbox and have to keep paging.
    expect(isBenignCommandFailure('sandbox.create',
      'grow rootfs truncate 40G: no space left on device')).toBe(false);
    expect(isBenignCommandFailure('sandbox.create',
      'grow rootfs resize2fs 40G: exit status 1: The filesystem is already 10485760 blocks long')).toBe(false);
  });

  test('"no such file" WITHOUT a sandbox jail path is still an error', () => {
    // Requiring the /vms/sbx_… path is what keeps this narrow: a missing kernel
    // or template is a broken host, not a cancelled create.
    expect(isBenignCommandFailure('sandbox.create',
      'open: No such file or directory while opening /var/platinum/data/kernels/vmlinux')).toBe(false);
  });

  test('exec is never benign — a user was waiting on it', () => {
    expect(isBenignCommandFailure('sandbox.exec', REAL)).toBe(false);
  });
});

// ── a START that lost the race to its own DELETE (prod 2026-09-22) ──────────
//
// The same shape as the create above, one op further along. A stop writes
// stop-snap/stop-meta.json into the jail; a delete removes the jail; a start
// already sitting in the queue behind both then reads a path that is gone.
//
// The whole life of the sandbox that produced this was four seconds:
//
//   21:36:47  create
//   21:36:50  stop                      ok
//   21:36:51  start   enqueued  ─┐  same second
//   21:36:51  delete  enqueued  ─┘
//   21:36:51  host.sandbox.delete.done  ok   ← delete ran first, wiped the jail
//   21:37:11  host.sandbox.start.failed      ← start ran 20 s later
//
// One in seven days, and it needs a caller to issue start and delete inside the
// same second — which the preview CI suite does on every run.
describe('a start whose sandbox was deleted before the command ran', () => {
  // Verbatim from the Better Stack page.
  const REAL = 'read stop-meta: open /var/platinum/data/vms/'
    + 'sbx_01M359XV97TH3WWJAZABYVY479/stop-snap/stop-meta.json: no such file or directory';

  test('the verbatim production error is benign', () => {
    expect(isBenignCommandFailure('sandbox.start', REAL)).toBe(true);
  });

  test('resume loses the identical race', () => {
    expect(isBenignCommandFailure('sandbox.resume', REAL)).toBe(true);
  });

  test('a start that failed for a REAL reason still pages', () => {
    // The line this must not cross. These cost a user a running box.
    expect(isBenignCommandFailure('sandbox.start',
      'boot cloud-hypervisor: exit status 1: Error booting VM')).toBe(false);
    expect(isBenignCommandFailure('sandbox.start',
      'restore stop-snap: memory image truncated')).toBe(false);
    expect(isBenignCommandFailure('sandbox.start',
      'no space left on device')).toBe(false);
  });

  test('"no such file" WITHOUT a sandbox jail path still pages', () => {
    // A missing kernel is a broken host, not a cancelled start.
    expect(isBenignCommandFailure('sandbox.start',
      'open /var/platinum/data/kernels/vmlinux: no such file or directory')).toBe(false);
  });

  test('exec and archive are still never benign on this message', () => {
    expect(isBenignCommandFailure('sandbox.exec', REAL)).toBe(false);
    expect(isBenignCommandFailure('sandbox.archive', REAL)).toBe(false);
  });
});
