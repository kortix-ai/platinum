// Regression fences for create-time volume attachment admission and handoff.
// The behavioural host/CP integration test runs against local Postgres + KVM;
// these fast source-level tests protect the two ordering invariants that are
// otherwise easy to regress during a route refactor.

import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const src = (name: string) => readFileSync(join(import.meta.dir, name), 'utf8');
const sandboxes = src('api/sandboxes.ts');
const hosts = src('api/hosts.ts');
const volumes = src('api/volumes.ts');
const dispatcher = src('sharedVolumeAttachmentDispatch.ts');
const mountPaths = src('volumeMountPaths.ts');

test('native create accepts explicit volume attachments while legacy ids remain local-only', () => {
  expect(sandboxes).toContain('volumes: z.array(z.object({');
  expect(sandboxes).toContain('volume_id: z.string().min(1).max(128)');
  expect(sandboxes).toContain("mode: z.enum(['rw', 'ro']).default('rw')");
  expect(sandboxes).toContain('shared_volume_legacy_attach_unsupported');
  expect(sandboxes).toContain('localVolumeIds.length > 0');
});

test('explicit attachments are admitted transactionally and Shared mounts wait for running', () => {
  const admission = sandboxes.slice(
    sandboxes.indexOf('// Cold-boot path: resolve volumes'),
    sandboxes.indexOf('// Choose op: if a snapshot template exists'),
  );
  expect(admission).toContain(".for('update')");
  expect(admission).toContain('tx.insert(volumeAttachments).values');
  expect(admission).toContain("state: 'pending'");
  expect(hosts).toContain('async function enqueueCreateTimeSharedAttachments');
  expect(hosts).toContain('const replayVolumeOps = new Set([');
  expect(hosts).toContain("'sandbox.create', 'sandbox.clone', 'sandbox.restore', 'sandbox.restore_from_backup'");
  expect(hosts).toContain("'sandbox.start', 'sandbox.resume', 'sandbox.resize_boot', 'sandbox.unarchive'");
  expect(hosts).toContain("replayVolumeOps.has(origCmd.op) && body.status === 'done'");
  expect(hosts).not.toContain("state: 'failed',\n          error: 'shared volume attach dispatch failed; retry the attachment'");
  expect(hosts).toContain("body.sandboxStateUpdate?.state === 'running'");
  expect(hosts).toContain('dispatchPendingSharedVolumeAttachments({ hostId, sandboxId })');
  expect(dispatcher).toContain("op: 'volume.shared_attach'");
  expect(dispatcher).toContain('organizationId: row.org_id');
});

test('failed sandbox creation releases pending Shared attachment uniqueness leases', () => {
  const rollback = hosts.slice(hosts.indexOf('const failedInitialCreate'));
  expect(rollback).toContain('UPDATE ${volumeAttachments}');
  expect(rollback).toContain("initial sandbox creation failed before volume attachment completed");
  expect(rollback).toContain('detached_at = NOW()');
  expect(rollback).toContain('rearmAttachedSharedVolumeAttachments(tx');
  expect(rollback).toContain('SHARED_ATTACHMENT_REPLAY_ERROR');
});

test('successful CH-graph lifecycle completions rearm only their prior Shared generation', () => {
  expect(hosts).toContain('const rebuildVolumeGraphOps = new Set([');
  for (const op of ['sandbox.restore', 'sandbox.restore_from_backup', 'sandbox.start', 'sandbox.resume', 'sandbox.resize_boot', 'sandbox.unarchive']) {
    expect(hosts).toContain(`'${op}'`);
  }
  expect(hosts).toContain('rebuildVolumeGraphOps.has(origCmd.op)');
  expect(hosts).toContain('createdBefore: origCmd.createdAt');
  expect(hosts).toContain('await enqueueCreateTimeSharedAttachments(hostId, origCmd.sandboxId)');
});

test('shared attachment listing is available independently of legacy attached_to', () => {
  const start = volumes.indexOf(".get('/:id/attachments'");
  const list = volumes.slice(start, volumes.indexOf(".get('/:id',", start));
  expect(list).toContain('volumeAttachments');
  expect(list).toContain('include_detached');
  expect(list).toContain('volumeReadableForOrg(v, auth.role === \'admin\')');
  expect(volumes).toContain('activeAttachmentCount');
  expect(volumes).toContain('a.detached_at IS NULL');
});

test('Local and Shared attachments reserve one cross-type mount namespace', () => {
  expect(volumes).toContain('sandboxVolumeMountPathCollision');
  expect(mountPaths).toContain('findVolumeMountPathCollision(rows.map');
  expect(volumes).toContain("state: 'pending'");
  expect(volumes).toContain('await tx.insert(volumeAttachments).values({');
  expect(sandboxes).toContain('await tx.insert(volumeAttachments).values({ id: `vatt_${ulid()}`');
  expect(sandboxes).toContain('validateGuestMountPath(mountPath)');
});

test('hot attachment admission rechecks the locked sandbox lifecycle state', () => {
  expect(volumes).toContain('SELECT id, state, host_id, deleted_at');
  expect(volumes).toContain("return { kind: 'sandbox' as const");
  expect(volumes).toContain("sandboxRow.state !== 'running'");
});
