// Every alert-cron check must actually RUN against Postgres.
//
// alert-cron.test.ts mocks `sql` with a tagged-template stub, so it verifies the
// evaluate() logic but never executes a query. That let a type-invalid one ship:
// `ram_total_mb * ${0.8}` binds 0.8 as a parameter against an integer column, and
// prod answered
//     check ramTightHosts failed: invalid input syntax for type integer: "0.8"
// on the first cron tick after deploy (2026-07-29). Green unit tests, broken
// check. It failed CLOSED — the metric reads 0 and is counted as failed, so it
// never alerted falsely — but it also never worked.
//
// gather() runs each check with allSettled and degrades a failing one to 0 while
// naming it in `failed`, so the assertion that matters is simply: nothing is in
// `failed`. That is only meaningful against a real database.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { gather, readConfig, evaluate } from '../scripts/alert-cron';

let pg: ReturnType<typeof postgres> | null = null;

beforeAll(async () => { if (DB_READY) pg = intPg(); });
afterAll(async () => { if (pg) await pg.end(); });

dbTest('every check executes against real Postgres', async () => {
  const g = await gather(pg!, readConfig({}));
  // The whole point: a query that does not type-check against the real schema
  // lands here, not in production.
  expect(g.failed).toEqual([]);
  expect(g.total).toBeGreaterThan(0);
});

dbTest('every metric comes back a finite number', async () => {
  const g = await gather(pg!, readConfig({}));
  for (const [k, v] of Object.entries(g.metrics)) {
    expect(Number.isFinite(v as number), `metric ${k} must be numeric`).toBe(true);
    expect(v as number).toBeGreaterThanOrEqual(0);
  }
});

dbTest('the RAM-headroom check specifically survives its float ratio', async () => {
  // The regression: a fractional ratio multiplied against an integer column.
  // Exercised across the range the config permits.
  for (const ratio of [0.5, 0.8, 0.95, 1]) {
    const g = await gather(pg!, { ...readConfig({}), ramAllocRatio: ratio });
    expect(g.failed).not.toContain('fleetSlots');
    expect(Number.isFinite(g.metrics.fleetSlots)).toBe(true);
  }
});

// ── 2026-08-03: two checks that could not fire ──────────────────────────────

dbTest('the disk check reads REAL filesystem usage, not allocation', async () => {
  // It read `disk_allocated_gb / disk_total_gb`, wrong twice over: allocation
  // only counts RUNNING sandboxes (238 of prod's 269 live rows are stopped, and
  // stopping frees the reservation), and disk_total_gb is `df --output=avail` —
  // AVAILABLE space, not total. Measured on prod: 9.1% by that formula while df
  // said 52.1%. The alert could not fire, leaving the whole reclaim ladder
  // unwatched: 78 (cold-evict), 80 (auto-archive), 85 (host emergency), 90
  // (cordon).
  const id = `host_diskalert_${Date.now()}`;
  const total = 7_000_000_000_000;
  await pg!`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
                               cpu_allocated, ram_allocated_mb, disk_allocated_gb, last_heartbeat, metadata)
            VALUES (${id}, 'nl-ams', 'nl-ams-2', '10.0.0.99', 'ready', 240, 386303, 3000,
                    0, 0, 0, now(),
                    jsonb_build_object('diskUsage', jsonb_build_object(
                      'fsTotalBytes', ${total}::bigint,
                      'fsAvailBytes', ${Math.round(total * 0.06)}::bigint)))`;
  // jsonb_build_object, NOT a JSON.stringify'd parameter: the latter lands as a
  // jsonb STRING rather than an object, so every ->> yields NULL and the check
  // silently scores 0. Cost me a red test here and in the disk-pressure suite.
  try {
    // 94% used, but ZERO allocated — the old predicate scored this 0% and stayed
    // silent. This is the exact shape of a host full of stopped sandboxes.
    const g = await gather(pg!, readConfig({ PT_ALERT_DISK_FULL_PCT: '85' }));
    expect(g.failed).toEqual([]);
    expect(g.metrics.fullHosts).toBeGreaterThan(0);
  } finally {
    await pg!`DELETE FROM hosts WHERE id = ${id}`;
  }
});

dbTest('a host losing its VMs in one minute is detected (crash), independent of heartbeat', async () => {
  // A hard reset takes every VM with it, but the outage is ~3.5 min — host_silent
  // needs a 3-min-stale heartbeat and the cron ticks every 2 min, so the window
  // is ~30 s wide and a sampler misses it roughly 3 times in 4. Edge-triggered
  // instead: the reaper records one phantom_reaped per orphaned VM. Real prod
  // bursts were 13 and 10 in a single minute (node-2, Aug 2 / Aug 1); the only
  // other event in 7 days was an isolated 1, so >3 separates them cleanly.
  const hid = `host_vmloss_${Date.now()}`;
  await pg!`INSERT INTO host_events (id, host_id, kind, severity, message, ts)
            SELECT 'he_'||${hid}||'_'||g, ${hid}, 'phantom_reaped', 'warn',
                   'reaped: VM not in host ownedSandboxes', now()
              FROM generate_series(1, 9) g`;
  try {
    const g = await gather(pg!, readConfig({}));
    expect(g.failed).toEqual([]);
    expect(g.metrics.hostVmLoss).toBeGreaterThan(3);
  } finally {
    await pg!`DELETE FROM host_events WHERE host_id = ${hid}`;
  }
});

