import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const src = (name: string) => readFileSync(join(import.meta.dir, name), 'utf8');
const dispatcher = src('sharedVolumeAttachmentDispatch.ts');
const reconciler = src('reconciler.ts');
const migration = src('migration.ts');
const sandboxes = src('api/sandboxes.ts');

test('pending Shared attachments have a bounded, host-live reconciler dispatcher', () => {
  expect(dispatcher).toContain('SHARED_ATTACHMENT_DISPATCH_LIMIT = 64');
  expect(dispatcher).toContain("a.state = 'pending'");
  expect(dispatcher).toContain("s.state = 'running'");
  expect(dispatcher).toContain("h.state = 'ready'");
  expect(dispatcher).toContain('h.last_heartbeat > NOW()');
  expect(dispatcher).toContain('FOR UPDATE OF a SKIP LOCKED');
  expect(dispatcher).toContain('const enabledOrgIds = sharedVolumeEnabledOrgIds()');
  expect(dispatcher).toContain('AND v.org_id IN (');
  expect(dispatcher).toContain("AND host_id = ${row.host_id}");
  expect(dispatcher).toContain('wakeHost(hostId)');
  expect(reconciler).toContain('await dispatchPendingSharedVolumeAttachments()');
});

test('RW policy rejection terminalizes attach work before detaching the authority row', () => {
  const rejection = dispatcher.slice(
    dispatcher.indexOf("if (row.mode === 'rw'"),
    dispatcher.indexOf('const existing = await tx.execute', dispatcher.indexOf("if (row.mode === 'rw'")),
  );
  expect(rejection).toContain("op = 'volume.shared_attach'");
  expect(rejection).toContain('finished_at IS NULL');
  expect(rejection).toContain('FOR UPDATE');
  expect(rejection).toContain("status: 'cancelled'");
  expect(rejection).toContain("op: 'volume.shared_detach'");
  expect(rejection).toContain("command.status === 'in_progress'");
  expect(rejection.indexOf("status: 'cancelled'")).toBeLessThan(rejection.indexOf('detachedAt: new Date()'));
  expect(rejection).toContain('operationCommandId: cleanupCommandId');
});

test('lifecycle replay is Shared-only, stable-id, host-fenced, and legacy repair is bounded', () => {
  expect(dispatcher).toContain('export async function rearmAttachedSharedVolumeAttachments');
  expect(dispatcher).toContain("a.state = 'attached'");
  // Lifecycle replay is deliberately limited to the legacy object-FUSE
  // driver. JuiceFS has a separately fenced recovery protocol and must not
  // be rearmed through this dispatcher merely because it is also `shared`.
  expect(dispatcher).toContain("v.driver = 'object_fuse'");
  expect(dispatcher).toContain('a.host_id = ${options.hostId}');
  expect(dispatcher).toContain('s.host_id = ${options.hostId}');
  expect(dispatcher).toContain('const createdBefore = options.createdBefore.toISOString()');
  expect(dispatcher).toContain('a.created_at <= ${createdBefore}::timestamptz');
  expect(dispatcher).toContain('operation_command_id = NULL');
  expect(dispatcher).not.toContain('SET id =');
  expect(dispatcher).toContain('SHARED_ATTACHMENT_REPLAY_REPAIR_LIMIT');
  expect(dispatcher).toContain('SHARED_ATTACHMENT_REPLAY_ERROR');
  expect(dispatcher).toContain('FOR UPDATE OF a SKIP LOCKED');
  expect(reconciler).toContain('repairLegacySharedVolumeReplayAttachments(db)');
});

test('every automatic backup recovery path preserves Shared attachment generations', () => {
  for (const fn of ['restorePhantomReaped', 'reconcileRestoringFailures', 'restoreLostStopSnap']) {
    const start = reconciler.indexOf(`function ${fn}`);
    expect(start).toBeGreaterThan(-1);
    const next = reconciler.indexOf('\nexport async function ', start + 20);
    const body = reconciler.slice(start, next === -1 ? undefined : next);
    expect(body).toContain('backup_volume_attachment_manifest');
    expect(body).toContain('moveSharedVolumeAttachmentsToHost(tx');
    expect(body).toContain('volumeAttachmentsPreAdmitted: true');
    expect(body).toContain('supersededAttachmentIds');
  }
});

test('a source-host command cannot settle a target-owned attachment after relocation', () => {
  const attach = reconciler.slice(
    reconciler.indexOf('export async function reconcileSharedVolumeAttachments'),
    reconciler.indexOf('const localTerminal'),
  );
  expect(attach).toContain('AND a.host_id = c.host_id');
  expect(dispatcher).toContain('AND host_id = ${row.host_id}');
  expect(dispatcher).toContain('moveSharedVolumeAttachmentsToHost');
  expect(migration).toContain('moveSharedVolumeAttachmentsToHost(tx, sandboxId, tgt.id)');
  expect(migration).toContain('moveSharedVolumeAttachmentsToHost(tx, sandboxId, src.id)');
  expect(sandboxes).toContain('moveSharedVolumeAttachmentsToHost(tx, id, sched.hostId)');
});

test('host-loss restore atomically pre-admits stable Shared attachment ids', () => {
  const failover = reconciler.slice(reconciler.indexOf('const lostSbx'), reconciler.indexOf('} else {', reconciler.indexOf('const lostSbx')));
  expect(failover).toContain('backup_volume_attachment_manifest');
  expect(failover).toContain("entry.type === 'local'");
  expect(failover).toContain('refusing automatic re-placement');
  expect(failover).toContain('backup volume attachment manifest changed before host-loss restore admission');
  expect(failover).toContain('moveSharedVolumeAttachmentsToHost(tx, sbxId, sched.hostId)');
  expect(failover).toContain('sharedVolumeAttachmentManifest(tx, sbxId)');
  expect(failover).toContain('current Shared Volume attachment set differs from the backup manifest');
  expect(failover).toContain('volumeAttachmentsPreAdmitted: true');
  expect(failover).toContain('supersededAttachmentIds');
});

test('automatic recovery treats missing historical attachment metadata as unknown', () => {
  const parser = reconciler.slice(
    reconciler.indexOf('function recoveryVolumeManifest'),
    reconciler.indexOf('function recoveryManifestsEqual'),
  );
  expect(parser).toContain('if (!Array.isArray(value)) return null');
});

test('periodic backups emit a canonical driver in their persisted attachment manifest', () => {
  const backup = reconciler.slice(
    reconciler.indexOf('// 3.6) Continuous backup'),
    reconciler.indexOf('// 4) Capacity reconciliation'),
  );

  // The attached relation carries JuiceFS as `shared` just like object-FUSE;
  // the driver is the discriminator recovery needs to choose the right path.
  expect(backup).toContain("COALESCE(v.driver, CASE WHEN v.type = 'local' THEN 'local' ELSE 'object_fuse' END) AS driver");
  // Pre-attachment local volumes use only the historical attached_to column.
  // Their type is fixed to local, so do not omit the discriminator there either.
  expect(backup).toContain("SELECT v.id, v.type, 'local' AS driver");
  expect(backup).toContain("'driver', driver");
  // The query result, rather than a reconstructed subset, is sent to the host
  // and later persisted by sandbox.backup completion.
  expect(backup).toContain('volumeAttachmentManifest: attachmentManifest?.manifest ?? []');
});
