// Local-only fixture seed for app-rig.sh. It is deliberately separate from
// JuiceFS metadata: DATABASE_URL is platinum_rig, never juicefs_dev.
import { createHash } from 'node:crypto';
import { db, sql, sqlControl } from '../../../apps/api/src/db/client';
import { apiKeys, sandboxes, templates } from '../../../apps/api/src/db/schema';
import { bauthOrganization } from '../../../apps/api/src/auth/schema';

const required = (name: string) => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
};
const appOrg = required('PT_JUICEFS_RIG_APP_ORG_ID');
const adminOrg = required('PT_JUICEFS_RIG_ADMIN_ORG_ID');
const hostA = required('PT_JUICEFS_RIG_HOST_A_ID');
const hostB = required('PT_JUICEFS_RIG_HOST_B_ID');
const tokenFile = required('PT_JUICEFS_RIG_FIXTURE_TOKEN_FILE');
const seedSandboxes = process.env.PT_JUICEFS_RIG_SEED_SANDBOXES === '1';
const token = (await Bun.file(tokenFile).text()).trim();
if (!/^pt_live_[A-Za-z0-9_-]{8,80}_[A-Za-z0-9_-]{16,160}$/.test(token)) throw new Error('fixture token has an unexpected shape');

const fixtureTemplate = 'tmpl_juicefs_rig_20260828';
const fixtureA = 'sbx_juicefs_rig_a_20260828';
const fixtureB = 'sbx_juicefs_rig_b_20260828';
const tokenPrefix = token.slice(0, token.indexOf('_', 'pt_live_'.length));
const tokenHash = createHash('sha256').update(token, 'utf8').digest('hex');

await db.transaction(async (tx) => {
  await tx.insert(bauthOrganization).values([
    { id: adminOrg, name: 'JuiceFS rig control-plane admin', slug: 'juicefs-rig-admin-20260828', metadata: { system: 'app-rig' } },
    { id: appOrg, name: 'JuiceFS rig fixture', slug: 'juicefs-rig-fixture-20260828', metadata: { disposable: true } },
  ]).onConflictDoNothing();
  await tx.insert(templates).values({
    id: fixtureTemplate, name: 'juicefs-rig-simulator', version: '20260828',
    kernelPath: 'simulated', rootfsPath: 'simulated', defaultCpu: 1,
    defaultRamMb: 256, defaultDiskGb: 2, state: 'ready',
  }).onConflictDoNothing();
  if (seedSandboxes) {
    await tx.insert(sandboxes).values([
      { id: fixtureA, name: 'juicefs-rig-a', orgId: appOrg, templateId: fixtureTemplate, hostId: hostA, region: 'fr-par', state: 'running', cpu: 1, ramMb: 256, diskGb: 2, backupState: 'completed', lastBackupAt: new Date(), backupIntervalMin: 1_000_000, metadata: { rig_simulator: true } },
      { id: fixtureB, name: 'juicefs-rig-b', orgId: appOrg, templateId: fixtureTemplate, hostId: hostB, region: 'fr-par', state: 'running', cpu: 1, ramMb: 256, diskGb: 2, backupState: 'completed', lastBackupAt: new Date(), backupIntervalMin: 1_000_000, metadata: { rig_simulator: true } },
    ]).onConflictDoUpdate({
      target: sandboxes.id,
      set: { state: 'running', backupState: 'completed', lastBackupAt: new Date(), backupIntervalMin: 1_000_000 },
    });
  }
  await tx.insert(apiKeys).values({
    id: 'key_juicefs_rig_fixture_20260828', orgId: appOrg, userId: null,
    prefix: tokenPrefix, hash: tokenHash, scopes: ['*'], name: 'juicefs-rig-fixture',
  }).onConflictDoNothing();
});

// These fixed simulator sandboxes do not have a VM or backup transport. A CP
// reconciler tick racing a prior failed run may have queued sandbox.backup
// before the long fixture interval was restored. Remove only unfinished backup
// commands for the two exact local fixture identities; JuiceFS lifecycle
// commands remain durable and are replayed normally.
await sql`
  DELETE FROM host_commands
   WHERE op = 'sandbox.backup'
     AND sandbox_id IN (${fixtureA}, ${fixtureB})
     AND host_id IN (${hostA}, ${hostB})
     AND finished_at IS NULL
`;

// This is a one-shot fixture process, not the control plane. Close both pools
// explicitly so every rig phase advances immediately instead of waiting for
// postgres.js' 30-second idle timeout (which can look like a stuck migration).
await Promise.all([
  sql.end({ timeout: 2 }),
  sqlControl.end({ timeout: 2 }),
]);

// No token, database URL, storage coordinate, or fixture path is printed.
console.log('app-rig fixture seed: ready');
