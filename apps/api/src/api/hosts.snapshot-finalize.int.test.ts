// A sandbox.snapshot's snapshots row must commit with its command's done.
//
// THE FAILURE (load lane, 2026-11-12 11:19:06Z, giga snapshot.list_and_delete,
// snap_01M77QQ5YVZ29N9Y9CYYNY1Y3Z). POST /:id/snapshot waits for its command.
// /commands/complete committed the command as done, which woke that waiter,
// and only later, after the webhooks and the rest of the post-commit tail,
// inserted the snapshots row with ON CONFLICT DO NOTHING:
//
//   tx 1   host_commands.status = 'done'     → POST wakes, writes the row, 200
//   …      the client deletes the snapshot: the row goes, the bill settles,
//          the host removes the blob
//   tx 2   INSERT INTO snapshots … ON CONFLICT DO NOTHING
//          → no row left to conflict with, so the deleted snapshot comes back
//
// It was listed again 60 s later, pointing at a blob that no longer existed,
// and a kind='user' row is billed by the snapshot storage meter until it is
// deleted again. The gap is 100-200 ms on the lane, so the check passed most
// runs.
//
// The fix writes the row inside the finalize transaction, so no reader sees
// the command done without it. Runs the real route against real Postgres. The
// commit-time probe below is what makes the regression deterministic: it reads
// the database from inside the very commit that makes the command done.

import { expect, beforeAll, afterAll, beforeEach, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ulid } from 'ulid';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, makeHostCommand, cleanupOrg } from '../test/factories';
import { hostsRoute } from './hosts';
import { sandboxesRoute } from './sandboxes';
import { waitForCommand } from './_helpers';
import { eventWaiterCount } from '../sandboxEvents';
import { init as initSnapshotSig, verify as verifySnapshotSig } from '../snapshotSig';
import { flushAudit } from '../audit';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let hostId = '';
let tplId = '';
let sbxId = '';
const probe = `snap_finalize_probe_${process.pid}`;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', c.req.path.startsWith('/hosts/')
    ? { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId, scopes: ['host:*'] }
    : { role: 'org', orgId, apiKeyId: null, userId: null, scopes: undefined });
  await next();
});
app.route('/hosts', hostsRoute);
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));

const complete = (body: any) => app.request(`/hosts/${hostId}/commands/complete`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const deleteSnapshot = (snapId: string) =>
  app.request(`/v1/sandboxes/${sbxId}/snapshots/${snapId}`, { method: 'DELETE' });
const listSnapshots = async (): Promise<string[]> => {
  const res = await app.request(`/v1/sandboxes/${sbxId}/snapshots`);
  expect(res.status).toBe(200);
  return ((await res.json()) as any[]).map((s) => s.id);
};

/** A sandbox.snapshot in flight on the host, as POST /:id/snapshot (user) or /fork (no kind) enqueues it. */
async function snapshotCommand(kind: 'user' | 'fork' = 'user', opts: { maxAttempts?: number } = {}) {
  const snapId = `snap_${ulid()}`;
  const cmdId = await makeHostCommand(pg as any, { hostId, sandboxId: sbxId }, {
    op: 'sandbox.snapshot', status: 'in_progress', maxAttempts: opts.maxAttempts ?? 1,
  });
  const payload = kind === 'user' ? { sandboxId: sbxId, snapshotId: snapId, snapshotKind: 'user' } : { sandboxId: sbxId, snapshotId: snapId };
  await pg!`UPDATE host_commands SET payload = ${pg!.json(payload)} WHERE id = ${cmdId}`;
  return { snapId, cmdId };
}

/** What a current host agent reports for a finished snapshot. */
const doneResult = (snapId: string) => ({
  path: `local://${sbxId}/${snapId}`, manifestHash: 'sha256:' + 'ab'.repeat(32),
  sizeBytes: 512 * 1024 * 1024, allocatedBytes: 64 * 1024 * 1024, tookMs: 812,
});

const snapshotRow = async (snapId: string) =>
  (await pg!`SELECT * FROM snapshots WHERE id = ${snapId}`)[0] as any;

/** Arm the commit-time probe for one command (see beforeAll). */
const arm = (cmdId: string, snapId: string, deleteAtDone = false) =>
  pg!.unsafe(`INSERT INTO ${probe} (command_id, snapshot_id, delete_at_done) VALUES ($1, $2, $3)`, [cmdId, snapId, deleteAtDone]);
const probed = async (cmdId: string) =>
  ((await pg!.unsafe(`SELECT row_at_done FROM ${probe} WHERE command_id = $1`, [cmdId]))[0] as any)?.row_at_done;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  initSnapshotSig();   // a server-boot concern; an ephemeral key in tests
  orgId = await makeOrg(pg as any);
  tplId = await makeTemplate(pg as any);
  hostId = await makeHost(pg as any, { state: 'ready' });
  await pg`UPDATE hosts SET last_heartbeat = now() WHERE id = ${hostId}`;
  sbxId = await makeSandbox(pg as any, { orgId, templateId: tplId, hostId }, { state: 'running' });
  // THE COMMIT-TIME PROBE. A deferred constraint trigger runs at COMMIT, inside
  // the committing transaction and after every statement in it. So when the
  // finalize transaction commits a command as done, this records whether the
  // snapshots row is part of that same commit, which is exactly what any other
  // reader (POST's waiter, a list, a DELETE) can see the instant done is
  // visible. delete_at_done deletes the row right there: the earliest a client
  // could delete, before anything after the commit runs.
  await pg.unsafe(`CREATE TABLE ${probe} (
    command_id text PRIMARY KEY, snapshot_id text NOT NULL,
    delete_at_done boolean NOT NULL DEFAULT false, row_at_done boolean)`);
  await pg.unsafe(`CREATE FUNCTION ${probe}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.status = 'done' THEN
        UPDATE ${probe} p SET row_at_done = EXISTS (SELECT 1 FROM snapshots s WHERE s.id = p.snapshot_id)
         WHERE p.command_id = NEW.id;
        DELETE FROM snapshots s USING ${probe} p
         WHERE p.command_id = NEW.id AND p.delete_at_done AND s.id = p.snapshot_id;
      END IF;
      RETURN NEW;
    END $$`);
  await pg.unsafe(`CREATE CONSTRAINT TRIGGER ${probe} AFTER UPDATE ON host_commands
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${probe}()`);
});

