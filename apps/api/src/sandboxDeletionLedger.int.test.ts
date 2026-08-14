// Every sandbox tombstone must leave a record, whoever wrote it.
//
// THE GAP (found 2026-08-01). Attributing a bulk delete meant grouping
// `sandboxes.deleted_at` by exact microsecond to guess which rows died in the
// same statement, then looking for a matching audit_events row. Three bulk
// deletes matched a sweep. Two did not:
//
//   2026-07-21 20:49:41.048625   742 rows, nothing in audit_events
//   2026-07-22 15:20:22.291909     5 rows, nothing — and all 5 restorable
//
// Both sat inside incident windows where an operator had prod psql open. No
// application code can record that: audit_events is written by request handlers,
// and a hand-run UPDATE never reaches one. The reconciler's own bulk tombstones
// are just as invisible — system paths, no request, no actor.
//
// So the record is a TRIGGER (migration 0038). This pins the properties that
// make an incident reconstructable, against real Postgres:
//   • a hand-run bulk UPDATE — the exact case that went unrecorded — is captured
//   • rows of ONE statement share (txid, statement_start), so a bulk delete is
//     groupable without microsecond-matching guesswork
//   • had_backup is frozen AT DELETE TIME, so "was that data loss?" survives the
//     backup expiring
//   • it fires on the NULL -> NOT NULL edge only, so the hot path is untouched

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let tplId = '';
let hostId = '';
const sbxIds: string[] = [];

async function sbx(o: { backup?: 'completed' | 'pending' | null; state?: string; keys?: boolean } = {}): Promise<string> {
  const id = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: o.state ?? 'running' });
  sbxIds.push(id);
  const bk = o.backup === undefined ? null : o.backup;
  await pg!`UPDATE sandboxes
               SET backup_state = ${bk},
                   backup_s3_key = ${bk ? `prod/backups/${id}.tar.zst` : null},
                   last_backup_at = ${bk === 'completed' ? pg!`now()` : null}
             WHERE id = ${id}`;
  // The S3 objects a hard delete orphans. Set separately from the backup pair
  // so a row can hold snap/archive keys with no backup at all — which is what
  // most of the 99 orphaned objects on prod actually are.
  if (o.keys) {
    await pg!`UPDATE sandboxes
                 SET archive_s3_key        = ${`prod/archives/${id}.tar.zst`},
                     snap_refs_rootfs_key  = ${`vms/${id}/rootfs.manifest`},
                     snap_refs_mem_key     = ${`vms/${id}/memory.manifest`},
                     snap_refs_sidecar_key = ${`vms/${id}/sidecar.tar`}
               WHERE id = ${id}`;
  }
  return id;
}

/** A hard delete, exactly as the reconciler and a prod psql prompt issue it.
 *  sandbox_billing_watermark has no FK onto sandboxes, so the row goes first
 *  only to keep the fixture tidy — the DELETE itself needs no preparation, and
 *  that is the point: nothing stands between a typo and a destroyed row. */
async function hardDelete(where: string): Promise<void> {
  await pg!.unsafe(`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE ${where})`);
  await pg!.unsafe(`DELETE FROM sandboxes WHERE ${where}`);
}

