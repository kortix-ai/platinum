import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const recovery = readFileSync(new URL('./juicefsOperationRecovery.ts', import.meta.url), 'utf8');
const admin = readFileSync(new URL('./api/juicefsRecoveryAdmin.ts', import.meta.url), 'utf8');

test('deleted-sandbox recovery reuses the original owner and fences lineage', () => {
  expect(recovery).toContain('retryDeletedSandboxCleanup');
  expect(recovery).toContain("eq(hostCommands.op, 'sandbox.delete')");
  expect(recovery).toContain("status: 'pending'");
  expect(recovery).toContain('recoveryRetry: {');
  expect(recovery).toContain("sandbox_cleanup_lineage_changed");
  expect(recovery).toContain("sandbox_cleanup_conflict");
  expect(recovery).not.toContain("releaseCapacity(sandbox.hostId");
});

test('historical checkpoint recovery is a separate failed-parent path', () => {
  expect(recovery).toContain('resumeHistoricalDeletedCheckpoint');
  expect(recovery).toContain("sql`${volumeAttachments.detachedAt} IS NOT NULL`");
  expect(recovery).toContain("historicalDeletedCheckpoint: true");
  expect(recovery).toContain("eq(juicefsVolumeOperations.state, 'failed'), isNull(juicefsVolumeOperations.commandId)");
});

test('cleanup retry is authenticated by the existing development admin gate', () => {
  expect(admin).toContain("c.get('auth')?.role !== 'admin'");
  expect(admin).toContain("/juicefs/filesystem-recovery/sandboxes/:id/delete-retry");
});
