import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const src = (path: string) => readFileSync(join(import.meta.dir, path), 'utf8');
const migration = readFileSync(join(import.meta.dir, '../drizzle/migrations/0061_shared_volume_host_capability.sql'), 'utf8');
const storageBindingMigration = readFileSync(join(import.meta.dir, '../drizzle/migrations/0062_shared_volume_storage_binding.sql'), 'utf8');
const writeGatewayMigration = readFileSync(join(import.meta.dir, '../drizzle/migrations/0064_shared_volume_write_gateway_capability.sql'), 'utf8');
const hostsRoute = src('api/hosts.ts');
const scheduler = src('scheduler.ts');
const sandboxes = src('api/sandboxes.ts');
const volumes = src('api/volumes.ts');
const dispatch = src('sharedVolumeAttachmentDispatch.ts');
const reconciler = src('reconciler.ts');

test('migration makes old and rolled-back hosts ineligible without touching Local Volumes', () => {
  expect(migration).toContain('"shared_volume_v" integer DEFAULT 0 NOT NULL');
  expect(migration).toContain('"shared_volume_config_fingerprint" text');
  expect(storageBindingMigration).toContain('"storage_config_fingerprint" text');
  expect(migration).toContain("'^[0-9a-f]{64}$'");
  expect(migration).not.toContain('ACCESS_KEY');
  expect(migration).not.toContain('SECRET_KEY');
  expect(storageBindingMigration).not.toContain('SECRET_KEY');
  expect(writeGatewayMigration).toContain('"shared_volume_write_gateway_v" integer DEFAULT 0 NOT NULL');
  expect(writeGatewayMigration).toContain('"shared_volume_write_gateway_fingerprint" text');
  expect(writeGatewayMigration).toContain('"shared_volume_write_gateway_v" = 0 AND "shared_volume_write_gateway_fingerprint" IS NULL');
  expect(writeGatewayMigration).toContain('"shared_volume_write_gateway_v" > 0 AND "shared_volume_write_gateway_fingerprint" ~');
  expect(writeGatewayMigration).not.toContain('ACCESS_KEY');
  expect(writeGatewayMigration).not.toContain('SECRET_KEY');
});

test('register and heartbeat replace absent capability with v0/null', () => {
  expect(hostsRoute.match(/sharedVolumeV:\s*body\.sharedVolumeV\s*\?\?\s*0/g)?.length).toBeGreaterThanOrEqual(2);
  expect(hostsRoute.match(/sharedVolumeConfigFingerprint:\s*body\.sharedVolumeConfigFingerprint\s*\?\?\s*null/g)?.length).toBeGreaterThanOrEqual(2);
  expect(hostsRoute).toContain('upd.sharedVolumeV = body.sharedVolumeV ?? 0');
  expect(hostsRoute).toContain('upd.sharedVolumeConfigFingerprint = body.sharedVolumeConfigFingerprint ?? null');
  expect(hostsRoute.match(/sharedVolumeWriteGatewayV:\s*body\.sharedVolumeWriteGatewayV\s*\?\?\s*0/g)?.length).toBeGreaterThanOrEqual(2);
  expect(hostsRoute.match(/sharedVolumeWriteGatewayFingerprint:\s*body\.sharedVolumeWriteGatewayFingerprint\s*\?\?\s*null/g)?.length).toBeGreaterThanOrEqual(2);
  expect(hostsRoute).toContain('upd.sharedVolumeWriteGatewayV = body.sharedVolumeWriteGatewayV ?? 0');
  expect(hostsRoute).toContain('upd.sharedVolumeWriteGatewayFingerprint = body.sharedVolumeWriteGatewayFingerprint ?? null');
});

test('new Shared placement, hot attach, replay, and host moves all fail closed', () => {
  expect(scheduler.match(/sharedVolumeHostSqlGate\(requiredSharedVolumeFingerprint\)/g)?.length).toBeGreaterThanOrEqual(3);
  expect(scheduler.match(/sharedVolumeWriteGatewayHostSqlGate\(requiredSharedVolumeFingerprint\)/g)?.length).toBeGreaterThanOrEqual(3);
  expect(sandboxes).toContain('requiredSharedVolumeFingerprint: sharedVolumeFingerprint');
  expect(sandboxes).toContain('requireSharedVolumeWriteGateway = sharedVolumePlans.some');
  expect(sandboxes.match(/requireSharedVolumeWriteGateway,/g)?.length).toBeGreaterThanOrEqual(2);
  expect(volumes).toContain('hostSupportsSharedVolumeConfig(hostCapability, namespaceFingerprint)');
  expect(volumes).toContain('namespaceFingerprint, ...(sharedBody.mode === \'rw\' ? { rwGateway:');
  expect(dispatch).toContain('h.shared_volume_config_fingerprint = ${namespaceFingerprint}');
  expect(dispatch).toContain('v.storage_config_fingerprint = ${namespaceFingerprint}');
  expect(dispatch).toContain('hostSupportsSharedVolumeConfig(targetHost, namespaceFingerprint)');
});

test('volume data and destructive cleanup stay bound to the creation namespace', () => {
  expect(volumes).toContain('storageConfigFingerprint });');
  expect(volumes).toContain('sharedVolumeStorageBindingMatches(volume, storageConfigFingerprint)');
  expect(reconciler).toContain('volume.storage_config_fingerprint !== namespaceFingerprint');
});