dbTest('an isolated phantom reap is NOT a crash', async () => {
  // A single stray VM is normal housekeeping — prod saw exactly one such event
  // in 7 days. Alerting on it would cry wolf and the check would get muted.
  const hid = `host_vmloss_single_${Date.now()}`;
  await pg!`INSERT INTO host_events (id, host_id, kind, severity, message, ts)
            VALUES ('he_'||${hid}, ${hid}, 'phantom_reaped', 'warn', 'reaped: single stray', now())`;
  try {
    const g = await gather(pg!, readConfig({}));
    const alerts = (await import('../scripts/alert-cron')).evaluate(g.metrics, readConfig({}));
    expect(alerts.find((a) => a.key === 'host_vm_loss')).toBeUndefined();
  } finally {
    await pg!`DELETE FROM host_events WHERE host_id = ${hid}`;
  }
});

// ── 2026-08-04: an alert that repeats after the system has already responded ──

dbTest('a RESET-cordoned host that has already been drained stops alerting', async () => {
  // node-2's CPU throws fatal cache errors. The reconciler cordoned it (sticky,
  // operator-clears-after-RMA) and drained it — and then this alert fired every
  // 2-minute tick, forever, with nothing left for anyone to do. An alert that
  // repeats after the response has happened trains people to ignore it, which
  // costs more than the signal it carries.
  const id = `host_terminal_${Date.now()}`;
  await pg!`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
                               cpu_allocated, ram_allocated_mb, disk_allocated_gb, last_heartbeat, metadata)
            VALUES (${id}, 'eu-west', 'nl-ams-2', '10.0.0.91', 'ready', 240, 386303, 3000, 0, 0, 0, now(),
                    jsonb_build_object('cordoned','true','cordonReason','host_reset',
                                       'autoDrainedAt', now()::text))`;
  try {
    const g = await gather(pg!, readConfig({}));
    expect(g.failed).toEqual([]);
    expect(g.metrics.cordonedOrDiskCrit).toBe(0);
  } finally {
    await pg!`DELETE FROM hosts WHERE id = ${id}`;
  }
});

dbTest('a reset-cordoned host that was NOT drained still alerts — that one is unresolved', async () => {
  // No healthy same-family peer means the reconciler could only cordon it. The
  // fleet is down a host with nowhere to evacuate to, which genuinely wants eyes.
  const id = `host_notdrained_${Date.now()}`;
  await pg!`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
                               cpu_allocated, ram_allocated_mb, disk_allocated_gb, last_heartbeat, metadata)
            VALUES (${id}, 'eu-west', 'nl-ams-2', '10.0.0.92', 'ready', 240, 386303, 3000, 0, 0, 0, now(),
                    jsonb_build_object('cordoned','true','cordonReason','host_reset'))`;
  try {
    const g = await gather(pg!, readConfig({}));
    expect(g.metrics.cordonedOrDiskCrit).toBeGreaterThan(0);
  } finally {
    await pg!`DELETE FROM hosts WHERE id = ${id}`;
  }
});

dbTest('a TRANSIENT cordon still alerts — slow_boot and disk_pressure self-heal', async () => {
  // The suppression must be narrow. These cordons lift on their own once the
  // symptom clears, so while they persist they are worth surfacing.
  for (const reason of ['slow_boot', 'disk_pressure']) {
    const id = `host_transient_${reason}_${Date.now()}`;
    await pg!`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
                                 cpu_allocated, ram_allocated_mb, disk_allocated_gb, last_heartbeat, metadata)
              VALUES (${id}, 'eu-west', 'nl-ams-2', '10.0.0.93', 'ready', 240, 386303, 3000, 0, 0, 0, now(),
                      jsonb_build_object('cordoned','true','cordonReason',${reason}::text,
                                         'autoDrainedAt', now()::text))`;
    try {
      const g = await gather(pg!, readConfig({}));
      expect(g.metrics.cordonedOrDiskCrit, `${reason} must still alert`).toBeGreaterThan(0);
    } finally {
      await pg!`DELETE FROM hosts WHERE id = ${id}`;
    }
  }
});

