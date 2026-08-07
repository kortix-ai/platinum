// A cordon must stop NEW sandboxes landing on a host — including the ones that
// arrive through reserveCapacity() rather than through the scheduler.
//
// THE HOLE: /clone and /fork mint a brand-new billed VM pinned to the parent's
// host, and they take that host's capacity through reserveCapacity(), not
// through schedule() or scheduleOnHost(). Those two paths read the cordon flag
// (hostHealthGate / the named-host clause added after the 2026-08-05 seed-baker
// incident); reserveCapacity did not. So a host cordoned for disk pressure, for
// the hardware-reset escalation, or on probation kept accepting clones and
// forks for as long as the cordon lasted — the one producer of new work that
// was still aimed at it.
//
// THE OTHER HALF, which is why this is an option and not a blanket check:
// reserveCapacity ALSO backs /start and /resize of a sandbox that already lives
// on the host (both re-take the capacity /stop released). Gating those would
// make cordoning a host strand every stopped sandbox on it — /start has no
// migrate fallback — turning a reversible "send no new work here" flag into an
// outage for the boxes already there. So the gate is on req.newPlacement, and
// the resident paths must keep working on a cordoned host. Both halves are
// pinned below.
//
// Real Postgres, real exported functions (no SQL replicas, no source greps).
// Owns its host fixtures and deletes them; never reads ambient rows — the
// schedule() cases isolate themselves from the live fleet with a sentinel
// secret_policy_v that no real host carries.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { reserveCapacity, schedule } from './scheduler';

let pg: ReturnType<typeof postgres> | null = null;
const hostIds: string[] = [];

// Fleet isolation for the schedule() cases. Only hosts created by this file
// carry a secret_policy_v this high, so `minSecretPolicyV: policyV` selects
// exactly the fleet the test built even though the dev DB holds real (and other
// suites') host rows. It also STEPS per test: the gate is `>=`, so bumping it
// leaves every host from an earlier case behind without deleting anything.
let policyV = 1_000_000;
const freshFleet = () => ++policyV;

/** A ready, healthy, fresh-heartbeat host with room to spare. */
async function readyHost(opts: {
  cordoned?: boolean | string;   // true → the reconciler's string flag; 'x' → a literal value
  cordonedJsonBool?: boolean;    // write cordoned as a JSON boolean instead of the string
  ramMb?: number;
  cpu?: number;
} = {}): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  // `any` rather than Record<string, unknown>: postgres-js's json() takes its
  // own JSONValue union, which Record<string, unknown> does not satisfy.
  const md: any = {
    cpu_used_pct: 5,
    load1: 1,
    // 6 TB total / 5 TB free: under the 90% live-disk refuse and roomy enough
    // that the thin-provision over-commit guard admits the box schedule() places.
    diskUsage: { fsTotalBytes: 6_000_000_000_000, fsAvailBytes: 5_000_000_000_000 },
  };
  if (opts.cordonedJsonBool) md.cordoned = true;
  else if (opts.cordoned !== undefined && opts.cordoned !== false) md.cordoned = opts.cordoned === true ? 'true' : opts.cordoned;
  if (md.cordoned !== undefined) md.cordonReason = 'disk_pressure';
  await pg!`UPDATE hosts
               SET state = 'ready',
                   cpu_total = ${opts.cpu ?? 64}, cpu_allocated = 0,
                   ram_total_mb = ${opts.ramMb ?? 65536}, ram_allocated_mb = 0,
                   disk_total_gb = 2000, disk_allocated_gb = 0,
                   gpu_total = 0, gpu_allocated = 0,
                   proxy_reachable = true,
                   secret_policy_v = ${policyV},
                   family = '',
                   last_heartbeat = now(),
                   metadata = ${pg!.json(md)}::jsonb
             WHERE id = ${id}`;
  return id;
}

async function alloc(id: string) {
  const [r] = await pg!`SELECT cpu_allocated, ram_allocated_mb, disk_allocated_gb FROM hosts WHERE id = ${id}`;
  return { cpu: r.cpu_allocated, ram: r.ram_allocated_mb, disk: r.disk_allocated_gb };
}

const uncordon = (id: string) =>
  pg!`UPDATE hosts SET metadata = metadata - 'cordoned' - 'cordonReason' WHERE id = ${id}`;

const BOX = { cpu: 2, ramMb: 4096, diskGb: 10 };

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(6);
});
afterAll(async () => {
  if (!pg) return;
  for (const id of hostIds) await pg`DELETE FROM hosts WHERE id = ${id}`;
  await pg.end();
});

