// BURST ADMISSION — the per-host clone-backlog ceiling and the placement term
// that keeps a burst off one host.
//
// WHAT THIS IS ABOUT. 2026-08-14 03:00 UTC, prod: 101 sandbox.create commands in
// ten minutes against a baseline of 1-2 per ten minutes. Dispatch (created_at →
// picked_at, the part the CP owns) stayed at 0.37-0.39 s in every bucket. The
// time went host-side, and it went almost entirely into the rootfs clone:
//
//   in-flight creates   n     cloneRootfs p50      whole command p50
//     1-2               5           2,248 ms             3,300 ms
//     8-15             29          13,538 ms            14,612 ms
//     16+              57         361,519 ms           362,576 ms
//
// max 1,274,600 ms — twenty-one minutes, and it SUCCEEDED. Nothing bounded how
// many creates one host could be given: the per-org in-flight cap
// (api/sandboxes.ts, enterprise = 50) is a tenancy limit, and the host-agent
// spawns one unbounded goroutine per command. Placement made it worse rather
// than better — the lottery weights free RAM, so the EMPTIEST host took 50 of
// the 101 while another took 19, and because the throughput curve is collapsing
// rather than linear, 2.4x the creates bought 6.3x the per-clone cost.
//
// Two changes, both in tryAllocateOnAnyHost, both tested here against real
// Postgres with THE REAL FRAGMENT rather than a hand copy:
//   • a host holding CLONE_BACKLOG_CEILING promised clones is not a candidate,
//     so the queue is bounded and the fleet refuses (503 + Retry-After) instead
//     of parking a create for twenty-one minutes;
//   • the lottery weight is divided by (1 + backlog), so a burst spreads by the
//     resource a create actually consumes.
//
// Run: bun test src/scheduler.burstadmission.int.test.ts
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { PgDialect } from 'drizzle-orm/pg-core';
import { dbTest, intPg } from './test/integration';
import { cloneBacklog, CLONE_BACKLOG_CEILING } from './scheduler';

const SRC = readFileSync(join(import.meta.dir, 'scheduler.ts'), 'utf8');

// ── (1) SOURCE GUARDS ────────────────────────────────────────────────────────
// The fragment below is only worth testing if the real candidate query still
// uses it, in both places. A behavioral test of an unwired predicate is the
// purest form of a guard that measures something adjacent to what it names.
test('the candidate query still admits on, and weights by, the clone backlog', () => {
  expect(
    /AND \$\{cloneBacklog\(\)\} < \$\{CLONE_BACKLOG_CEILING\}/.test(SRC),
    'tryAllocateOnAnyHost must refuse a host already at the clone-backlog ceiling',
  ).toBe(true);
  expect(
    /\/ \(1 \+ \$\{cloneBacklog\(\)\}\)::float/.test(SRC),
    'the placement lottery must divide its weight by the clone backlog, or a burst piles onto '
      + 'whichever host has the most free RAM — which is how 50 of 101 creates landed on ams-3',
  ).toBe(true);
  // The ceiling is a measured quantity, not a preference. 5 is the largest
  // per-host create concurrency still in the flat region of the measured
  // throughput curve (15.5-18.4 creates/min/host from 1 to 5); it halves to 9.6
  // at 6 and reaches 2.7 at 10.
  expect(CLONE_BACKLOG_CEILING).toBe(5);
});

// A bounded queue is only half the promise. The other half is that the client is
// TOLD — the 2026-08-14 creates all succeeded, which is exactly why nobody knew.
// A refusal that reads as "no capacity" with no Retry-After is a slower silence,
// not an answer, so the create route's refusal shape is pinned here beside the
// ceiling that produces it.
test('the create route refuses a saturated fleet visibly, with a retry the client can act on', () => {
  const route = readFileSync(join(import.meta.dir, 'api', 'sandboxes.ts'), 'utf8');
  for (const [needle, why] of [
    ['cloneBacklogSaturated(effectiveRegion)', 'the route must distinguish a burst from a full fleet'],
    ["c.header('Retry-After', '10')", 'a 503 with no Retry-After tells the client nothing it can use'],
    ["code: 'clone_backlog'", 'the refusal needs its own code, or every dashboard reads it as capacity'],
    ["'sandbox.create.clone_backlog'", 'the refusal must be auditable as its own thing'],
  ] as const) {
    expect(route.includes(needle), `api/sandboxes.ts must keep ${needle}: ${why}`).toBe(true);
  }
});

