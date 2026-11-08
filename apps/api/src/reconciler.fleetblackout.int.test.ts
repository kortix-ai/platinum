// The blackout guard, exercised against real Postgres.
//
// The pure arithmetic is pinned in the .test sibling. What can only be checked
// here is the POPULATION: the guard and the demotion have to be counting the
// same hosts. If the survey's idea of "in service" ever drifts from the
// UPDATE's idea of "silent", the guard would be protecting a different set than
// the one being evacuated — which is precisely the failure it exists to
// prevent, and no unit test can see it.
//
// These tests take full control of the hosts table because the guard is
// deliberately fleet-wide: a stray row from another suite changes the answer.
// Safe because CI runs one test file per process, sequentially.

import { expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { demoteSilentHosts } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
const PREFIX = 'host_blackout_';

/** Seed a host whose last heartbeat is `ageMin` minutes in the past. */
async function seed(id: string, state: string, ageMin: number) {
  await pg!`DELETE FROM hosts WHERE id = ${id}`;
  await pg!`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb,
                               disk_total_gb, last_heartbeat, created_at, metadata)
            VALUES (${id}, 'test-dc', 'tz', '203.0.113.72', ${state}, 8, 16384, 500,
                    NOW() - (${ageMin} * INTERVAL '1 minute'),
                    NOW() - (${ageMin} * INTERVAL '1 minute'), '{"volChunkV":3}'::jsonb)`;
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
  // Park anything this suite did not create outside both counts. 'lost' hosts
  // are excluded from `expected` and from the demotion, so pre-existing rows
  // cannot tilt a fleet-wide ratio.
  await pg`UPDATE hosts SET state = 'lost' WHERE id NOT LIKE ${PREFIX + '%'} AND state != 'lost'`;
});

dbTest('THE INCIDENT: three ready hosts silent at once are all left alone', async () => {
  // 2026-08-08 exactly. Before the guard, this marked all three 'lost' and
  // started restoring every sandbox on them from backup.
  const ids = [`${PREFIX}a`, `${PREFIX}b`, `${PREFIX}c`];
  for (const id of ids) await seed(id, 'ready', 10);

  const demoted = await demoteSilentHosts();

  expect(demoted).toEqual([]);
  for (const id of ids) expect(await stateOf(id)).toBe('ready');
});

dbTest('one silent host among three healthy ones IS demoted', async () => {
  // The guard must not have disabled ordinary failover.
  const dead = `${PREFIX}dead`;
  await seed(dead, 'ready', 10);
  await seed(`${PREFIX}ok1`, 'ready', 1);
  await seed(`${PREFIX}ok2`, 'ready', 1);

  const demoted = await demoteSilentHosts();

  expect(demoted.map((r: any) => r.id)).toEqual([dead]);
  expect(await stateOf(dead)).toBe('lost');
  expect(await stateOf(`${PREFIX}ok1`)).toBe('ready');
});

dbTest('two of three silent still fails over — one live host validates the view', async () => {
  await seed(`${PREFIX}d1`, 'ready', 10);
  await seed(`${PREFIX}d2`, 'ready', 10);
  await seed(`${PREFIX}alive`, 'ready', 1);

  const demoted = await demoteSilentHosts();

  expect(demoted.map((r: any) => r.id).sort()).toEqual([`${PREFIX}d1`, `${PREFIX}d2`]);
  expect(await stateOf(`${PREFIX}alive`)).toBe('ready');
});

dbTest('a lone silent host is still demoted', async () => {
  // Single-host fleets must keep working; refusing here would disable failover
  // for the topology with no redundancy to fall back on.
  const id = `${PREFIX}solo`;
  await seed(id, 'ready', 10);

  await demoteSilentHosts();

  expect(await stateOf(id)).toBe('lost');
});

