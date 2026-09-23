/**
 * A Shared Volume is not a POSIX filesystem between sandboxes, and until now
 * nothing said so and nothing stopped anyone from relying on it.
 *
 * Measured on two hosts: 200 appends issued to one file from two sandboxes,
 * 126 lines intact, 18 torn mid-line, the rest gone. Every write returned
 * success and `guest_fs_errors` stayed 0. Reproduced with virtio-fs entirely
 * absent (two host shells, two hosts) and again between two guests on ONE host,
 * so there are two independent layers and neither is ours to fix:
 *
 *   - the append offset is derived from a client's cached `i_size`; nothing
 *     serialises that across JuiceFS clients, so two hosts write the same bytes;
 *   - virtio-fs carries an explicit-offset write, never an append, so two guests
 *     on one host collide the same way even though two shells on that host's own
 *     mount are clean (one kernel, one inode, one inode_lock).
 *
 * The workaround a tenant would reach for does not exist either: flock/fcntl are
 * correct on the host JuiceFS mount and across hosts, and are dropped at the
 * virtio-fs re-export into the guest.
 *
 * So these tests do not assert that appends became safe. They assert that the
 * product stopped handing out the configuration in which they are unsafe, and
 * that a caller who is granted it anyway can read what they lost.
 */
import { expect, test } from 'bun:test';
import { juicefsEffectiveRwAttachmentCap } from './juicefsAttachmentLimits';
import { juicefsVolumeLimits, JUICEFS_VOLUME_TIER_DEFAULTS, validateTiers } from './config';
import { publicVolumeAttachment, volumeAttachmentConsistency } from './api/volumeApiModels';

test('a second concurrent writer is not reachable by raising a capacity number', () => {
  // The capacity ceiling an operator may express is 32. Without the explicit
  // semantics grant it must not buy a second writer, at any value.
  for (const capacity of [1, 2, 8, 32]) {
    expect(juicefsEffectiveRwAttachmentCap({
      juicefsVolumeMaxRwAttachments: capacity,
      allowConcurrentWriters: false,
    })).toBe(Math.min(capacity, 1));
  }
  // With the grant, capacity is honoured again — including a zero, which stays
  // a denial rather than becoming "unlimited".
  expect(juicefsEffectiveRwAttachmentCap({ juicefsVolumeMaxRwAttachments: 8, allowConcurrentWriters: true })).toBe(8);
  expect(juicefsEffectiveRwAttachmentCap({ juicefsVolumeMaxRwAttachments: 0, allowConcurrentWriters: true })).toBe(0);
});

test('concurrent writers are denied by default and are never implied by the RW grant', () => {
  expect(JUICEFS_VOLUME_TIER_DEFAULTS.free.juicefsVolumeAllowConcurrentWriters).toBe(false);
  // An organization with no override resolves to the deny-by-default fallback.
  const limits = juicefsVolumeLimits('org_no_such_override_for_this_test');
  expect(limits.juicefsVolumeAllowConcurrentWriters).toBe(false);
  expect(limits.allowConcurrentWriters).toBe(false);
  // allowRwMount is a different question and must not be read as this one.
  expect(Object.keys(limits)).toContain('allowRwMount');
  expect(Object.keys(limits)).toContain('allowConcurrentWriters');
});

test('the concurrent-writer grant cannot be stored without the read-write grant', () => {
  const bad = validateTiers({ t9: { juicefsVolumeAllowRwMount: false, juicefsVolumeAllowConcurrentWriters: true } });
  expect(bad).toContain('juicefsVolumeAllowConcurrentWriters requires juicefsVolumeAllowRwMount');
  expect(validateTiers({ t9: { juicefsVolumeAllowRwMount: true, juicefsVolumeAllowConcurrentWriters: true } })).toBeNull();
  // It is a grant, not a cap: a number here must be refused outright rather
  // than coerced into a truthy value.
  expect(validateTiers({ t9: { juicefsVolumeAllowConcurrentWriters: 1 } })).toContain('must be a boolean');
});

