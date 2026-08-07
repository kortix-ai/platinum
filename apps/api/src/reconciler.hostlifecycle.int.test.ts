// Two host-lifecycle sweeps whose bugs were invisible to a unit test, because in
// both cases the wrong behaviour is a WHERE clause / a sort order, not a branch.
//
//   DRAIN TARGETING. reconcileDrainingHosts() evacuates a condemned host onto
//   the lowest-CPU ready host. It filtered on state + heartbeat + region but not
//   on the reversible metadata.cordoned flag — and a cordoned host is given no
//   work, so it idles down to the LOWEST cpu_used_pct in the fleet and sorts
//   FIRST. The one host the fleet has declared must receive nothing was the
//   drain's preferred destination.
//
//   IDLE SWEEPS. enforceIdleStop() scopes rows with `region = ANY(...)`.
//   sandboxes.region is denormalized at placement time, and /clone and /fork
//   never place — they insert onto the parent's host directly, with region NULL.
//   `NULL = ANY(...)` is NULL, not false, so every cloned or forked sandbox fell
//   out of both the auto-stop sweep and the 7-day hard cap and ran, and billed,
//   forever.
//
// Both need a real database: one is a sort over real rows, the other is
// three-valued SQL logic that no JS-level assertion can reproduce. And the idle
// half only means anything with PT_REGION SET — with it unset regionScope()
// renders `true` and every case below passes vacuously, so the first test pins
// that the scope is genuinely armed.
//
// Fixtures are region-tagged 'fr-par' (a member DC of eu-west) so this suite's
// candidate set is exactly its own hosts: every ambient row in a dev database
// sits in some other DC and is filtered out by the same region scope under test.

import { expect, beforeAll, afterAll, describe, mock } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';

// PT_REGION must be set before anything pulls in cpRegion.ts, which snapshots it
// at module-eval time. The static imports above deliberately reach neither
// regions.ts nor reconciler.ts; both arrive through the dynamic imports below.
process.env.PT_REGION = 'eu-west';

const { myDatacenters } = await import('./regions');
const { migrationCompatReason } = await import('./migration');

// The drain's choice of target is only observable at the moment it calls
// migrateSandbox, so that one function is replaced by a recorder. The real one
// claims the row into 'migrating' and starts moving bytes to a host that does
// not exist; the compat gate it is judged by (migrationCompatReason) stays real.
type MigrateCall = { sandboxId: string; targetHostId: string };
const migrateCalls: MigrateCall[] = [];
mock.module('./migration', () => ({
  migrationCompatReason,
  migrateSandbox: async (sandboxId: string, opts: { targetHostId: string }) => {
    migrateCalls.push({ sandboxId, targetHostId: opts.targetHostId });
    return { ok: true as const, targetHostId: opts.targetHostId, finalState: 'stopped' };
  },
}));

const { enforceIdleStop, reconcileDrainingHosts, IDLE_HARD_CAP_DAYS } = await import('./reconciler');

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
const sbxIds: string[] = [];

const SRC       = 'host_hl_drain_src_test';    // the condemned host
const CORDONED  = 'host_hl_cordoned_test';     // ready, emptiest, must NOT receive
const UNCORD    = 'host_hl_uncordoned_test';   // ready, cordoned:'false', the right answer
const BUSY      = 'host_hl_busy_test';         // ready, loaded, the fallback answer
// Carries the idle-sweep sandboxes. Tagged with a DC OUTSIDE eu-west so it can
// never join the drain candidate set and perturb the target-selection tests —
// the idle sweeps key off the SANDBOX's region, never the host's.
const IDLE_HOST = 'host_hl_idle_test';
const hostIds = [SRC, CORDONED, UNCORD, BUSY, IDLE_HOST];

