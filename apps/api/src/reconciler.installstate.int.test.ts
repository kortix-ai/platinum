// A host that is mid-install must not be reaped as 'lost'.
//
// install.sh announces phase='installing' BEFORE apt, the cloud-hypervisor
// build, GRUB and a reboot — five to eight minutes of work on bare metal, then
// a POST that takes a while longer. The silence reaper demoted any non-'lost'
// host after five minutes, so the row was 'lost' long before the agent ever
// came up. /internal/hosts/register only accepts a retry for a host sitting at
// 'installing' or 'verifying', so the agent's first call got a 409 telling the
// operator to delete the host by hand, and the box could never join. Measured
// on a real Scaleway box: 179 restarts, no registration.
//
// The carve-out has to be a longer deadline rather than a blanket exemption, or
// an abandoned install becomes a row nothing ever cleans up. Both halves are
// asserted below, along with the boundaries either side of each window — a
// predicate like this is exactly the kind that reads correct and is not.
//
// Runs the real exported demoteSilentHosts() against real Postgres, so the
// actual UPDATE (including its regionScope join) is what gets exercised.

import { expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { demoteSilentHosts } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
const PREFIX = 'host_installstate_';

/** Seed a host whose last heartbeat is `ageMin` minutes in the past. */
async function seed(id: string, state: string, ageMin: number, createdAgoMin = ageMin) {
  await pg!`DELETE FROM hosts WHERE id = ${id}`;
  await pg!`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb,
                               disk_total_gb, last_heartbeat, created_at, metadata)
            VALUES (${id}, 'test-dc', 'tz', '203.0.113.71', ${state}, 8, 16384, 500,
                    NOW() - (${ageMin} * INTERVAL '1 minute'),
                    NOW() - (${createdAgoMin} * INTERVAL '1 minute'), '{"volChunkV":3}'::jsonb)`;
}
const stateOf = async (id: string): Promise<string> => {
  const [r] = await pg!`SELECT state FROM hosts WHERE id = ${id}`;
  return r?.state as string;
};

// Every demotion writes a severity='error' host_lost event, and those are what
// the alert suite counts (host_error_spike = 8 errors from one host in 5 min).
// Leaving them behind fails alert-cron-queries.int in whichever process runs
// after this one — a cross-suite break that looks nothing like its cause.
const clean = async () => {
  await pg!`DELETE FROM host_events WHERE host_id LIKE ${PREFIX + '%'}`;
  await pg!`DELETE FROM hosts WHERE id LIKE ${PREFIX + '%'}`;
};

beforeAll(async () => { if (DB_READY) pg = intPg(); });
afterAll(async () => {
  if (pg) { await clean(); await pg.end(); }
});
beforeEach(async () => {
  if (!pg) return;
  await clean();
  // demoteSilentHosts() is now fleet-wide aware: it refuses to demote when
  // EVERY in-service host is silent at once (reconciler.fleetblackout.*). That
  // makes these per-host assertions sensitive to rows this suite did not
  // create, so park them outside the ratio — 'lost' counts for neither side.
  await pg`UPDATE hosts SET state = 'lost' WHERE id NOT LIKE ${PREFIX + '%'} AND state != 'lost'`;
});

dbTest('a host installing for 30 minutes is left alone', async () => {
  const id = `${PREFIX}slow`;
  await seed(id, 'installing', 30);
  await demoteSilentHosts();
  expect(await stateOf(id)).toBe('installing');
});

dbTest('a host verifying for 30 minutes is left alone', async () => {
  // The agent registered but its self-test has not passed yet; same window.
  const id = `${PREFIX}verifying`;
  await seed(id, 'verifying', 30);
  await demoteSilentHosts();
  expect(await stateOf(id)).toBe('verifying');
});

dbTest('an install abandoned for three hours IS reaped', async () => {
  // The carve-out must not become a permanent exemption.
  const id = `${PREFIX}abandoned`;
  await seed(id, 'installing', 180);
  await demoteSilentHosts();
  expect(await stateOf(id)).toBe('lost');
});

dbTest('the install deadline boundary holds on both sides', async () => {
  const under = `${PREFIX}under`;
  const over = `${PREFIX}over`;
  await seed(under, 'installing', 119); // just inside 2h
  await seed(over, 'installing', 121);  // just outside
  await demoteSilentHosts();
  expect(await stateOf(under)).toBe('installing');
  expect(await stateOf(over)).toBe('lost');
});

dbTest('an ordinary host is still reaped at five minutes', async () => {
  // The carve-out must not have widened the window for everything else.
  const id = `${PREFIX}ready`;
  await seed(id, 'ready', 6);
  await demoteSilentHosts();
  expect(await stateOf(id)).toBe('lost');
});

dbTest('a healthy host inside the five-minute window is untouched', async () => {
  const id = `${PREFIX}fresh`;
  await seed(id, 'ready', 1);
  await demoteSilentHosts();
  expect(await stateOf(id)).toBe('ready');
});

dbTest('a draining host still goes lost when it goes silent', async () => {
  // Only the two install states get the longer deadline.
  const id = `${PREFIX}draining`;
  await seed(id, 'draining', 10);
  await demoteSilentHosts();
  expect(await stateOf(id)).toBe('lost');
});

dbTest('an already-lost host is not re-demoted', async () => {
  // It must not re-emit a host_lost event on every cycle.
  const id = `${PREFIX}alreadylost`;
  await seed(id, 'lost', 600);
  const rows = await demoteSilentHosts();
  expect(rows.some((r: any) => r.id === id)).toBe(false);
});

dbTest('last_heartbeat is NOT NULL, so the COALESCE is belt-and-braces only', async () => {
  // The carve-out reads COALESCE(last_heartbeat, created_at). That fallback can
  // never fire today because the column rejects NULL — asserted here so the
  // COALESCE is understood as defensive rather than load-bearing, and so this
  // test starts failing if the column is ever relaxed and the fallback becomes
  // reachable (at which point the created_at path needs its own coverage).
  const [col] = await pg!`
    SELECT is_nullable FROM information_schema.columns
     WHERE table_name = 'hosts' AND column_name = 'last_heartbeat'`;
  expect(col?.is_nullable).toBe('NO');
});
