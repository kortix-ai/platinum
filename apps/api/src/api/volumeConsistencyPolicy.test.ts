/**
 * The consistency block has to answer with what production actually does.
 *
 * `attachment_model` claims whether a SECOND live read-write attachment can
 * exist. On the shared JuiceFS path that is not a property of the engine, and
 * it is not one switch either: the attach path refuses a second writer with
 * `juicefs_concurrent_writers_unsupported` without the
 * `juicefsVolumeAllowConcurrentWriters` grant, and refuses it again with
 * `juicefs_rw_attachment_limit` when the read-write attachment ceiling leaves
 * no room — so an organization holding the grant at a ceiling of one is held
 * at one writer just as firmly as one without the grant. Either answer of
 * `multi-writer` to an organization whose next attach returns 409 is worse
 * than reporting nothing, so the value is resolved through the same predicate
 * the guard composes its refusals from.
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
import { K, loadConfig, juicefsVolumeLimits, type JuicefsVolumeLimits } from '../config';
import {
  juicefsEffectiveRwAttachmentCap,
  juicefsRwAttachmentCapExceededVolume,
  juicefsRwMountAdmissible,
  juicefsSandboxMountsAdmissible,
} from '../juicefsAttachmentLimits';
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

/**
 * Every input the attach path reads, defaulted to a policy that WOULD admit a
 * second writer. Each case below then moves exactly one of them, so a test
 * that reports `single-writer` names the single gate responsible.
 */
type Policy = {
  multiRwEnabled?: boolean;
  emergencyWriteLock?: boolean;
  allowRwMount?: boolean;
  allowConcurrentWriters?: boolean;
  maxRwAttachments?: number;
  maxMountedPerSandbox?: number;
};

function policyRows(policy: Policy = {}): Array<{ key: string; value: unknown }> {
  const allowRwMount = policy.allowRwMount ?? true;
  // An override map that grants concurrent writers without the read-write
  // mount grant is REFUSED by the config validator, which would leave the
  // previous value in force and quietly test the wrong organization. Denying
  // the mount denies the grant with it, which is the only shape an operator
  // can actually store.
  const allowConcurrentWriters = allowRwMount && (policy.allowConcurrentWriters ?? true);
  return [
    { key: K.JUICEFS_MULTI_RW_ENABLED, value: policy.multiRwEnabled ?? true },
    { key: K.JUICEFS_EMERGENCY_WRITE_LOCK, value: policy.emergencyWriteLock ?? false },
    { key: K.ORG_OVERRIDES, value: { [ORG]: {
      tier: 't2',
      juicefsVolumeAllowRwMount: allowRwMount,
      juicefsVolumeAllowConcurrentWriters: allowConcurrentWriters,
      // The tier fallback for both of these is 0, which is DISABLED. A test
      // that wants a gate open has to say so.
      juicefsVolumeMaxRwAttachments: policy.maxRwAttachments ?? 32,
      juicefsVolumeMaxMountedPerSandbox: policy.maxMountedPerSandbox ?? 32,
    } } },
  ];
}

/** Seed, and prove the seed was applied rather than refused into the last one. */
async function applied(policy: Policy): Promise<JuicefsVolumeLimits> {
  await seed(policyRows(policy));
  const limits = juicefsVolumeLimits(ORG);
  expect(limits.juicefsVolumeMaxRwAttachments).toBe(policy.maxRwAttachments ?? 32);
  expect(limits.juicefsVolumeMaxMountedPerSandbox).toBe(policy.maxMountedPerSandbox ?? 32);
  expect(limits.emergencyWriteLock).toBe(policy.emergencyWriteLock ?? false);
  expect(limits.juicefsVolumeAllowRwMount).toBe(policy.allowRwMount ?? true);
  return limits;
}

/** The default posture: read-write mounts on, concurrent writers never granted. */
const withoutGrant = policyRows({ allowConcurrentWriters: false });

/** The same organization after an operator grants the semantics explicitly. */
const withGrant = policyRows();

async function modelFor(policy: Policy): Promise<string> {
  await applied(policy);
  return volumeAttachmentConsistency('juicefs', ORG).attachment_model;
}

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

test('with the grant AND room under the ceiling the same volume reports more than one writer', async () => {
  await seed(withGrant);
  expect(juicefsVolumeLimits(ORG).allowConcurrentWriters).toBeTrue();
  expect(volumeAttachmentConsistency('juicefs', ORG).attachment_model).toBe('multi-writer');
  expect(publicVolume({ id: 'vol_1', orgId: ORG, type: 'shared', driver: 'juicefs', sizeGb: 1 })
    .consistency.attachment_model).toBe('multi-writer');
  expect(publicVolumeAttachment({ id: 'att_1', volumeId: 'vol_1', sandboxId: 'sbx_1', driver: 'juicefs' }, ORG)
    .consistency.attachment_model).toBe('multi-writer');
});

