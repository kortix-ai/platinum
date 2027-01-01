// A sandbox.backup's RESULT must commit with its command's finalize.
//
// THE INCIDENT (prod node-1, 2026-08-29). The reconciler queued TWO
// sandbox.backup commands for the SAME sandbox 69 seconds apart, with
// backup_interval_min = 60. Nothing about the interval arithmetic was wrong.
// /commands/complete wrote the two halves of one backup in two SEPARATE
// transactions:
//
//   tx 1   host_commands.finished_at = now()      → the command stops being
//                                                    live (LIVE_BACKUP_CMDS)
//   …      an HTTP request's worth of gap
//   tx 2   sandboxes.last_backup_at  = now()      → the sandbox stops being due
//
// claimDueBackups reads exactly those two facts. Any reconciler cycle landing in
// the gap sees no live backup command AND a stale last_backup_at — due by both
// rules — and claims the sandbox again. The duplicate then collided with the
// first backup's staging files on the host and died with
// `tar: <sbx>.meta.json: Cannot stat: No such file or directory`: a wasted full
// rootfs tar+upload plus a page, produced entirely by the ordering.
//
// The fix folds the backup column write into the finalize transaction, so the
// two facts are never separately observable. It is the only piece of that
// post-commit tail that can move: everything else there is deliberately outside
// the transaction (the shared-attachment replay needs the host to see a
// COMMITTED running row, and the event/webhook/audit writes are best-effort
// network side effects behind dynamic imports).
//
// Runs the real route against real Postgres, then the real claimDueBackups over
// the row it produced — no copies of either.

import { expect, beforeAll, afterAll, beforeEach, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, makeHostCommand, cleanupOrg } from '../test/factories';
import { hostsRoute } from './hosts';
import { claimDueBackups } from '../reconciler';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let hostId = '';
let tplId = '';
const sbxIds: string[] = [];

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', hostsRoute);

const complete = (host: string, body: any) => {
  currentAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: host, scopes: ['host:*'] };
  return app.request(`/${host}/commands/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
};

/** A running sandbox that is OVERDUE for a backup on the default interval. */
async function overdueSbx(): Promise<string> {
  const id = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: 'running' });
  sbxIds.push(id);
  await pg!`
    UPDATE sandboxes
       SET created_at          = now() - interval '10 hours',
           last_backup_at      = now() - interval '5 hours',
           backup_interval_min = 60,
           backup_state        = 'pending'
     WHERE id = ${id}`;
  return id;
}

const backupRow = async (id: string) => (await pg!`
  SELECT backup_state, last_backup_at, backup_s3_bucket, backup_s3_key, backup_size_bytes
    FROM sandboxes WHERE id = ${id}`)[0] as any;

/** claimDueBackups(), then undo the flip so each test starts from the same state. */
async function claim(): Promise<string[]> {
  const rows = await claimDueBackups();
  if (rows.length) await pg!`UPDATE sandboxes SET backup_state = 'pending' WHERE id IN ${pg!(rows.map((r) => r.id))}`;
  return rows.map((r) => r.id);
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg as any);
  tplId = await makeTemplate(pg as any);
  hostId = await makeHost(pg as any, { state: 'ready' });
  await pg`UPDATE hosts SET last_heartbeat = now() WHERE id = ${hostId}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM host_events WHERE host_id = ${hostId}`;
  for (const id of sbxIds) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${tplId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg as any, orgId);
  await pg.end();
});

beforeEach(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM host_events WHERE host_id = ${hostId}`;
});