// statement_start is rendered as text by Postgres, not by JS: a JS Date
// stringifies at SECOND resolution, so two statements in the same second would
// compare equal and the grouping assertions below would pass for the wrong
// reason. The composite key is read exactly as a reconstruction query would.
const ledger = async (id: string) =>
  await pg!`SELECT *, txid::text AS txid_t, statement_start::text AS stmt_t
              FROM sandbox_deletions WHERE sandbox_id = ${id} ORDER BY id`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  tplId = await makeTemplate(pg);
  hostId = await makeHost(pg, { state: 'ready' });
});
afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) {
    await pg`DELETE FROM sandbox_deletions WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  if (tplId) await pg`DELETE FROM templates WHERE id = ${tplId}`;
  if (hostId) await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  if (orgId) await cleanupOrg(pg, orgId);
  await pg.end();
});

describe('the case that went unrecorded: a hand-run bulk UPDATE', () => {
  dbTest('THE 742: one statement tombstoning many rows records every one', async () => {
    const ids = [await sbx(), await sbx(), await sbx()];
    // Exactly the shape an operator types at a psql prompt during an incident.
    await pg!.unsafe(
      `UPDATE sandboxes SET deleted_at = NOW(), state = 'deleted' WHERE id IN (${ids.map((i) => `'${i}'`).join(',')})`,
    );
    for (const id of ids) expect((await ledger(id)).length, id).toBe(1);
  });

  dbTest('rows of ONE statement share (txid, statement_start) — the grouping key', async () => {
    // This is the property that was missing. Without it, reconstructing a bulk
    // delete means matching deleted_at microseconds and hoping.
    const ids = [await sbx(), await sbx(), await sbx()];
    await pg!.unsafe(
      `UPDATE sandboxes SET deleted_at = NOW(), state = 'deleted' WHERE id IN (${ids.map((i) => `'${i}'`).join(',')})`,
    );
    const rows = (await Promise.all(ids.map(ledger))).map((r: any) => r[0]);
    expect(new Set(rows.map((r) => `${r.txid_t}|${r.stmt_t}`)).size).toBe(1);
  });

  dbTest('SEPARATE statements are distinguishable, not merged into one event', async () => {
    // The mirror of the above: two operators, or two sweeps, must not read back
    // as a single bulk delete.
    const a = await sbx();
    const b = await sbx();
    await pg!`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${a}`;
    await pg!`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${b}`;
    const [ra] = (await ledger(a)) as any;
    const [rb] = (await ledger(b)) as any;
    expect(`${ra.txid_t}|${ra.stmt_t}`).not.toBe(`${rb.txid_t}|${rb.stmt_t}`);
  });

  dbTest('the literal statement is captured — for hand-run SQL it is the only intent on record', async () => {
    const id = await sbx();
    await pg!.unsafe(`UPDATE sandboxes SET deleted_at = NOW(), state = 'deleted' WHERE id = '${id}'`);
    const [row] = (await ledger(id)) as any;
    expect(row.query).toContain('UPDATE sandboxes');
    expect(row.query).toContain(id);
  });

  dbTest('the writer is identified', async () => {
    const id = await sbx();
    await pg!`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${id}`;
    const [row] = (await ledger(id)) as any;
    expect(row.db_user).toBeTruthy();
    expect(row.backend_pid).toBeGreaterThan(0);
  });
});

describe('was it data loss? — answerable later', () => {
  dbTest('had_backup is TRUE for a restorable sandbox', async () => {
    // The 07-22 group had 5 of these. Recomputing it after the fact is
    // impossible once the S3 object expires, so it is frozen at delete time.
    const id = await sbx({ backup: 'completed' });
    await pg!`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${id}`;
    const [row] = (await ledger(id)) as any;
    expect(row.had_backup).toBe(true);
    expect(row.last_backup_at).not.toBeNull();
  });

  dbTest('a half-written backup is NOT counted as restorable', async () => {
    const id = await sbx({ backup: 'pending' });
    await pg!`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${id}`;
    expect(((await ledger(id)) as any)[0].had_backup).toBe(false);
  });

  dbTest('no backup ⇒ false', async () => {
    const id = await sbx({ backup: null });
    await pg!`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${id}`;
    expect(((await ledger(id)) as any)[0].had_backup).toBe(false);
  });

  dbTest('the state it was deleted FROM is recorded', async () => {
    // 'failed-start' vs 'running' is the difference between clearing junk and
    // deleting someone's live box.
    const id = await sbx({ state: 'failed-start' });
    await pg!`UPDATE sandboxes
                 SET deleted_at = now(), state = 'deleted',
                     error_message = 'reaped: VM not in host ownedSandboxes for >60s'
               WHERE id = ${id}`;
    const [row] = (await ledger(id)) as any;
    expect(row.prev_state).toBe('failed-start');
    expect(row.new_state).toBe('deleted');
    expect(row.error_message).toContain('reaped');
  });
});

describe('it stays off the hot path and cannot double-count', () => {
  dbTest('ordinary lifecycle updates record NOTHING', async () => {
    // `sandboxes` is written on every transition and every reconciler pass. Only
    // the deleted_at edge may fire, or this becomes the fastest-growing table.
    const id = await sbx();
    await pg!`UPDATE sandboxes SET state = 'stopped', stopped_at = now() WHERE id = ${id}`;
    await pg!`UPDATE sandboxes SET backup_state = 'pending' WHERE id = ${id}`;
    await pg!`UPDATE sandboxes SET last_backup_at = now(), backup_state = 'completed' WHERE id = ${id}`;
    expect((await ledger(id)).length).toBe(0);
  });

  dbTest('re-tombstoning an already-deleted row is not counted twice', async () => {
    const id = await sbx();
    await pg!`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${id}`;
    await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${id}`;
    await pg!`UPDATE sandboxes SET deleted_at = now(), error_message = 'again' WHERE id = ${id}`;
    expect((await ledger(id)).length).toBe(1);
  });

  dbTest('un-deleting then re-deleting records the SECOND delete too', async () => {
    // This is the recovery path used on 2026-08-01 (clear deleted_at, restore).
    // A restored sandbox that is later deleted again must be recorded again, or
    // the ledger silently stops covering exactly the rows we care most about.
    const id = await sbx();
    await pg!`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${id}`;
    await pg!`UPDATE sandboxes SET deleted_at = NULL, state = 'running' WHERE id = ${id}`;
    await pg!`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${id}`;
    expect((await ledger(id)).length).toBe(2);
  });

  dbTest('a rolled-back delete leaves no phantom record', async () => {
    // AFTER trigger inside the same transaction: if the UPDATE does not commit,
    // neither does its record.
    const id = await sbx();
    await pg!.begin(async (tx: any) => {
      await tx`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${id}`;
      throw new Error('rollback');
    }).catch(() => {});
    expect((await ledger(id)).length).toBe(0);
    const [row] = await pg!`SELECT deleted_at FROM sandboxes WHERE id = ${id}`;
    expect(row.deleted_at).toBeNull();
  });
});

