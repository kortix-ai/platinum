// THE HOURLY FIRING AGAINST A REAL DATABASE, AND A BUCKET THAT COUNTS ITS READS.
//
// Knob off: a firing outside the daily hour starts nothing, takes no lease, writes
// no row and never touches the bucket. Knob on: it follows the cursor, and backs
// off a run that failed or was killed. The last section runs the real cas-sweep.ts
// the way `systemctl start` does, because that path must stay a sweep at any hour.
import { afterAll, beforeAll, beforeEach, describe, expect } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../src/test/integration';
import { url } from '../src/db/client';
import { SWEEP_CATCHUP_KNOB, SWEEP_REPORT_KEY } from '../src/casSweepAutopilot';
import { SWEEP_LEASE_SCOPE, readSweepReport } from '../src/casGC';
import { START_SWEEP, tickBox } from './cas-sweep-tick.fixture';

let pg: ReturnType<typeof postgres> | null = null;
const box = tickBox();

// Answers only for the cursor object, and counts every request it sees.
let cursor: string | null = null;
let s3Requests = 0;
// While set, every request hangs: a sweep stuck in a bucket read, waiting to be killed.
let s3Hang: Promise<void> | null = null;
let s3Release = () => {};
const s3 = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, async fetch(req) {
  s3Requests++;
  if (s3Hang) await s3Hang;
  if (cursor !== null && new URL(req.url).pathname.endsWith('/gc-state/cas-sweep-cursor.json')) return new Response(cursor);
  return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404, headers: { 'content-type': 'application/xml' } });
} });
const ENV = {
  DATABASE_URL: url, PT_S3_BUCKET: 'bucket', PT_S3_ENDPOINT: `http://127.0.0.1:${s3.port}`,
  PT_S3_ACCESS_KEY: 'a', PT_S3_SECRET_KEY: 's', PT_S3_PREFIX: 'prod', PT_S3_REGION: 'us-east-1',
};
const NOON = '2026-11-05T12:07:00Z';
const PART_WAY = JSON.stringify({ startAfter: 'prod/chunks/b7', v: 2, shards: { '00': true }, at: '2026-11-05T11:00:00Z' });
const CLEARED = JSON.stringify({ startAfter: null, at: '2026-11-05T11:00:00Z' });

const setKnob = async (value: boolean | null) => {
  await pg!`DELETE FROM app_config WHERE key = ${SWEEP_CATCHUP_KNOB}`;
  if (value !== null) await pg!`INSERT INTO app_config (key, value) VALUES (${SWEEP_CATCHUP_KNOB}, ${pg!.json(value)})`;
};
const leaseRows = async () => (await pg!`SELECT 1 FROM leader_lease WHERE scope = ${SWEEP_LEASE_SCOPE}`).length;
const reportRow = async () => {
  const [r] = await pg!`SELECT value FROM region_state WHERE key = ${SWEEP_REPORT_KEY}` as any[];
  return r?.value ?? null;
};
const clear = async () => {
  await pg!`DELETE FROM leader_lease WHERE scope = ${SWEEP_LEASE_SCOPE}`;
  await pg!`DELETE FROM region_state WHERE key = ${SWEEP_REPORT_KEY}`;
  await setKnob(null);
};

beforeAll(async () => { if (DB_READY) pg = intPg(); });
beforeEach(async () => {
  cursor = null; s3Requests = 0; s3Hang = null;
  box.writeState({});
  if (pg) await clear();
});
afterAll(async () => {
  s3.stop(true); box.remove();
  if (pg) { await clear(); await pg.end(); }
});

describe('storage.cas_sweep_catchup off', () => {
  for (const [name, knob] of [['absent, the shipped default', null], ['set false', false]] as const) {
    dbTest(`${name}: starts nothing, with a pass part way, and touches nothing`, async () => {
      await setKnob(knob);
      cursor = PART_WAY;
      const r = await box.fire({ at: NOON, env: ENV });
      expect(r.exitCode).toBe(0);
      expect(r.out).toContain('outside the daily hour');
      expect(r.systemctl).not.toContain(START_SWEEP);
      expect(s3Requests).toBe(0);
      expect(await leaseRows()).toBe(0);
      expect(await reportRow()).toBeNull();
    });
  }
});