/** A host row shaped the way a real heartbeat writes one. */
async function seedHost(
  id: string,
  o: { state?: string; cpuPct?: number; cordoned?: string; region?: string } = {},
) {
  const region = o.region ?? 'fr-par';
  // family matters: migrationCompatReason REFUSES an unclassified host outright
  // (an empty family is "not yet classified", not "compatible with everything"),
  // so a fixture without one would make every drain target incompatible and every
  // assertion below pass for the wrong reason. `<microarch>-<dc>` is the shape the
  // host-agent computes, and it strips back to one shared microarch.
  await pg!`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb,
                               disk_total_gb, family, last_heartbeat, created_at, metadata)
            VALUES (${id}, ${region}, 'tz', '203.0.113.90', ${o.state ?? 'ready'},
                    8, 16384, 1000, ${`hltest-${region}`}, now(), now(),
                    jsonb_build_object('cpu_used_pct', ${o.cpuPct ?? 0}::int))
            ON CONFLICT (id) DO UPDATE
              SET state = EXCLUDED.state, region = EXCLUDED.region, family = EXCLUDED.family,
                  last_heartbeat = now(), metadata = EXCLUDED.metadata`;
  // jsonb_build_object, not a stringified parameter: the latter lands as a jsonb
  // STRING and every ->> then yields NULL, which would make a "cordoned" fixture
  // silently uncordoned and the test green for the wrong reason.
  if (o.cordoned !== undefined) {
    await pg!`UPDATE hosts SET metadata = metadata || jsonb_build_object('cordoned', ${o.cordoned}::text)
               WHERE id = ${id}`;
  }
}

const setHostState = (id: string, state: string) =>
  pg!`UPDATE hosts SET state = ${state}, last_heartbeat = now() WHERE id = ${id}`;

/**
 * Retire everything still parked on the draining host.
 *
 * The migrate recorder does not actually move a row, so each test's fixtures
 * would otherwise pile up on SRC — and the evacuation queue is LIMIT-bounded
 * (DRAIN_MIGRATIONS_PER_CYCLE) with no ORDER BY, so the next test would get an
 * arbitrary earlier row back instead of the one it is asserting on.
 */
const clearDrainQueue = () => pg!`UPDATE sandboxes SET state = 'archived' WHERE host_id = ${SRC}`;

/** A stopped sandbox with both S3 refs — the only class the drain cold-migrates. */
async function movable(hostId: string): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'stopped' });
  sbxIds.push(id);
  await pg!`UPDATE sandboxes
               SET snap_refs_rootfs_key = 'vms/x/rootfs.manifest',
                   snap_refs_mem_key    = 'vms/x/memory.manifest',
                   region = 'fr-par'
             WHERE id = ${id}`;
  return id;
}

/** A stopped sandbox with NO cross-host snapshot — the drain archives it instead. */
async function unmovable(hostId: string): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'stopped' });
  sbxIds.push(id);
  await pg!`UPDATE sandboxes SET region = 'fr-par' WHERE id = ${id}`;
  return id;
}

/** A running sandbox whose whole idle clock (activity, start, creation) is `idle` old. */
async function idleRunning(o: {
  region: string | null;
  autoStopMinutes: number;
  idle: string;
  metadata?: Record<string, string>;
}): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: IDLE_HOST }, { state: 'running' });
  sbxIds.push(id);
  await pg!`UPDATE sandboxes
               SET region            = ${o.region},
                   auto_stop_minutes = ${o.autoStopMinutes},
                   last_activity_at  = now() - ${o.idle}::interval,
                   started_at        = now() - ${o.idle}::interval,
                   created_at        = now() - ${o.idle}::interval
             WHERE id = ${id}`;
  if (o.metadata) {
    await pg!`UPDATE sandboxes SET metadata = ${pg!.json(o.metadata)}::jsonb WHERE id = ${id}`;
  }
  return id;
}

const stateOf = async (id: string) =>
  (await pg!`SELECT state FROM sandboxes WHERE id = ${id}`)[0]!.state as string;

const stopCommandsFor = async (id: string) =>
  Number((await pg!`SELECT count(*)::int n FROM host_commands
                     WHERE sandbox_id = ${id} AND op = 'sandbox.stop'`)[0]!.n);

