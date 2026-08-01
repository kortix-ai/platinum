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

async function sbx(o: { backup?: 'completed' | 'pending' | null; state?: string } = {}): Promise<string> {
  const id = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: o.state ?? 'running' });
  sbxIds.push(id);
  const bk = o.backup === undefined ? null : o.backup;
  await pg!`UPDATE sandboxes
               SET backup_state = ${bk},
                   backup_s3_key = ${bk ? `prod/backups/${id}.tar.zst` : null},
                   last_backup_at = ${bk === 'completed' ? pg!`now()` : null}
             WHERE id = ${id}`;
  return id;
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