describe('completing a backup closes the claim window', () => {
  dbTest('THE 69-SECOND DUPLICATE: after a done completion the sandbox is no longer due', async () => {
    const id = await overdueSbx();
    // It really is due before the completion — otherwise the assertion below
    // proves nothing about this change.
    expect(await claim()).toContain(id);

    const cmdId = await makeHostCommand(pg as any, { hostId, sandboxId: id }, {
      op: 'sandbox.backup', status: 'in_progress', maxAttempts: 3,
    });
    const res = await complete(hostId, {
      commandId: cmdId, status: 'done',
      result: { s3Bucket: 'platinum-test', s3Key: `backups/${id}.tar`, s3ETag: 'etag-1', sizeBytes: 4096 },
    });
    expect(res.status).toBe(200);

    // The command is terminal, so it no longer counts as live. If the sandbox
    // row had not moved in the SAME transaction, this is the exact instant prod
    // queued a second full rootfs tar+upload.
    const [cmd] = await pg!`SELECT status, finished_at FROM host_commands WHERE id = ${cmdId}` as any[];
    expect(cmd.status).toBe('done');
    expect(cmd.finished_at).not.toBeNull();
    expect(await claim()).not.toContain(id);
  });

  dbTest('a done completion stamps last_backup_at and the S3 pointers', async () => {
    const id = await overdueSbx();
    const cmdId = await makeHostCommand(pg as any, { hostId, sandboxId: id }, {
      op: 'sandbox.backup', status: 'in_progress', maxAttempts: 3,
    });
    await complete(hostId, {
      commandId: cmdId, status: 'done',
      result: { s3Bucket: 'platinum-test', s3Key: `backups/${id}.tar`, s3ETag: 'etag-2', sizeBytes: 8192 },
    });
    const row = await backupRow(id);
    expect(row.backup_state).toBe('completed');
    expect(row.last_backup_at).not.toBeNull();
    expect(Date.now() - new Date(row.last_backup_at).getTime()).toBeLessThan(60_000);
    expect(row.backup_s3_bucket).toBe('platinum-test');
    expect(row.backup_s3_key).toBe(`backups/${id}.tar`);
    expect(Number(row.backup_size_bytes)).toBe(8192);
  });

  dbTest('the auto-stop race resets to the NEUTRAL state, never a latched error', async () => {
    // interval=60m and auto-stop=60m collide deterministically. A latched
    // 'error' was permanent — nothing re-evaluates a stopped box — so sandboxes
    // showed backup_state=error for ever, some without ever having had a backup.
    const id = await overdueSbx();
    const cmdId = await makeHostCommand(pg as any, { hostId, sandboxId: id }, {
      op: 'sandbox.backup', status: 'in_progress', maxAttempts: 1,
    });
    await complete(hostId, {
      commandId: cmdId, status: 'failed',
      errorMessage: `sandbox ${id} not running on this host`,
    });
    expect((await backupRow(id)).backup_state).toBe('none');
  });

  dbTest('a real failure marks error and leaves last_backup_at where it was', async () => {
    // The column that governs the claim must NOT move on a failure — that is
    // what makes the reconciler's failure backoff the only thing standing
    // between a broken box and a chain every 64 seconds.
    const id = await overdueSbx();
    const before = (await backupRow(id)).last_backup_at;
    const cmdId = await makeHostCommand(pg as any, { hostId, sandboxId: id }, {
      op: 'sandbox.backup', status: 'in_progress', maxAttempts: 1,
    });
    await complete(hostId, {
      commandId: cmdId, status: 'failed',
      errorMessage: 'tar: sbx.meta.json: Cannot stat: No such file or directory',
    });
    const row = await backupRow(id);
    expect(row.backup_state).toBe('error');
    expect(new Date(row.last_backup_at).getTime()).toBe(new Date(before).getTime());
  });
});

