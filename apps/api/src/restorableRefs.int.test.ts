// REAPING A TARBALL MUST NOT MOVE A ROW FROM PROTECTED TO DESTROYABLE.
//
// destruction.ts calls RESTORABLE "the thing every destroying path must reach
// for", and until snap_refs were added to it the chain was:
//
//   RESTORABLE  = a completed backup
//   RECOVERABLE = RESTORABLE OR archive_s3_key IS NOT NULL
//
// Neither knew about snap_refs. So nulling archive_s3_key — which is exactly
// what the tarball reaper does — silently dropped a row out of RECOVERABLE and
// handed it to the next sweep. Measured on prod 2026-09-25: of the 29,747
// archived sandboxes the reaper can act on, 18,091 also hold a completed backup
// and were safe, but 11,656 (23.03 TiB) were not.
//
// Real Postgres, because the guard is SQL and a hand-written TypeScript twin of
// it is how the two drift apart.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { RESTORABLE, snapRefsRestorable } from './destruction';
import { db } from './db/client';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';
// Own our fixtures: cleanupOrg on this tree does not delete sandboxes (the fix
// for that is a separate branch), so a test that creates them must remove them.
const made: string[] = [];
const GEN = '1787820241108-fee979a0ec086f28b7567a2f42533f7e';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg); HOST = await makeHost(pg); TPL = await makeTemplate(pg);
});
afterAll(async () => {
  if (!pg) return;
  if (made.length) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${made})`;
    await pg`DELETE FROM sandboxes                 WHERE id         = ANY(${made})`;
  }
  await pg`DELETE FROM hosts     WHERE id = ${HOST}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

/** A sandbox with a complete v2 stop-snapshot and NO backup and NO archive. */
async function refsOnlySandbox(): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST });
  made.push(id);
  const base = `prod/vms/${id}/generations/${GEN}`;
  await pg!`UPDATE sandboxes SET
      state = 'archived', archive_s3_key = NULL, backup_s3_key = NULL,
      snap_refs_bucket = 'platinum-production',
      snap_refs_descriptor_key = ${`${base}/resume-v2.json`},
      snap_refs_descriptor_etag = '"e"', snap_refs_generation = ${GEN},
      snap_refs_rootfs_key = ${`${base}/rootfs.manifest`}, snap_refs_rootfs_size = ${24 * 1024 ** 3},
      snap_refs_mem_key = ${`${base}/memory.manifest`},   snap_refs_mem_size = ${4 * 1024 ** 3},
      snap_refs_sidecar_key = ${`${base}/sidecar.tar`},    snap_refs_sidecar_size = ${83 * 1024}
    WHERE id = ${id}`;
  return id;
}

const isRestorable = async (id: string) => {
  const r = await db.execute(sql`SELECT ${RESTORABLE} AS ok FROM sandboxes WHERE id = ${id}`) as any[];
  return r[0]?.ok === true;
};

dbTest('a sandbox with ONLY snap_refs is RESTORABLE — no backup, no tarball', async () => {
  // This is the row the reaper creates. Before snap_refs were added to the
  // definition it answered false, and every destroying sweep was then free.
  expect(await isRestorable(await refsOnlySandbox())).toBe(true);
});

dbTest('THE REAPER CASE: dropping archive_s3_key does not change protection', async () => {
  const id = await refsOnlySandbox();
  await pg!`UPDATE sandboxes SET archive_s3_key = ${`prod/archives/${id}.tar.zst`},
                                 archived_size_bytes = ${2 * 1024 ** 3} WHERE id = ${id}`;
  expect(await isRestorable(id)).toBe(true);
  // Exactly what reapArchiveTarballs writes.
  await pg!`UPDATE sandboxes SET archive_s3_key = NULL, archive_s3_etag = NULL,
                                 archived_size_bytes = 0 WHERE id = ${id}`;
  expect(await isRestorable(id)).toBe(true);
});

dbTest('a row holding NOTHING is still not restorable — the guard was widened, not removed', async () => {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST });
  made.push(id);
  await pg!`UPDATE sandboxes SET state='archived', archive_s3_key=NULL, backup_s3_key=NULL,
              snap_refs_descriptor_key=NULL, snap_refs_generation=NULL, snap_refs_rootfs_key=NULL,
              snap_refs_mem_key=NULL, snap_refs_sidecar_key=NULL, snap_refs_sidecar_size=0
            WHERE id = ${id}`;
  expect(await isRestorable(id)).toBe(false);
});

dbTest('a HALF-published snapshot is not restorable — every piece must be there', async () => {
  for (const col of ['snap_refs_mem_key', 'snap_refs_sidecar_key', 'snap_refs_descriptor_key']) {
    const id = await refsOnlySandbox();
    await db.execute(sql`UPDATE sandboxes SET ${sql.raw(col)} = NULL WHERE id = ${id}`);
    expect(await isRestorable(id), `${col} NULL must not read as restorable`).toBe(false);
  }
  // A descriptor that is not the v2 commit record does not count either.
  const id = await refsOnlySandbox();
  await pg!`UPDATE sandboxes SET snap_refs_descriptor_key = 'prod/vms/x/legacy.json' WHERE id = ${id}`;
  expect(await isRestorable(id)).toBe(false);
});

dbTest('the aliased form matches the unaliased one — the reconciler uses s.', async () => {
  const id = await refsOnlySandbox();
  const r = await db.execute(sql`SELECT ${snapRefsRestorable('s')} AS ok FROM sandboxes s WHERE s.id = ${id}`) as any[];
  expect(r[0]?.ok).toBe(true);
});
