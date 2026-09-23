import { afterAll, beforeAll, expect } from 'bun:test';
import { sql } from 'drizzle-orm';
import type postgres from 'postgres';
import { cfgBool, cfgJson, K, loadConfig, setConfig } from './config';
import { db } from './db/client';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { DB_READY, dbTest, intPg } from './test/integration';
import {
  assertJuicefsAttachLimitsInTransaction,
  assertJuicefsRwAttachmentCapsAfterOrgLock,
  JuicefsVolumeLimitError,
  lockJuicefsVolumeOrgInTransaction,
} from './juicefsVolumeQuota';
import { volumeAttachmentConsistency } from './api/volumeApiModels';

let pg: ReturnType<typeof postgres> | null = null;
let originalOverrides: Record<string, unknown> = {};
let originalMultiRw = false;
let originalEmergencyLock = false;
const fixtures: Array<{ orgId: string; hostId: string; templateId: string }> = [];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(12);
  originalOverrides = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {};
  originalMultiRw = cfgBool(K.JUICEFS_MULTI_RW_ENABLED);
  originalEmergencyLock = cfgBool(K.JUICEFS_EMERGENCY_WRITE_LOCK);
  await setConfig(K.JUICEFS_MULTI_RW_ENABLED, true, 'juicefsVolumeQuota.int.test');
  await setConfig(K.JUICEFS_EMERGENCY_WRITE_LOCK, false, 'juicefsVolumeQuota.int.test');
  await loadConfig();
});

afterAll(async () => {
  if (!pg) return;
  for (const fixture of fixtures) {
    await pg`DELETE FROM volume_attachments WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${fixture.orgId})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${fixture.orgId}`;
    await pg`DELETE FROM volumes WHERE org_id = ${fixture.orgId}`;
    await pg`DELETE FROM templates WHERE id = ${fixture.templateId}`;
    await pg`DELETE FROM hosts WHERE id = ${fixture.hostId}`;
    await cleanupOrg(pg, fixture.orgId);
  }
  await setConfig(K.ORG_OVERRIDES, originalOverrides, 'juicefsVolumeQuota.int.test.restore');
  await setConfig(K.JUICEFS_MULTI_RW_ENABLED, originalMultiRw, 'juicefsVolumeQuota.int.test.restore');
  await setConfig(K.JUICEFS_EMERGENCY_WRITE_LOCK, originalEmergencyLock, 'juicefsVolumeQuota.int.test.restore');
  await loadConfig();
  await pg.end();
});

async function fixture(
  cap: number,
  states: Array<'pending' | 'attached' | 'detaching'>,
  // Default-granted because juicefsVolumeAllowConcurrentWriters is
  // default-false and its refusal sits AHEAD of the capacity check -- so
  // without it the capacity cases below are rejected by the gate and the
  // helper they exist to cover is never reached. The gate's own cases pass
  // false and address it directly.
  opts: { concurrentWriters?: boolean; mountedPerSandbox?: number } = {},
) {
  const orgId = await makeOrg(pg!);
  const hostId = await makeHost(pg!, { state: 'ready' });
  const templateId = await makeTemplate(pg!, { id: `tpl_jf_quota_${orgId}` });
  fixtures.push({ orgId, hostId, templateId });
  const overrides = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {};
  await setConfig(K.ORG_OVERRIDES, {
    ...overrides,
    [orgId]: {
      tier: 't2',
      juicefsVolumeAllowRwMount: true,
      juicefsVolumeAllowConcurrentWriters: opts.concurrentWriters ?? true,
      juicefsVolumeMaxRwAttachments: cap,
      // The tier fallback is 0, which disables every JuiceFS mount. Only the
      // single-attach guard reads it, so the batch cases above are unaffected.
      juicefsVolumeMaxMountedPerSandbox: opts.mountedPerSandbox ?? 4,
    },
  }, 'juicefsVolumeQuota.int.test');
  await loadConfig();

  const volumeId = `vol_jf_quota_${orgId}`;
  await pg!`INSERT INTO volumes (id, org_id, name, type, driver, size_gb, state, inode_quota, storage_config_fingerprint)
    VALUES (${volumeId}, ${orgId}, ${volumeId}, 'shared', 'juicefs', 1, 'available', 1024, ${'a'.repeat(64)})`;
  const live: Array<{ sandboxId: string; mountPath: string }> = [];
  for (const [index, state] of states.entries()) {
    const sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId });
    const mountPath = `/mnt/jf-${index}`;
    await pg!`INSERT INTO volume_attachments
      (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, driver, state)
      VALUES (${`vatt_jf_quota_${orgId}_${index}`}, ${volumeId}, ${sandboxId}, ${hostId},
              ${mountPath}, '', 'rw', 'juicefs', ${state})`;
    live.push({ sandboxId, mountPath });
  }
  const otherSandboxId = await makeSandbox(pg!, { orgId, templateId, hostId });
  return { orgId, volumeId, live, otherSandboxId };
}