dbTest('draining and quarantined hosts count as in-service for the guard', async () => {
  // They still heartbeat and still hold running sandboxes, so their silence is
  // evidence about the fleet. Excluding them would let a fleet of one ready +
  // two draining hosts read as "1 of 1 silent" and evacuate during a DB blip.
  await seed(`${PREFIX}ready`, 'ready', 10);
  await seed(`${PREFIX}draining`, 'draining', 10);
  await seed(`${PREFIX}quarantined`, 'quarantined', 10);

  const demoted = await demoteSilentHosts();

  expect(demoted).toEqual([]);
  expect(await stateOf(`${PREFIX}draining`)).toBe('draining');
});

dbTest('an abandoned install is NOT what the guard counts, and is still reaped', async () => {
  // Installing hosts are excluded from `expected` (they owe no heartbeat yet),
  // so a fleet of one ready + one abandoned install is a fleet of ONE for the
  // ratio. The ready host is silent, expected = 1, so no blackout, and the
  // abandoned install is reaped on the same pass as before.
  await seed(`${PREFIX}live`, 'ready', 10);
  await seed(`${PREFIX}abandoned`, 'installing', 180);

  const demoted = await demoteSilentHosts();

  expect(demoted.map((r: any) => r.id).sort())
    .toEqual([`${PREFIX}abandoned`, `${PREFIX}live`]);
});

dbTest('an abandoned install cannot mask a real single-host failure', async () => {
  // The two counts must be drawn from the SAME population. An abandoned install
  // is silent but owes no heartbeat, so it belongs in neither. Counting it as
  // silent while excluding it from expected makes 1-of-2 read as 2-of-2: a
  // genuine host failure would be dismissed as a blackout and its sandboxes
  // would sit on a dead machine indefinitely, waiting for a recovery that the
  // guard keeps refusing to start.
  await seed(`${PREFIX}dead`, 'ready', 10);
  await seed(`${PREFIX}healthy`, 'ready', 1);
  await seed(`${PREFIX}abandoned`, 'installing', 180);

  const demoted = await demoteSilentHosts();

  expect(demoted.map((r: any) => r.id).sort())
    .toEqual([`${PREFIX}abandoned`, `${PREFIX}dead`]);
  expect(await stateOf(`${PREFIX}healthy`)).toBe('ready');
});

dbTest('a mid-install host does not make a one-host blackout look like two', async () => {
  // The carve-out from reconciler.installstate.int.test.ts still holds, and the
  // installing host must not inflate `expected` into letting the ready host be
  // demoted during what is really a total blackout.
  await seed(`${PREFIX}installing`, 'installing', 30);
  await seed(`${PREFIX}r1`, 'ready', 10);
  await seed(`${PREFIX}r2`, 'ready', 10);

  const demoted = await demoteSilentHosts();

  expect(demoted).toEqual([]);
  expect(await stateOf(`${PREFIX}installing`)).toBe('installing');
  expect(await stateOf(`${PREFIX}r1`)).toBe('ready');
});

dbTest('already-lost hosts do not dilute the ratio', async () => {
  // A fleet that has been sitting with two dead hosts for a week is a fleet of
  // one. Counting the corpses in `expected` would make a genuine blackout of
  // the surviving host read as 1-of-3 and evacuate it.
  await seed(`${PREFIX}corpse1`, 'lost', 6000);
  await seed(`${PREFIX}corpse2`, 'lost', 6000);
  await seed(`${PREFIX}last`, 'ready', 10);

  await demoteSilentHosts();

  expect(await stateOf(`${PREFIX}last`)).toBe('lost');
});

dbTest('the guard reports the refusal rather than failing silently', async () => {
  // A control plane that cannot see its fleet is an incident even when it
  // correctly does nothing about it. Without this the blackout is invisible:
  // no host_lost events, no failover, no page — just a quiet fleet.
  const errs: string[] = [];
  const orig = console.error;
  console.error = (...a: any[]) => { errs.push(a.join(' ')); };
  try {
    await seed(`${PREFIX}x`, 'ready', 10);
    await seed(`${PREFIX}y`, 'ready', 10);
    await demoteSilentHosts();
  } finally {
    console.error = orig;
  }
  expect(errs.join('\n')).toContain('reconciler.fleet.blackout');
});