describe('reserveCapacity and the cordon', () => {
  dbTest('THE HOLE: a clone/fork reservation on a cordoned host is refused, and takes nothing', async () => {
    const h = await readyHost({ cordoned: true });
    expect(await reserveCapacity(h, { ...BOX, newPlacement: true })).toBe(false);
    // A refusal must not half-charge the host: the capacity columns are the
    // scheduler's only view of what is committed, and a leak here would refuse
    // real placements later.
    expect(await alloc(h)).toEqual({ cpu: 0, ram: 0, disk: 0 });
  });

  dbTest('THE OTHER HALF: a sandbox already on the host still starts while it is cordoned', async () => {
    // /start and /resize of a resident, stopped box. Cordoning is reversible and
    // routine (disk pressure, probation); it must never make the boxes already
    // on the host unstartable.
    const h = await readyHost({ cordoned: true });
    expect(await reserveCapacity(h, BOX)).toBe(true);
    expect(await alloc(h)).toEqual({ cpu: 2, ram: 4096, disk: 10 });
  });

  dbTest('an uncordoned host takes the new placement', async () => {
    const h = await readyHost();
    expect(await reserveCapacity(h, { ...BOX, newPlacement: true })).toBe(true);
    expect(await alloc(h)).toEqual({ cpu: 2, ram: 4096, disk: 10 });
  });

  dbTest('the cordon self-heals — the same placement succeeds once it lifts', async () => {
    // Disk-pressure and slow-boot cordons clear themselves on the next healthy
    // cycle. If the gate outlived the flag, a transient cordon would stop clones
    // forever.
    const h = await readyHost({ cordoned: true });
    expect(await reserveCapacity(h, { ...BOX, newPlacement: true })).toBe(false);
    await uncordon(h);
    expect(await reserveCapacity(h, { ...BOX, newPlacement: true })).toBe(true);
    expect((await alloc(h)).ram).toBe(4096);
  });

  dbTest('a JSON-boolean cordoned:true blocks too — ->> renders it as the string', async () => {
    // The reconciler writes the string 'true', but nothing in the schema forces
    // that. metadata->>'cordoned' on a JSON boolean yields 'true', so both
    // spellings gate; asserted so a future writer using a real boolean is not
    // silently ignored.
    const h = await readyHost({ cordonedJsonBool: true });
    expect(await reserveCapacity(h, { ...BOX, newPlacement: true })).toBe(false);
  });

  dbTest('only the exact flag blocks: absent, empty and false are all placeable', async () => {
    // The failure mode being excluded is a gate that refuses the whole fleet on
    // any stray metadata value — the cordon is opt-in, exactly like every other
    // reader of this key.
    for (const value of [undefined, '', 'false', 'TRUE']) {
      const h = await readyHost(value === undefined ? {} : { cordoned: value });
      expect(await reserveCapacity(h, { ...BOX, newPlacement: true }), `cordoned=${JSON.stringify(value)}`).toBe(true);
    }
  });

  dbTest('the gate does not break the single-UPDATE atomicity: two racing clones, one winner', async () => {
    // The host fits EXACTLY one of these (raw RAM ceiling, no reserve on this
    // path). Both callers evaluate the same predicate concurrently; Postgres
    // re-checks the WHERE after the row lock, so the loser must see 0 free.
    const h = await readyHost({ ramMb: 4096 });
    const [a, b] = await Promise.all([
      reserveCapacity(h, { ...BOX, newPlacement: true }),
      reserveCapacity(h, { ...BOX, newPlacement: true }),
    ]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect((await alloc(h)).ram).toBe(4096);
  });

  dbTest('a cordon landing mid-flight stops the NEXT clone, not the one already reserved', async () => {
    // The realistic interleave: the reconciler cordons between two forks of the
    // same parent. The first keeps its capacity (it is already committed and
    // will boot); the second is refused.
    const h = await readyHost();
    expect(await reserveCapacity(h, { ...BOX, newPlacement: true })).toBe(true);
    await pg!`UPDATE hosts
                 SET metadata = metadata || ${pg!.json({ cordoned: 'true', cordonReason: 'host_reset' })}::jsonb
               WHERE id = ${h}`;
    expect(await reserveCapacity(h, { ...BOX, newPlacement: true })).toBe(false);
    expect((await alloc(h)).ram).toBe(4096);
    // …and the box that won is still startable after a stop, cordon or not.
    expect(await reserveCapacity(h, BOX)).toBe(true);
  });

  dbTest('the cordon gate is checked with the capacity gates, not instead of them', async () => {
    // An uncordoned host that cannot fit the box must still refuse — pinned so
    // the new clause can never be mistaken for the whole predicate.
    const h = await readyHost({ ramMb: 1024 });
    expect(await reserveCapacity(h, { ...BOX, newPlacement: true })).toBe(false);
    expect(await reserveCapacity(h, BOX)).toBe(false);
  });
});

describe('schedule() free-choice placement and the cordon', () => {
  // These pin the behaviour the reserveCapacity gate was made to match. Each
  // case takes a fresh fleet id so the previous case's hosts are invisible.

  dbTest('a cordoned host with MORE headroom never wins against a healthy one', async () => {
    // The cordoned host is deliberately the fatter box: the placement lottery is
    // weighted on free RAM, so without the gate it would win most of the draws.
    const REQ = { ...BOX, minSecretPolicyV: freshFleet() };
    const cordoned = await readyHost({ cordoned: true, ramMb: 262144, cpu: 240 });
    const healthy = await readyHost({ ramMb: 8192, cpu: 8 });
    for (let i = 0; i < 8; i++) {
      const p = await schedule(REQ);
      expect(p?.hostId).toBe(healthy);
      // Give the small host its room back so the loop keeps testing the choice
      // rather than the healthy host filling up.
      await pg!`UPDATE hosts SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0 WHERE id = ${healthy}`;
    }
    expect((await alloc(cordoned)).ram).toBe(0);
  });

  dbTest('when EVERY candidate is cordoned, placement fails instead of picking one', async () => {
    // The silent-pick failure mode: with the gate expressed as an ORDER BY
    // preference rather than an exclusion, a fleet-wide cordon would place on a
    // condemned host and look successful. null is the answer the create path
    // turns into a no_capacity 503.
    const REQ = { ...BOX, minSecretPolicyV: freshFleet() };
    await readyHost({ cordoned: true, ramMb: 262144 });
    await readyHost({ cordoned: true, ramMb: 131072 });
    expect(await schedule(REQ)).toBeNull();
  });

  dbTest('lifting the cordon makes the fleet placeable again', async () => {
    const REQ = { ...BOX, minSecretPolicyV: freshFleet() };
    const a = await readyHost({ cordoned: true });
    expect(await schedule(REQ)).toBeNull();
    await uncordon(a);
    expect((await schedule(REQ))?.hostId).toBe(a);
  });
});