async function admit(input: {
  orgId: string;
  volumeId: string;
  attachments: Array<{ volumeId: string; mode: 'ro' | 'rw'; sandboxId?: string; mountPath?: string }>;
}) {
  return db.transaction(async (tx) => {
    // This is the clone/fork/restore order: org fence, volume resource, then
    // the shared batch helper's live pending/attached/detaching count.
    await lockJuicefsVolumeOrgInTransaction(tx, input.orgId);
    await tx.execute(sql`SELECT id FROM volumes WHERE id = ${input.volumeId} FOR UPDATE`);
    await assertJuicefsRwAttachmentCapsAfterOrgLock(tx, { orgId: input.orgId, attachments: input.attachments });
  });
}

dbTest('actual JuiceFS cap helper counts pending, attached, and detaching writers at the cap', async () => {
  const f = await fixture(3, ['pending', 'attached', 'detaching']);
  await expect(admit({ ...f, attachments: [{ volumeId: f.volumeId, mode: 'rw' }] }))
    .rejects.toBeInstanceOf(JuicefsVolumeLimitError);
  await expect(admit({ ...f, attachments: [{ volumeId: f.volumeId, mode: 'rw' }] }))
    .rejects.toMatchObject({ code: 'juicefs_rw_attachment_limit' });
});

dbTest('actual JuiceFS cap helper permits RO and no-new-entry reattach at the RW cap', async () => {
  const f = await fixture(1, ['attached']);
  await expect(admit({ ...f, attachments: [{ volumeId: f.volumeId, mode: 'ro' }] })).resolves.toBeUndefined();
  await expect(admit({ ...f, attachments: [] })).resolves.toBeUndefined();
});

dbTest('actual JuiceFS cap helper sums duplicate new RW manifest entries before admitting', async () => {
  const f = await fixture(3, ['pending', 'attached']);
  await expect(admit({ ...f, attachments: [
    { volumeId: f.volumeId, mode: 'rw' },
    { volumeId: f.volumeId, mode: 'rw' },
  ] })).rejects.toMatchObject({ code: 'juicefs_rw_attachment_limit' });
});

// A retry of the same attach -- same volume, same sandbox, same mount path --
// is what a dropped response, a client reconnect, or a restarted orchestrator
// produces. It describes the export that already exists, so the writer gate
// must not report it as a second concurrent writer to an organization that has
// exactly one.
dbTest('an identical re-attach is not charged as a second concurrent writer', async () => {
  const f = await fixture(1, ['attached'], { concurrentWriters: false });
  const held = f.live[0]!;
  await expect(admit({
    ...f,
    attachments: [{ volumeId: f.volumeId, mode: 'rw', sandboxId: held.sandboxId, mountPath: held.mountPath }],
  })).resolves.toBeUndefined();
  // A pending or detaching row is just as much the caller's own export.
  const draining = await fixture(1, ['detaching'], { concurrentWriters: false });
  await expect(admit({
    ...draining,
    attachments: [{
      volumeId: draining.volumeId, mode: 'rw',
      sandboxId: draining.live[0]!.sandboxId, mountPath: draining.live[0]!.mountPath,
    }],
  })).resolves.toBeUndefined();
});