describe('storage.cas_sweep_catchup on', () => {
  // connect_timeout stops at connecting. A statement held behind a lock would run
  // into the unit's TimeoutStartSec, and OnFailure would page for a bonus firing.
  dbTest('a read that stalls past its budget is treated as off, and the tick exits 0', async () => {
    await setKnob(true);
    cursor = PART_WAY;
    await pg!.begin(async (tx) => {
      await tx`LOCK TABLE app_config IN ACCESS EXCLUSIVE MODE`;
      const r = await box.fire({ at: NOON, env: ENV });
      expect(r.exitCode).toBe(0);
      expect(r.out).toContain('no answer in 15 s');
      expect(r.systemctl).not.toContain(START_SWEEP);
    });
  }, 40_000);

  dbTest('a pass part way: starts the sweep, for the price of one GET', async () => {
    await setKnob(true);
    cursor = PART_WAY;
    const r = await box.fire({ at: NOON, env: ENV });
    expect(r.exitCode).toBe(0);
    expect(r.systemctl).toContain(START_SWEEP);
    expect(s3Requests).toBe(1);
    expect(await leaseRows()).toBe(0);
  });

  for (const [name, c] of [['a finished pass', CLEARED], ['no cursor at all', null]] as const) {
    dbTest(`${name}: keeps the daily cadence`, async () => {
      await setKnob(true);
      cursor = c;
      const r = await box.fire({ at: NOON, env: ENV });
      expect(r.systemctl).not.toContain(START_SWEEP);
      expect(r.out).toContain('no pass in progress');
    });
  }

  dbTest('a run that failed an hour ago: backs off', async () => {
    await setKnob(true);
    cursor = PART_WAY;
    box.writeState({ memStreak: 0, failStreak: 1, startedAt: '2026-11-05T10:30:00Z', endedAt: '2026-11-05T11:07:00Z' });
    const r = await box.fire({ at: NOON, env: ENV });
    expect(r.systemctl).not.toContain(START_SWEEP);
    expect(r.out).toContain('backing off');
  });

  dbTest('a run that failed past its backoff: tries again', async () => {
    await setKnob(true);
    cursor = PART_WAY;
    box.writeState({ memStreak: 0, failStreak: 1, startedAt: '2026-11-05T09:00:00Z', endedAt: '2026-11-05T09:30:00Z' });
    const r = await box.fire({ at: NOON, env: ENV });
    expect(r.systemctl).toContain(START_SWEEP);
  });

  // The OOM kill: the run wrote its start and never its end. Exactly the run that
  // would otherwise repeat every hour, ~25 min of fill at a time.
  dbTest('a run the kernel killed 30 min ago: backs off too', async () => {
    await setKnob(true);
    cursor = PART_WAY;
    box.writeState({ memStreak: 0, failStreak: 0, startedAt: '2026-11-05T11:37:00Z', endedAt: '2026-11-04T16:09:00Z' });
    const r = await box.fire({ at: NOON, env: ENV });
    expect(r.systemctl).not.toContain(START_SWEEP);
    expect(r.out).toContain('backing off');
  });

  dbTest('a run that stopped clean at the cap: the next firing carries on', async () => {
    await setKnob(true);
    cursor = PART_WAY;
    box.writeState({ memStreak: 0, failStreak: 0, startedAt: '2026-11-04T23:50:00Z', endedAt: '2026-11-05T11:50:00Z' });
    const r = await box.fire({ at: NOON, env: ENV });
    expect(r.systemctl).toContain(START_SWEEP);
  });
});

