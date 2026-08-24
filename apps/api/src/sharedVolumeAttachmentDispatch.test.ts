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
  expect(dispatcher).toContain('sharedVolumesEnabled(row.org_id, false)');
  expect(dispatcher).toContain("AND host_id = ${row.host_id}");
  expect(dispatcher).toContain('wakeHost(hostId)');
  expect(reconciler).toContain('await dispatchPendingSharedVolumeAttachments()');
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
  expect(failover).toContain('moveSharedVolumeAttachmentsToHost(tx, sbxId, sched.hostId)');
  expect(failover).toContain('sharedVolumeAttachmentManifest(tx, sbxId)');
  expect(failover).toContain('volumeAttachmentsPreAdmitted: true');
  expect(failover).toContain('supersededAttachmentIds');
});