/**
 * The grant is necessary and NOT sufficient, which is what the block used to
 * get wrong. An organization granted concurrent writers at a read-write
 * ceiling of one has its second attach refused by the ceiling — with
 * `juicefs_rw_attachment_limit` instead of the writer gate's code, but
 * refused — while the block advertised `multi-writer` to it.
 */
test('the read-write ceiling alone holds a granted organization at one writer', async () => {
  await applied({ maxRwAttachments: 1 });
  // The grant really is present: it is the ceiling doing this, nothing else.
  expect(juicefsVolumeLimits(ORG).allowConcurrentWriters).toBeTrue();
  expect(juicefsEffectiveRwAttachmentCap(juicefsVolumeLimits(ORG))).toBe(1);
  expect(volumeAttachmentConsistency('juicefs', ORG).attachment_model).toBe('single-writer');
  expect(publicVolume({ id: 'vol_1', orgId: ORG, type: 'shared', driver: 'juicefs', sizeGb: 1 })
    .consistency.attachment_model).toBe('single-writer');
  expect(publicVolumeAttachment({ id: 'att_1', volumeId: 'vol_1', sandboxId: 'sbx_1', driver: 'juicefs' }, ORG)
    .consistency.attachment_model).toBe('single-writer');
  // Two is the smallest ceiling that leaves room for a second writer.
  expect(await modelFor({ maxRwAttachments: 2 })).toBe('multi-writer');
  expect(juicefsVolumeLimits(ORG).juicefsVolumeMaxRwAttachments).toBe(2);
});

test('each remaining gate, alone, holds the volume at one writer', async () => {
  // A zero ceiling is DISABLED, not unlimited: the attach path answers 503
  // juicefs_rw_mount_disabled before it reaches any writer question.
  expect(await modelFor({ maxRwAttachments: 0 })).toBe('single-writer');
  // The organization may not take a read-write mount at all, so it cannot
  // hold the concurrent-writer grant either — the validator refuses that map.
  expect(await modelFor({ allowRwMount: false })).toBe('single-writer');
  // The deployment-wide flag is off, so no organization has either grant.
  expect(await modelFor({ multiRwEnabled: false })).toBe('single-writer');
  // The emergency write lock stops every read-write mount fleet-wide.
  expect(await modelFor({ emergencyWriteLock: true })).toBe('single-writer');
  // No sandbox may hold a JuiceFS mount at all, so there is no first writer
  // to be concurrent with, let alone a second.
  expect(await modelFor({ maxMountedPerSandbox: 0 })).toBe('single-writer');
  // And with every gate open it is still multi-writer, so the cases above are
  // each moving one thing rather than testing a broken baseline.
  expect(await modelFor({})).toBe('multi-writer');
});

/**
 * What `assertJuicefsRwAttachmentCapsAfterOrgLock` +
 * `assertJuicefsAttachLimitsInTransaction` would do to a second read-write
 * attachment on a volume that already has one, composed from the very helpers
 * those two call. The DB-backed cases in juicefsVolumeQuota.int.test.ts pin
 * the real guard against the same expectation; this keeps the pin running in
 * a suite with no database.
 */
function guardAdmitsASecondWriter(limits: JuicefsVolumeLimits): boolean {
  if (limits.emergencyWriteLock) return false;
  if (!juicefsRwMountAdmissible(limits)) return false;
  const existing = new Map([['vol_1', 1]]);
  const incoming = new Map([['vol_1', 1]]);
  if (!limits.allowConcurrentWriters
    && juicefsRwAttachmentCapExceededVolume(existing, incoming, 1)) return false;
  if (juicefsRwAttachmentCapExceededVolume(existing, incoming, juicefsEffectiveRwAttachmentCap(limits))) return false;
  if (!juicefsSandboxMountsAdmissible(limits)) return false;
  return true;
}

test('the reported model never contradicts the policy the attach path enforces', async () => {
  const cases: Policy[] = [
    {},
    { allowConcurrentWriters: false },
    { allowConcurrentWriters: false, maxRwAttachments: 1 },
    { maxRwAttachments: 1 },
    { maxRwAttachments: 2 },
    { maxRwAttachments: 0 },
    { allowRwMount: false },
    { multiRwEnabled: false },
    { emergencyWriteLock: true },
    { maxMountedPerSandbox: 0 },
    { maxMountedPerSandbox: 1 },
  ];
  for (const policy of cases) {
    const admitted = guardAdmitsASecondWriter(await applied(policy));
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