// `systemctl start platinum-cas-gc.service` is a sweep at any hour: how the 18:17
// run on 2026-11-05 was started. Every knob off, no gate in this path.
describe('scripts/cas-sweep.ts, started by hand at noon', () => {
  const SWEEP = { script: 'scripts/cas-sweep.ts', at: NOON };
  // No PT_S3_*: the real run takes its lease, then fails closed at once.
  const NO_BUCKET = { DATABASE_URL: url };

  dbTest('runs: it takes the lease, reports, lets go, and records the failure', async () => {
    const r = await box.fire({ ...SWEEP, env: NO_BUCKET });
    expect(r.exitCode).toBe(0);
    expect(r.out).toContain('cas.gc.aborted');
    expect(r.out).not.toContain('[cas-gc-tick]');
    expect(await leaseRows()).toBe(0);
    expect(await reportRow()).toMatchObject({ v: 1, ran: false, stopReason: 'S3 not configured (PT_S3_* unset)', shardsDone: 0 });
    // An object, not a JSON string in a jsonb column: the admin route returns this.
    expect((await readSweepReport())?.stopReason).toBe('S3 not configured (PT_S3_* unset)');
    expect(box.readState()).toMatchObject({ memStreak: 0, failStreak: 1 });
  });

  dbTest('stamps a start and an end, and a state file from before this change still reads', async () => {
    box.writeState({ memStreak: 1, at: '2026-11-04T16:09:25.048Z' });
    await box.fire({ ...SWEEP, env: NO_BUCKET });
    const s = box.readState();
    expect(s.memStreak).toBe(1); // not a memory stand-down, so memAbortPolicy leaves it
    expect(new Date(s.startedAt).getTime()).toBe(Date.parse(NOON));
    expect(new Date(s.endedAt).getTime()).toBe(Date.parse(NOON));
  });

  dbTest('the streak grows run on run, and the tick reads it back as a backoff', async () => {
    await box.fire({ ...SWEEP, env: NO_BUCKET });
    await box.fire({ ...SWEEP, env: NO_BUCKET });
    expect(box.readState().failStreak).toBe(2);
    await setKnob(true);
    cursor = PART_WAY;
    const r = await box.fire({ at: '2026-11-05T15:07:00Z', env: ENV }); // 3 h on; 2 failures wait 4 h
    expect(r.systemctl).not.toContain(START_SWEEP);
    expect(r.out).toContain('next try after 2026-11-05T16:07:00.000Z');
  });

  // What an OOM kill looks like from outside: the process is gone, nothing ran
  // after it, and all that is left is what it wrote before it started working.
  const killMidRun = async () => {
    s3Hang = new Promise((resolve) => { s3Release = resolve; });
    const run = box.spawn({ ...SWEEP, env: ENV }); // stuck in its first bucket read
    try {
      for (let i = 0; i < 600 && s3Requests === 0; i++) await Bun.sleep(50);
      expect(s3Requests).toBeGreaterThan(0);
      run.kill('SIGKILL');
      await run.exited;
    } finally {
      s3Release(); s3Hang = null;
    }
    await pg!`DELETE FROM leader_lease WHERE scope = ${SWEEP_LEASE_SCOPE}`; // what its TTL would do
    await setKnob(true);
    cursor = PART_WAY;
  };

  // The very first run on a box, with no state file to go on.
  dbTest('killed on its first run ever, it still reads as dead', async () => {
    box.removeState();
    await killMidRun();
    expect(box.readState().endedAt).toBeNull();
    const soon = await box.fire({ at: '2026-11-05T13:07:00Z', env: ENV });
    expect(soon.systemctl).not.toContain(START_SWEEP);
    expect(soon.out).toContain('backing off');
  });

  dbTest('killed mid-run, it leaves a start with no end, and the tick backs off for it', async () => {
    box.writeState({ memStreak: 0, at: '2026-11-05T04:00:00Z' });
    await killMidRun();
    const s = box.readState();
    expect(new Date(s.startedAt).getTime()).toBe(Date.parse(NOON));
    expect(Date.parse(s.startedAt)).toBeGreaterThan(Date.parse(s.endedAt));
    const soon = await box.fire({ at: '2026-11-05T13:07:00Z', env: ENV });
    expect(soon.systemctl).not.toContain(START_SWEEP);
    expect(soon.out).toContain('backing off: 1 failed run(s), next try after 2026-11-05T14:07:00.000Z');
    const later = await box.fire({ at: '2026-11-05T14:07:00Z', env: ENV });
    expect(later.systemctl).toContain(START_SWEEP);
  });

  dbTest('another sweep holding the lease is no failure, and no report', async () => {
    await pg!`INSERT INTO leader_lease (scope, holder, acquired_at, renewed_at, expires_at)
              VALUES (${SWEEP_LEASE_SCOPE}, 'someone-else', now(), now(), now() + interval '5 minutes')`;
    await box.fire({ ...SWEEP, env: NO_BUCKET });
    expect(box.readState().failStreak).toBe(0);
    expect(await reportRow()).toBeNull();
  });
});
