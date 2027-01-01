// A browser whose sandbox was deleted behind its back, against a REAL Postgres.
//
// deriveStatus reads such a browser as `deleted`, but nothing ever set its deleted_at, so it
// stayed in GET /v1/browsers and in `total` forever (only DELETE /v1/browsers/:id set it).
// reapOrphanedBrowsers marks it, on proof only: the sandbox row exists and says it is
// deleted, past the grace window. Everything else is left exactly as it was.
//
// Run: `bun test src/browsers/orphans.int.test.ts`
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { ORPHAN_GRACE_MS, ORPHAN_REASON, listBrowsers, reapOrphanedBrowsers } from './service';

const pg = intPg(2);
let orgId = '';
let templateId = '';
let seq = 0;
const uniq = (p: string) => `${p}_${process.pid}_${Date.now().toString(36)}_${seq++}`;
const graceMin = Math.ceil(ORPHAN_GRACE_MS / 60_000);

type Opts = { sandbox?: 'running' | 'deleted' | 'deleted-state' | 'missing'; deletedAgo?: string; ready?: boolean; failed?: boolean };
async function browser(o: Opts = {}): Promise<string> {
  const id = uniq('brw_test');
  let sandboxId: string | null = null;
  if (o.sandbox === 'missing') sandboxId = uniq('sbx_gone');
  else if (o.sandbox) {
    sandboxId = await makeSandbox(pg, { orgId, templateId }, { state: o.sandbox === 'running' ? 'running' : 'deleted' });
    if (o.sandbox === 'deleted') {
      await pg`UPDATE sandboxes SET deleted_at = now() - ${o.deletedAgo ?? `${graceMin + 5} minutes`}::interval WHERE id = ${sandboxId}`;
    }
  }
  await pg`INSERT INTO browsers (id, org_id, sandbox_id, ready_at, failed_at, last_error, created_at, updated_at)
           VALUES (${id}, ${orgId}, ${sandboxId},
                   ${o.ready === false ? null : new Date(Date.now() - 3_600_000)},
                   ${o.failed ? new Date(Date.now() - 3_000_000) : null}, ${o.failed ? 'chromium did not answer' : null},
                   now() - interval '1 hour', now() - ${`${graceMin + 10} minutes`}::interval)`;
  return id;
}
const row = async (id: string) => (await pg`SELECT deleted_at, last_error FROM browsers WHERE id = ${id}`)[0];
const auth = () => ({ orgId, role: 'member', apiKeyId: null } as any);

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  templateId = await makeTemplate(pg);
});
afterAll(async () => {
  if (DB_READY && orgId) {
    await pg`DELETE FROM browsers WHERE org_id = ${orgId}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${orgId})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
    await pg`DELETE FROM templates WHERE id = ${templateId}`;
  }
  await pg.end();
});

describe('a browser whose sandbox was deleted leaves the list', () => {
  dbTest('it is marked deleted with its reason, drops out of the list and its total, and a second pass is a no-op', async () => {
    const orphan = await browser({ sandbox: 'deleted' });
    const live = await browser({ sandbox: 'running' });
    const before = await listBrowsers(auth(), 200, 0);
    expect(before.rows.map((b: any) => b.id)).toContain(orphan);
    expect(before.rows.find((b: any) => b.id === orphan)?.status).toBe('deleted');

    const marked = await reapOrphanedBrowsers();
    expect(marked).toContain(orphan);
    expect(marked).not.toContain(live);
    const r = await row(orphan);
    expect(r.deleted_at).not.toBeNull();
    expect(r.last_error).toBe(ORPHAN_REASON);

    const after = await listBrowsers(auth(), 200, 0);
    expect(after.rows.map((b: any) => b.id)).not.toContain(orphan);
    expect(after.rows.map((b: any) => b.id)).toContain(live);
    expect(after.total).toBe(before.total - 1);

    expect(await reapOrphanedBrowsers()).not.toContain(orphan);
  });

  dbTest('a sandbox in state deleted with no deleted_at is proof too, measured from the browser row', async () => {
    const orphan = await browser({ sandbox: 'deleted-state' });
    expect(await reapOrphanedBrowsers()).toContain(orphan);
  });

  dbTest('inside the grace window nothing moves', async () => {
    const fresh = await browser({ sandbox: 'deleted', deletedAgo: '1 minute' });
    expect(await reapOrphanedBrowsers()).not.toContain(fresh);
    expect((await row(fresh)).deleted_at).toBeNull();
  });

  dbTest('a failed browser, a browser that never became ready, and a missing sandbox row are left alone', async () => {
    const failed = await browser({ sandbox: 'deleted', failed: true });
    const starting = await browser({ sandbox: 'deleted', ready: false });
    const missing = await browser({ sandbox: 'missing' });
    const marked = await reapOrphanedBrowsers();
    for (const id of [failed, starting, missing]) {
      expect(marked).not.toContain(id);
      expect((await row(id)).deleted_at).toBeNull();
    }
    expect((await row(failed)).last_error).toBe('chromium did not answer');
  });
});
