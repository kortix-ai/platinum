// countUserSnapshots against real rows: what the snapshot caps count.
//
//   per sandbox: its kind='user' snapshots, plus user captures still queued or
//                running on the host (their row is written at completion)
//   per org:     kind='user' snapshots of the org's LIVE sandboxes
//   never:       fork snapshots (kind NULL), a finished or failed capture's
//                command, another org's rows, a deleted snapshot (row gone)
//
// Run:
//   DATABASE_URL=... bun test src/snapshotLimits.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeHost, cleanupOrg } from './test/factories';
import { countUserSnapshots } from './snapshotLimits';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', OTHER = '', TPL = '', HOST = '', SBX = '', SIB = '', GONE = '', FOREIGN = '';
const sandboxIds = () => [SBX, SIB, GONE, FOREIGN].filter(Boolean);

const snap = (sandboxId: string, kind: string | null, n = 1) => Promise.all(Array.from({ length: n }, (_, i) =>
  pg!`INSERT INTO snapshots (id, sandbox_id, manifest_key, manifest_signature, size_bytes, unique_bytes, kind, created_at)
      VALUES (${`snap_lim_${sandboxId}_${kind ?? 'fork'}_${i}`}, ${sandboxId}, 'local://x', 'unsigned-v1', 1, 1, ${kind}, now())`));
const capture = (sandboxId: string, status: string, kind: string | undefined, tag: string) =>
  pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
      VALUES (${`cmd_lim_${sandboxId}_${tag}`}, ${HOST}, ${sandboxId}, 'sandbox.snapshot',
              ${pg!.json({ sandboxId, snapshotId: `snap_q_${tag}`, ...(kind ? { snapshotKind: kind } : {}) })}, ${status}, now())`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  ORG = await makeOrg(pg);
  OTHER = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg);
  SBX = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST });
  SIB = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST });
  GONE = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST });
  FOREIGN = await makeSandbox(pg, { orgId: OTHER, templateId: TPL, hostId: HOST });
  await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${GONE}`;

  await snap(SBX, 'user', 3);          // counted for both
  await snap(SBX, null, 2);            // fork snapshots: never counted
  await snap(SIB, 'user', 4);          // the org's other live sandbox
  await snap(GONE, 'user', 5);         // a deleted sandbox's snapshots: gone with it
  await snap(FOREIGN, 'user', 6);      // another org
  await capture(SBX, 'pending', 'user', 'p');
  await capture(SBX, 'in_progress', 'user', 'r');
  await capture(SBX, 'done', 'user', 'd');        // its row is already among the 3
  await capture(SBX, 'failed', 'user', 'f');
  await capture(SBX, 'pending', undefined, 'fork'); // a fork's capture is unmarked
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE sandbox_id IN ${pg(sandboxIds())}`;
  await pg`DELETE FROM snapshots WHERE sandbox_id IN ${pg(sandboxIds())}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg(sandboxIds())}`;
  await pg`DELETE FROM sandboxes WHERE id IN ${pg(sandboxIds())}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await cleanupOrg(pg, OTHER);
  await pg.end();
});

dbTest('sandbox: its user snapshots + queued/running user captures; org: user snapshots of live sandboxes', async () => {
  expect(await countUserSnapshots(db, SBX, ORG)).toEqual({ sandbox: 3 + 2, org: 3 + 4 });
  expect(await countUserSnapshots(db, SIB, ORG)).toEqual({ sandbox: 4, org: 7 });
  expect(await countUserSnapshots(db, FOREIGN, OTHER)).toEqual({ sandbox: 6, org: 6 });
});

dbTest('a deleted snapshot stops counting at once (DELETE removes the row)', async () => {
  await pg!`DELETE FROM snapshots WHERE id = ${`snap_lim_${SIB}_user_0`}`;
  expect(await countUserSnapshots(db, SIB, ORG)).toEqual({ sandbox: 3, org: 6 });
});

dbTest('runs inside a transaction (the capture transaction counts after its row lock)', async () => {
  const got = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT 1 FROM sandboxes WHERE id = ${SBX} FOR UPDATE`);
    return countUserSnapshots(tx, SBX, ORG);
  });
  expect(got.sandbox).toBe(5);
});
