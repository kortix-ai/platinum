// Reap and adopt of one orphan backup are exclusive, against a REAL Postgres.
//
// The reaper re-checked `sandboxes`, deleted the S3 object, then stamped
// reaped_at `WHERE s3_key = …`. Adopt checked reaped_at, inserted a sandboxes
// row pointing at the object, then stamped adopted_at `WHERE s3_key = …`.
// Interleaved, an adopt that landed between the reaper's check and its delete
// produced a recoverable-looking sandbox whose backup had just been deleted:
// the row both adopted and reaped. Each side now CLAIMS the manifest row
// before acting on the object (orphanBackups.ts, ORPHAN_BACKUP_TRANSITIONS),
// and only one claim can win.
//
// Each test runs the other side from INSIDE this side's critical section: the
// reaper's S3 delete, or the adopt's S3 proof.
//
// Run: `bun test src/orphanBackups.reapadopt.int.test.ts`
import { afterAll, describe, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg, makeTemplate } from './test/factories';
import { adoptOrphanBackup, reapOrphanBackups } from './orphanBackups';

const pg = intPg(2);
const orgs: string[] = [];
const templates: string[] = [];
const sandboxIds: string[] = [];
let seq = 0;

/** An orphan past retention, with the billing evidence adopt needs. */
async function orphan(): Promise<{ sandboxId: string; key: string; templateId: string }> {
  const orgId = await makeOrg(pg);
  orgs.push(orgId);
  const templateId = await makeTemplate(pg);
  templates.push(templateId);
  const sandboxId = `sbx_REAPADOPT${process.pid}${Date.now().toString(36).toUpperCase()}${seq++}`;
  sandboxIds.push(sandboxId);
  const key = `test/backups/${sandboxId}.tar.zst`;
  await pg`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
           VALUES (${`be_${sandboxId}`}, ${orgId}, ${sandboxId}, 'compute', '2vcpu_2048mb_10gb', 1, 1, now() - interval '40 days')`;
  await pg`INSERT INTO orphan_backups (s3_key, sandbox_id, bucket, size_bytes, org_id, first_seen_at, last_seen_at)
           VALUES (${key}, ${sandboxId}, null, 1024, ${orgId}, now() - interval '40 days', now())`;
  return { sandboxId, key, templateId };
}
const manifest = async (key: string) =>
  (await pg`SELECT adopted_at, reaped_at FROM orphan_backups WHERE s3_key = ${key}`)[0];
const hasRow = async (sandboxId: string) =>
  (await pg`SELECT 1 FROM sandboxes WHERE id = ${sandboxId}`).length > 0;

afterAll(async () => {
  if (DB_READY) {
    for (const id of sandboxIds) {
      await pg`DELETE FROM sandboxes WHERE id = ${id}`;
      await pg`DELETE FROM orphan_backups WHERE sandbox_id = ${id}`;
      await pg`DELETE FROM billing_events WHERE sandbox_id = ${id}`;
    }
    for (const t of templates) await pg`DELETE FROM templates WHERE id = ${t}`;
    for (const o of orgs) await cleanupOrg(pg, o);
  }
  await pg.end();
});

describe('reap vs adopt', () => {
  dbTest('an adopt that lands during the reaper\'s delete is refused; the object is never both adopted and deleted', async () => {
    const o = await orphan();
    const deleted: string[] = [];
    let adopted: Awaited<ReturnType<typeof adoptOrphanBackup>> | null = null;
    const client = {
      async delete(key: string) {
        adopted = await adoptOrphanBackup({ sandboxId: o.sandboxId, templateId: o.templateId, verify: async () => 'present' });
        deleted.push(key);
      },
    };
    await reapOrphanBackups({ dryRun: false, limit: 1000 }, { client });
    const objectGone = deleted.includes(o.key);
    expect(objectGone && adopted!.ok).toBe(false);
    expect(objectGone).toBe(true);                 // the reaper won this one
    expect(await hasRow(o.sandboxId)).toBe(false);
    const m = await manifest(o.key);
    expect(m.adopted_at).toBeNull();
    expect(m.reaped_at).not.toBeNull();
  }, 30_000);

  dbTest('a reap that runs during the adopt\'s S3 proof does not delete what adopt then claims', async () => {
    const o = await orphan();
    const deleted: string[] = [];
    const client = { async delete(key: string) { deleted.push(key); } };
    const r = await adoptOrphanBackup({
      sandboxId: o.sandboxId, templateId: o.templateId,
      verify: async () => { await reapOrphanBackups({ dryRun: false, limit: 1000 }, { client }); return 'present'; },
    });
    const objectGone = deleted.includes(o.key);
    expect(objectGone && r.ok).toBe(false);
    expect(await hasRow(o.sandboxId)).toBe(r.ok);
    const m = await manifest(o.key);
    expect(m.adopted_at !== null && m.reaped_at !== null).toBe(false);
  }, 30_000);

  dbTest('an adopted orphan is never offered to the reaper (the control)', async () => {
    const o = await orphan();
    const r = await adoptOrphanBackup({ sandboxId: o.sandboxId, templateId: o.templateId, verify: async () => 'present' });
    expect(r.ok).toBe(true);
    const deleted: string[] = [];
    await reapOrphanBackups({ dryRun: false, limit: 1000 }, { client: { async delete(k: string) { deleted.push(k); } } });
    expect(deleted).not.toContain(o.key);
    expect((await manifest(o.key)).adopted_at).not.toBeNull();
  }, 30_000);
});