/** recordHostEvent is deliberately fire-and-forget, so poll rather than race it. */
async function eventually<T>(probe: () => Promise<T>, ok: (v: T) => boolean, tries = 40): Promise<T> {
  let last = await probe();
  for (let i = 0; i < tries && !ok(last); i++) {
    await new Promise((r) => setTimeout(r, 25));
    last = await probe();
  }
  return last;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  await seedHost(IDLE_HOST, { state: 'ready', region: 'test-dc' });
});

afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM host_events WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const h of hostIds) {
    await pg`DELETE FROM host_commands WHERE host_id = ${h}`;
    await pg`DELETE FROM host_events WHERE host_id = ${h}`;
    await pg`DELETE FROM sandboxes WHERE host_id = ${h}`;
    await pg`DELETE FROM hosts WHERE id = ${h}`;
  }
  if (TPL) await pg`DELETE FROM templates WHERE id = ${TPL}`;
  if (ORG) await cleanupOrg(pg, ORG);
  await pg.end();
});

describe('preconditions', () => {
  dbTest('the region scope is ARMED — without this every idle case below is vacuous', () => {
    const dcs = myDatacenters();
    // Not null (that is the single-region no-op that renders `true`), contains
    // the DC this suite tags its rows with, and excludes the foreign DC used as
    // the negative control.
    expect(dcs).not.toBeNull();
    expect(dcs).toContain('fr-par');
    expect(dcs).not.toContain('us-east');
  });
});

