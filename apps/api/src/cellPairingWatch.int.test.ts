// cellPairingWatch against a real database.
//
// cellPairingWatch.test.ts proves the ESCALATION POLICY — suppression, clearing
// on recovery, per-(host,org) scoping — as a pure function. What it cannot
// reach is the query, and the query is where this watch is most likely to be
// wrong: it has to agree with peerGroups.ts about which cells count, and a
// disagreement there is silent. The gauge and the alert already contradicted
// each other once for exactly that reason (the metric had no grace period),
// which was found by running the SQL rather than reading it.
//
// So this drives checkUnpairedCells() itself, against seeded rows, and asserts
// the population — not the SQL text.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeTemplate, makeHost, makeOrg, cleanupOrg } from './test/factories';
import { checkUnpairedCells, __resetCellPairingWatchForTests } from './cellPairingWatch';

let pg: ReturnType<typeof postgres> | null = null;
let orgPaired = '', orgLone = '', orgFresh = '', orgTwoWorkers = '', tplId = '', hostA = '', hostB = '';
const uid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const sbx = (n: string) => `sbx_int_${uid}_${n}`;

// Older than the watch's ten-minute grace, so these count as settled.
const SETTLED = "now() - interval '30 minutes'";

async function cell(id: string, orgId: string, hostId: string, startedAt: string, state = 'running', worker = 'w') {
  await pg!`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, runtime, started_at, created_at, worker)
            VALUES (${id}, ${orgId}, ${tplId}, ${hostId}, ${state}, 2, 4096, 10, 'cell',
                    ${pg!.unsafe(startedAt)}, now(), ${worker})`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgPaired = await makeOrg(pg); orgLone = await makeOrg(pg); orgFresh = await makeOrg(pg); orgTwoWorkers = await makeOrg(pg);
  tplId = await makeTemplate(pg);
  hostA = await makeHost(pg, { state: 'ready' });
  hostB = await makeHost(pg, { state: 'ready' });

  // A PAIR on one host — has a peer, must never be reported.
  await cell(sbx('p1'), orgPaired, hostA, SETTLED);
  await cell(sbx('p2'), orgPaired, hostA, SETTLED);
  // The same org, ALONE on a second host. Peering is per HOST, not per org, so
  // this one IS unpaired even though the org has two cells elsewhere.
  await cell(sbx('p3'), orgPaired, hostB, SETTLED);
  // A lone cell — the plain case.
  await cell(sbx('l1'), orgLone, hostA, SETTLED);
  // A lone cell still inside the grace — its partner may still be booting.
  await cell(sbx('f1'), orgFresh, hostA, "now() - interval '2 minutes'");
  // A lone STOPPED cell — not running, so not at risk.
  await cell(sbx('s1'), orgFresh, hostB, SETTLED, 'stopped');
  // One cell each of two Workers on one host. A Worker is its own fleet, so
  // neither has a peer, though the org has two cells there.
  await cell(sbx('a1'), orgTwoWorkers, hostA, SETTLED, 'running', 'shop');
  await cell(sbx('b1'), orgTwoWorkers, hostA, SETTLED, 'running', 'blog');
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${'sbx_int_' + uid + '%'}`;
  for (const o of [orgPaired, orgLone, orgFresh, orgTwoWorkers]) await cleanupOrg(pg, o);
  // The two hosts were never deleted: measured, this file left 2 rows behind
  // per run while passing, and the int DB had 64 of them by the time anyone
  // counted. cleanupOrg does not touch hosts, because hosts belong to no org.
  await pg`DELETE FROM hosts WHERE id IN (${hostA}, ${hostB})`;
  await pg.end();
});

dbTest('reports a lone cell and never a paired one', async () => {
  __resetCellPairingWatchForTests();
  const rows = await checkUnpairedCells();
  const mine = rows.filter(r => [orgPaired, orgLone, orgFresh].includes(r.orgId));
  const keys = mine.map(r => `${r.orgId}@${r.hostId}`).sort();
  // orgPaired on hostB (alone there) and orgLone on hostA. Nothing else.
  expect(keys).toEqual([`${orgLone}@${hostA}`, `${orgPaired}@${hostB}`].sort());
});

dbTest('the pair on one host is not reported even though its org appears elsewhere', async () => {
  __resetCellPairingWatchForTests();
  const rows = await checkUnpairedCells();
  expect(rows.some(r => r.orgId === orgPaired && r.hostId === hostA)).toBe(false);
});

dbTest('two Workers of one org on one host are two lone cells, each reported with its Worker — peering is per Worker', async () => {
  __resetCellPairingWatchForTests();
  const rows = await checkUnpairedCells();
  expect(rows.filter(r => r.orgId === orgTwoWorkers).map(r => `${r.worker}@${r.hostId}`).sort()).toEqual([`blog@${hostA}`, `shop@${hostA}`]);
});

dbTest('a cell inside the grace is not reported — its partner may still be booting', async () => {
  __resetCellPairingWatchForTests();
  const rows = await checkUnpairedCells();
  expect(rows.some(r => r.orgId === orgFresh && r.hostId === hostA)).toBe(false);
});

dbTest('a stopped cell is not reported', async () => {
  __resetCellPairingWatchForTests();
  const rows = await checkUnpairedCells();
  expect(rows.some(r => r.orgId === orgFresh && r.hostId === hostB)).toBe(false);
});

// The gauge on /metrics must count the SAME rows. They disagreed once, when the
// metric had no grace period, and a graph that contradicts its own page is
// worse than no graph.
dbTest('the aec_cells_unpaired gauge counts exactly what the watch reports', async () => {
  __resetCellPairingWatchForTests();
  const rows = await checkUnpairedCells();
  const [{ n }] = await pg!`
    SELECT COALESCE(count(*)::int, 0) AS n FROM (
      SELECT 1 FROM sandboxes
       WHERE runtime = 'cell' AND state = 'running' AND deleted_at IS NULL
         AND host_id IS NOT NULL AND org_id IS NOT NULL
         AND started_at IS NOT NULL
         AND started_at < NOW() - INTERVAL '10 minutes'
       GROUP BY host_id, org_id, worker HAVING count(*) = 1) u` as any[];
  expect(n).toBe(rows.length);
});
