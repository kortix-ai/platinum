// The live-attachment fences, provoked for real, classified for real.
//
// WHY A REAL DATABASE. The classifier reads an index NAME off a driver error.
// Both halves of that only exist at runtime: postgres.js puts the name on
// `constraint_name` (not `.constraint`, not `.cause` — see db/pgErrors.ts), and
// the names themselves live in the migrations, not in any type. A synthetic
// `{ code: '23505', constraint_name: '…' }` fixture proves neither, and would
// stay green through a renamed index or a driver upgrade while every real
// collision fell through to a 500 carrying the raw Postgres text.
//
// So each fence below is violated with a genuine INSERT, and the error that
// comes back is the one the routes actually catch.
//
// Run standalone (CI: xargs -n1 bun test) like every other *.int.test.ts.

import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import {
  volumeAttachmentConflict,
  volumeAttachmentConflictResponse,
  volumeAttachmentConflictError,
  VOLUME_IN_USE,
  VOLUME_MOUNT_PATH_IN_USE,
} from './volumeAttachmentConflicts';

const tag = `${process.pid}_${Date.now().toString(36)}`;
let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let hostId = '';
let templateId = '';
let sbxA = '';
let sbxB = '';
const volA = `vol_vac_a_${tag}`;
const volB = `vol_vac_b_${tag}`;

async function attach(fields: {
  id: string; volumeId: string; sandboxId: string; mountPath: string; mode?: 'rw' | 'ro'; driver?: string;
}): Promise<void> {
  await pg!`INSERT INTO volume_attachments (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, driver, state)
            VALUES (${fields.id}, ${fields.volumeId}, ${fields.sandboxId}, ${hostId}, ${fields.mountPath}, '',
                    ${fields.mode ?? 'rw'}, ${fields.driver ?? 'local'}, 'pending')`;
}

/** The error a real conflicting INSERT raises — never a hand-built object. */
async function collide(fields: Parameters<typeof attach>[0]): Promise<unknown> {
  try {
    await attach(fields);
  } catch (e) { return e; }
  throw new Error(`expected ${fields.id} to violate a live-attachment index, but it inserted`);
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg);
  templateId = await makeTemplate(pg, { hostId });
  sbxA = await makeSandbox(pg, { orgId, templateId, hostId });
  sbxB = await makeSandbox(pg, { orgId, templateId, hostId });
  for (const id of [volA, volB]) {
    await pg`INSERT INTO volumes (id, org_id, name, type, driver, size_gb, state, host_id)
             VALUES (${id}, ${orgId}, ${id}, 'local', 'local', 1, 'available', ${hostId})`;
  }
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM volume_attachments WHERE sandbox_id IN (${sbxA}, ${sbxB})`;
  await pg`DELETE FROM volumes WHERE id IN (${volA}, ${volB})`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (${sbxA}, ${sbxB})`;
  await pg`DELETE FROM sandboxes WHERE id IN (${sbxA}, ${sbxB})`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

// THE DEFECT ITSELF: a volume the control plane already calls `available`
// whose attachment row is still live (the shape an abrupt guest death leaves
// behind). The second rw attach passes every pre-check and loses to the index.
dbTest('the one-live-rw fence is answered as a 409 volume_in_use, not a 500', async () => {
  await attach({ id: `vatt_rw_1_${tag}`, volumeId: volA, sandboxId: sbxA, mountPath: '/mnt/one' });
  const error = await collide({ id: `vatt_rw_2_${tag}`, volumeId: volA, sandboxId: sbxB, mountPath: '/mnt/two' });

  // The real error really is the fence this test means to exercise.
  expect((error as any).code).toBe('23505');
  expect((error as any).constraint_name).toBe('volume_attachments_one_live_rw_per_legacy_volume_uq');

  const answer = volumeAttachmentConflictResponse(error);
  expect(answer).not.toBeNull();
  expect(answer!.status).toBe(409);
  expect(answer!.body.code).toBe(VOLUME_IN_USE);
  expect(JSON.stringify(answer!.body)).not.toContain('volume_attachments');
  expect(JSON.stringify(answer!.body)).not.toContain('duplicate key');
  expect(JSON.stringify(answer!.body)).not.toContain('23505');
});