describe('drain evacuation target: a cordoned host must receive nothing', () => {
  dbTest('the emptiest host is skipped when it is cordoned, and the next-emptiest wins', async () => {
    // cpu_used_pct ordering is the trap: the cordoned host is empty PRECISELY
    // because it is cordoned, so it sorts first on the lowest-CPU rule. Before
    // the cordon filter this migrated onto CORDONED every time.
    await clearDrainQueue();
    await seedHost(SRC,      { state: 'draining', cpuPct: 50 });
    await seedHost(CORDONED, { state: 'ready', cpuPct: 0,  cordoned: 'true' });
    await seedHost(UNCORD,   { state: 'ready', cpuPct: 10, cordoned: 'false' });
    await seedHost(BUSY,     { state: 'ready', cpuPct: 95 });
    const sbx = await movable(SRC);

    migrateCalls.length = 0;
    await reconcileDrainingHosts();

    expect(migrateCalls.map((c) => c.sandboxId)).toContain(sbx);
    const call = migrateCalls.find((c) => c.sandboxId === sbx)!;
    // UNCORD, not BUSY: the filter must drop the cordoned host without
    // disturbing the lowest-CPU preference among the hosts that remain.
    expect(call.targetHostId).toBe(UNCORD);
  });

  dbTest("cordoned:'false' is a live candidate — the filter matches the flag, not its presence", async () => {
    // The exclusion is `metadata->>'cordoned' = 'true'` everywhere else in the
    // fleet (cluster.ts, rebalance). An uncordon writes 'false' rather than
    // dropping the key, so a presence test here would strand a recovered host
    // out of the candidate set forever.
    await clearDrainQueue();
    await seedHost(SRC,      { state: 'draining', cpuPct: 50 });
    await seedHost(CORDONED, { state: 'lost' });
    await seedHost(UNCORD,   { state: 'ready', cpuPct: 10, cordoned: 'false' });
    await seedHost(BUSY,     { state: 'lost' });
    const sbx = await movable(SRC);

    migrateCalls.length = 0;
    await reconcileDrainingHosts();

    expect(migrateCalls.find((c) => c.sandboxId === sbx)?.targetHostId).toBe(UNCORD);
  });

  dbTest('when the ONLY ready host is cordoned, the drain reports no target and moves nothing', async () => {
    // The no-compatible-target gate (FMEA G7b) fronts the WHOLE host: with
    // nowhere to evacuate to, nothing may be migrated, deadline-stopped or
    // archived, because that disrupts without evacuating. Picking the cordoned
    // host would have satisfied the gate and quietly loaded a host the fleet had
    // taken out of service.
    await clearDrainQueue();
    await seedHost(SRC,      { state: 'draining', cpuPct: 50 });
    await seedHost(CORDONED, { state: 'ready', cpuPct: 0, cordoned: 'true' });
    await seedHost(UNCORD,   { state: 'lost' });
    await seedHost(BUSY,     { state: 'lost' });
    const sbx  = await movable(SRC);
    const arch = await unmovable(SRC);

    migrateCalls.length = 0;
    await reconcileDrainingHosts();

    expect(migrateCalls.find((c) => c.sandboxId === sbx)).toBeUndefined();
    // Second, mock-independent signal that the gate held: the archive-to-
    // evacuate step lives behind the same `targets.length` check.
    expect(await stateOf(arch)).toBe('stopped');
    expect(await stateOf(sbx)).toBe('stopped');
  });

  dbTest('a host cordoned BETWEEN cycles stops receiving the next evacuation', async () => {
    // Cordons are raised mid-drain by the disk-pressure, slow-boot and
    // boot-health steps of the very same reconciler cycle, so the candidate set
    // has to be re-read each pass rather than fixed when the drain started.
    await clearDrainQueue();
    await seedHost(SRC,      { state: 'draining', cpuPct: 50 });
    await seedHost(CORDONED, { state: 'lost' });
    await seedHost(UNCORD,   { state: 'ready', cpuPct: 10, cordoned: 'false' });
    await seedHost(BUSY,     { state: 'ready', cpuPct: 95 });

    const first = await movable(SRC);
    migrateCalls.length = 0;
    await reconcileDrainingHosts();
    expect(migrateCalls.find((c) => c.sandboxId === first)?.targetHostId).toBe(UNCORD);

    // UNCORD crosses the disk hard floor and gets cordoned.
    await pg!`UPDATE hosts SET metadata = metadata || jsonb_build_object('cordoned', 'true')
               WHERE id = ${UNCORD}`;
    await pg!`UPDATE sandboxes SET state = 'archived' WHERE id = ${first}`;   // retire it from the queue

    const second = await movable(SRC);
    migrateCalls.length = 0;
    await reconcileDrainingHosts();
    expect(migrateCalls.find((c) => c.sandboxId === second)?.targetHostId).toBe(BUSY);
  });

  dbTest('a draining host is never its own evacuation target', async () => {
    // state='draining' is excluded from `ready`, so a single-host fleet in drain
    // has no target at all rather than shuffling sandboxes onto itself.
    await clearDrainQueue();
    await seedHost(SRC,      { state: 'draining', cpuPct: 0 });
    await seedHost(CORDONED, { state: 'lost' });
    await seedHost(UNCORD,   { state: 'lost' });
    await seedHost(BUSY,     { state: 'lost' });
    const sbx = await movable(SRC);

    migrateCalls.length = 0;
    await reconcileDrainingHosts();

    expect(migrateCalls.find((c) => c.sandboxId === sbx)).toBeUndefined();
  });
});