// ── THE OTHER HALF OF THE LEDGER (migration 0044) ────────────────────────────
//
// 0038 fires AFTER UPDATE OF deleted_at. Measured on prod 2026-08-14: 972 ledger
// rows against 2 666 tombstoned sandboxes, 186 of them had_backup. A hard
// `DELETE FROM sandboxes` wrote nothing at all — so the ledger covered the
// RECOVERABLE case (a tombstone is still reachable; #632 restores it from its
// backup) and missed the UNRECOVERABLE one. That is why the orphaned backup
// objects sitting in S3 today cannot be attributed to any sandbox or org: there
// is no row to attribute them to, and the failed-start purge's `RETURNING id`
// captures nothing else.
//
// Three statements hard-delete sandboxes (reconciler.ts:415, :1733, :1752) and a
// fourth is in no file at all — an operator at a prod psql prompt. These pin the
// properties that make an orphan traceable and a live-box deletion loud.
describe('a HARD delete is recorded too — the unrecoverable case', () => {
  dbTest('DELETE FROM sandboxes writes a ledger row — 0038 wrote none', async () => {
    const id = await sbx({ backup: 'completed', keys: true });
    await hardDelete(`id = '${id}'`);
    const rows = (await ledger(id)) as any;
    expect(rows.length, 'the row is gone; this record is all that is left of it').toBe(1);
    expect(rows[0].hard_deleted).toBe(true);
  });

  dbTest('THE ORPHAN FIX: every S3 key is captured at time of death', async () => {
    // A backup object with no sandbox row is unattributable today. With these
    // columns an orphan found in a bucket sweep joins straight back to the
    // sandbox and the org that owned it, months later.
    const id = await sbx({ backup: 'completed', keys: true });
    await hardDelete(`id = '${id}'`);
    const [row] = (await ledger(id)) as any;
    expect(row.org_id, 'WHOSE data this was').toBe(orgId);
    expect(row.backup_s3_key).toBe(`prod/backups/${id}.tar.zst`);
    expect(row.archive_s3_key).toBe(`prod/archives/${id}.tar.zst`);
    expect(row.snap_refs_rootfs_key).toBe(`vms/${id}/rootfs.manifest`);
    expect(row.snap_refs_mem_key).toBe(`vms/${id}/memory.manifest`);
    expect(row.snap_refs_sidecar_key).toBe(`vms/${id}/sidecar.tar`);
  });

  dbTest('the UPDATE path captures the same keys — one INSERT, so they cannot drift', async () => {
    const id = await sbx({ backup: 'completed', keys: true });
    await pg!`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${id}`;
    const [row] = (await ledger(id)) as any;
    expect(row.hard_deleted, 'a tombstone is NOT a hard delete — it is still restorable').toBe(false);
    expect(row.backup_s3_key).toBe(`prod/backups/${id}.tar.zst`);
    expect(row.snap_refs_rootfs_key).toBe(`vms/${id}/rootfs.manifest`);
  });

  dbTest('prev_state is the state it died in; new_state is NULL because there is no next state', async () => {
    // 'deleted' would be a lie here: a row in state='deleted' can still be
    // SELECTed and still restored. This row cannot.
    const id = await sbx({ state: 'failed-start' });
    await pg!`UPDATE sandboxes SET error_message = 'reaped: VM not in host ownedSandboxes for >60s' WHERE id = ${id}`;
    await hardDelete(`id = '${id}'`);
    const [row] = (await ledger(id)) as any;
    expect(row.prev_state).toBe('failed-start');
    expect(row.new_state).toBeNull();
    expect(row.error_message).toContain('reaped');
  });

  dbTest('a row that was NEVER tombstoned still gets a deleted_at — the failed-start purge case', async () => {
    // reconciler.ts:1733 keys off COALESCE(deleted_at, stopped_at, created_at)
    // precisely because those rows carry deleted_at NULL, deliberately, so they
    // stay visible. sandbox_deletions.deleted_at is NOT NULL, so without the
    // COALESCE in the trigger this DELETE would abort the purge transaction.
    const id = await sbx({ state: 'failed-start' });
    const [pre] = await pg!`SELECT deleted_at FROM sandboxes WHERE id = ${id}`;
    expect(pre.deleted_at, 'fixture must reproduce the real shape').toBeNull();
    const t0 = Date.now();
    await hardDelete(`id = '${id}'`);
    const [row] = (await ledger(id)) as any;
    expect(row.deleted_at).not.toBeNull();
    // The death IS now, so the alert's 60-minute window sees it.
    expect(Math.abs(new Date(row.deleted_at).getTime() - t0)).toBeLessThan(60_000);
  });

  dbTest('purging an OLD tombstone keeps the ORIGINAL deleted_at — what keeps retention out of the alert', async () => {
    // This is the discriminator the alert relies on instead of a second
    // predicate: the 30/90-day purge can only ever delete rows whose deleted_at
    // is ≥30 days old, so those rows can never enter a 60-minute window. A live
    // box destroyed outright always can.
    const id = await sbx({ backup: 'completed' });
    await pg!`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${id}`;
    await pg!`UPDATE sandboxes SET deleted_at = now() - interval '31 days' WHERE id = ${id}`;
    await hardDelete(`id = '${id}'`);
    const rows = (await ledger(id)) as any;
    expect(rows.length, 'tombstone then purge = two events, both recorded').toBe(2);
    const hard = rows.find((r: any) => r.hard_deleted);
    expect(Date.now() - new Date(hard.deleted_at).getTime()).toBeGreaterThan(30 * 86_400_000);
  });

  dbTest('the writer and the literal statement are captured — the psql-prompt case', async () => {
    const id = await sbx();
    await hardDelete(`id = '${id}'`);
    const [row] = (await ledger(id)) as any;
    expect(row.query).toContain('DELETE FROM sandboxes');
    expect(row.query, 'a hand-typed statement is the only intent on record').toContain(id);
    expect(row.db_user).toBeTruthy();
    expect(row.backend_pid).toBeGreaterThan(0);
  });
});

