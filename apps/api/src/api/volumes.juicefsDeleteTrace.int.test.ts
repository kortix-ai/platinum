// A bulk teardown left volumes behind with NO evidence anywhere that a delete
// had ever been attempted: state `available`, attachment_count 0,
// deletion_started_at null, deletion_error null. Re-issuing the identical
// DELETE with a fresh idempotency key succeeded immediately. The only way the
// gap was found was by counting rows afterwards.
//
// A delete refused before it can be admitted — no fresh host advertises the
// filesystem, the namespace fingerprint moved — tells the caller (503) and
// leaves the row untouched. If the caller drops that answer, the volume is
// indistinguishable from one nobody ever tried to delete.
//
// Real Postgres, own fixtures.
// Run: `bun test src/api/volumes.juicefsDeleteTrace.int.test.ts`
import { expect, afterAll, beforeAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './../test/integration';
import { cleanupOrg, makeOrg } from './../test/factories';
import { noteJuicefsDeleteRefused } from './volumes';

let pg: ReturnType<typeof postgres> | null = null;
const orgs: string[] = [];
const vols: string[] = [];

const volume = async (over: Record<string, unknown> = {}) => {
  const org = await makeOrg(pg!);
  orgs.push(org);
  const id = `vol_wsgtrace_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`;
  vols.push(id);
  await pg!`INSERT INTO volumes (id, org_id, name, type, driver, state, size_gb, inode_quota, storage_config_fingerprint)
            VALUES (${id}, ${org}, 'trace-test', 'shared', 'juicefs', 'available', 1, 1000, ${'c'.repeat(64)})`;
  if (Object.keys(over).length) {
    await pg!`UPDATE volumes SET ${pg!(over as any)} WHERE id = ${id}`;
  }
  return id;
};

const row = async (id: string) => (await pg!`
  SELECT state, deletion_started_at, deletion_error, deleted_at FROM volumes WHERE id = ${id}`)[0] as any;

beforeAll(() => { if (DB_READY) pg = intPg(); });
afterAll(async () => {
  if (!pg) return;
  if (vols.length) await pg`DELETE FROM volumes WHERE id = ANY(${vols})`;
  for (const org of orgs) await cleanupOrg(pg, org);
  await pg.end();
});

dbTest('a refused delete leaves a trace a census can find', async () => {
  const id = await volume();
  expect((await row(id)).deletion_error).toBeNull();

  await noteJuicefsDeleteRefused(id, 'juicefs_host_incompatible');

  const after = await row(id);
  expect(after.deletion_error).toBe('delete refused: juicefs_host_incompatible');
  // The volume is untouched otherwise: still usable, still deletable, not
  // half-way through a lifecycle it never entered.
  expect(after.state).toBe('available');
  expect(after.deletion_started_at).toBeNull();
  expect(after.deleted_at).toBeNull();
});

dbTest('a delete already in flight is not overwritten by a later refusal', async () => {
  // deletion_started_at is the claim. A note must never land on a row another
  // delete owns, or it would erase that delete's own error.
  const id = await volume({ state: 'deleting', deletion_started_at: new Date(), deletion_error: 'the real failure' });
  await noteJuicefsDeleteRefused(id, 'juicefs_host_incompatible');
  expect((await row(id)).deletion_error).toBe('the real failure');
});

dbTest('an already-deleted volume is not annotated', async () => {
  const id = await volume({ state: 'deleted', deleted_at: new Date() });
  await noteJuicefsDeleteRefused(id, 'juicefs_host_incompatible');
  expect((await row(id)).deletion_error).toBeNull();
});

dbTest('the note carries a code, never host coordinates', async () => {
  const id = await volume();
  await noteJuicefsDeleteRefused(id, 'juicefs_storage_mismatch');
  const note = (await row(id)).deletion_error as string;
  expect(note).toBe('delete refused: juicefs_storage_mismatch');
  for (const leak of ['/', 'http', 'postgres', '@']) expect(note).not.toContain(leak);
});
