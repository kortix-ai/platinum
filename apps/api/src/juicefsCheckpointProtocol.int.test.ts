import { expect } from 'bun:test';
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { admitJuicefsClientCheckpoint } from './juicefsCheckpointProtocol';
import { dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';

dbTest('client-global checkpoint admission excludes concurrent and retained cross-org barriers', async () => {
  const pg = intPg();
  const orgs = [await makeOrg(pg), await makeOrg(pg)];
  const suffix = crypto.randomUUID().replaceAll('-', '');
  const fingerprint = suffix.repeat(2);
  const volume = `vol_seal_${suffix}`, first = `jfop_seal_${suffix}`, second = `jfop_seal_other_${suffix}`;
  try {
    await pg`INSERT INTO volumes (id, org_id, name, type, driver, state, size_gb, inode_quota, storage_config_fingerprint)
      VALUES (${volume}, ${orgs[0]}, 'seal-test', 'shared', 'juicefs', 'available', 1, 1000, ${fingerprint})`;
    await db.transaction(async tx => {
      await admitJuicefsClientCheckpoint(tx, fingerprint, first);
      // A different CP transaction cannot wait while holding another org's
      // locks: fail admission before it can acquire a competing root lease.
      await expect(db.transaction(other => admitJuicefsClientCheckpoint(other, fingerprint, second)))
        .rejects.toMatchObject({ code: 'juicefs_checkpoint_client_busy' });
      await tx.execute(sql`INSERT INTO juicefs_volume_operations
        (id, org_id, volume_id, kind, idempotency_key, request_hash, state)
        VALUES (${first}, ${orgs[0]}, ${volume}, 'checkpoint', ${first}, ${'a'.repeat(64)}, 'pending')`);
    });
    // The short admission lock is now released, but the persisted operation
    // keeps another organization's client-global checkpoint excluded.
    await expect(db.transaction(tx => admitJuicefsClientCheckpoint(tx, fingerprint, second)))
      .rejects.toMatchObject({ code: 'juicefs_checkpoint_client_busy' });
    await db.transaction(tx => admitJuicefsClientCheckpoint(tx, fingerprint, first));
    await pg`UPDATE juicefs_volume_operations SET state = 'failed' WHERE id = ${first}`;
    await db.transaction(tx => admitJuicefsClientCheckpoint(tx, fingerprint, second));
  } finally {
    await pg`DELETE FROM juicefs_volume_operations WHERE id = ${first}`;
    await pg`DELETE FROM volumes WHERE id = ${volume}`;
    for (const org of orgs) await cleanupOrg(pg, org);
    await pg.end();
  }
});