dbTest('a mount path already claimed on the sandbox is a 409 volume_mount_path_in_use', async () => {
  await attach({ id: `vatt_mp_1_${tag}`, volumeId: volB, sandboxId: sbxA, mountPath: '/mnt/shared', mode: 'ro' });
  // A DIFFERENT volume at the same sandbox+path: only the (sandbox, mount_path)
  // fence can fire, so the name this asserts is not a coin toss between indexes.
  const error = await collide({
    id: `vatt_mp_2_${tag}`, volumeId: volA, sandboxId: sbxA, mountPath: '/mnt/shared', mode: 'ro',
  });

  expect((error as any).constraint_name).toBe('volume_attachments_active_sandbox_mount_uq');
  const answer = volumeAttachmentConflictResponse(error);
  expect(answer!.status).toBe(409);
  expect(answer!.body.code).toBe(VOLUME_MOUNT_PATH_IN_USE);
  expect(JSON.stringify(answer!.body)).not.toContain('volume_attachments');
});

dbTest('the same volume re-attached at the same path on the same sandbox is the same 409', async () => {
  const error = await collide({
    id: `vatt_same_${tag}`, volumeId: volB, sandboxId: sbxA, mountPath: '/mnt/shared', mode: 'ro',
  });
  // (volume, sandbox, mount_path) is a subset of (sandbox, mount_path), so both
  // fences hold and Postgres names whichever it reached first. Either name must
  // land on the same answer — that is exactly why both are in the table.
  expect(['volume_attachments_active_volume_sandbox_mount_uq', 'volume_attachments_active_sandbox_mount_uq'])
    .toContain((error as any).constraint_name);
  const answer = volumeAttachmentConflictResponse(error);
  expect(answer!.status).toBe(409);
  expect(answer!.body.code).toBe(VOLUME_MOUNT_PATH_IN_USE);
});

// THE STRUCTURAL GUARANTEE. Every insert site converts the driver error at the
// source, so even a catch nobody updated rethrows this — and app.onError
// renders `err.message` into the body. That message must be a sentence, not an
// index name.
dbTest('the message app.onError would render carries no Postgres identifier', async () => {
  const error = await collide({ id: `vatt_onerr_${tag}`, volumeId: volA, sandboxId: sbxB, mountPath: '/mnt/three' });
  const typed = volumeAttachmentConflictError(error);
  expect(typed).not.toBeNull();
  // The exact rendering in server.ts's terminal 500 branch.
  const rendered = JSON.stringify({ error: String(typed!.message).slice(0, 500), code: 'internal' });
  expect(rendered).not.toContain('volume_attachments');
  expect(rendered).not.toContain('duplicate key');
  expect(typed!.status).toBe(409);
  expect(typed!.code).toBe(VOLUME_IN_USE);
  // A classified error stays classified when it reaches a route catch.
  expect(volumeAttachmentConflictResponse(typed)!.body.code).toBe(VOLUME_IN_USE);
});

// The narrow scope is load-bearing: this must NOT become "23505 means 409".
dbTest('a unique violation on another table is left on its existing path', async () => {
  let caught: unknown;
  try {
    await pg!`INSERT INTO volumes (id, org_id, name, type, driver, size_gb, state, host_id)
              VALUES (${`${volA}_dup`}, ${orgId}, ${volA}, 'local', 'local', 1, 'available', ${hostId})`;
  } catch (e) { caught = e; }
  expect((caught as any)?.code).toBe('23505');
  expect(volumeAttachmentConflict(caught)).toBeNull();
  expect(volumeAttachmentConflictResponse(caught)).toBeNull();
  expect(volumeAttachmentConflictError(caught)).toBeNull();
});
