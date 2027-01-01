// A RESET TAKES THE WHOLE HOST.
//
// The cordon fired on an absolute count: 4 phantom_reaped rows in one minute
// and the host was declared a suspected hardware fault, excluded from new
// placement, sticky until an operator cleared it by hand.
//
// PROD, 2026-09-23 18:32:15. host_A3Z35W12 was cordoned for "losing 9 running
// sandboxes in one minute" while it was running 39 and still is. Heartbeat
// never gapped, agent_version never changed, no silent_host event, and all nine
// phantom_reaped rows landed inside four milliseconds (.649 to .653) — one
// reconciler sweep marking rows, not a minute of VMs dying. Two were running
// again immediately; restore_retry pulled one back from backup within a second.
// A fleet of five lost a fifth of its placement capacity, on a day that had
// already refused customers for capacity.
//
// phantom_reaped means "the host did not report ownership for >60 s", which a
// healthy host produces in bulk from one partial presence report. So the burst
// must now also be MOST of what the host was carrying: a sandbox that predates
// the burst and is still live on that host is proof the host did not reset.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { findHardResetHosts } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', tplId = '';
const hostIds: string[] = [];
const sbxIds: string[] = [];

/** A ready, heartbeating host in the region the reconciler scopes to. */
async function host(): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`UPDATE hosts SET last_heartbeat = now() WHERE id = ${id}`;
  return id;
}

/** A sandbox on `hostId`, created `minAgo` minutes ago, in `state`. */
async function sbx(hostId: string, minAgo: number, state = 'running'): Promise<string> {
  const id = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state });
  sbxIds.push(id);
  await pg!`UPDATE sandboxes SET created_at = now() - make_interval(mins => ${minAgo}) WHERE id = ${id}`;
  return id;
}

/** `n` phantom_reaped events on `hostId`, all inside one minute. */
async function burst(hostId: string, n: number, minAgo = 10): Promise<void> {
  for (let i = 0; i < n; i++) {
    await pg!`
      INSERT INTO host_events (id, ts, host_id, sandbox_id, kind, severity, message, context)
      VALUES (${'he_test_' + Math.random().toString(36).slice(2, 14)},
              now() - make_interval(mins => ${minAgo}), ${hostId}, NULL,
              'phantom_reaped', 'warn', 'test burst', '{}'::jsonb)`;
  }
}

const found = async (hostId: string) => (await findHardResetHosts()).filter((r: any) => r.id === hostId);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  tplId = await makeTemplate(pg);
});
afterAll(async () => {
  if (!pg) return;
  for (const id of hostIds) await pg`DELETE FROM host_events WHERE host_id = ${id}`;
  for (const id of sbxIds) await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  for (const id of hostIds) await pg`DELETE FROM hosts WHERE id = ${id}`;
  await pg`DELETE FROM templates WHERE id = ${tplId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('THE PROD CASE: 9 lost out of 39 running is not a reset', async () => {
  const h = await host();
  for (let i = 0; i < 39; i++) await sbx(h, 60);   // predate the burst, still live
  await burst(h, 9);
  expect(await found(h)).toEqual([]);
});

dbTest('a host that lost EVERYTHING is still cordoned', async () => {
  // The detector must keep doing its job. Nothing of this host survives the
  // burst, which is what silicon failing actually looks like.
  const h = await host();
  for (let i = 0; i < 12; i++) await sbx(h, 60, 'failed-start');
  await burst(h, 12);
  const rows = await found(h);
  expect(rows.length).toBe(1);
  expect(Number(rows[0].worst)).toBe(12);
});

dbTest('the absolute floor still holds — 3 lost on a dead host is noise', async () => {
  // RESET_BURST_MIN_VMS survives the change: a tiny burst is not a reset even
  // when the fraction says it took everything.
  const h = await host();
  await burst(h, 3);
  expect(await found(h)).toEqual([]);
});

dbTest('a stopped sandbox is not a survivor — it proves nothing about the host', async () => {
  // Survivorship is about what the host is still RUNNING. An archived or
  // stopped box would make every reset look partial.
  const h = await host();
  for (let i = 0; i < 20; i++) await sbx(h, 60, 'stopped');
  await burst(h, 5);
  expect((await found(h)).length).toBe(1);
});

dbTest('a sandbox created AFTER the burst is not a survivor either', async () => {
  // Placement refills a reset host within minutes. Counting those as survivors
  // would let a real fault clear itself.
  const h = await host();
  await burst(h, 6, 30);                      // burst 30 min ago
  for (let i = 0; i < 20; i++) await sbx(h, 5);  // arrived afterwards
  expect((await found(h)).length).toBe(1);
});