dbTest('a second sandbox writing the same volume is still refused as a concurrent writer', async () => {
  const f = await fixture(8, ['attached'], { concurrentWriters: false });
  // Same mount path, different sandbox: two guests, one volume, no way to
  // serialise them. The capacity number is deliberately far above one.
  await expect(admit({
    ...f,
    attachments: [{ volumeId: f.volumeId, mode: 'rw', sandboxId: f.otherSandboxId, mountPath: f.live[0]!.mountPath }],
  })).rejects.toMatchObject({ code: 'juicefs_concurrent_writers_unsupported' });
});

dbTest('the same sandbox at a different mount path is still refused as a concurrent writer', async () => {
  const f = await fixture(8, ['attached'], { concurrentWriters: false });
  await expect(admit({
    ...f,
    attachments: [{ volumeId: f.volumeId, mode: 'rw', sandboxId: f.live[0]!.sandboxId, mountPath: '/mnt/jf-elsewhere' }],
  })).rejects.toMatchObject({ code: 'juicefs_concurrent_writers_unsupported' });
  // A caller that cannot name the export it is claiming is treated as new.
  await expect(admit({ ...f, attachments: [{ volumeId: f.volumeId, mode: 'rw' }] }))
    .rejects.toMatchObject({ code: 'juicefs_concurrent_writers_unsupported' });
});

dbTest('the concurrent-writer grant still admits a second sandbox up to capacity', async () => {
  const granted = await fixture(2, ['attached'], { concurrentWriters: true });
  await expect(admit({
    ...granted,
    attachments: [{ volumeId: granted.volumeId, mode: 'rw', sandboxId: granted.otherSandboxId, mountPath: '/mnt/jf-second' }],
  })).resolves.toBeUndefined();
  // And past capacity it is still the capacity refusal, not the writer gate.
  const full = await fixture(1, ['attached'], { concurrentWriters: true });
  await expect(admit({
    ...full,
    attachments: [{ volumeId: full.volumeId, mode: 'rw', sandboxId: full.otherSandboxId, mountPath: '/mnt/jf-second' }],
  })).rejects.toMatchObject({ code: 'juicefs_rw_attachment_limit' });
});

/** The public attach path's own guard, for a second sandbox on a live volume. */
async function secondSandboxAttachAdmitted(f: {
  orgId: string; volumeId: string; otherSandboxId: string;
}): Promise<boolean> {
  try {
    await db.transaction((tx) => assertJuicefsAttachLimitsInTransaction(tx, {
      orgId: f.orgId, volumeId: f.volumeId, sandboxId: f.otherSandboxId,
      mode: 'rw', mountPath: '/mnt/jf-second',
    }));
    return true;
  } catch (error) {
    if (error instanceof JuicefsVolumeLimitError) return false;
    throw error;
  }
}

// The published capability and the refusal are the SAME claim, so they are
// pinned to each other here rather than each being asserted on its own. The
// case that made this necessary is the second one: the concurrent-writer grant
// is present and the read-write ceiling is one, so the attach is refused by
// the ceiling while the block used to advertise multi-writer.
dbTest('the advertised attachment model is what a second attach actually meets', async () => {
  const cases: Array<{ cap: number; concurrentWriters: boolean; mountedPerSandbox?: number }> = [
    { cap: 2, concurrentWriters: true },
    { cap: 1, concurrentWriters: true },
    { cap: 8, concurrentWriters: false },
    { cap: 0, concurrentWriters: false },
    { cap: 2, concurrentWriters: true, mountedPerSandbox: 0 },
  ];
  const admissions: boolean[] = [];
  for (const policy of cases) {
    const f = await fixture(policy.cap, ['attached'], policy);
    const admitted = await secondSandboxAttachAdmitted(f);
    admissions.push(admitted);
    expect(volumeAttachmentConsistency('juicefs', f.orgId).attachment_model)
      .toBe(admitted ? 'multi-writer' : 'single-writer');
  }
  // And the matrix is not vacuous: exactly the first case admits a second
  // writer, so 'multi-writer' was genuinely reachable and genuinely withheld.
  expect(admissions).toEqual([true, false, false, false, false]);
});