dbTest('the cordon page NAMES the host and the reason', async () => {
  // The old page said "1 host(s) auto-cordoned or >92% disk-used" and stopped
  // there — no host, no reason, so answering "is this urgent?" meant opening
  // psql. The page must carry its own diagnosis.
  const id = `host_detail_${Date.now()}`;
  await pg!`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
                               cpu_allocated, ram_allocated_mb, disk_allocated_gb, last_heartbeat, metadata)
            VALUES (${id}, 'eu-west', 'nl-ams-2', '10.0.0.96', 'ready', 240, 386303, 3000, 0, 0, 0, now(),
                    jsonb_build_object('cordoned','true','cordonReason','edge_down',
                                       'autoDrainedAt', now()::text))`;
  try {
    const g = await gather(pg!, readConfig({}));
    expect(g.cordonedDetail, 'the detail must name the host').toContain('10.0.0.96');
    expect(g.cordonedDetail, 'the detail must give the reason').toContain('edge_down');

    const msg = evaluate(g.metrics, readConfig({}), Number.MAX_SAFE_INTEGER, g.cordonedDetail)
      .find((a) => a.key === 'host_cordoned')!.message;
    expect(msg).toContain('10.0.0.96');
    expect(msg).toContain('edge_down');
    expect(msg, 'must not fall back when a reason exists').not.toContain('reason unavailable');
    // The disk limb must stay out of the cordon wording entirely.
    expect(msg).not.toContain('92%');
  } finally {
    await pg!`DELETE FROM hosts WHERE id = ${id}`;
  }
});

dbTest('a full-but-UNCORDONED host pages on disk ONLY — never as a cordon', async () => {
  // The mutation-killer for the split. The sibling test below uses a host_reset
  // host, which the terminal-reason filter excludes no matter what the query
  // says — so it cannot, on its own, detect a re-conflation. This host is at
  // 94% and NOT cordoned at all: fold the disk clause back into the cordon
  // query and cordonedOrDiskCrit goes to 1 and this fails immediately.
  const id = `host_diskonly_${Date.now()}`;
  const total = 7_000_000_000_000;
  await pg!`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
                               cpu_allocated, ram_allocated_mb, disk_allocated_gb, last_heartbeat, metadata)
            VALUES (${id}, 'eu-west', 'nl-ams-2', '10.0.0.95', 'ready', 240, 386303, 3000, 0, 0, 0, now(),
                    jsonb_build_object('diskUsage', jsonb_build_object(
                                         'fsTotalBytes', ${total}::bigint,
                                         'fsAvailBytes', ${Math.round(total * 0.06)}::bigint)))`;
  try {
    const g = await gather(pg!, readConfig({}));
    expect(g.metrics.diskCritical, '94% full must page on disk').toBeGreaterThan(0);
    expect(g.metrics.cordonedOrDiskCrit, 'a host nobody cordoned is NOT a cordon').toBe(0);

    const alerts = evaluate(g.metrics, readConfig({}), Number.MAX_SAFE_INTEGER, g.cordonedDetail);
    const disk = alerts.find((a) => a.key === 'host_disk_critical');
    expect(disk, 'the disk page must fire').toBeDefined();
    // The message must name the actual hazard, not "cordoned or >92%".
    expect(disk!.message).toContain('92% disk');
    expect(disk!.message.toLowerCase()).not.toContain('cordon');
    expect(alerts.map((a) => a.key)).not.toContain('host_cordoned');
  } finally {
    await pg!`DELETE FROM hosts WHERE id = ${id}`;
  }
});

dbTest('the >92% disk limb alerts SEPARATELY from the cordon limb', async () => {
  // Until 2026-08-07 one metric drove one page reading "auto-cordoned OR >92%
  // disk-used" — an operator woken at 06:00 could not tell which had happened,
  // and a deliberate cordon read as a disk emergency. They are now two metrics
  // and two messages.
  //
  // This host is the case that proves they are independent: 94% used AND a
  // host_reset cordon, which is a TERMINAL reason the cordon page deliberately
  // suppresses (it needs an operator, so it would otherwise page forever).
  // The disk hazard must still fire on its own, and the suppressed cordon must
  // stay silent — neither limb may borrow the other's trigger.
  const id = `host_diskcrit_${Date.now()}`;
  const total = 7_000_000_000_000;
  await pg!`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
                               cpu_allocated, ram_allocated_mb, disk_allocated_gb, last_heartbeat, metadata)
            VALUES (${id}, 'eu-west', 'nl-ams-2', '10.0.0.94', 'ready', 240, 386303, 3000, 0, 0, 0, now(),
                    jsonb_build_object('cordoned','true','cordonReason','host_reset',
                                       'autoDrainedAt', now()::text,
                                       'diskUsage', jsonb_build_object(
                                         'fsTotalBytes', ${total}::bigint,
                                         'fsAvailBytes', ${Math.round(total * 0.06)}::bigint)))`;
  try {
    const g = await gather(pg!, readConfig({}));
    expect(g.metrics.diskCritical, 'a 94%-full host must page on disk').toBeGreaterThan(0);
    expect(g.metrics.cordonedOrDiskCrit, 'a suppressed host_reset cordon must NOT page').toBe(0);

    // And the two produce distinct, self-explanatory messages.
    const keys = evaluate(g.metrics, readConfig({}), Number.MAX_SAFE_INTEGER, g.cordonedDetail).map((x) => x.key);
    expect(keys).toContain('host_disk_critical');
    expect(keys).not.toContain('host_cordoned');
  } finally {
    await pg!`DELETE FROM hosts WHERE id = ${id}`;
  }
});