describe('a retried command leaves a queryable trace', () => {
  /** recordHostEvent is fire-and-forget by design, so poll for the row. */
  async function waitForEvent(kind: string, tries = 40): Promise<any> {
    for (let i = 0; i < tries; i++) {
      const [row] = await pg!`
        SELECT kind, severity, context FROM host_events
         WHERE host_id = ${hostId} AND kind = ${kind} ORDER BY ts DESC LIMIT 1` as any[];
      if (row) return row;
      await new Promise((r) => setTimeout(r, 25));
    }
    return undefined;
  }

  dbTest('a NON-build retry records cmd_retry at warn', async () => {
    // Until now only builds wrote an event here, so a failure that later
    // succeeded left nothing queryable at all: the command row is rewritten in
    // place under a fresh id, so the failing attempt's error_message is
    // overwritten and the terminal row reads 'done'. On 2026-08-29 a fleet-wide
    // search for the meta.json signature returned ZERO rows for a failure that
    // demonstrably happened and was demonstrably retried.
    const id = await overdueSbx();
    const cmdId = await makeHostCommand(pg as any, { hostId, sandboxId: id }, {
      op: 'sandbox.backup', status: 'in_progress', maxAttempts: 3,
    });
    const res = await complete(hostId, {
      commandId: cmdId, status: 'failed',
      errorMessage: 'tar: sbx.meta.json: Cannot stat: No such file or directory',
    });
    expect(await res.json()).toMatchObject({ retry: true, attempts: 1 });

    const ev = await waitForEvent('cmd_retry');
    expect(ev).toBeDefined();
    // 'warn' NEVER pages (hostEvents.shouldCapture gates capture on 'error').
    // A retry is not an incident, and the 1,428 pages of 2026-08-29 are the
    // standing proof that noise on this channel is not free.
    expect(ev.severity).toBe('warn');
    expect(ev.context.op).toBe('sandbox.backup');
    expect(ev.context.retriedFrom).toBe(cmdId);
    expect(ev.context.attempt).toBe(1);
    // The rotated id, so the event points at the row that actually ran next.
    const [next] = await pg!`SELECT id FROM host_commands WHERE host_id = ${hostId}` as any[];
    expect(ev.context.commandId).toBe(next.id);
  });

  dbTest('a BUILD retry keeps kind build_retry — saved queries stay valid', async () => {
    const cmdId = await makeHostCommand(pg as any, { hostId, templateId: tplId }, {
      op: 'template.build_from_context', status: 'in_progress',
    });
    await complete(hostId, {
      commandId: cmdId, status: 'failed', errorMessage: 'podman build: exit status 1',
    });
    const ev = await waitForEvent('build_retry');
    expect(ev).toBeDefined();
    expect(ev.severity).toBe('warn');
    expect(await waitForEvent('cmd_retry', 4)).toBeUndefined();
  });
});

// ── source guard ────────────────────────────────────────────────────────────
// Nothing FAILS when this drifts back out of the transaction. Backups keep
// completing, the columns keep being written, and the only symptom is a
// duplicate tar+upload for whichever sandbox a reconciler cycle happens to
// catch inside a window measured in milliseconds. It ran that way until a
// 69-second duplicate collided on disk and paged. So the broken shape has to
// fail here.
dbTest('MUTANT: the sandbox.backup update lives INSIDE the finalize transaction', () => {
  const src = readFileSync(join(import.meta.dir, 'hosts.ts'), 'utf8');
  const marker = src.indexOf('// Single tx: cmd finalize + sandbox state update.');
  expect(marker).toBeGreaterThan(0);
  // The finalize transaction (with flags.delete_pool_share it runs inside withDeleteSlot(..., () => db.transaction(...))).
  const txStart = src.indexOf('db.transaction(async (tx) => {', marker);
  const txEnd = src.indexOf('if (duplicateRace) return', txStart);
  expect(txStart).toBeGreaterThan(0);
  expect(txEnd).toBeGreaterThan(txStart);
  const txBody = src.slice(txStart, txEnd);

  // The write is in the transaction, and it is on the transaction's handle —
  // `db.update` inside a `tx` callback silently runs on a SEPARATE connection
  // and commits separately, which is the bug wearing the fix's clothes.
  expect(txBody).toContain("origCmd?.op === 'sandbox.backup' && origCmd.sandboxId");
  expect(txBody).toMatch(/tx\.update\(sandboxes\)\.set\(backupUpd\)/);
  expect(txBody).not.toMatch(/db\.update\(sandboxes\)\.set\(backupUpd\)/);

  // Exactly ONE writer of the backup result columns in the whole handler, and
  // nothing after the commit touches last_backup_at.
  expect(src.match(/origCmd\?\.op === 'sandbox\.backup' && origCmd\.sandboxId/g)!.length).toBe(1);
  expect(src.slice(txEnd)).not.toContain('lastBackupAt');
});
