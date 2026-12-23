// placement.prefer_polling_hosts — steer a new create toward a host that is
// RIGHT NOW holding an open command long-poll, so its post-commit wakeHost()
// lands and the create is claimed with no poll-window wait.
//
// WHY THIS EXISTS. create pickup (picked_at − created_at) p90 was 10.6 s on prod
// 2026-10-14 while p50 was 0.7 s. The tail is NOT advisory-lock serialization (a
// dev burst of 8 measures that at ~10 ms/tx; pg_stat_activity shows zero Lock
// waits during spawns; the worst-tail creates had no concurrent same-org create)
// — it is creates whose chosen host was mid-execution of a heavy byte-mover
// (backup: 85–295 s, 2+ concurrent) and therefore BETWEEN polls when the create
// committed, so the in-process wakeHost() found no armed waiter and the create
// waited a whole poll window (≤8 s), or many windows during a fleet-wide backup
// wave. The commandWake waiter registry is the CP's ground truth for "this host
// will claim the create immediately", and the claim query already hands boots
// out before backups, so a backup-busy-but-still-polling host is a GOOD target.
//
// These assertions are DETERMINISTIC, not statistical: the polling key is a hard
// boolean DESC ranked above the RAM/CPU lottery, so the single polling host wins
// every draw. The ramweight suite covers the lottery itself.
//
// Real Postgres; owns its fixtures; cleaned after.

import { expect, beforeAll, afterAll, afterEach } from 'bun:test';
import type postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { schedule } from './scheduler';
import { armWork, resetWaiters } from './commandWake';
import { loadConfig } from './config';
import { db } from './db/client';

let pg: ReturnType<typeof postgres> | null = null;
const hostIds: string[] = [];

/** Two eligible hosts with identical capacity and load, so nothing but the
 *  polling key can decide between them. */
async function host(): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`UPDATE hosts
               SET cpu_total = 240, ram_total_mb = 386303, disk_total_gb = 6000,
                   cpu_allocated = 0, ram_allocated_mb = 150000, disk_allocated_gb = 0,
                   last_heartbeat = now(),
                   metadata = jsonb_build_object('cpu_used_pct', 10::float)
             WHERE id = ${id}`;
  return id;
}

async function reset() {
  for (const id of hostIds.splice(0)) await pg!`DELETE FROM hosts WHERE id = ${id}`;
  await pg!`UPDATE hosts SET state = 'lost' WHERE state NOT IN ('lost','gone')`;
  resetWaiters();
}

async function setGrace(ms: number | null) {
  if (ms === null) await db.execute(sql`DELETE FROM app_config WHERE key = 'placement.repoll_grace_ms'`);
  else await db.execute(sql`
    INSERT INTO app_config (key, value) VALUES ('placement.repoll_grace_ms', ${String(ms)}::jsonb)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  await loadConfig();
}

async function setFlag(on: boolean) {
  await db.execute(sql`
    INSERT INTO app_config (key, value) VALUES ('placement.prefer_polling_hosts', ${on ? 'true' : 'false'}::jsonb)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  await loadConfig();
}

/** n placements of an identical 4 GiB request, winners counted per host. Each
 *  draw's reservation is undone so every draw sees the same fixture state. */
async function lottery(n: number): Promise<Record<string, number>> {
  const won: Record<string, number> = {};
  for (let i = 0; i < n; i++) {
    const p = await schedule({ cpu: 2, ramMb: 4096, diskGb: 20, gpus: 0 });
    if (p) {
      won[p.hostId] = (won[p.hostId] ?? 0) + 1;
      await pg!`UPDATE hosts SET cpu_allocated = cpu_allocated - 2,
                  ram_allocated_mb = ram_allocated_mb - 4096,
                  disk_allocated_gb = disk_allocated_gb - 20 WHERE id = ${p.hostId}`;
    }
  }
  return won;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await pg`UPDATE hosts SET state = 'lost' WHERE state NOT IN ('lost','gone')`;
});
afterEach(async () => {
  if (!pg) return;
  await setFlag(false);
  resetWaiters();
});
afterAll(async () => {
  if (!pg) return;
  for (const id of hostIds) await pg`DELETE FROM hosts WHERE id = ${id}`;
  await db.execute(sql`DELETE FROM app_config WHERE key = 'placement.prefer_polling_hosts'`);
  await db.execute(sql`DELETE FROM app_config WHERE key = 'placement.repoll_grace_ms'`);
  await loadConfig();
  await pg.end();
});