describe('auto-stop: an unregioned sandbox belongs to this control plane', () => {
  // Park the drain fixtures so the idle sweeps below cannot trip a migration.
  const quiesceDrain = async () => { for (const h of [SRC, CORDONED, UNCORD, BUSY]) await setHostState(h, 'lost'); };

  dbTest('a NULL-region sandbox (a clone / a fork) DOES auto-stop', async () => {
    await quiesceDrain();
    // The exact shape POST /:id/clone inserts: parent's host, no region.
    const sbx = await idleRunning({ region: null, autoStopMinutes: 5, idle: '1 day' });
    await enforceIdleStop();
    expect(await stateOf(sbx)).toBe('stopping');
    // And the stop actually reaches the host — the sweep is not just a state flip.
    expect(await stopCommandsFor(sbx)).toBe(1);
  });

  dbTest("an empty-string region auto-stops too", async () => {
    // '' is the other unregioned shape carried by real rows (casGC cites a live
    // archived sandbox with region ''), and `'' = ANY(ARRAY[...])` is plain
    // FALSE rather than NULL — a different SQL failure with the same outcome.
    const sbx = await idleRunning({ region: '', autoStopMinutes: 5, idle: '1 day' });
    await enforceIdleStop();
    expect(await stateOf(sbx)).toBe('stopping');
  });

  dbTest('a sandbox in one of THIS CP\'s datacenters still auto-stops', async () => {
    const sbx = await idleRunning({ region: 'fr-par', autoStopMinutes: 5, idle: '1 day' });
    await enforceIdleStop();
    expect(await stateOf(sbx)).toBe('stopping');
  });

  dbTest('a genuinely FOREIGN-region sandbox is still left to its own control plane', async () => {
    // The fail-open is for rows with no region at all. A row that names another
    // region must stay out: two CPs racing the same stop is the thing the region
    // split exists to prevent.
    const sbx = await idleRunning({ region: 'us-east', autoStopMinutes: 5, idle: '1 day' });
    await enforceIdleStop();
    expect(await stateOf(sbx)).toBe('running');
    expect(await stopCommandsFor(sbx)).toBe(0);
  });

  dbTest('a NULL-region sandbox INSIDE its idle window is left running', async () => {
    // The boundary: being in scope must not mean being stopped. 5 minutes idle
    // against a 60-minute window is still active.
    const sbx = await idleRunning({ region: null, autoStopMinutes: 60, idle: '5 minutes' });
    await enforceIdleStop();
    expect(await stateOf(sbx)).toBe('running');
  });
});

describe('7-day hard cap: the same hole, the same fix', () => {
  dbTest('a NULL-region box with auto-stop DISABLED is force-stopped past the cap', async () => {
    // auto_stop_minutes = 0 means the first sweep never looks at it, so the cap
    // is the only thing standing between a forked sandbox and running forever.
    const sbx = await idleRunning({ region: null, autoStopMinutes: 0, idle: `${IDLE_HARD_CAP_DAYS + 3} days` });
    await enforceIdleStop();
    expect(await stateOf(sbx)).toBe('stopping');
    const evs = await eventually(
      () => pg!`SELECT kind FROM host_events WHERE sandbox_id = ${sbx} AND kind = 'idle_hard_cap_stop'`,
      (rows) => rows.length > 0,
    );
    expect(evs.length).toBe(1);
  });

  dbTest('an empty-string region is force-stopped past the cap', async () => {
    const sbx = await idleRunning({ region: '', autoStopMinutes: 0, idle: `${IDLE_HARD_CAP_DAYS + 3} days` });
    await enforceIdleStop();
    expect(await stateOf(sbx)).toBe('stopping');
  });

  dbTest('a foreign-region box past the cap is still not this CP\'s to stop', async () => {
    const sbx = await idleRunning({ region: 'us-east', autoStopMinutes: 0, idle: `${IDLE_HARD_CAP_DAYS + 3} days` });
    await enforceIdleStop();
    expect(await stateOf(sbx)).toBe('running');
  });

  dbTest('a NULL-region box one day SHORT of the cap keeps running', async () => {
    const sbx = await idleRunning({ region: null, autoStopMinutes: 0, idle: `${IDLE_HARD_CAP_DAYS - 1} days` });
    await enforceIdleStop();
    expect(await stateOf(sbx)).toBe('running');
  });

  dbTest('metadata.persistent still exempts a NULL-region box now that the sweep can see it', async () => {
    // This is the exclusion that used to be enforced by accident: an unregioned
    // box was unreachable, so nothing ever tested whether the opt-out held for
    // it. Bringing those rows into scope makes the flag load-bearing.
    const sbx = await idleRunning({
      region: null, autoStopMinutes: 0, idle: `${IDLE_HARD_CAP_DAYS + 30} days`,
      metadata: { persistent: 'true' },
    });
    await enforceIdleStop();
    expect(await stateOf(sbx)).toBe('running');
  });

  dbTest('a NULL-region warm-pool seed is still exempt from both sweeps', async () => {
    const sbx = await idleRunning({
      region: null, autoStopMinutes: 5, idle: `${IDLE_HARD_CAP_DAYS + 30} days`,
      metadata: { pool: 'true' },
    });
    await enforceIdleStop();
    expect(await stateOf(sbx)).toBe('running');
  });
});
