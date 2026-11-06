// A command the visibility reaper re-queues gets a fresh delivery cycle.
//
// The claim redelivers an in_progress row only while acked_at IS NULL (the poll
// response may have been lost). The reaper's re-queue left the PREVIOUS
// delivery's acked_at in place, so when the re-claim's response was lost the
// row looked received: no 3 s redelivery, and the command waited out another
// whole visibility timeout. The agent-restart release next door already cleared
// it; the reaper did not.
//
// Real Postgres, the real reaper and the real claim, own fixtures.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { claimHostCommands } from './hostCommandClaim';
import { reapExpiredHostCommands } from './hostCommandReaper';

let pg: ReturnType<typeof postgres> | null = null;
let HOST = '';
const CMD = `cmd_reaperack_${process.pid}_${Date.now().toString(36)}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  HOST = await makeHost(pg, { state: 'ready' });
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg.end();
});

const row = async () => (await pg!`
  SELECT status, acked_at, picked_at, attempts FROM host_commands WHERE id = ${CMD}`)[0] as any;

dbTest('a re-queued command whose next poll response is lost is redelivered in seconds', async () => {
  await pg!`INSERT INTO host_commands (id, host_id, op, payload, status, visibility_timeout_s, max_attempts)
            VALUES (${CMD}, ${HOST}, 'sandbox.exec', ${pg!.json({})}, 'pending', 60, 3)`;

  // Delivered and acked, then the host sits on it past its visibility timeout.
  expect((await claimHostCommands(HOST, 8)).map((r: any) => r.id)).toContain(CMD);
  await pg!`UPDATE host_commands SET acked_at = now(), picked_at = now() - interval '1 hour' WHERE id = ${CMD}`;

  await reapExpiredHostCommands();
  const requeued = await row();
  expect(requeued.status).toBe('pending');
  expect(requeued.attempts).toBe(1);
  expect(requeued.acked_at).toBeNull();

  // Re-claimed, but this poll's response never reaches the host: no ack.
  expect((await claimHostCommands(HOST, 8)).map((r: any) => r.id)).toContain(CMD);
  await pg!`UPDATE host_commands SET picked_at = now() - interval '10 seconds' WHERE id = ${CMD}`;

  // Past the 3 s redelivery window, the next poll hands it out again.
  expect((await claimHostCommands(HOST, 8)).map((r: any) => r.id)).toContain(CMD);
});