test('the refusal is charged before the capacity check and carries its own code', async () => {
  const source = await Bun.file(new URL('./juicefsVolumeQuota.ts', import.meta.url)).text();
  const body = source.slice(source.indexOf('export async function assertJuicefsRwAttachmentCapsAfterOrgLock'));
  const refusal = body.indexOf('juicefs_concurrent_writers_unsupported');
  const capacity = body.indexOf('juicefs_rw_attachment_limit');
  expect(refusal).toBeGreaterThan(-1);
  expect(capacity).toBeGreaterThan(-1);
  // A caller must never be told "limit reached" when the real answer is "this
  // cannot be made safe": the reasons are not interchangeable and the order
  // decides which one they see.
  expect(refusal).toBeLessThan(capacity);
  expect(body).toContain('juicefsEffectiveRwAttachmentCap(limits)');
  expect(body).toContain('if (!limits.allowConcurrentWriters)');
});

test('a JuiceFS attachment tells the caller what it does not guarantee', () => {
  const attachment = publicVolumeAttachment({
    id: 'att_1', volumeId: 'vol_1', sandboxId: 'sbx_1', hostId: 'host_1', driver: 'juicefs',
    mountPath: '/mnt/data', subpath: '', mode: 'rw', attachEpoch: 1, state: 'attached',
    error: null, attachedAt: new Date('2026-09-13T00:00:00Z'), detachedAt: null,
    createdAt: new Date('2026-09-13T00:00:00Z'), updatedAt: new Date('2026-09-13T00:00:00Z'),
  });
  expect(attachment.consistency).toEqual({
    model: 'close-to-open',
    atomic_append: false,
    advisory_locks: false,
    // mmap(MAP_SHARED) is ENODEV and setxattr is ENOTSUP on this mount.
    shared_mmap: false,
    extended_attributes: false,
    shared_file_writes: 'unsafe',
    // No organization was supplied, and no organization has been granted the
    // concurrent-writer semantics by default, so the honest answer is the one
    // the attach path would give: a second writer is refused.
    attachment_model: 'single-writer',
    safe_pattern: 'give each concurrent writer its own file',
  });
  // It survives JSON, which is the only form a tenant ever sees.
  expect(JSON.parse(JSON.stringify(attachment)).consistency.atomic_append).toBe(false);
});

// Silence used to stand in for "the question does not arise here". It does not
// read that way: a caller seeing no `consistency` on a Local attachment and a
// full one on a JuiceFS attachment concludes the first is the safe default. So
// every driver now answers, and a one-writer fence is reported AS a one-writer
// fence rather than as a sharing guarantee it never offered.
test('a one-writer driver states its fence instead of staying silent', () => {
  for (const driver of ['local', null]) {
    expect(volumeAttachmentConsistency(driver)).toEqual({
      model: 'posix',
      atomic_append: true,
      advisory_locks: true,
      shared_mmap: true,
      extended_attributes: true,
      shared_file_writes: 'single-writer',
      attachment_model: 'single-writer',
      safe_pattern: 'one sandbox at a time; the volume follows it to its host',
    });
    const attachment = publicVolumeAttachment({
      id: 'att_2', volumeId: 'vol_2', sandboxId: 'sbx_2', driver,
      mountPath: '/mnt/data', subpath: '', mode: 'rw', state: 'attached',
    });
    expect(JSON.parse(JSON.stringify(attachment)).consistency.attachment_model).toBe('single-writer');
  }
});

test('the object-backed path admits it drops advisory locks too', () => {
  // Same virtio-fs re-export, same dropped FUSE lock operations. Reporting
  // `advisory_locks: true` here because there is only one writer would be a
  // claim about a mechanism that genuinely is not there.
  expect(volumeAttachmentConsistency('object_fuse')).toEqual({
    model: 'whole-object-replace',
    atomic_append: false,
    advisory_locks: false,
    shared_mmap: false,
    extended_attributes: false,
    shared_file_writes: 'single-writer',
    attachment_model: 'single-writer',
    safe_pattern: 'write whole files; one read-write attachment at a time',
  });
});
