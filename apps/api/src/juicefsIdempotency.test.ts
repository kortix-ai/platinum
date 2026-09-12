import { expect, test } from 'bun:test';
import { JuicefsOperationIdempotencyError, juicefsHostStageOperationId, juicefsOperationKey } from './juicefsVolumeOperations';

test('public JuiceFS lifecycle mutations require a caller-owned replay key', () => {
  try {
    juicefsOperationKey(undefined);
    throw new Error('expected a missing-key error');
  } catch (error) {
    expect(error).toBeInstanceOf(JuicefsOperationIdempotencyError);
    expect((error as JuicefsOperationIdempotencyError).code).toBe('idempotency_key_required');
  }
  expect(juicefsOperationKey('logical-create-001')).toBe('logical-create-001');
  expect(() => juicefsOperationKey('bad key')).toThrow(JuicefsOperationIdempotencyError);
});

test('all public JuiceFS mutation routes use the required-key helper', async () => {
  const routes = await Bun.file(new URL('./api/volumes.ts', import.meta.url)).text();
  const calls = routes.match(/juicefsOperationKey\(c\.req\.header\('idempotency-key'\)\)/g) ?? [];
  // create, bootstrap, resize, usage, checkpoint, restore, snapshot delete,
  // attach, detach and delete. Internal desired-state replay has its own
  // stable operation IDs and must not use a client header.
  expect(calls).toHaveLength(10);
  expect(routes).not.toContain("juicefsOperationKey(c.req.header('idempotency-key'),");
});

test('fork restore has one public operation but distinct replay-fenced host stages', async () => {
  const parent = 'jfop_01J123456789ABCDEFGHJKMNPQ';
  expect(juicefsHostStageOperationId(parent, 'create')).toBe(`${parent}-create`);
  expect(juicefsHostStageOperationId(parent, 'restore')).toBe(`${parent}-restore`);
  const routes = await Bun.file(new URL('./api/volumes.ts', import.meta.url)).text();
  const reconciler = await Bun.file(new URL('./reconciler.ts', import.meta.url)).text();
  expect(routes).toContain("juicefsHostStageOperationId(r.row.id, 'create')");
  expect(reconciler).toContain("juicefsHostStageOperationId(row.id, 'restore')");
  expect(reconciler).toContain('const hostOperationId = typeof row.payload?.operationId');
  expect(reconciler).toContain('receipt.operationId !== expectedHostOperationId');
});

test('one ready checkpoint can fork multiple caller-keyed targets while each restore edge stays immutable', async () => {
  const reconciler = await Bun.file(new URL('./reconciler.ts', import.meta.url)).text();
  const identityMigration = await Bun.file(new URL('../drizzle/migrations/0066_juicefs_shared_volumes.sql', import.meta.url)).text();
  // Completion may update the convenience projection for each successful
  // fork. The operation row, not this scalar, retains each durable target ID.
  expect(reconciler).toContain('set({ restoreVolumeId: row.target_volume_id })');
  expect(identityMigration).toContain('one checkpoint may create several independent fork volumes');
  expect(identityMigration).not.toContain('juicefs snapshot restore target is immutable');
  expect(identityMigration).toContain('juicefs operation restore target binding is immutable');
  // A same-key lost response still returns its original operation/target,
  // while a distinct caller key is a legitimate independent fork.
  const routes = await Bun.file(new URL('./api/volumes.ts', import.meta.url)).text();
  const restore = routes.slice(routes.indexOf(".post('/:id/snapshots/:snapshotId/restore'"), routes.indexOf("if (v.type === 'local')", routes.indexOf(".post('/:id/snapshots/:snapshotId/restore'")));
  expect(restore).toContain('findJuicefsOperationReplay');
  expect(restore).toContain('target_volume_id: earlyReplay.targetVolumeId');
});

test('public attachment identity is caller-key stable and replay probes precede destructive state guards', async () => {
  const routes = await Bun.file(new URL('./api/volumes.ts', import.meta.url)).text();
  const attach = routes.slice(routes.indexOf(".post('/:id/attach'"), routes.indexOf(".post('/:id/detach'"));
  const detach = routes.slice(routes.indexOf(".post('/:id/detach'"), routes.indexOf(".delete('/:id'"));
  const snapshotDelete = routes.slice(routes.indexOf(".delete('/:id/snapshots/:snapshotId'"), routes.indexOf(".delete('/:id'", routes.indexOf(".delete('/:id/snapshots/:snapshotId'")));
  const volumeDelete = routes.slice(routes.indexOf(".delete('/:id', async (c) =>"));
  const checkpoint = routes.slice(routes.indexOf(".post('/:id/snapshots', async (c) =>"), routes.indexOf(".post('/:id/snapshots/:snapshotId/restore'"));
  expect(routes).toContain('export function stableJuicefsAttachmentId(orgId: string, idempotencyKey: string)');
  expect(routes).toContain('sha256hex(`${orgId}\\u0000juicefs_attach\\u0000${idempotencyKey}`)');
  expect(attach).toContain('stableJuicefsAttachmentId(v.orgId, idempotencyKey)');
  expect(attach).toContain("kind: 'attach', idempotencyKey");
  expect(attach.indexOf('findJuicefsOperationReplay')).toBeLessThan(attach.indexOf('lockedSandbox'));
  expect(detach.indexOf('findJuicefsOperationReplay')).toBeLessThan(detach.indexOf('const [lockedVolume]'));
  expect(snapshotDelete.indexOf('findJuicefsOperationReplay')).toBeLessThan(snapshotDelete.indexOf('const [snapshot]'));
  expect(volumeDelete.indexOf('findJuicefsOperationReplay')).toBeLessThan(volumeDelete.indexOf('const [locked]'));
  expect(checkpoint.indexOf('findJuicefsOperationReplay')).toBeLessThan(checkpoint.indexOf('juicefsVolumesEnabled'));
  expect(checkpoint).toContain('id: replay.snapshotId, volume_id: replay.volumeId');
});

