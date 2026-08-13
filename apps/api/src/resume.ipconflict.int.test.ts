// A resume must not be re-placed onto the host that will refuse it.
//
// The CP asked "does a LIVE neighbour hold this address?" and re-picked the
// source host when the answer was no. But since the 2026-08-05 duplicate-IP fix
// the host-agent also reserves addresses out of STOPPED snapshots
// (reserveIPsFromStoppedSnaps) — a stopped box must get its own address back
// when it resumes. So a stopped neighbour refuses the resume too, and the CP
// kept re-picking the host guaranteed to reject it.
//
// Measured on prod 2026-08-10: 39 start_replace_needed events for one sandbox,
// ALL on 51.158.248.124, inside 50 seconds. The event's own doc comment
// promises "the next start re-places it on a host where the address is free";
// it was a hot loop on the one host where the address was taken.
//
// This pins the DECISION — "is this address held on that host" — against real
// Postgres, because the bug was a query predicate, not logic.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { expect, test, beforeAll, afterAll, beforeEach } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
const PREFIX = 'sbx_ipconf_';
const HOST = 'host_ipconf_h1';
const IP = '10.42.9.99';
let ORG = '', TPL = '';

/** The production predicate from sandboxes.ts (ipHeldByLiveNeighbour). */
async function addressHeldOnHost(selfId: string): Promise<boolean> {
  const rows = await pg!`
    SELECT id FROM sandboxes
     WHERE host_id = ${HOST} AND internal_ip = ${IP} AND id <> ${selfId}
       AND state IN ('running','starting','restoring','stopped')
     LIMIT 1`;
  return rows.length > 0;
}

async function seed(id: string, state: string) {
  await pg!`DELETE FROM sandboxes WHERE id = ${id}`;
  await pg!`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb,
                                   region, internal_ip, created_at)
            VALUES (${id}, ${ORG}, ${TPL}, ${HOST}, ${state}, 1, 512, 2, 'test-dc', ${IP}, NOW())`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await makeHost(pg, { id: HOST, state: 'ready' });
  ORG = await makeOrg(pg, { id: 'org_ipconf' });
  TPL = await makeTemplate(pg, { id: 'tpl_ipconf' });
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${PREFIX + '%'}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM bauth_organization WHERE id = ${ORG}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg.end();
});
beforeEach(async () => { if (pg) await pg`DELETE FROM sandboxes WHERE id LIKE ${PREFIX + '%'}`; });

dbTest('THE 39-RETRY CASE: a STOPPED neighbour holding the address counts as held', async () => {
  // Exactly prod: sbx_01KZPC7H4TCR3YE5AXNJXKS6YY was 'stopped' on .124 holding
  // 10.42.1.99 while another sandbox tried to resume onto it. The host reserves
  // stopped snapshots' addresses, so it refused — 39 times.
  const me = `${PREFIX}resumer`, neighbour = `${PREFIX}stopped`;
  await seed(me, 'stopped');
  await seed(neighbour, 'stopped');
  expect(await addressHeldOnHost(me)).toBe(true);
});

dbTest('a RUNNING neighbour still counts — the original behaviour is intact', async () => {
  const me = `${PREFIX}resumer2`, neighbour = `${PREFIX}running`;
  await seed(me, 'stopped');
  await seed(neighbour, 'running');
  expect(await addressHeldOnHost(me)).toBe(true);
});

dbTest('no neighbour at all means the source host is fine', async () => {
  // The exclusion must not fire when nothing holds the address, or every resume
  // gets needlessly migrated off a perfectly good host.
  const me = `${PREFIX}alone`;
  await seed(me, 'stopped');
  expect(await addressHeldOnHost(me)).toBe(false);
});

dbTest('the sandbox never counts as its own neighbour', async () => {
  // It holds its own address by definition; matching itself would exclude the
  // source host on EVERY resume and migrate the whole fleet.
  const me = `${PREFIX}self`;
  await seed(me, 'stopped');
  expect(await addressHeldOnHost(me)).toBe(false);
});

dbTest('an ARCHIVED neighbour does NOT count — its snapshot is off the host', async () => {
  // Archived means the disk was offloaded to S3, so the agent holds no
  // reservation. Counting it would strand resumes on a conflict that no longer
  // exists — prod has SIX archived rows sharing one address.
  const me = `${PREFIX}resumer3`, neighbour = `${PREFIX}archived`;
  await seed(me, 'stopped');
  await seed(neighbour, 'archived');
  expect(await addressHeldOnHost(me)).toBe(false);
});

dbTest('a neighbour on a DIFFERENT host does not block this host', async () => {
  const me = `${PREFIX}resumer4`, other = `${PREFIX}elsewhere`;
  await seed(me, 'stopped');
  await seed(other, 'stopped');
  await pg!`UPDATE sandboxes SET host_id = NULL WHERE id = ${other}`;
  expect(await addressHeldOnHost(me)).toBe(false);
});