dbTest('flag ON: every create lands on the one host currently long-polling', async () => {
  await reset();
  const A = await host();
  const B = await host();
  await setFlag(true);
  armWork(A);                           // A now has an armed waiter → "polling"
  const won = await lottery(40);
  // Hard boolean key above the RAM lottery: A wins every draw, B never.
  expect(won[A] ?? 0).toBe(40);
  expect(won[B] ?? 0).toBe(0);
});

dbTest('flag ON, NObody polling: falls through to the lottery (both hosts get work)', async () => {
  await reset();
  const A = await host();
  const B = await host();
  await setFlag(true);
  // No armWork() → waitingHostIds() is empty → the key is inert.
  const won = await lottery(120);
  expect(won[A] ?? 0).toBeGreaterThan(120 * 0.2);
  expect(won[B] ?? 0).toBeGreaterThan(120 * 0.2);
});

dbTest('flag ON, BOTH polling: tie falls through to the lottery (no herding)', async () => {
  await reset();
  const A = await host();
  const B = await host();
  await setFlag(true);
  armWork(A);
  armWork(B);                           // both polling → key is a tie for both
  const won = await lottery(120);
  expect(won[A] ?? 0).toBeGreaterThan(120 * 0.2);
  expect(won[B] ?? 0).toBeGreaterThan(120 * 0.2);
});

dbTest('flag ON + repoll grace: a host between two polls still counts as polling (no herding onto the other)', async () => {
  // Prod 2026-12-23 15:21Z: a 100-create burst built its placement while one host was
  // between polls (its answer had just gone out; it asks again within tens of ms) and
  // all creates went to the other host until its RAM booking was full (71 / 31).
  await reset();
  const A = await host();
  const B = await host();
  await setFlag(true);
  await setGrace(10_000);               // the key's max; the lottery (~360 DB round trips) takes well under it
  try {
    armWork(A);                         // A is polling
    expect(await armWork(B).wait(1)).toBe(false);   // B's poll was just answered
    const won = await lottery(120);
    expect(won[A] ?? 0).toBeGreaterThan(120 * 0.2);
    expect(won[B] ?? 0).toBeGreaterThan(120 * 0.2);
  } finally {
    await setGrace(null);
  }
});

dbTest('flag ON, grace off (default): the host between polls loses every draw, as before', async () => {
  await reset();
  const A = await host();
  const B = await host();
  await setFlag(true);
  armWork(A);
  expect(await armWork(B).wait(1)).toBe(false);
  const won = await lottery(40);
  expect(won[A] ?? 0).toBe(40);
  expect(won[B] ?? 0).toBe(0);
});

dbTest('flag ON + repoll grace: a host whose last answer is older than the grace (stalled) loses to a polling one', async () => {
  await reset();
  const A = await host();
  const B = await host();
  await setFlag(true);
  await setGrace(20);
  try {
    armWork(A);
    expect(await armWork(B).wait(1)).toBe(false);
    await new Promise((r) => setTimeout(r, 50));   // B did not ask again
    const won = await lottery(40);
    expect(won[A] ?? 0).toBe(40);
    expect(won[B] ?? 0).toBe(0);
  } finally {
    await setGrace(null);
  }
});

dbTest('flag OFF: a polling host gets NO preference (default behaviour unchanged)', async () => {
  await reset();
  const A = await host();
  const B = await host();
  await setFlag(false);
  armWork(A);                           // armed, but the flag gates the signal off
  const won = await lottery(120);
  expect(won[A] ?? 0).toBeGreaterThan(120 * 0.2);
  expect(won[B] ?? 0).toBeGreaterThan(120 * 0.2);
});
