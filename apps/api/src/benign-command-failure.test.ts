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
import { isBenignCommandFailure, isDeferredDeleteFailure, isRequeuedMergeConflict, isVanishedJailResume, isVolOpOfEndedSandbox } from './buildRetry';

describe('benign command failures', () => {
  test('the prod message is classified benign', () => {
    expect(isBenignCommandFailure('sandbox.backup',
      'sandbox sbx_01KYKFT1P8ACJJ2ZGJ3HHP0BWJ not running on this host')).toBe(true);
  });

  test('the no-api.sock shape of the same race is benign', () => {
    expect(isBenignCommandFailure('sandbox.backup', 'no api.sock for sandbox')).toBe(true);
  });

  test('a delete deferral is severity-only, never the no-retry benign class', () => {
    for (const why of ['another command is still executing on sbx_x', 'its VM has not ended: sandbox sbx_x: ...']) {
      const deferred = `sandbox.delete deferred: ${why}`;
      expect(isDeferredDeleteFailure('sandbox.delete', deferred), why).toBe(true);
      expect(isBenignCommandFailure('sandbox.delete', deferred), why).toBe(false);
      expect(isDeferredDeleteFailure('sandbox.backup', deferred), why).toBe(false);
    }
  });

  test('a volume refusal the user was told about is benign (prod 2026-09-25)', () => {
    expect(isBenignCommandFailure('volume.pull',
      'volume_busy: there are open files preventing the operation')).toBe(true);
    expect(isBenignCommandFailure('volume.unmount', 'volume_busy: there are open files preventing the operation')).toBe(true);
    expect(isBenignCommandFailure('volume.commit', 'read_only_mount: mount is read-only')).toBe(true);
    expect(isBenignCommandFailure('volume.mount', 'template_lacks_volume_support: guest agent lacks vol1')).toBe(true);
    expect(isBenignCommandFailure('sandbox.create', 'template_lacks_volume_support: guest agent lacks vol1')).toBe(true);
  });

  test('a share attach to a guest agent from before shared volumes is benign (prod 2026-11-29)', () => {
    expect(isBenignCommandFailure('volume.share.attach', 'template_lacks_shared_volume_support: the guest agent has no vol_share_mount')).toBe(true);
    // A host before the code: the guest's raw answer.
    expect(isBenignCommandFailure('volume.share.attach', 'guest vol_share_mount: unknown op: vol_share_mount ')).toBe(true);
    expect(isBenignCommandFailure('volume.share.attach', 'guest vol_share_mount: mount_failed nope')).toBe(false);
  });

  test('a mount path the caller chose and the guest refused is benign (prod 2026-10-09)', () => {
    expect(isBenignCommandFailure('volume.mount',
      'mount_path_in_use: /drives/me overlaps volume pvahxrgg6fwsnj-1 mounted at /drives/me')).toBe(true);
    expect(isBenignCommandFailure('volume.mount', 'mount_path_not_directory: /etc/hosts is a file')).toBe(true);
    expect(isBenignCommandFailure('volume.mount', 'mount_path_invalid: path must be absolute')).toBe(true);
  });

  test('a sub_path folder over the cap is benign (prod 2026-11-01)', () => {
    expect(isBenignCommandFailure('volume.gateway.subimage',
      'sub_path_too_large: the subdirectory is larger than a sub_path mount allows')).toBe(true);
    expect(isBenignCommandFailure('volume.gateway.subimage',
      'volgw: subimage a/b: read block: s3 503')).toBe(false);
  });

  test('a sync into a sandbox whose stat is too old is benign: its image is what to change', () => {
    expect(isBenignCommandFailure('volume.sync', 'guest_stat_too_old: changes from other sandboxes do not arrive here')).toBe(true);
    expect(isBenignCommandFailure('volume.sync', 'commit_failed: guest sync prep n: exit 1')).toBe(false);
  });

  // ── everything below MUST still page ──────────────────────────────────────

  test('a volume commit or pull that actually failed still pages', () => {
    expect(isBenignCommandFailure('volume.commit', 'commit_failed: upload blocks: s3 503')).toBe(false);
    expect(isBenignCommandFailure('volume.pull', 'commit_failed: head moved and merge failed')).toBe(false);
    expect(isBenignCommandFailure('sandbox.create', 'volume_busy: there are open files preventing the operation')).toBe(false);
    expect(isBenignCommandFailure('sandbox.start', 'template_lacks_volume_support: guest agent lacks vol1')).toBe(false);
    expect(isBenignCommandFailure('volume.mount', 'attach disk: vm.add-disk: 500 Internal Server Error')).toBe(false);
    expect(isBenignCommandFailure('volume.mount', 'guest mount: mount: /dev/vdc: can\'t read superblock')).toBe(false);
    expect(isBenignCommandFailure('sandbox.create', 'mount_path_in_use: /data overlaps volume v-1 mounted at /data')).toBe(false);
  });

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

// ── a START that failed on a vanished jail path ────────────────────────────
//
// ONE MESSAGE, TWO CAUSES — and the pure classifier must refuse to guess.
//
//   read stop-meta: open /var/platinum/data/vms/sbx_…/stop-snap/stop-meta.json:
//   no such file or directory
//
// BENIGN (prod 2026-09-22 21:36:51): a box created, stopped, started and
// deleted inside four seconds. start and delete were enqueued in the same
// second, delete ran first and removed the jail. Nobody wanted that boot.
//
// REAL (prod 2026-09-23): twelve starts failed with this message in twelve
// hours and NOT ONE of their sandboxes was deleted — every one was left
// 'failed-start'. push_snap was timing out under disk pressure, so the stop
// never wrote stop-meta.json at all. Those are customers who cannot resume.
//
// The first draft of this fix put sandbox.start into isBenignCommandFailure on
// the strength of the message. It would have silenced all twelve. So the shape
// test is split out, and only the caller that can read deleted_at is allowed to
// conclude "benign" — see api/hosts.ts.
describe('a start that failed on a vanished jail path', () => {
  const REAL = 'read stop-meta: open /var/platinum/data/vms/'
    + 'sbx_01M359XV97TH3WWJAZABYVY479/stop-snap/stop-meta.json: no such file or directory';

  test('the pure classifier does NOT call it benign — it cannot know', () => {
    // The whole point. Message + op is not enough information to stay silent.
    expect(isBenignCommandFailure('sandbox.start', REAL)).toBe(false);
    expect(isBenignCommandFailure('sandbox.resume', REAL)).toBe(false);
  });

  test('the shape helper recognises it, for a caller that will check deleted_at', () => {
    expect(isVanishedJailResume('sandbox.start', REAL)).toBe(true);
    expect(isVanishedJailResume('sandbox.resume', REAL)).toBe(true);
  });

  test('the shape helper is scoped to resumes only', () => {
    expect(isVanishedJailResume('sandbox.exec', REAL)).toBe(false);
    expect(isVanishedJailResume('sandbox.archive', REAL)).toBe(false);
    expect(isVanishedJailResume(null, REAL)).toBe(false);
    expect(isVanishedJailResume('sandbox.start', null)).toBe(false);
  });

  test('a start that failed for a REAL reason is not even the right shape', () => {
    expect(isVanishedJailResume('sandbox.start',
      'boot cloud-hypervisor: exit status 1: Error booting VM')).toBe(false);
    expect(isVanishedJailResume('sandbox.start',
      'ch api.sock never reached pingable state')).toBe(false);
    expect(isVanishedJailResume('sandbox.start', 'no space left on device')).toBe(false);
  });

  test('"no such file" WITHOUT a sandbox jail path is not the shape either', () => {
    // A missing kernel is a broken host, not a vanished jail.
    expect(isVanishedJailResume('sandbox.start',
      'open /var/platinum/data/kernels/vmlinux: no such file or directory')).toBe(false);
  });

  test('the CREATE arm is unchanged — those were verified delete-races', () => {
    const CREATE = 'grow rootfs resize2fs 40G: open: No such file or directory while opening '
      + '/var/platinum/data/vms/sbx_01KZ7JEQNHNNZ3D0NGPN7R1NTD/rootfs.ext4';
    expect(isBenignCommandFailure('sandbox.create', CREATE)).toBe(true);
    expect(isBenignCommandFailure('sandbox.fork', CREATE)).toBe(true);
  });
});

// A drive sync (or pull, commit, attach) for a sandbox deleted or stopped
// before the host answered. prod 2026-10-02: a sandbox deleted a minute after
// create paged "mount ... is not live" for the sync its drive was sent.
describe('a volume op whose sandbox ended', () => {
  const running = { state: 'running', deletedAt: null };
  test('is benign once the sandbox is deleted, stopped or gone', () => {
    expect(isVolOpOfEndedSandbox('volume.sync', { state: 'running', deletedAt: new Date() })).toBe(true);
    expect(isVolOpOfEndedSandbox('volume.sync', { state: 'stopped', deletedAt: null })).toBe(true);
    expect(isVolOpOfEndedSandbox('volume.pull', null)).toBe(true);
    expect(isBenignCommandFailure('volume.commit', 'mount_gone: the mount was detached or its sandbox stopped while the operation waited')).toBe(true);
  });
  test('is still a failure while the sandbox runs, and a detach always is', () => {
    expect(isVolOpOfEndedSandbox('volume.sync', running)).toBe(false);
    expect(isVolOpOfEndedSandbox('volume.unmount', { state: 'stopped', deletedAt: null })).toBe(false);
    expect(isVolOpOfEndedSandbox('volume.sync', undefined)).toBe(false);
    expect(isBenignCommandFailure('volume.sync', 'commit_failed: s3: put block: 503')).toBe(false);
  });
});

describe('a merge that lost the race for head', () => {
  // prod 2026-10-02 11:39, verbatim: the CP had already requeued the jobs.
  const paged = 'volgw: merge complete: status=409 body={"error":"the head moved while the merge ran; the jobs were requeued","code":"conflict","details":{"head_commit_id":"c_1"}}';

  test('is a deferral, not a page', () => {
    expect(isRequeuedMergeConflict('volume.gateway.merge', paged)).toBe(true);
  });

  test('every other merge failure still pages', () => {
    expect(isRequeuedMergeConflict('volume.gateway.merge', 'volgw: merge complete: status=500 body={"error":"internal"}')).toBe(false);
    expect(isRequeuedMergeConflict('volume.gateway.merge', 'volgw: merge: chunk sha mismatch')).toBe(false);
    expect(isRequeuedMergeConflict('volume.gateway.merge', null)).toBe(false);
    expect(isRequeuedMergeConflict('volume.sync', paged)).toBe(false);
  });
});
