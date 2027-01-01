// Shared mounts of one volume do not queue behind each other's transactions;
// a delete or a root/exclusive mount still waits for every one of them.
//
// Prod 2026-11-03: every create and attach of one tenant's shared 'Company'
// drive (1,349 live mounts) took the volume's advisory lock EXCLUSIVELY to the
// end of its transaction: ~350 an hour (161 attaches at 717 ms p50, 145
// detaches, 42 creates at 2.0 s). A shared mount has nothing to check against
// another shared mount, only against a delete and a root or exclusive writer.
import { afterAll, beforeAll, expect } from 'bun:test';
import { sql } from 'drizzle-orm';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { db } from '../db/client';
import { newVolumeId } from './paths';
import { assertAttachBeside } from './rootVolume';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', VOL = '';
const HOLD_MS = 600;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  VOL = newVolumeId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, sync_mode)
           VALUES (${VOL}, ${ORG}, ${VOL.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 'drive')`;
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM volumes WHERE id = ${VOL}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

const vol = () => ({ id: VOL, name: VOL.toLowerCase() });

/** An attach transaction that holds its lock for `holdMs` before committing; resolves when it has the lock. */
function holdingAttach(holdMs: number): { locked: Promise<void>; done: Promise<void> } {
  let onLocked!: () => void;
  const locked = new Promise<void>((r) => { onLocked = r; });
  const done = db.transaction(async (tx: any) => {
    await assertAttachBeside(tx, vol());
    onLocked();
    await tx.execute(sql`SELECT pg_sleep(${holdMs / 1000})`);
  });
  return { locked, done };
}

dbTest('a second shared attach of the same volume does not wait for the first one\'s transaction', async () => {
  const first = holdingAttach(HOLD_MS);
  await first.locked;
  const t0 = performance.now();
  await db.transaction(async (tx: any) => { await assertAttachBeside(tx, vol()); });
  const waited = performance.now() - t0;
  await first.done;
  expect(waited).toBeLessThan(HOLD_MS / 2);
});

dbTest('a delete (the exclusive lock) still waits for a shared attach to commit', async () => {
  const first = holdingAttach(HOLD_MS);
  await first.locked;
  const t0 = performance.now();
  await db.transaction(async (tx: any) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`rootvol:${VOL}`}))`);
  });
  const waited = performance.now() - t0;
  await first.done;
  expect(waited).toBeGreaterThan(HOLD_MS * 0.6);
});

dbTest('a shared attach waits while a delete or an exclusive mount holds the volume', async () => {
  let onLocked!: () => void;
  const locked = new Promise<void>((r) => { onLocked = r; });
  const holder = db.transaction(async (tx: any) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`rootvol:${VOL}`}))`);
    onLocked();
    await tx.execute(sql`SELECT pg_sleep(${HOLD_MS / 1000})`);
  });
  await locked;
  const t0 = performance.now();
  await db.transaction(async (tx: any) => { await assertAttachBeside(tx, vol()); });
  const waited = performance.now() - t0;
  await holder;
  expect(waited).toBeGreaterThan(HOLD_MS * 0.6);
});
