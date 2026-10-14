// host_commands.created_at is stamped at the right instant.
//
// The create command is enqueued INSIDE the spawn transaction, and the column
// DEFAULT now() is frozen at that transaction's START (proven on prod PG18:
// now() does not advance across a 2s pg_sleep). So a command minted near the
// end of a long spawn tx gets a created_at from BEFORE the advisory lock +
// schedule() + ~10 round trips that preceded it, and "pickup" (picked_at -
// created_at) absorbs the whole in-transaction wall-clock — 98% of create
// pickup on prod, against a ~69ms true commit→claim wake.
//
// create.command_created_at_on_insert = ON stamps created_at at the INSERT
// instant (clock_timestamp, ≈ commit) for in-tx enqueues, so pickup measures
// the real wake. This proves the gate, in MILLISECONDS, against a transaction
// that deliberately spends time BEFORE the enqueue.
//
// Real Postgres, real transaction, own fixtures.

import { expect, afterAll } from 'bun:test';
import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from './test/integration';
import { enqueueHostCommand } from './hostCommandPolicy';
import { loadConfig } from './config';

const FLAG = 'create.command_created_at_on_insert';
const DELAY_S = 0.6;
const madeHosts: string[] = [];
const madeCmds: string[] = [];

async function setFlag(on: boolean): Promise<void> {
  if (on) {
    await db.execute(sql`
      INSERT INTO app_config (key, value) VALUES (${FLAG}, 'true'::jsonb)
      ON CONFLICT (key) DO UPDATE SET value = 'true'::jsonb`);
  } else {
    await db.execute(sql`DELETE FROM app_config WHERE key = ${FLAG}`);
  }
  await loadConfig();
}

/**
 * Open a transaction, SPEND DELAY_S inside it (standing in for the spawn tx's
 * lock + schedule + round trips), THEN enqueue a command with `tx`. Returns the
 * tx-start clock, the wall clock just before the enqueue, and the row's stored
 * created_at — all read on the same connection so they are directly comparable.
 */
async function makeHost(): Promise<string> {
  const host = `host_cat_${Date.now().toString(36)}_${madeHosts.length}`;
  await db.execute(sql`
    INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at)
    VALUES (${host}, 'test-dc', 'tz', '203.0.113.97', 'draining', 0, 0, 0, now(), now())`);
  madeHosts.push(host);
  return host;
}

async function enqueueAfterInTxDelay(): Promise<{ txStart: number; preEnqueue: number; createdAt: number }> {
  const host = await makeHost();
  return db.transaction(async (tx) => {
    const r1 = (await tx.execute(sql`SELECT now() AS tx_start`)) as any[];
    await tx.execute(sql`SELECT pg_sleep(${DELAY_S})`);
    const r2 = (await tx.execute(sql`SELECT clock_timestamp() AS pre_enqueue`)) as any[];
    const id = await enqueueHostCommand(
      { hostId: host, op: 'host.warm_template' as any, payload: {} },
      tx,
    );
    madeCmds.push(id);
    const row = (await tx.execute(sql`SELECT created_at FROM host_commands WHERE id = ${id}`)) as any[];
    return {
      txStart: new Date(r1[0].tx_start).getTime(),
      preEnqueue: new Date(r2[0].pre_enqueue).getTime(),
      createdAt: new Date(row[0].created_at).getTime(),
    };
  });
}

afterAll(async () => {
  if (!DB_READY) return;
  const pg = intPg(1);
  try {
    if (madeCmds.length) await pg`DELETE FROM host_commands WHERE id = ANY(${madeCmds})`;
    if (madeHosts.length) await pg`DELETE FROM hosts WHERE id = ANY(${madeHosts})`;
    await pg`DELETE FROM app_config WHERE key = ${FLAG}`;
  } finally {
    await pg.end();
  }
});

dbTest('OFF (default): in-tx created_at is the TRANSACTION START — pickup absorbs in-tx time', async () => {
  await setFlag(false);
  const { txStart, preEnqueue, createdAt } = await enqueueAfterInTxDelay();
  const skewFromTxStart = Math.abs(createdAt - txStart);
  const inTxAbsorbed = preEnqueue - createdAt;
  // created_at == tx start (now() frozen at BEGIN), so it is DELAY_S behind the
  // actual enqueue — exactly the in-tx time that today inflates pickup.
  expect(skewFromTxStart).toBeLessThan(100);
  expect(inTxAbsorbed).toBeGreaterThan(DELAY_S * 1000 * 0.8);
});

dbTest('ON: in-tx created_at is the ENQUEUE instant — in-tx time no longer counted as pickup', async () => {
  await setFlag(true);
  const { txStart, preEnqueue, createdAt } = await enqueueAfterInTxDelay();
  const stampedAfterDelay = createdAt - txStart;
  const skewFromEnqueue = Math.abs(createdAt - preEnqueue);
  // created_at == clock_timestamp at INSERT, so it sits AFTER the in-tx delay
  // (≈ the pre-enqueue wall clock), not at tx start.
  expect(stampedAfterDelay).toBeGreaterThan(DELAY_S * 1000 * 0.8);
  expect(skewFromEnqueue).toBeLessThan(100);
  await setFlag(false);
});