afterAll(async () => {
  if (!pg) return;
  await pg.unsafe(`DROP TRIGGER IF EXISTS ${probe} ON host_commands`);
  await pg.unsafe(`DROP FUNCTION IF EXISTS ${probe}()`);
  await pg.unsafe(`DROP TABLE IF EXISTS ${probe}`);
  await flushAudit();
  await pg`DELETE FROM snapshots WHERE sandbox_id = ${sbxId}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM host_events WHERE host_id = ${hostId}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sbxId}`;
  await pg`DELETE FROM sandboxes WHERE id = ${sbxId}`;
  await pg`DELETE FROM templates WHERE id = ${tplId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg as any, orgId);
  await pg.end();
});

beforeEach(async () => {
  if (!pg) return;
  await pg`DELETE FROM snapshots WHERE sandbox_id = ${sbxId}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
});

describe('a done snapshot and its row are one commit', () => {
  dbTest('the snapshots row is in the commit that makes the command done', async () => {
    const { snapId, cmdId } = await snapshotCommand();
    await arm(cmdId, snapId);
    const res = await complete({ commandId: cmdId, status: 'done', result: doneResult(snapId) });
    expect(res.status).toBe(200);
    const [cmd] = await pg!`SELECT status FROM host_commands WHERE id = ${cmdId}` as any[];
    expect(cmd.status).toBe('done');
    // false on the old code: the command committed alone, the row followed in
    // a second commit after the post-commit tail.
    expect(await probed(cmdId)).toBe(true);
  });

  dbTest('THE LANE FAILURE: a snapshot deleted the moment it is done stays deleted', async () => {
    const { snapId, cmdId } = await snapshotCommand();
    // Deleted at the earliest instant a client could: in the commit that makes
    // the command done, before anything this handler does after it.
    await arm(cmdId, snapId, true);
    const res = await complete({ commandId: cmdId, status: 'done', result: doneResult(snapId) });
    expect(res.status).toBe(200);
    // The handler has returned, so everything it does after the commit has
    // run. On the old code its late insert found no row and wrote it back.
    expect(await snapshotRow(snapId)).toBeUndefined();
    expect(await listSnapshots()).not.toContain(snapId);
    expect(await probed(cmdId)).toBe(true);

    // The host agent resends a completion it did not hear answered. The resend
    // is acknowledged as a duplicate and writes nothing either.
    const again = await complete({ commandId: cmdId, status: 'done', result: doneResult(snapId) });
    expect(await again.json()).toMatchObject({ ok: true, duplicate: true });
    expect(await snapshotRow(snapId)).toBeUndefined();
  });

  dbTest("POST's waiter wakes to a row DELETE can remove, and nothing brings it back", async () => {
    // The user-visible sequence: the waiter POST /:id/snapshot parks on, then
    // the real DELETE route the moment it wakes, while the completion handler
    // is still running its post-commit tail.
    const { snapId, cmdId } = await snapshotCommand();
    const deleted = waitForCommand(cmdId, 10_000).then(async (cmd) => {
      expect(cmd?.status).toBe('done');
      return deleteSnapshot(snapId);
    });
    // Let the waiter make its first read and park, as POST's does.
    for (let i = 0; i < 200 && eventWaiterCount() === 0; i++) await Bun.sleep(5);
    expect(eventWaiterCount()).toBeGreaterThan(0);

    const res = await complete({ commandId: cmdId, status: 'done', result: doneResult(snapId) });
    expect(res.status).toBe(200);
    const del = await deleted;
    // 404 'snapshot not found' here is the old order: done visible, row not yet.
    expect(del.status).toBe(200);
    expect(await del.json()).toMatchObject({ id: snapId, deleted: true });

    expect(await snapshotRow(snapId)).toBeUndefined();
    expect(await listSnapshots()).not.toContain(snapId);
    // DELETE ran to the end: the host is told to remove the blob.
    const [blobDelete] = await pg!`SELECT payload FROM host_commands
                                    WHERE host_id = ${hostId} AND op = 'snapshot.delete'` as any[];
    expect(blobDelete?.payload?.snapshotId).toBe(snapId);
  });
});

