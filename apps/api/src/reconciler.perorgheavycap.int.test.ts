// The auto-archive sweep must be bounded PER ORG, not just per host.
//
// The per-host cap (4) stops one host drowning, but one org spreading background
// heavy ops (archive/backup/unarchive/fetch_snap/migrate/transfer) across every
// host saturated the fleet's disk/NIC and stalled co-resident guest boots
// (prod 2026-10-13: one org = ~75% of fleet heavy-op churn). These ops do not
// count against limits.org_max_inflight (that guards user-facing SPAWNS), so
// enforceAutoArchive is the only place that bounds them.
//
// Fail-safe is the load-bearing property: user-facing sandbox.start/create never
// go through this sweep and never count toward the cap, so a user boot is never
// delayed by it. Case 3 pins that.
//
// Real Postgres, own fixtures, cleaned after.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { enforceAutoArchive } from './reconciler';
import { setConfig, resetConfig, K } from './config';

const CAP = 2;                 // org_max_heavy_inflight for this test
const ACTOR = 'perorg-heavy-cap.int';

let pg: ReturnType<typeof postgres> | null = null;
let TPL = '';
const orgIds: string[] = [];
const hostIds: string[] = [];
const sbxIds: string[] = [];

/** A stopped sandbox idle long past its auto_archive_days — eligible to archive. */
async function idleStopped(org: string, hostId: string, daysIdle = 30): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: org, templateId: TPL, hostId }, { state: 'stopped' });
  await pg!`UPDATE sandboxes
               SET state = 'stopped', auto_archive_days = 7,
                   stopped_at = now() - (${daysIdle} || ' days')::interval,
                   deleted_at = NULL
             WHERE id = ${id}`;
  sbxIds.push(id);
  return id;
}

/** An in-flight command of `op` attributed to `org` (via a running sandbox). */
async function inflightCmd(org: string, hostId: string, op: string): Promise<void> {
  const box = await makeSandbox(pg!, { orgId: org, templateId: TPL, hostId }, { state: 'running' });
  sbxIds.push(box);
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, max_attempts)
            VALUES (${'cmd_poh_' + Math.random().toString(36).slice(2)}, ${hostId}, ${box},
                    ${op}, '{}'::jsonb, 'in_progress', now(), 3)`;
}

const archived = async (ids: string[]) =>
  Number((await pg!`SELECT count(*)::int n FROM sandboxes
                     WHERE id = ANY(${ids}) AND state = 'archiving'`)[0]!.n);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  TPL = await makeTemplate(pg);
  await setConfig(K.ORG_MAX_HEAVY_INFLIGHT, CAP, ACTOR);
});
afterAll(async () => {
  if (!pg) return;
  await resetConfig(K.ORG_MAX_HEAVY_INFLIGHT, ACTOR);
  for (const id of sbxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const h of hostIds) {
    await pg`DELETE FROM host_commands WHERE host_id = ${h}`;
    await pg`DELETE FROM hosts WHERE id = ${h}`;
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  for (const o of orgIds) await cleanupOrg(pg, o);
  await pg.end();
});

dbTest('an org already at org_max_heavy_inflight has its auto-archive DEFERRED, while an org under the cap proceeds', async () => {
  // Org AT cap: CAP in-flight heavy ops (backups) already outstanding.
  const atCap = await makeOrg(pg!); orgIds.push(atCap);
  const atCapHeavyHost = await makeHost(pg!, { state: 'ready' }); hostIds.push(atCapHeavyHost);
  for (let i = 0; i < CAP; i++) await inflightCmd(atCap, atCapHeavyHost, 'sandbox.backup');
  // Fresh idle boxes for the at-cap org, on their OWN host so the per-host cap is
  // not what holds them back — only the per-org heavy cap can.
  const atCapHost = await makeHost(pg!, { state: 'ready' }); hostIds.push(atCapHost);
  const atCapBoxes: string[] = [];
  for (let i = 0; i < 3; i++) atCapBoxes.push(await idleStopped(atCap, atCapHost, 40 + i));

  // Org UNDER cap: zero in-flight heavy ops.
  const underCap = await makeOrg(pg!); orgIds.push(underCap);
  const underHost = await makeHost(pg!, { state: 'ready' }); hostIds.push(underHost);
  const underBoxes: string[] = [];
  for (let i = 0; i < 3; i++) underBoxes.push(await idleStopped(underCap, underHost, 40 + i));

  await enforceAutoArchive();

  expect(await archived(atCapBoxes)).toBe(0);        // deferred — org at cap
  expect(await archived(underBoxes)).toBeGreaterThan(0); // proceeds — org under cap
});

dbTest('a user-facing start/create in flight does NOT count toward the heavy cap — the sweep still archives', async () => {
  // The org has far MORE than CAP user-facing ops in flight, but zero background
  // heavy ops. start/create are excluded from the cap, so auto-archive proceeds —
  // user work never blocks (nor is blocked by) the background cap.
  const org = await makeOrg(pg!); orgIds.push(org);
  const busyHost = await makeHost(pg!, { state: 'ready' }); hostIds.push(busyHost);
  for (let i = 0; i < CAP + 3; i++) await inflightCmd(org, busyHost, 'sandbox.start');
  await inflightCmd(org, busyHost, 'sandbox.create');

  const host = await makeHost(pg!, { state: 'ready' }); hostIds.push(host);
  const boxes: string[] = [];
  for (let i = 0; i < 3; i++) boxes.push(await idleStopped(org, host, 40 + i));

  await enforceAutoArchive();
  expect(await archived(boxes)).toBeGreaterThan(0);
});