test('fresh pre-dispatch attachment and delete admission failures roll back their operation fence', async () => {
  const routes = await Bun.file(new URL('./api/volumes.ts', import.meta.url)).text();
  // A fresh blocked delete has no prior operation, so it must roll back its
  // get-or-create insert. An existing same-key operation is returned first.
  const deleteStart = routes.indexOf(".delete('/:id', async (c) =>");
  const deleteSlice = routes.slice(deleteStart);
  expect(deleteSlice).toContain('const earlyReplay = await db.transaction');
  expect(deleteSlice).not.toContain("state: 'cancelled', error: 'volume still has attachments");
  // Attach rejection throws through the transaction instead of storing a
  // cancelled pending row; the caller gets its exact admission status again.
  expect(routes).toContain('class JuicefsAttachmentAdmissionError');
  expect(routes).toContain('throw new JuicefsAttachmentAdmissionError(kind)');
  expect(routes).not.toContain("error: 'attach admission rejected before host dispatch'");
});

test('public JuiceFS attach scopes its sandbox row to the volume organization', async () => {
  const routes = await Bun.file(new URL('./api/volumes.ts', import.meta.url)).text();
  const attach = routes.slice(routes.indexOf(".post('/:id/attach'"), routes.indexOf(".post('/:id/detach'"));
  expect(attach).toContain('WHERE id = ${body.sandbox_id} AND org_id = ${v.orgId} FOR UPDATE');
  // No public request may reach a cross-organization guest; the DB trigger is
  // the second line of defence for reconciler and future writers.
  const migration = await Bun.file(new URL('../drizzle/migrations/0066_juicefs_shared_volumes.sql', import.meta.url)).text();
  expect(migration).toContain('volume_attachment_tenant_fence');
  expect(migration).toContain('volume attachment tenant identity mismatch');
  expect(migration).toContain('v.org_id IS DISTINCT FROM s.org_id');
  // Parent tenant identity is immutable too: an UPDATE of volumes.org_id or
  // sandboxes.org_id must not bypass an already-valid attachment edge.
  expect(migration).toContain('volume_attachment_parent_org_immutable');
  expect(migration).toContain('BEFORE UPDATE OF "org_id" ON "volumes"');
  expect(migration).toContain('BEFORE UPDATE OF "org_id" ON "sandboxes"');
});

test('create and fork restore replay only caller-stable input before gates and mutable source state', async () => {
  const routes = await Bun.file(new URL('./api/volumes.ts', import.meta.url)).text();
  const create = routes.slice(routes.indexOf(".post('/', async (c) =>"), routes.indexOf("if (requested.driver === 'object_fuse')"));
  const restore = routes.slice(routes.indexOf(".post('/:id/snapshots/:snapshotId/restore'"), routes.indexOf("if (v.type === 'local')", routes.indexOf(".post('/:id/snapshots/:snapshotId/restore'")));
  expect(create).toContain('const createRequest = {');
  expect(create.indexOf('findJuicefsOperationReplay')).toBeLessThan(create.indexOf('juicefsVolumesEnabled'));
  expect(create).toContain("request: createRequest");
  expect(restore).toContain('const restoreRequest = { sourceVolumeId: c.req.param(\'id\'), snapshotId, targetName: body.name ?? null }');
  expect(restore.indexOf('findJuicefsOperationReplay')).toBeLessThan(restore.indexOf('juicefsVolumesEnabled'));
  expect(restore).toContain('request: restoreRequest');
  expect(restore).not.toContain('targetName: body.name ?? `${v.name}-restore-${snapshotId.slice(-6)}` }');
});

test('disabling new JuiceFS admission cannot hide accepted operations or block detach/delete cleanup', async () => {
  const routes = await Bun.file(new URL('./api/volumes.ts', import.meta.url)).text();
  const operationGet = routes.slice(routes.indexOf(".get('/:id', async (c) =>", routes.indexOf('export const juicefsVolumeOperationsRoute')), routes.indexOf('function volumeReadableForOrg'));
  const detach = routes.slice(routes.indexOf(".post('/:id/detach'"), routes.indexOf(".delete('/:id'"));
  const remove = routes.slice(routes.indexOf(".delete('/:id', async (c) =>"));
  expect(operationGet).not.toContain('juicefsVolumesEnabled(row.orgId');
  expect(routes).toContain("if (driver === 'juicefs') return true;");
  expect(detach).not.toContain('juicefsVolumesEnabled(v.orgId');
  expect(remove).not.toContain('juicefsVolumesEnabled(v.orgId');
});
