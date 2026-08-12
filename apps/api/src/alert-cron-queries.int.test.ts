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

import { test, expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeTemplate, makeHost } from './test/factories';
import { gather, readConfig, evaluate, markCordonsAnnounced, markBuildFailuresAnnounced } from '../scripts/alert-cron';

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

dbTest('a RESET-cordoned host stops alerting once it has been announced', async () => {
  // node-2's CPU throws fatal cache errors. The reconciler cordoned it (sticky,
  // operator-clears-after-RMA) and drained it — and then this alert fired every
  // 2-minute tick, forever, with nothing left for anyone to do. An alert that
  // repeats after the response has happened trains people to ignore it, which
  // costs more than the signal it carries.
  //
  // The original fix keyed on the REASON (host_reset AND autoDrainedAt), which
  // only covered the drained case. 2026-08-07 proved that too narrow: a
  // host_reset cordon with NO autoDrainedAt — what the decayed-/dev guard
  // writes — sailed straight past it and paged for a day and a half. The rule
  // is now about ANNOUNCEMENT, not reason, so it holds for every cordon.
  const id = `host_terminal_${Date.now()}`;
  await pg!`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
                               cpu_allocated, ram_allocated_mb, disk_allocated_gb, last_heartbeat, metadata)
            VALUES (${id}, 'eu-west', 'nl-ams-2', '10.0.0.91', 'ready', 240, 386303, 3000, 0, 0, 0, now(),
                    jsonb_build_object('cordoned','true','cordonReason','host_reset',
                                       'autoDrainedAt', now()::text))`;
  try {
    const g = await gather(pg!, readConfig({}));
    expect(g.failed).toEqual([]);
    expect(g.metrics.cordonedOrDiskCrit, 'the first sighting is news').toBeGreaterThan(0);

    await markCordonsAnnounced(pg!, new Date());
    const g2 = await gather(pg!, readConfig({}));
    expect(g2.metrics.cordonedOrDiskCrit, 'and then it stops, for ever').toBe(0);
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

// Every path that LIFTS a cordon must drop the announce marker with it, or the
// host stays permanently silent the next time it is cordoned — a far worse
// failure than a duplicate page. Source-guarded because each lives in a
// different subsystem and the int suite cannot drive all three.
dbTest('a tenant retrying a broken Dockerfile cannot fake a melting host', async () => {
  // host_error_spike fires at 8 error events from one host in 5 minutes and
  // says "host melting down — e.g. an archive/backup storm". recurring_failure
  // fires at 20/hour. Both count severity='error' host_events.
  //
  // build_failed_terminal used to be severity='error' unconditionally, so a
  // tenant hammering deploy on a Dockerfile with a typo would have paged us
  // claiming their host was melting down. Their failures are 'warn' now: still
  // in the timeline, invisible to fleet-health alerting.
  const hostId = await makeHost(pg!, { state: 'ready' });
  // Measure the DELTA: this suite shares a database, so other fixtures may have
  // left error events behind. What must hold is that OUR twelve add nothing.
  const before = await gather(pg!, readConfig({}));
  try {
    for (let i = 0; i < 12; i++) {
      await pg!`INSERT INTO host_events (id, host_id, kind, severity, message, ts)
                VALUES (${`he_warn_${Date.now()}_${i}`}, ${hostId}, 'build_failed_terminal', 'warn',
                        ${'template.build_from_context: build failed after 1 attempt(s) (terminal — not retried)'},
                        now())`;
    }
    const cfg = readConfig({});
    const g = await gather(pg!, cfg);
    expect(g.metrics.hostErrorSpike, '12 tenant build failures must not read as a melting host')
      .toBe(before.metrics.hostErrorSpike);
    expect(g.metrics.recurringFailure, 'nor as a recurring fleet failure')
      .toBe(before.metrics.recurringFailure);
    expect(evaluate(g.metrics, cfg, Number.MAX_SAFE_INTEGER, g.cordonedDetail).map((a) => a.key))
      .not.toContain('host_error_spike');

    // But a genuine HOST-HEALTH error on the same host still spikes.
    //
    // Deliberately a self_test_fail, not a build failure: build_failed_terminal
    // is a per-sandbox WORKLOAD outcome and is now excluded from fleet health by
    // HOST_HEALTH_KINDS — which is the whole point. The old version of this test
    // used it and would have kept passing while a tenant's builds still counted
    // as the host melting down.
    for (let i = 0; i < 12; i++) {
      await pg!`INSERT INTO host_events (id, host_id, kind, severity, message, ts)
                VALUES (${`he_err_${Date.now()}_${i}`}, ${hostId}, 'self_test_fail', 'error',
                        ${'host self-test failed: TAP create returned EPERM'}, now())`;
    }
    const g2 = await gather(pg!, cfg);
    expect(g2.metrics.hostErrorSpike, 'our own errors must still spike')
      .toBeGreaterThan(before.metrics.hostErrorSpike);
    expect(g2.metrics.hostErrorSpike).toBeGreaterThanOrEqual(8);
  } finally {
    await pg!`DELETE FROM host_events WHERE host_id = ${hostId}`;
    await pg!`DELETE FROM hosts WHERE id = ${hostId}`;
  }
});

dbTest('THE 14:05 INCIDENT: a tenant\'s broken Dockerfile does NOT page us', async () => {
  // Verbatim from prod. The tenant ran `pnpm install` on node:22-bookworm-slim,
  // which has no pnpm. Their bug, their build, their fix — and it paged us as a
  // production critical.
  const RUN_STEP_FAILURE = [
    '[1/2] STEP 1/5: FROM node:22-bookworm-slim AS build',
    '[1/2] STEP 4/5: RUN ["sh","-lc","pnpm install --frozen-lockfile"]',
    '/usr/bin/sh: 1: pnpm: not found',
    'Error: building at STEP "RUN sh -lc pnpm install": while running runtime: exit status 127',
  ].join('\n');
  // ...whereas THIS is ours: podman could not create the build container at all,
  // because the host was missing unqualified-search-registries.
  const OUR_CONFIG_FAILURE = [
    'STEP 1/7: FROM nginx:1.27-alpine',
    'Error: creating build container: short-name "nginx:1.27-alpine" did not resolve to an alias',
    '[build failed] podman build: exit status 125',
  ].join('\n');

  const theirs = await makeTemplate(pg!, { id: `tpl_theirs_${Date.now()}`, state: 'failed' });
  const ours = await makeTemplate(pg!, { id: `tpl_ours_${Date.now()}`, state: 'failed' });
  try {
    await pg!`UPDATE templates SET build_logs = ${RUN_STEP_FAILURE} WHERE id = ${theirs}`;
    const cfg = readConfig({});

    await pg!`UPDATE templates SET build_logs = ${'x'} WHERE id = ${ours}`;   // not yet the real log
    const onlyTheirs = await gather(pg!, cfg);
    // `ours` currently has an unclassified log, so it still counts; the point of
    // this first read is that THEIRS must never be the reason we page.
    await pg!`DELETE FROM templates WHERE id = ${ours}`;
    const g1 = await gather(pg!, cfg);
    expect(g1.metrics.failedBuilds, 'a tenant RUN-step failure must not page').toBe(0);
    expect(evaluate(g1.metrics, cfg, Number.MAX_SAFE_INTEGER, g1.cordonedDetail).map((a) => a.key))
      .not.toContain('build_failed');
    expect(onlyTheirs).toBeDefined();

    // But OUR config failure must still page, loudly.
    const ours2 = await makeTemplate(pg!, { id: `tpl_ours2_${Date.now()}`, state: 'failed' });
    try {
      await pg!`UPDATE templates SET build_logs = ${OUR_CONFIG_FAILURE} WHERE id = ${ours2}`;
      const g2 = await gather(pg!, cfg);
      expect(g2.metrics.failedBuilds, 'podman exit 125 is OUR host config — it must page').toBeGreaterThan(0);
      expect(evaluate(g2.metrics, cfg, Number.MAX_SAFE_INTEGER, g2.cordonedDetail).map((a) => a.key))
        .toContain('build_failed');
    } finally {
      await pg!`DELETE FROM templates WHERE id = ${ours2}`;
    }
  } finally {
    await pg!`DELETE FROM templates WHERE id IN (${theirs}, ${ours})`;
    await pg!`DELETE FROM app_config WHERE key = 'alert.build_failed_watermark'`;
  }
});

dbTest('THE 14:01 INCIDENT: three failed builds page once, not every tick', async () => {
  // Real shape from 2026-08-07: three builds of one app failed inside a minute
  // (all `podman build: exit status 125`, a host missing
  // unqualified-search-registries). The 30-minute window then re-delivered the
  // identical critical every 2-minute tick until it rolled off.
  const tpls: string[] = [];
  try {
    for (let i = 0; i < 3; i++) {
      tpls.push(await makeTemplate(pg!, { id: `tpl_failwm_${Date.now()}_${i}`, state: 'failed' }));
    }
    const cfg = readConfig({});

    const g1 = await gather(pg!, cfg);
    expect(g1.metrics.failedBuilds, 'the first sighting must page').toBeGreaterThanOrEqual(3);
    expect(evaluate(g1.metrics, cfg, Number.MAX_SAFE_INTEGER, g1.cordonedDetail).map((a) => a.key))
      .toContain('build_failed');

    // delivery succeeded → watermark advances
    expect(await markBuildFailuresAnnounced(pg!, cfg.buildWindowMin)).toBe(true);

    // the next 15 ticks — the window has NOT rolled off, but nothing is new
    for (let tick = 1; tick <= 15; tick++) {
      const g = await gather(pg!, cfg);
      expect(g.metrics.failedBuilds, `tick ${tick} must count nothing new`).toBe(0);
      expect(evaluate(g.metrics, cfg, Number.MAX_SAFE_INTEGER, g.cordonedDetail).map((a) => a.key))
        .not.toContain('build_failed');
    }

    // a genuinely NEW failure still pages immediately
    tpls.push(await makeTemplate(pg!, { id: `tpl_failwm_${Date.now()}_new`, state: 'failed' }));
    const g2 = await gather(pg!, cfg);
    expect(g2.metrics.failedBuilds, 'a new failure is new information').toBeGreaterThan(0);
  } finally {
    for (const id of tpls) await pg!`DELETE FROM templates WHERE id = ${id}`;
    await pg!`DELETE FROM app_config WHERE key = 'alert.build_failed_watermark'`;
  }
});

dbTest('an UNDELIVERED build alert does not advance the watermark', async () => {
  let id = '';
  try {
    id = await makeTemplate(pg!, { id: `tpl_undeliv_${Date.now()}`, state: 'failed' });
    const cfg = readConfig({});
    // markBuildFailuresAnnounced is never called (delivery failed), so every
    // cycle must keep reporting it.
    for (const label of ['1st', '2nd']) {
      const g = await gather(pg!, cfg);
      expect(g.metrics.failedBuilds, `${label} cycle, undelivered → still counted`).toBeGreaterThan(0);
    }
  } finally {
    await pg!`DELETE FROM templates WHERE id = ${id}`;
  }
});

test('every uncordon path clears cordonAlertedAt', async () => {
  const files = ['src/reconciler.ts', 'src/hostHealth.ts', 'src/probation.ts'];
  for (const f of files) {
    const src = await Bun.file(f).text();
    const lifts = src.split('\n').filter((l) => l.includes("- 'cordoned'"));
    expect(lifts.length, `${f} must still lift cordons`).toBeGreaterThan(0);
    for (const line of lifts) {
      expect(line, `${f}: this uncordon drops 'cordoned' but keeps the announce marker`)
        .toContain("- 'cordonAlertedAt'");
    }
  }
});

dbTest('a cordon pages ONCE, not every run until a person acts', async () => {
  // 51.159.221.6 was cordoned 2026-08-06 13:46 for a decayed /dev and re-paged
  // every ~2 minutes for over a day. The old suppression was
  //   NOT (cordonReason = 'host_reset' AND autoDrainedAt IS NOT NULL)
  // which only bites when autoDrainedAt is set — so a host_reset cordon
  // WITHOUT it (exactly what the /dev guard writes) paged for ever.
  const id = `host_once_${Date.now()}`;
  await pg!`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
                               cpu_allocated, ram_allocated_mb, disk_allocated_gb, last_heartbeat, metadata)
            VALUES (${id}, 'eu-west', 'nl-ams-2', '10.0.0.97', 'ready', 240, 386303, 3000, 0, 0, 0, now(),
                    jsonb_build_object('cordoned','true','cordonReason','host_reset'))`;
  try {
    // 1st run: it is news.
    const g1 = await gather(pg!, readConfig({}));
    expect(g1.metrics.cordonedOrDiskCrit, 'a fresh cordon must page').toBeGreaterThan(0);

    // delivery succeeded → stamp
    expect(await markCordonsAnnounced(pg!, new Date())).toBeGreaterThan(0);

    // 2nd and 3rd runs: same latched state, no new information.
    for (const label of ['2nd', '3rd']) {
      const g = await gather(pg!, readConfig({}));
      expect(g.metrics.cordonedOrDiskCrit, `${label} run must stay silent`).toBe(0);
      expect(evaluate(g.metrics, readConfig({}), Number.MAX_SAFE_INTEGER, g.cordonedDetail)
        .map((a) => a.key)).not.toContain('host_cordoned');
    }

    // Lifting the cordon drops the marker, so a NEW cordon is news again.
    await pg!`UPDATE hosts SET metadata = (COALESCE(metadata,'{}'::jsonb)
                - 'cordoned' - 'cordonReason' - 'cordonedAt' - 'cordonAlertedAt') WHERE id = ${id}`;
    await pg!`UPDATE hosts SET metadata = COALESCE(metadata,'{}'::jsonb)
                || jsonb_build_object('cordoned','true','cordonReason','edge_down') WHERE id = ${id}`;
    const g4 = await gather(pg!, readConfig({}));
    expect(g4.metrics.cordonedOrDiskCrit, 'a re-cordon is a NEW episode').toBeGreaterThan(0);
  } finally {
    await pg!`DELETE FROM hosts WHERE id = ${id}`;
  }
});

dbTest('an UNANNOUNCED cordon is never silenced by a failed delivery', async () => {
  // markCordonsAnnounced runs only after the post succeeds. If it never runs,
  // the next cycle must still page — silence must not be bought by a failure.
  const id = `host_undeliv_${Date.now()}`;
  await pg!`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
                               cpu_allocated, ram_allocated_mb, disk_allocated_gb, last_heartbeat, metadata)
            VALUES (${id}, 'eu-west', 'nl-ams-2', '10.0.0.98', 'ready', 240, 386303, 3000, 0, 0, 0, now(),
                    jsonb_build_object('cordoned','true','cordonReason','probation'))`;
  try {
    for (const label of ['1st', '2nd']) {
      const g = await gather(pg!, readConfig({}));
      expect(g.metrics.cordonedOrDiskCrit, `${label} run, undelivered → must still page`).toBeGreaterThan(0);
    }
  } finally {
    await pg!`DELETE FROM hosts WHERE id = ${id}`;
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
  // host_reset cordon that has ALREADY been announced (cordonAlertedAt set), so
  // the cordon limb is legitimately silent. The disk hazard must still fire on
  // its own — neither limb may borrow the other's trigger.
  const id = `host_diskcrit_${Date.now()}`;
  const total = 7_000_000_000_000;
  await pg!`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
                               cpu_allocated, ram_allocated_mb, disk_allocated_gb, last_heartbeat, metadata)
            VALUES (${id}, 'eu-west', 'nl-ams-2', '10.0.0.94', 'ready', 240, 386303, 3000, 0, 0, 0, now(),
                    jsonb_build_object('cordoned','true','cordonReason','host_reset',
                                       'autoDrainedAt', now()::text,
                                       'cordonAlertedAt', now()::text,
                                       'diskUsage', jsonb_build_object(
                                         'fsTotalBytes', ${total}::bigint,
                                         'fsAvailBytes', ${Math.round(total * 0.06)}::bigint)))`;
  try {
    const g = await gather(pg!, readConfig({}));
    expect(g.metrics.diskCritical, 'a 94%-full host must page on disk').toBeGreaterThan(0);
    expect(g.metrics.cordonedOrDiskCrit, 'an ALREADY-ANNOUNCED cordon must NOT page again').toBe(0);

    // And the two produce distinct, self-explanatory messages.
    const keys = evaluate(g.metrics, readConfig({}), Number.MAX_SAFE_INTEGER, g.cordonedDetail).map((x) => x.key);
    expect(keys).toContain('host_disk_critical');
    expect(keys).not.toContain('host_cordoned');
  } finally {
    await pg!`DELETE FROM hosts WHERE id = ${id}`;
  }
});

// A command waiting on a DOWN host is not "the queue backing up".
//
// 2026-08-12, measured: a host roll restarted the three agents at 13:25:46 /
// 13:31:09 / 13:36:18. A sandbox.backup enqueued for 51.158.248.121 at 13:22:05
// sat unpicked while that agent was down, and was picked at 13:25:52 — SIX
// SECONDS after it returned, having waited 227s. Exactly one command in 90
// minutes waited over 60s, and it waited precisely as long as its host was
// absent. queue_backlog paged for a DELIBERATE maintenance action, and for an
// incident silentHosts already owns.
const QB = 'sbx_qbacklog_';
const QH_UP = 'host_qbacklog_up';
const QH_DOWN = 'host_qbacklog_down';

async function pendingCmd(id: string, hostId: string | null) {
  await pg!`DELETE FROM host_commands WHERE id = ${id}`;
  // Same column set as makeHostCommand — max_attempts is NOT NULL and was the
  // omission CI caught.
  await pg!`
    INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, max_attempts)
    VALUES (${id}, ${hostId}, NULL, 'sandbox.backup', ${pg!.json({})}, 'pending',
            now() - interval '30 minutes', 1)`;
}

dbTest('a backlog on a DOWN host does not count — silentHosts owns that', async () => {
  const cfg = readConfig({});
  await pg!`DELETE FROM hosts WHERE id IN (${QH_UP}, ${QH_DOWN})`;
  await makeHost(pg!, { id: QH_UP, state: 'ready' });
  await makeHost(pg!, { id: QH_DOWN, state: 'ready' });
  // One host heartbeating, one silent well past the threshold.
  await pg!`UPDATE hosts SET last_heartbeat = now() WHERE id = ${QH_UP}`;
  await pg!`UPDATE hosts SET last_heartbeat = now() - interval '60 minutes' WHERE id = ${QH_DOWN}`;

  const before = (await gather(pg!, cfg)).metrics.queueBacklog;

  // THE ROLL SHAPE: pending on a host that is down.
  await pendingCmd(`${QB}down`, QH_DOWN);
  expect((await gather(pg!, cfg)).metrics.queueBacklog).toBe(before);

  // A REAL backlog: the host is up and still not draining.
  await pendingCmd(`${QB}up`, QH_UP);
  expect((await gather(pg!, cfg)).metrics.queueBacklog).toBe(before + 1);

  // An ORPHAN (no host) still counts — nobody will ever pick it up.
  await pendingCmd(`${QB}orphan`, null);
  expect((await gather(pg!, cfg)).metrics.queueBacklog).toBe(before + 2);

  await pg!`DELETE FROM host_commands WHERE id LIKE ${QB + '%'}`;
  await pg!`DELETE FROM hosts WHERE id IN (${QH_UP}, ${QH_DOWN})`;
});