// THE OTHER HALF: the handler that reacts to the refusal disarmed the predicate
// that recovers from it.
//
// /commands/complete converts an ip-conflict failed-start back to 'stopped' so
// the next start re-places the box. It also set internal_ip = NULL — and the
// re-placement decision reads `!!sbx.internalIp && ...` first. A nulled row
// therefore scores "no address held on that host", the CP re-picks the host that
// just refused, and it fails again. The handler erased the exact field the
// avoidance predicate needs.
//
// A stopped row is supposed to carry the address its stop-snap names: 520 of 520
// stopped rows on prod carried one on 2026-08-13.
dbTest('THE RECOVERY DEFECT: a nulled internal_ip makes the host look free', async () => {
  const me = `${PREFIX}nulled`, neighbour = `${PREFIX}holder`;
  await seed(me, 'stopped');
  await seed(neighbour, 'stopped');
  expect(await addressHeldOnHost(me)).toBe(true);

  // What the handler used to do on the ip-conflict completion.
  await pg!`UPDATE sandboxes SET internal_ip = NULL WHERE id = ${me}`;

  // Re-run the production predicate INCLUDING its !!sbx.internalIp gate.
  const [row] = await pg!`SELECT internal_ip FROM sandboxes WHERE id = ${me}`;
  const held = !!row.internal_ip && (await addressHeldOnHost(me));
  expect(held).toBe(false); // ...so the next resume re-picks the refusing host.
});

// A plain test, not a dbTest: this one reads source, so losing it whenever
// Postgres happens to be down would silently unguard the field.
test('SOURCE GUARD: the ip-conflict handler must not null internal_ip', async () => {
  // The DB test above is a property of SQL and would pass against a revert. The
  // bug was one field in one .set(), so assert that field.
  const src = (await Bun.file(`${import.meta.dir}/api/hosts.ts`).text())
    .split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  const i = src.indexOf('if (ipConflict && origCmd?.sandboxId) {');
  expect(i).toBeGreaterThan(-1);
  const block = src.slice(i, i + 400);
  expect(block).toContain("state: 'stopped'");
  expect(block).not.toContain('internalIp: null');
});

// THE TWIN THAT WAS NEVER FIXED.
//
// /resume and /start each carry their OWN copy of this decision, and both fixes
// above landed only on /resume's. /start kept a state list without 'stopped' and
// a schedule() call without excludeHostIds, so it did the two things /resume was
// taught not to do: miss a stopped holder entirely, and re-pick the host that
// just refused.
//
// Measured on prod 2026-08-13, during the node-2-replacement failover storm:
// sbx_01KZHT8VXEAPVQB22Y08C9SE1X refused on 10.42.1.149 with node-4 on BOTH
// sides of the "re-placement", and sbx_01KZRN1GBGA21MMBRQE30T9EE0 sat in
// failed-start from 2026-08-11 because every retry re-chose the same host.
//
// Source guards, not DB tests: the predicate is identical to /resume's, so the
// dbTests above already prove the SQL. What was wrong is which list and which
// arguments /start actually ships — assert those.
test('SOURCE GUARD: /start\'s ip-conflict predicate includes stopped', async () => {
  const src = await Bun.file(`${import.meta.dir}/api/sandboxes.ts`).text();
  const i = src.indexOf('const ipConflict');
  expect(i).toBeGreaterThan(-1);
  const block = src.slice(i, i + 600);
  expect(block).toContain("'stopped'");
  expect(block).toContain("'running'");
  // Same reasoning as /resume's guard: an archived neighbour's disk is off the
  // host, so the agent holds no reservation for it.
  expect(block).not.toContain("'archived'");
});

test('SOURCE GUARD: /start excludes the refusing host from re-placement', async () => {
  // Without this argument the scheduler returns the source host — it still has
  // the capacity and the template locality that make it the best score — and
  // the "re-placement" is a no-op that logs a move which never happened.
  const src = (await Bun.file(`${import.meta.dir}/api/sandboxes.ts`).text())
    .split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  const i = src.indexOf('if ((!origAlive || ipConflict) && refsFresh)');
  expect(i).toBeGreaterThan(-1);
  const block = src.slice(i, i + 900);
  expect(block).toContain('excludeHostIds');
  // Pinned to the conflict: a dead-host re-placement must NOT exclude, because
  // the scheduler already skips hosts that aren't ready and an unconditional
  // exclusion would burn the only viable target on a single-host region.
  expect(block).toContain('ipConflict ? [sbx.hostId!] : null');
});

dbTest('SOURCE GUARD: the real predicate includes stopped', async () => {
  // The tests above mirror the query, so they would all pass against a revert.
  // The bug WAS the state list — assert production's own list.
  const src = await Bun.file(`${import.meta.dir}/api/sandboxes.ts`).text();
  const i = src.indexOf('const ipHeldByLiveNeighbour');
  expect(i).toBeGreaterThan(-1);
  const block = src.slice(i, i + 600);
  expect(block).toContain("'stopped'");
  expect(block).toContain("'running'");
  // ...and NOT archived: an archived neighbour's disk is off the host, so the
  // agent holds no reservation and counting it would strand resumes.
  expect(block).not.toContain("'archived'");
});
