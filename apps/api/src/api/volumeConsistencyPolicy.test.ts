/**
 * The consistency block has to answer with what production actually does.
 *
 * `attachment_model` claims whether a SECOND live read-write attachment can
 * exist. On the shared JuiceFS path that is not a property of the engine: the
 * attach path refuses a second writer with
 * `juicefs_concurrent_writers_unsupported` unless the organization has been
 * granted `juicefsVolumeAllowConcurrentWriters`. Reporting `multi-writer` to
 * an organization whose next attach returns 409 is worse than reporting
 * nothing, so the value is resolved through the same accessor the guard reads.
 *
 * The two booleans below are measured, not designed: on a mounted shared
 * volume `mmap(MAP_SHARED)` fails with ENODEV for reads as well as writes, and
 * `setxattr` fails with ENOTSUP. Both are deliberate host policy — the shared
 * virtio-fs daemon runs cache=never and is started with neither `--allow-mmap`
 * nor `--xattr`, because a mapping over a share is only sound with exclusive
 * access to the directory — so they are published rather than fixed.
 */
import { afterAll, expect, test } from 'bun:test';
import { db } from '../db/client';
import { appConfig } from '../db/schema';
import { K, loadConfig, juicefsVolumeLimits } from '../config';
import { volumeAttachmentConsistency, publicVolume, publicVolumeAttachment } from './volumeApiModels';

const ORG = 'org_volume_consistency_policy';

/**
 * Load a config cache from literal rows, with no database.
 *
 * The reader is swapped back before this returns, so a test file that runs
 * later in the same process still reaches the real database — a stub left in
 * place turns every integration test after it into a silent skip.
 */
async function seed(rows: Array<{ key: string; value: unknown }>): Promise<void> {
  const realSelect = db.select;
  (db as any).select = () => ({ from: async (table: unknown) => (table === appConfig ? rows : []) });
  try { await loadConfig(); } finally { (db as any).select = realSelect; }
}

/** The default posture: read-write mounts on, concurrent writers never granted. */
const withoutGrant = [
  { key: K.JUICEFS_MULTI_RW_ENABLED, value: true },
  { key: K.ORG_OVERRIDES, value: { [ORG]: { tier: 't2', juicefsVolumeAllowRwMount: true } } },
];

/** The same organization after an operator grants the semantics explicitly. */
const withGrant = [
  { key: K.JUICEFS_MULTI_RW_ENABLED, value: true },
  { key: K.ORG_OVERRIDES, value: {
    [ORG]: { tier: 't2', juicefsVolumeAllowRwMount: true, juicefsVolumeAllowConcurrentWriters: true },
  } },
];

afterAll(() => seed([]));

test('without the concurrent-writer grant a shared volume reports ONE writer', async () => {
  await seed(withoutGrant);
  // The premise: this is exactly what the attach path consults before it
  // raises juicefs_concurrent_writers_unsupported.
  expect(juicefsVolumeLimits(ORG).allowConcurrentWriters).toBeFalse();
  expect(volumeAttachmentConsistency('juicefs', ORG).attachment_model).toBe('single-writer');
  // And the same answer reaches the wire, on the volume and on the attachment.
  expect(publicVolume({ id: 'vol_1', orgId: ORG, type: 'shared', driver: 'juicefs', sizeGb: 1 })
    .consistency.attachment_model).toBe('single-writer');
  expect(publicVolumeAttachment({ id: 'att_1', volumeId: 'vol_1', sandboxId: 'sbx_1', driver: 'juicefs' }, ORG)
    .consistency.attachment_model).toBe('single-writer');
});

test('with the grant the same volume reports more than one writer', async () => {
  await seed(withGrant);
  expect(juicefsVolumeLimits(ORG).allowConcurrentWriters).toBeTrue();
  expect(volumeAttachmentConsistency('juicefs', ORG).attachment_model).toBe('multi-writer');
  expect(publicVolume({ id: 'vol_1', orgId: ORG, type: 'shared', driver: 'juicefs', sizeGb: 1 })
    .consistency.attachment_model).toBe('multi-writer');
  expect(publicVolumeAttachment({ id: 'att_1', volumeId: 'vol_1', sandboxId: 'sbx_1', driver: 'juicefs' }, ORG)
    .consistency.attachment_model).toBe('multi-writer');
});

test('the reported model never contradicts the policy the attach path enforces', async () => {
  for (const rows of [withoutGrant, withGrant]) {
    await seed(rows);
    const admitted = juicefsVolumeLimits(ORG).allowConcurrentWriters;
    expect(volumeAttachmentConsistency('juicefs', ORG).attachment_model)
      .toBe(admitted ? 'multi-writer' : 'single-writer');
  }
  // An organization with no policy to read is not a granted one. Absence is
  // never consent, so the block reports the refusal a caller would actually
  // meet rather than the most permissive shape the engine could take.
  await seed(withGrant);
  expect(volumeAttachmentConsistency('juicefs').attachment_model).toBe('single-writer');
  expect(volumeAttachmentConsistency('juicefs', null).attachment_model).toBe('single-writer');
});

test('a shared volume states that it carries neither shared mappings nor xattrs', async () => {
  // Measured in a sandbox on a mounted volume: mmap(MAP_SHARED) → ENODEV for
  // PROT_READ as well as PROT_WRITE, setxattr → ENOTSUP. Silence let a
  // workload discover both at runtime, waiting on a host flag that will never
  // be turned on.
  for (const rows of [withoutGrant, withGrant]) {
    await seed(rows);
    const block = volumeAttachmentConsistency('juicefs', ORG);
    expect(block.shared_mmap).toBeFalse();
    expect(block.extended_attributes).toBeFalse();
  }
  // It survives JSON, which is the only form a tenant ever sees.
  const wire = JSON.parse(JSON.stringify(
    publicVolumeAttachment({ id: 'att_1', volumeId: 'vol_1', sandboxId: 'sbx_1', driver: 'juicefs' }, ORG),
  ));
  expect(wire.consistency.shared_mmap).toBe(false);
  expect(wire.consistency.extended_attributes).toBe(false);
});

test('the other drivers are unchanged, and no org policy moves them', async () => {
  const objectBacked = {
    model: 'whole-object-replace',
    atomic_append: false,
    advisory_locks: false,
    // The same shared export, so the same two answers.
    shared_mmap: false,
    extended_attributes: false,
    shared_file_writes: 'single-writer',
    attachment_model: 'single-writer',
    safe_pattern: 'write whole files; one read-write attachment at a time',
  } as const;
  const hostLocal = {
    model: 'posix',
    atomic_append: true,
    advisory_locks: true,
    // A real ext4 mount on a virtio-blk disk in one guest: nothing is
    // re-exported, so both behave as the kernel ordinarily does.
    shared_mmap: true,
    extended_attributes: true,
    shared_file_writes: 'single-writer',
    attachment_model: 'single-writer',
    safe_pattern: 'one sandbox at a time; the volume follows it to its host',
  } as const;
  for (const rows of [withoutGrant, withGrant]) {
    await seed(rows);
    expect(volumeAttachmentConsistency('object_fuse', ORG)).toEqual(objectBacked);
    // A concurrent-writer grant is a JuiceFS policy. It must not reach a
    // driver whose one-writer fence is the control plane's own.
    for (const driver of ['local', null] as Array<string | null>) {
      expect(volumeAttachmentConsistency(driver, ORG)).toEqual(hostLocal);
    }
  }
});