describe('neither path can silently drop a row', () => {
  dbTest('a bulk DELETE of N rows writes exactly N rows, sharing one (txid, statement_start)', async () => {
    const ids = [await sbx(), await sbx(), await sbx(), await sbx(), await sbx()];
    await hardDelete(`id IN (${ids.map((i) => `'${i}'`).join(',')})`);
    for (const id of ids) expect((await ledger(id)).length, id).toBe(1);
    const rows = (await Promise.all(ids.map(ledger))).map((r: any) => r[0]);
    expect(new Set(rows.map((r) => `${r.txid_t}|${r.stmt_t}`)).size, 'one statement, one group').toBe(1);
    expect(rows.every((r) => r.hard_deleted)).toBe(true);
  });

  dbTest('a bulk UPDATE still writes exactly N rows — 0038 is untouched', async () => {
    const ids = [await sbx(), await sbx(), await sbx(), await sbx(), await sbx()];
    await pg!.unsafe(
      `UPDATE sandboxes SET deleted_at = NOW(), state = 'deleted' WHERE id IN (${ids.map((i) => `'${i}'`).join(',')})`,
    );
    for (const id of ids) expect((await ledger(id)).length, id).toBe(1);
  });

  dbTest('tombstone-then-purge of a mixed batch: every row of both statements is recorded', async () => {
    // The real sequence a sandbox goes through. 8 rows tombstoned in one
    // statement, 3 of them later hard-deleted in another: 11 records, not 8.
    const ids = await Promise.all(Array.from({ length: 8 }, () => sbx()));
    const list = (xs: string[]) => xs.map((i) => `'${i}'`).join(',');
    await pg!.unsafe(`UPDATE sandboxes SET deleted_at = NOW(), state = 'deleted' WHERE id IN (${list(ids)})`);
    const purged = ids.slice(0, 3);
    await hardDelete(`id IN (${list(purged)})`);
    const counts = await Promise.all(ids.map(async (id) => (await ledger(id)).length));
    expect(counts.reduce((a, b) => a + b, 0)).toBe(11);
    for (const id of purged) expect((await ledger(id)).length, id).toBe(2);
  });

  dbTest('a rolled-back hard DELETE leaves no phantom record — and no missing row', async () => {
    const id = await sbx();
    await pg!.begin(async (tx: any) => {
      await tx.unsafe(`DELETE FROM sandboxes WHERE id = '${id}'`);
      throw new Error('rollback');
    }).catch(() => {});
    expect((await ledger(id)).length).toBe(0);
    const alive = await pg!`SELECT id FROM sandboxes WHERE id = ${id}`;
    expect(alive.length, 'the sandbox is still there, so the ledger is right to be empty').toBe(1);
  });

  dbTest('the hot path is STILL untouched — 0044 must not cost 0038 its WHEN clause', async () => {
    // Postgres refuses `AFTER UPDATE OF deleted_at OR DELETE … WHEN (NEW.…)`
    // ("DELETE trigger's WHEN condition cannot reference NEW values", measured on
    // 15.3), so covering both events with ONE trigger would mean moving 0038's
    // edge test into plpgsql and paying a full function call on every UPDATE that
    // merely mentions deleted_at. Two triggers keeps that free. This is the guard.
    const id = await sbx();
    await pg!`UPDATE sandboxes SET state = 'stopped', stopped_at = now() WHERE id = ${id}`;
    await pg!`UPDATE sandboxes SET backup_state = 'pending' WHERE id = ${id}`;
    await pg!`UPDATE sandboxes SET last_backup_at = now(), backup_state = 'completed' WHERE id = ${id}`;
    await pg!`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${id}`;
    await pg!`UPDATE sandboxes SET deleted_at = now(), error_message = 'again' WHERE id = ${id}`;
    expect((await ledger(id)).length, 'only the NULL → NOT NULL edge, exactly as before').toBe(1);
  });
});