// ── (2) BEHAVIORAL ───────────────────────────────────────────────────────────
// THE REAL FRAGMENT, re-pointed at throwaway tables. There is no second copy of
// the predicate to drift — the same technique the over-provision guard uses in
// scheduler.placement.int.test.ts, and for the same reason: the copy is what
// rots, silently, while every assertion keeps passing.
function backlogPredicate(H: string, C: string): string {
  const q = new PgDialect().sqlToQuery(cloneBacklog());
  // The op list arrives as bind parameters ($1, $2 …); this fragment is spliced
  // into hand-written SQL here, so inline them as literals. Strings only — a
  // non-string parameter means the fragment grew something this cannot carry
  // faithfully, and a silently wrong replica is the failure mode being avoided.
  let text = q.sql;
  q.params.forEach((p, i) => {
    if (typeof p !== 'string') throw new Error(`cloneBacklog() param ${i + 1} is not a string: ${typeof p}`);
    text = text.replaceAll(`$${i + 1}`, `'${p.replaceAll("'", "''")}'`);
  });
  return text.replaceAll('"host_commands"', `"${C}"`).replaceAll('"hosts"', `"${H}"`);
}

async function withTables(
  fn: (ctx: { db: ReturnType<typeof drizzle>; H: string; C: string; backlog: string }) => Promise<void>,
) {
  const pg = intPg(2);
  const db = drizzle(pg);
  const sfx = `${process.pid}_${Math.floor(performance.now())}`;
  const H = `_pt_burst_hosts_${sfx}`, C = `_pt_burst_cmds_${sfx}`;
  try {
    await pg.unsafe(`CREATE TABLE ${H} (
      id text, ram_total_mb int, ram_allocated_mb int, metadata jsonb)`);
    await pg.unsafe(`CREATE TABLE ${C} (
      id bigserial, host_id text, op text, status text,
      created_at timestamptz DEFAULT now(), finished_at timestamptz)`);
    await fn({ db, H, C, backlog: backlogPredicate(H, C) });
  } finally {
    await pg.unsafe(`DROP TABLE IF EXISTS ${H}`).catch(() => {});
    await pg.unsafe(`DROP TABLE IF EXISTS ${C}`).catch(() => {});
    await pg.end();
  }
}

// One row per (host, command) the burst has already promised.
const promise = (db: ReturnType<typeof drizzle>, C: string, hostId: string, n: number,
  op = 'sandbox.create', status = 'pending', ageS = 0) =>
  db.execute(sql`
    INSERT INTO ${sql.identifier(C)} (host_id, op, status, created_at)
    SELECT ${hostId}, ${op}, ${status}, now() - (${ageS} || ' seconds')::interval
      FROM generate_series(1, ${n})`);

dbTest('the backlog counts exactly the promised, unfinished, recent clone work — and nothing else', async () => {
  await withTables(async ({ db, H, C, backlog }) => {
    await db.execute(sql`INSERT INTO ${sql.identifier(H)} (id) VALUES
      ('none'),('creates'),('restores'),('done'),('execs'),('stale')`);
    await promise(db, C, 'creates', 3);
    await promise(db, C, 'restores', 2, 'sandbox.restore_clone', 'in_progress');
    // Finished work is not a backlog. Its clone slot is already free.
    await db.execute(sql`
      INSERT INTO ${sql.identifier(C)} (host_id, op, status, finished_at)
      SELECT 'done', 'sandbox.create', 'done', now() FROM generate_series(1, 9)`);
    // An exec queue is not a clone queue. Interactive ops don't reflink anything,
    // and counting them would refuse placement for a reason that is not there.
    await promise(db, C, 'execs', 9, 'sandbox.exec');
    // THE FLEET-LOCKOUT GUARD. sandbox.create's visibility timeout is 2400 s, so
    // without the age window five WEDGED creates per host would make the whole
    // fleet permanently unplaceable — a stuck-command incident promoted to a
    // total create outage. Anything older than the window is the reconciler's
    // problem, not the scheduler's.
    await promise(db, C, 'stale', 9, 'sandbox.create', 'pending', 300);

    const got = (await db.execute(sql`
      SELECT id, ${sql.raw(backlog)} AS n FROM ${sql.identifier(H)} ORDER BY id`)) as any[];
    expect(Object.fromEntries(got.map((r) => [r.id, Number(r.n)]))).toEqual({
      none: 0, creates: 3, restores: 2, done: 0, execs: 0, stale: 0,
    });
  });
});

dbTest('a host at the ceiling is not a candidate, and one below it still is', async () => {
  await withTables(async ({ db, H, C, backlog }) => {
    await db.execute(sql`INSERT INTO ${sql.identifier(H)} (id) VALUES ('under'),('at'),('over')`);
    await promise(db, C, 'under', CLONE_BACKLOG_CEILING - 1);
    await promise(db, C, 'at', CLONE_BACKLOG_CEILING);
    await promise(db, C, 'over', CLONE_BACKLOG_CEILING + 7);

    const got = (await db.execute(sql`
      SELECT id FROM ${sql.identifier(H)}
       WHERE ${sql.raw(backlog)} < ${CLONE_BACKLOG_CEILING} ORDER BY id`)) as any[];
    expect(got.map((r) => r.id)).toEqual(['under']);
  });
});