describe('the row carries what the completion reported', () => {
  dbTest('a user snapshot: signed, billed on allocated bytes, kind user', async () => {
    const { snapId, cmdId } = await snapshotCommand('user');
    const result = doneResult(snapId);
    expect((await complete({ commandId: cmdId, status: 'done', result })).status).toBe(200);
    const row = await snapshotRow(snapId);
    expect(row).toBeDefined();
    expect(row.sandbox_id).toBe(sbxId);
    expect(row.manifest_key).toBe(result.path);
    expect(Number(row.size_bytes)).toBe(result.sizeBytes);
    expect(Number(row.unique_bytes)).toBe(result.allocatedBytes);
    expect(row.kind).toBe('user');
    const env = JSON.parse(row.manifest_signature);
    expect(env.manifest_hash).toBe(result.manifestHash);
    expect(verifySnapshotSig({
      v: 1, sandbox_id: sbxId, snapshot_id: snapId, manifest_hash: result.manifestHash,
      size_bytes: result.sizeBytes, ts: env.ts,
    }, env).ok).toBe(true);
  });

  dbTest("a fork's source snapshot with no manifest hash: unsigned, never billed", async () => {
    const { snapId, cmdId } = await snapshotCommand('fork');
    expect((await complete({ commandId: cmdId, status: 'done', result: { sizeBytes: 4096, allocatedBytes: 4096 } })).status).toBe(200);
    const row = await snapshotRow(snapId);
    expect(row).toBeDefined();
    expect(row.manifest_key).toBe(`local://${sbxId}/${snapId}`);
    expect(row.manifest_signature).toBe('unsigned-v1');
    expect(row.kind).toBeNull();
  });

  dbTest('a failed snapshot writes no row', async () => {
    const { snapId, cmdId } = await snapshotCommand('user');
    const res = await complete({ commandId: cmdId, status: 'failed', errorMessage: 'snapshot: pause VM: timeout' });
    expect(res.status).toBe(200);
    const [cmd] = await pg!`SELECT status FROM host_commands WHERE id = ${cmdId}` as any[];
    expect(cmd.status).toBe('failed');
    expect(await snapshotRow(snapId)).toBeUndefined();
  });
});

// ── source guard ────────────────────────────────────────────────────────────
// Moved back out of the transaction, the insert still writes every row and
// every test that waits for the handler to return still sees it. The only
// symptom is a deleted snapshot that comes back when a client deletes inside a
// gap of a few hundred milliseconds, which is how it ran until a giga check
// caught it. So the broken shape has to fail here too.
dbTest('MUTANT: the snapshots insert lives INSIDE the finalize transaction, its lazy imports outside', () => {
  const src = readFileSync(join(import.meta.dir, 'hosts.ts'), 'utf8');
  const marker = src.indexOf('// Single tx: cmd finalize + sandbox state update.');
  expect(marker).toBeGreaterThan(0);
  // The finalize transaction (with flags.delete_pool_share it runs inside withDeleteSlot(..., () => db.transaction(...))).
  const txStart = src.indexOf('db.transaction(async (tx) => {', marker);
  const txEnd = src.indexOf('if (duplicateRace) return', txStart);
  expect(txStart).toBeGreaterThan(0);
  expect(txEnd).toBeGreaterThan(txStart);
  const txBody = src.slice(txStart, txEnd);

  // On the transaction's handle: `db.insert` inside the callback would run on
  // another connection and commit on its own, the bug wearing the fix's clothes.
  expect(txBody).toMatch(/tx\.insert\(snapshots\)\.values\(snapshotRow\)\.onConflictDoNothing\(\)/);
  // The only writer of snapshots in the handler file.
  expect(src).not.toMatch(/db\.insert\(snapshots\)/);
  expect(src.match(/\.insert\(snapshots\)/g)!.length).toBe(1);
  // No lazy module load while the transaction holds the command row.
  expect(txBody).not.toContain("import('../snapshotSig')");
  expect(txBody).not.toContain("import('../snapshotMetering')");
  // Built between the marker and the transaction, not after the commit.
  expect(src.lastIndexOf("await import('../snapshotSig')", txStart)).toBeGreaterThan(marker);
  expect(src.indexOf("await import('../snapshotSig')", txEnd)).toBe(-1);
  // A snapshot completion never takes the one-statement shortcut, which has no
  // transaction to join: that path is for volume.* ops only.
  expect(src).toContain("const finalizeOnly = !!origCmd?.op.startsWith('volume.') && !body.sandboxStateUpdate && !lateStop;");
});