// THE BOUND, ASSERTED. This is the whole promise of the change: a create either
// gets a host or gets an answer. It never sits.
dbTest('the fleet-wide queue is bounded at hosts x ceiling, and past it placement REFUSES', async () => {
  await withTables(async ({ db, H, C, backlog }) => {
    const HOSTS = ['h1', 'h2', 'h3'];
    for (const h of HOSTS) await db.execute(sql`INSERT INTO ${sql.identifier(H)} (id) VALUES (${h})`);

    const place = async () => {
      const r = (await db.execute(sql`
        SELECT id FROM ${sql.identifier(H)}
         WHERE ${sql.raw(backlog)} < ${CLONE_BACKLOG_CEILING}
         ORDER BY (random() / (1 + ${sql.raw(backlog)})::float) DESC
         LIMIT 1`)) as any[];
      if (!r[0]) return null;
      await promise(db, C, r[0].id, 1);
      return r[0].id as string;
    };

    // Admit until the fleet says no. It must say no, and at the right number.
    const admitted: string[] = [];
    for (let i = 0; i < 200; i++) {
      const h = await place();
      if (!h) break;
      admitted.push(h);
    }
    expect(admitted.length).toBe(HOSTS.length * CLONE_BACKLOG_CEILING);
    // 16th create in a row: refused, not parked. That refusal is a 503 with a
    // Retry-After the client can act on (api/sandboxes.ts), and the backlog's own
    // 2-minute window is what makes the Retry-After honest.
    expect(await place()).toBeNull();

    const per = (await db.execute(sql`
      SELECT host_id, count(*)::int AS n FROM ${sql.identifier(C)} GROUP BY host_id`)) as any[];
    for (const row of per) {
      expect(Number(row.n),
        `host ${row.host_id} was promised more than the measured knee allows`,
      ).toBeLessThanOrEqual(CLONE_BACKLOG_CEILING);
    }
  });
});

// SPREAD. The old weight is RAM-only, so the emptiest host wins every draw until
// its RAM moves — and a create's cost is not RAM, so its RAM barely moves. This
// asserts the divisor fixes it, and that WITHOUT the divisor the same fixture
// piles, so the assertion is about the term and not about random().
dbTest('a burst spreads across hosts instead of piling onto the emptiest one', async () => {
  await withTables(async ({ db, H, C, backlog }) => {
    // ams-3's shape on 2026-08-14: emptiest by RAM (8 running boxes) beside two
    // hosts carrying 40-41. The lottery is supposed to prefer it. It should not
    // prefer it FIFTY times.
    await db.execute(sql`INSERT INTO ${sql.identifier(H)} (id, ram_total_mb, ram_allocated_mb) VALUES
      ('ams-1', 386303, 240000),
      ('ams-2', 386303, 240000),
      ('ams-3', 386303,  20000)`);

    const ramWeight = sql`power(GREATEST(
        (ram_total_mb * 0.8::float8 - ram_allocated_mb) * 100.0
          / GREATEST(ram_total_mb * 0.8::float8, 1), 1)::float, 2) * random()`;

    // WITH the divisor and the ceiling: place 12 creates one at a time, each one
    // seeing the backlog the previous ones left.
    const spread: Record<string, number> = { 'ams-1': 0, 'ams-2': 0, 'ams-3': 0 };
    for (let i = 0; i < 12; i++) {
      const r = (await db.execute(sql`
        SELECT id FROM ${sql.identifier(H)}
         WHERE ${sql.raw(backlog)} < ${CLONE_BACKLOG_CEILING}
         ORDER BY (${ramWeight} / (1 + ${sql.raw(backlog)})::float) DESC
         LIMIT 1`)) as any[];
      expect(r[0], 'the fleet refused a 12-create burst it has room for').toBeDefined();
      spread[r[0].id]++;
      await promise(db, C, r[0].id, 1);
    }
    for (const h of Object.keys(spread)) {
      expect(spread[h], `${h} took ${spread[h]} of 12 — the burst piled`).toBeLessThanOrEqual(CLONE_BACKLOG_CEILING);
      expect(spread[h], `${h} took none of the burst`).toBeGreaterThan(0);
    }

    // WITHOUT it, on the very same rows: the RAM-only weight is deterministic in
    // the host's favour, so ams-3 takes the lot. This is the mutant — delete the
    // divisor and the test above must not be able to pass by luck.
    await db.execute(sql`DELETE FROM ${sql.identifier(C)}`);
    const piled: Record<string, number> = { 'ams-1': 0, 'ams-2': 0, 'ams-3': 0 };
    for (let i = 0; i < 12; i++) {
      const r = (await db.execute(sql`
        SELECT id FROM ${sql.identifier(H)} ORDER BY (${ramWeight}) DESC LIMIT 1`)) as any[];
      piled[r[0].id]++;
      await promise(db, C, r[0].id, 1);
    }
    expect(piled['ams-3'],
      'the RAM-only weight did NOT pile — this fixture no longer reproduces the 50/32/19 skew, '
        + 'so the test above proves nothing',
    ).toBeGreaterThan(CLONE_BACKLOG_CEILING);
  });
});
