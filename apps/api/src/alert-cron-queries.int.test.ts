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
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeTemplate, makeHost, makeHostCommand, makeOrg, makeSandbox, cleanupOrg } from './test/factories';
import { newCommitId, newMountId, newVolumeId } from './vol/paths';
import { buildLogsForCompletion, isTenantBuildFault, NO_RAILPACK_HOST } from './buildRetry';
import { gather, readConfig, evaluate, markCordonsAnnounced, markBuildFailuresAnnounced, trackGuestDiskFull } from '../scripts/alert-cron';

let pg: ReturnType<typeof postgres> | null = null;

beforeAll(async () => { if (DB_READY) pg = intPg(); });
afterAll(async () => {
  if (!pg) return;
  // The restorable-destroyed fixtures below own an org + template; drop them so
  // the shared dev DB does not accumulate a fixture the next suite treats as live.
  await pg`DELETE FROM sandbox_deletions WHERE sandbox_id LIKE ${'sbx_rdestroyed_%'}`;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${'sbx_rdestroyed_%'}`;
  if (rdTpl) await pg`DELETE FROM templates WHERE id = ${rdTpl}`;
  if (rdOrg) await cleanupOrg(pg, rdOrg);
  await pg.end();
});

dbTest('a CAS sweep gone quiet reads from its report row; no row at all is quiet', async () => {
  const key = 'cas.gc.sweep_report';
  await pg!`DELETE FROM region_state WHERE key = ${key}`;
  const cfg = readConfig({});
  expect((await gather(pg!, cfg)).metrics.casSweepStaleSec).toBe(0);
  await pg!`INSERT INTO region_state (key, value, updated_at) VALUES (${key}, '{"v":1}'::jsonb, now() - interval '3 days')`;
  try {
    const { metrics } = await gather(pg!, cfg);
    expect(metrics.casSweepStaleSec).toBeGreaterThan(71 * 3600);
    expect(evaluate(metrics, cfg).map((a) => a.key)).toContain('cas_sweep_stale');
  } finally {
    await pg!`DELETE FROM region_state WHERE key = ${key}`;
  }
});

dbTest('every check executes against real Postgres', async () => {
  const g = await gather(pg!, readConfig({}));
  // The whole point: a query that does not type-check against the real schema
  // lands here, not in production.
  expect(g.failed).toEqual([]);
  expect(g.total).toBeGreaterThan(0);
});

// Two metrics are INVERTED: they count headroom rather than badness, so their
// alert fires when they go DOWN and their "check could not answer" value must
// therefore be +Infinity, not 0. Zero on an inverted metric would mean "no
// capacity at all" and page catastrophically on a run that measured nothing —
// which is precisely the trap diskDaysToValve was caught in before shipping.
//
// They are named here rather than the assertion being loosened for everyone:
// every OTHER metric must still be finite, and a new metric that quietly starts
// returning Infinity has to be added to this list deliberately.
const INVERTED_METRICS = new Set(['fleetSlots', 'diskDaysToValve']);

dbTest('every metric comes back a finite number', async () => {
  const g = await gather(pg!, readConfig({}));
  for (const [k, v] of Object.entries(g.metrics)) {
    if (INVERTED_METRICS.has(k)) {
      // Infinity is the legitimate "not known" reading; NaN and undefined are not.
      expect(typeof v === 'number' && !Number.isNaN(v), `inverted metric ${k} must be a number`).toBe(true);
      expect(v as number, `inverted metric ${k} must never go negative`).toBeGreaterThanOrEqual(0);
      continue;
    }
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
    await pg!`DELETE FROM region_state WHERE key = 'alert.build_failed_watermark'`;
  }
});

/** How many more failed builds the alert counts with one that printed this and ended with this error. */
async function countedWith(error: string, printed = ''): Promise<number> {
  const count = async () => (await gather(pg!, readConfig({}))).metrics.failedBuilds;
  const before = await count();
  const id = await makeTemplate(pg!, { state: 'failed' });
  try {
    await pg!`UPDATE templates SET build_logs = ${buildLogsForCompletion(false, printed, error)}, build_phase = 'Building image' WHERE id = ${id}`;
    return await count() - before;
  } finally {
    await pg!`DELETE FROM templates WHERE id = ${id}`;
  }
}

dbTest('a build without a Dockerfile that failed by a step of its own does not page', async () => {
  for (const theirs of ['Railpack build failed: a step exited with status 1', 'Railpack build failed: No start command detected']) {
    expect(isTenantBuildFault(theirs, null), theirs).toBe(true);
    expect(await countedWith(theirs, '#9 RUN npm run build\n#9 1.2 sh: 1: vite: not found\n'), theirs).toBe(0);
    expect(await countedWith(theirs), `${theirs}, and nothing before it`).toBe(0);
  }
});

dbTest('a step that prints that a Railpack build failed silences nothing', async () => {
  const printed = '[build failed] Railpack build failed: a step exited with status 1';
  expect(await countedWith('railpack build: exit status 125', printed)).toBe(1);
  // The host ends its own error with the line that says most of what the build printed.
  expect(await countedWith(`podman build: exit status 125 — ERROR: ${printed}`, `ERROR: ${printed}`)).toBe(1);
});

dbTest('Railpack failing for a reason of ours still pages', async () => {
  for (const ours of ['railpack build: exit status 125', 'railpack plan: a download failed: exit status 75', 'railpack: import the image: exit status 125', NO_RAILPACK_HOST]) {
    expect(isTenantBuildFault(ours, null), ours).toBe(false);
    expect(await countedWith(ours, '#9 RUN npm run build\n'), ours).toBe(1);
  }
});

dbTest('a registry that wants a login does not page, however podman writes it; one that is down does', async () => {
  const error = 'podman build: exit status 125';
  for (const theirs of ['Requesting bearer token: invalid status code from registry 401 (Unauthorized)', 'Error: reading manifest 1 in r.io/a: authentication required',
    'Error: reading manifest 1 in r.io/a: errors:\ndenied: denied', 'Error: reading manifest 1 in r.io/a: received unexpected HTTP status: 403 Forbidden', 'Error: requested access to the resource is denied']) {
    expect(await countedWith(error, `${theirs}\n`), theirs).toBe(0);
  }
  for (const ours of ['Requesting bearer token: invalid status code from registry 503 (Service Unavailable)', 'denied: no',
    // The owner's own words in an instruction, echoed before it ran, decide nothing; what came after it does.
    'STEP 3/9: RUN login || echo "unauthorized: authentication required"', 'FROM a\n  [1/2] STEP 3/9: RUN echo "requested access to the resource is denied"\nok']) expect(await countedWith(error, `${ours}\n`), ours).toBe(1);
  expect(await countedWith(error, 'STEP 1/2: FROM r.io/a:1\nError: reading manifest 1 in r.io/a: authentication required\nSTEP 2/2: RUN true\n')).toBe(0);
});

dbTest('a build that was cancelled does not page', async () => {
  // By the route itself: nothing else writes what the alert goes by.
  const { templatesRoute } = await import('./api/templates');
  const org = await makeOrg(pg!);
  const id = await makeTemplate(pg!, { state: 'building' });
  const api = new Hono<{ Variables: { auth: any } }>()
    .use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org }); await next(); })
    .route('/', templatesRoute);
  const count = async () => (await gather(pg!, readConfig({}))).metrics.failedBuilds;
  try {
    await pg!`UPDATE templates SET org_id = ${org}, build_phase = 'Building image' WHERE id = ${id}`;
    const before = await count();
    expect(await (await api.request(`/${id}/cancel`, { method: 'POST' })).json()).toMatchObject({ state: 'failed', cancelled: true });
    expect(await count()).toBe(before);
  } finally {
    await pg!`DELETE FROM templates WHERE id = ${id}`;
    await cleanupOrg(pg!, org);
  }
});

dbTest('a build that printed the note of a cancel and then failed for a reason of ours still pages', async () => {
  const note = '[cancel] build cancelled by user — process killed on the host; template is now deletable.';
  expect(await countedWith('podman build: exit status 125', note)).toBe(1);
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
    await pg!`DELETE FROM region_state WHERE key = 'alert.build_failed_watermark'`;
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

dbTest('a backlog on a DOWN host does not count — silentHosts owns that', async () => {
  const cfg = readConfig({});
  await pg!`DELETE FROM hosts WHERE id IN (${QH_UP}, ${QH_DOWN})`;
  await makeHost(pg!, { id: QH_UP, state: 'ready' });
  await makeHost(pg!, { id: QH_DOWN, state: 'ready' });
  // One host heartbeating, one silent well past the threshold.
  await pg!`UPDATE hosts SET last_heartbeat = now() WHERE id = ${QH_UP}`;
  await pg!`UPDATE hosts SET last_heartbeat = now() - interval '60 minutes' WHERE id = ${QH_DOWN}`;

  const old = new Date(Date.now() - 30 * 60_000);
  const before = (await gather(pg!, cfg)).metrics.queueBacklog;

  // THE ROLL SHAPE: pending on a host that is down. Must NOT count.
  await makeHostCommand(pg!, { hostId: QH_DOWN }, {
    id: `${QB}down`, op: 'sandbox.backup', status: 'pending', createdAt: old });
  expect((await gather(pg!, cfg)).metrics.queueBacklog).toBe(before);

  // A REAL backlog: the host is up and still not draining. Must count.
  await makeHostCommand(pg!, { hostId: QH_UP }, {
    id: `${QB}up`, op: 'sandbox.backup', status: 'pending', createdAt: old });
  expect((await gather(pg!, cfg)).metrics.queueBacklog).toBe(before + 1);

  await pg!`DELETE FROM host_commands WHERE id LIKE ${QB + '%'}`;
  await pg!`DELETE FROM hosts WHERE id IN (${QH_UP}, ${QH_DOWN})`;
});

// 2026-09-26: two unarchives each held one of the heavy gate's two slots and
// waited on the other. The host claimed everything and finished nothing.
const HS = 'cmd_heavystall_';

dbTest('an UP host that finishes none of its heavy work is wedged; one still finishing is not', async () => {
  const cfg = readConfig({});
  const host = await makeHost(pg!, { state: 'ready' });
  await pg!`UPDATE hosts SET last_heartbeat = now() WHERE id = ${host}`;
  const stalled = async () => (await gather(pg!, cfg)).metrics.heavyStalledHosts;
  let n = 0;
  const inFlight = async (count: number) => {
    for (let i = 0; i < count; i++)
      await makeHostCommand(pg!, { hostId: host }, { id: `${HS}${n++}`, op: 'sandbox.unarchive', status: 'in_progress' });
    await pg!`UPDATE host_commands SET picked_at = now() - interval '20 minutes' WHERE id LIKE ${HS + '%'}`;
  };
  try {
    const before = await stalled();
    // Two long ops holding the two slots: slow, not wedged.
    await inFlight(2);
    expect(await stalled()).toBe(before);
    // A third waits on the gate while nothing finishes: wedged.
    await inFlight(1);
    expect(await stalled()).toBe(before + 1);
    // The same depth on a host that IS finishing heavy work is a queue draining.
    await makeHostCommand(pg!, { hostId: host }, {
      id: `${HS}done`, op: 'sandbox.create', status: 'done', finishedAt: new Date() });
    expect(await stalled()).toBe(before);
  } finally {
    await pg!`DELETE FROM host_commands WHERE id LIKE ${HS + '%'}`;
    await pg!`DELETE FROM hosts WHERE id = ${host}`;
  }
});

// ── 2026-08-13: nothing watched whether backups were actually HAPPENING ──────
//
// Every check above watches the MACHINERY — hosts, queues, commands, builds.
// None watched the outcome the machinery exists for. So 12 running customer
// sandboxes sat excluded from backup (worst: 4.81 days) with every check green
// and correct throughout, and it took a hand-written query to find them.
//
// The hard part is the threshold, because a host legitimately runs a backup
// DEFICIT: measured on prod, demand is 27-37 backups/h per host against
// 14.6-33.7/h achieved, so "older than backup_interval_min" is true of much of
// the fleet much of the time and would page continuously. See BACKUP_STALE_MIN
// for the derivation of 6 h — achieved round trip (1.85 h) plus the longest
// observed drain stall (1.15 h), doubled.

/** A running sandbox whose newest off-host copy is `ageMin` minutes old. */
// startedMin is how long the sandbox has been RUNNING, and it defaults to the
// full age of the row because that is what every case below meant before the
// clock changed: a box that came up when it was created and never stopped.
//
// It is set EXPLICITLY rather than left NULL. Measured on prod: 81 running
// sandboxes, 0 with a NULL started_at and 0 with started_at < created_at — so a
// fixture that leaves it NULL exercises only the COALESCE fallback and would
// have passed every assertion in this file while the real column went untested.
// That is the same fixture defect as the 32-char SHAs in casGC's suite.
async function staleSbx(
  rel: { orgId: string; templateId: string; hostId: string },
  o: { ageMin: number; never?: boolean; set?: string; startedMin?: number },
): Promise<string> {
  const id = await makeSandbox(pg!, rel, { state: 'running' });
  await pg!`UPDATE sandboxes
               SET created_at          = now() - make_interval(mins => ${o.ageMin + 60}),
                   started_at          = now() - make_interval(mins => ${o.startedMin ?? o.ageMin + 60}),
                   last_backup_at      = ${o.never ? null : pg!`now() - make_interval(mins => ${o.ageMin})`},
                   backup_interval_min = 60,
                   backup_state        = 'pending'
             WHERE id = ${id}`;
  if (o.set) await pg!.unsafe(`UPDATE sandboxes SET ${o.set} WHERE id = '${id}'`);
  return id;
}

async function backupFixture(): Promise<{ orgId: string; templateId: string; hostId: string }> {
  return {
    orgId: await makeOrg(pg!),
    templateId: await makeTemplate(pg!),
    hostId: await makeHost(pg!, { state: 'ready' }),
  };
}

async function dropFixture(f: { orgId: string; templateId: string; hostId: string }): Promise<void> {
  await pg!`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN
              (SELECT id FROM sandboxes WHERE org_id = ${f.orgId})`;
  await pg!`DELETE FROM sandboxes WHERE org_id = ${f.orgId}`;
  await pg!`DELETE FROM templates WHERE id = ${f.templateId}`;
  await pg!`DELETE FROM hosts WHERE id = ${f.hostId}`;
  await cleanupOrg(pg!, f.orgId);
}

dbTest('normal per-host lag does NOT page, a truly stale sandbox does', async () => {
  const f = await backupFixture();
  try {
    const before = (await gather(pg!, readConfig({}))).metrics.staleBackups;

    // 111 min: the worst round trip measured on prod (27 running sandboxes on
    // ams-2 ÷ 14.6 achieved backups/h). This is the deficit the alert must
    // tolerate — an "older than backup_interval_min" check pages on it.
    await staleSbx(f, { ageMin: 111 });
    expect((await gather(pg!, readConfig({}))).metrics.staleBackups).toBe(before);

    // 4.81 days: the worst of the 12 wedged prod rows.
    await staleSbx(f, { ageMin: Math.round(4.81 * 24 * 60) });
    const g = await gather(pg!, readConfig({}));
    expect(g.failed).toEqual([]);
    expect(g.metrics.staleBackups).toBe(before + 1);
    expect(evaluate(g.metrics, readConfig({})).find((a) => a.key === 'backup_stale')?.severity)
      .toBe('critical');
  } finally {
    await dropFixture(f);
  }
});

dbTest('a sandbox that has NEVER been backed up counts, measured from created_at', async () => {
  // The worst case, and the one a `last_backup_at IS NOT NULL` filter drops: no
  // copy of this sandbox exists anywhere in the world.
  const f = await backupFixture();
  try {
    const before = (await gather(pg!, readConfig({}))).metrics.staleBackups;
    await staleSbx(f, { ageMin: 3000, never: true });
    expect((await gather(pg!, readConfig({}))).metrics.staleBackups).toBe(before + 1);
  } finally {
    await dropFixture(f);
  }
});

dbTest('sandboxes the platform never backs up are not counted as unprotected', async () => {
  // interval 0 is an explicit opt-out and pool boxes are disposable — both are
  // excluded from claimDueBackups, so paging about them would page about a
  // decision we made on purpose. Stopped and deleted rows have no live guest.
  const f = await backupFixture();
  const old = Math.round(4.81 * 24 * 60);
  try {
    const before = (await gather(pg!, readConfig({}))).metrics.staleBackups;
    await staleSbx(f, { ageMin: old, set: 'backup_interval_min = 0' });
    await staleSbx(f, { ageMin: old, set: `metadata = '{"pool":"true"}'::jsonb` });
    await staleSbx(f, { ageMin: old, set: `state = 'stopped'` });
    await staleSbx(f, { ageMin: old, set: 'deleted_at = now()' });
    expect((await gather(pg!, readConfig({}))).metrics.staleBackups).toBe(before);
  } finally {
    await dropFixture(f);
  }
});

/** A volume mounted on `sandboxId` at `path`, as the vold attach writes it. */
async function volumeMount(f: { orgId: string; hostId: string }, sandboxId: string, path: string): Promise<{ volumeId: string; mountId: string }> {
  const volumeId = newVolumeId();
  const head = newCommitId();
  const mountId = newMountId();
  const sha = (c: string) => c.repeat(64);
  await pg!`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
              gateway_host_id, vol_format, commit_seq, mount_path, attached_to)
            VALUES (${volumeId}, ${f.orgId}, ${volumeId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 10, ${10 * 1024 ** 3}, ${'f'.repeat(64)},
                    ${f.hostId}, 1, 1, ${path}, ${sandboxId})`;
  await pg!`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
            VALUES (${head}, ${volumeId}, ${f.orgId}, 1, true, 'init', 'system', ${sha('a')}, ${sha('b')}, ${10 * 1024 ** 3}, true)`;
  await pg!`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${volumeId}`;
  await pg!`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, state, base_commit_id, mounted_commit_id)
            VALUES (${mountId}, ${volumeId}, ${f.orgId}, ${sandboxId}, ${f.hostId}, ${path}, 'mounted', ${head}, ${head})`;
  return { volumeId, mountId };
}

async function dropVolumes(orgId: string): Promise<void> {
  await pg!`DELETE FROM volume_mounts WHERE org_id = ${orgId}`;
  await pg!`UPDATE volumes SET head_commit_id = NULL WHERE org_id = ${orgId}`;
  await pg!`DELETE FROM volume_commits WHERE org_id = ${orgId}`;
  await pg!`DELETE FROM volumes WHERE org_id = ${orgId}`;
}

dbTest('a sandbox whose root disk is a live volume is not counted as unprotected', async () => {
  // claimDueBackups never backs one up: its root volume commits continuously
  // and is the off-host copy. Prod 2026-11-05: the only "stale" sandbox was
  // one, paging hourly, and its detail query read all 27,569 of its commands
  // every 2 minutes. The guard is the scheduler's own clause: a LIVE mount at
  // '/'. A data volume elsewhere does not protect the rootfs, and a root mount
  // that has been unmounted no longer does either.
  const f = await backupFixture();
  const old = Math.round(4.81 * 24 * 60);
  try {
    const before = (await gather(pg!, readConfig({}))).metrics.staleBackups;

    const rootBox = await staleSbx(f, { ageMin: old, never: true });
    const root = await volumeMount(f, rootBox, '/');
    let g = await gather(pg!, readConfig({}));
    expect(g.failed).toEqual([]);
    expect(g.metrics.staleBackups).toBe(before);
    expect(g.staleBackupDetail).not.toContain(rootBox);

    const dataBox = await staleSbx(f, { ageMin: old, never: true });
    await volumeMount(f, dataBox, '/work');
    g = await gather(pg!, readConfig({}));
    expect(g.metrics.staleBackups).toBe(before + 1);
    expect(g.staleBackupDetail).toContain(dataBox);

    await pg!`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE id = ${root.mountId}`;
    g = await gather(pg!, readConfig({}));
    expect(g.metrics.staleBackups).toBe(before + 2);
    expect(g.staleBackupDetail).toContain(rootBox);
  } finally {
    await dropVolumes(f.orgId);
    await dropFixture(f);
  }
});

// ── 2026-08-17: the clock charged a sandbox for the hours it spent STOPPED ────
//
// 12:02:02Z, one RUNNING sandbox reported unprotected. sbx_01KY6DGQ… had
// started at 12:00:10; its backup was created at 12:00:12 and finished at
// 12:02:46. The page landed 44 SECONDS BEFORE the backup it was complaining
// about completed, and claimed a 12-hour deficit for a box that had been
// running for 112 seconds — it was stopped for the other 11 hours, a scheduled
// 00:00/12:00 workload.
//
// What is at risk is WORK DONE SINCE THE LAST COPY, and a stopped sandbox does
// no work: its disk is at rest behind the stop-snapshot. Ageing on the backup
// alone charges it for time in which nothing could be lost.
//
// MEASURED over 7 days of host_commands — immutable, because last_backup_at is
// mutable and cannot answer a question about the past (the 2026-08-13
// torn-manifest trap):
//
//   12,972 backups, of which 155 began >6 h after the previous one finished
//   141 of those 155 — 91% — the sandbox was STOPPED in the gap (avg 22.0 h)
//    14 of those 155 the sandbox RAN the whole gap (avg 40.4 h)
//
// So the old clock was wrong 91% of the time it fired, and the 14 real ones
// must survive the fix.

dbTest('a sandbox that just started is NOT unprotected, however old its last backup', async () => {
  // The 2026-08-17 firing, reproduced: a 12-hour-old backup on a box that has
  // been running for two minutes. At most two minutes of work is at risk.
  const f = await backupFixture();
  try {
    const before = (await gather(pg!, readConfig({}))).metrics.staleBackups;
    await staleSbx(f, { ageMin: 12 * 60, startedMin: 2 });
    const g = await gather(pg!, readConfig({}));
    expect(g.failed).toEqual([]);
    expect(g.metrics.staleBackups).toBe(before);
  } finally {
    await dropFixture(f);
  }
});

dbTest('a sandbox that RAN the whole gap still pages — the 14 real ones survive', async () => {
  // The other side, and the one that makes this a fix rather than a silencer.
  // A box running 20 h on a 12-h-old copy has 12 h of work on one disk. Under
  // GREATEST the started_at is older than the backup, so the backup wins and it
  // fires exactly as before.
  const f = await backupFixture();
  try {
    const before = (await gather(pg!, readConfig({}))).metrics.staleBackups;
    await staleSbx(f, { ageMin: 12 * 60, startedMin: 20 * 60 });
    const g = await gather(pg!, readConfig({}));
    expect(g.metrics.staleBackups).toBe(before + 1);
    expect(evaluate(g.metrics, readConfig({})).find((a) => a.key === 'backup_stale')?.severity)
      .toBe('critical');
  } finally {
    await dropFixture(f);
  }
});

dbTest('a long-running sandbox with a FRESH backup is not counted', async () => {
  // The other way to get this wrong, and the one a negative control caught:
  // ageing on started_at ALONE passes every other test in this file while
  // paging about a box backed up ten minutes ago, purely for having been up a
  // long time — which is most of the fleet. GREATEST is what makes a fresh copy
  // count; a bare started_at would page on 20 h of uptime regardless.
  const f = await backupFixture();
  try {
    const before = (await gather(pg!, readConfig({}))).metrics.staleBackups;
    await staleSbx(f, { ageMin: 10, startedMin: 20 * 60 });
    const g = await gather(pg!, readConfig({}));
    expect(g.failed).toEqual([]);
    expect(g.metrics.staleBackups).toBe(before);
  } finally {
    await dropFixture(f);
  }
});

dbTest('a NEVER-backed-up sandbox that just started is not counted either', async () => {
  // Deliberate, and the case most likely to look wrong. A row created 50 h ago
  // that has never been backed up but started 2 minutes ago holds 2 minutes of
  // work; the rest of its disk came off the stop-snapshot. The never-backed-up
  // case that DOES matter — created long ago and running ever since — is the
  // existing test above, and it still counts.
  const f = await backupFixture();
  try {
    const before = (await gather(pg!, readConfig({}))).metrics.staleBackups;
    await staleSbx(f, { ageMin: 3000, never: true, startedMin: 2 });
    expect((await gather(pg!, readConfig({}))).metrics.staleBackups).toBe(before);
  } finally {
    await dropFixture(f);
  }
});

dbTest('a NULL started_at falls back to created_at rather than excusing the sandbox', async () => {
  // Defensive. Prod has no NULLs today, but COALESCE(started_at, created_at)
  // must fail toward PAGING: a row whose start we cannot date is judged on its
  // full age, exactly as the old predicate did. The opposite default would make
  // one missing timestamp silently protect a sandbox forever.
  const f = await backupFixture();
  try {
    const before = (await gather(pg!, readConfig({}))).metrics.staleBackups;
    await staleSbx(f, { ageMin: Math.round(4.81 * 24 * 60), set: 'started_at = NULL' });
    expect((await gather(pg!, readConfig({}))).metrics.staleBackups).toBe(before + 1);
  } finally {
    await dropFixture(f);
  }
});

// backup_stale must say WHY a sandbox is unprotected when the host already knows.
//
// Prod 2026-09-17: a node-6 guest whose ext4 lost writes when the host disk hit
// 100% failed every sandbox.backup with the frozen-capture integrity refusal.
// That refusal cannot self-heal (e2fsck repairs only the throwaway clone), so
// every hourly chain failed identically and the page named only id/host/hours,
// which reads as a scheduler bug.
const FROZEN_REFUSAL =
  'backup rootfs integrity gate (FROZEN capture — this is real): refusing to upload '
  + '/var/platinum/data/backups/sbx_x.rootfs.ext4: e2fsck corrected structural damage: '
  + "Entry 'u364' in /w2 (4561) has deleted/unused inode 25072.  Clear? yes";

const HEADROOM_DEFERRAL =
  'backup deferred (data disk headroom below floor): backup sbx_x: 12 GiB free, 3072 MiB needed, '
  + 'floor 5% = 42 GiB of 840 GiB — not adding bytes under running guests: data disk headroom below floor';

function hoursAgo(h: number, plusMs = 0): Date {
  return new Date(Date.now() - h * 3600_000 + plusMs);
}

dbTest('backup_stale carries the host refusal for a sandbox whose backup chains keep failing', async () => {
  const f = await backupFixture();
  try {
    const id = await staleSbx(f, { ageMin: 420 });
    for (const h of [5, 4, 3, 2, 1]) {
      await makeHostCommand(pg!, { hostId: f.hostId, sandboxId: id }, {
        op: 'sandbox.backup', status: 'failed', attempts: 3, maxAttempts: 3,
        createdAt: hoursAgo(h), finishedAt: hoursAgo(h, 35_000),
        // multi-line host output is collapsed to one line in the page
        errorMessage: FROZEN_REFUSAL.replace('Entry', '\n  Entry'),
      });
    }
    const cfg = readConfig({});
    const g = await gather(pg!, cfg);
    expect(g.failed).toEqual([]);
    expect(g.staleBackupDetail).toContain(`${id} (${f.hostId}, 7.0h running since last backup; 5 failed chain(s) since, last: `);
    expect(g.staleBackupDetail).toContain('FROZEN capture');
    expect(g.staleBackupDetail).toContain('e2fsck corrected structural damage');
    expect(g.staleBackupDetail).not.toContain('\n');
    const alert = evaluate(g.metrics, cfg, Number.MAX_SAFE_INTEGER, '', '', g.staleBackupDetail, '')
      .find((a) => a.key === 'backup_stale');
    expect(alert?.severity).toBe('critical');
    expect(alert!.message).toMatch(/FROZEN capture|e2fsck corrected structural damage/);
  } finally {
    await pg!`DELETE FROM host_commands WHERE host_id = ${f.hostId}`;
    await dropFixture(f);
  }
});

dbTest('a stale sandbox with no failed backup chain keeps the old detail element', async () => {
  const f = await backupFixture();
  try {
    const id = await staleSbx(f, { ageMin: 420 });
    const g = await gather(pg!, readConfig({}));
    expect(g.failed).toEqual([]);
    expect(g.staleBackupDetail).toContain(`${id} (${f.hostId}, 7.0h running since last backup)`);
  } finally {
    await dropFixture(f);
  }
});

dbTest('the failure reason counts only exhausted chains since the backup clock started', async () => {
  const f = await backupFixture();
  try {
    const id = await staleSbx(f, { ageMin: 420 });
    // Exhausted, but finished BEFORE the last good backup: already healed.
    await makeHostCommand(pg!, { hostId: f.hostId, sandboxId: id }, {
      op: 'sandbox.backup', status: 'failed', attempts: 3, maxAttempts: 3,
      createdAt: hoursAgo(8), finishedAt: hoursAgo(8, 35_000), errorMessage: FROZEN_REFUSAL,
    });
    // After it, but a chain still retrying — not a verdict yet.
    await makeHostCommand(pg!, { hostId: f.hostId, sandboxId: id }, {
      op: 'sandbox.backup', status: 'failed', attempts: 1, maxAttempts: 3,
      createdAt: hoursAgo(1), finishedAt: hoursAgo(1, 35_000), errorMessage: FROZEN_REFUSAL,
    });
    const g = await gather(pg!, readConfig({}));
    expect(g.failed).toEqual([]);
    expect(g.staleBackupDetail).toContain(`${id} (${f.hostId}, 7.0h running since last backup)`);
  } finally {
    await pg!`DELETE FROM host_commands WHERE host_id = ${f.hostId}`;
    await dropFixture(f);
  }
});

dbTest('a headroom deferral surfaces as the reason the same way', async () => {
  const f = await backupFixture();
  try {
    const id = await staleSbx(f, { ageMin: 420 });
    await makeHostCommand(pg!, { hostId: f.hostId, sandboxId: id }, {
      op: 'sandbox.backup', status: 'failed', attempts: 3, maxAttempts: 3,
      createdAt: hoursAgo(1), finishedAt: hoursAgo(1, 2_000), errorMessage: HEADROOM_DEFERRAL,
    });
    const g = await gather(pg!, readConfig({}));
    expect(g.failed).toEqual([]);
    expect(g.staleBackupDetail).toContain(
      `${id} (${f.hostId}, 7.0h running since last backup; 1 failed chain(s) since, last: backup deferred (data disk headroom below floor): `);
  } finally {
    await pg!`DELETE FROM host_commands WHERE host_id = ${f.hostId}`;
    await dropFixture(f);
  }
});

dbTest('an IN-FLIGHT backup does not excuse a real deficit', async () => {
  // The obvious second clause, deliberately not written. A sandbox that ran 20 h
  // without a copy is 20 h unprotected, and starting a backup does not
  // retroactively protect those hours — suppressing it would blind the alert at
  // the exact moment the deficit is being remedied. Pinned so nobody "finishes
  // the fix" by adding it.
  const f = await backupFixture();
  try {
    const before = (await gather(pg!, readConfig({}))).metrics.staleBackups;
    const id = await staleSbx(f, { ageMin: 12 * 60, startedMin: 20 * 60 });
    await makeHostCommand(pg!, { hostId: f.hostId, sandboxId: id }, { op: 'sandbox.backup', status: 'in_progress' });
    expect((await gather(pg!, readConfig({}))).metrics.staleBackups).toBe(before + 1);
  } finally {
    await dropFixture(f);
  }
});

dbTest('the count and the named detail agree under the new clock', async () => {
  // The two queries are one predicate, and the drift between them is its own
  // bug class. A body naming a box the headline does not count is how an
  // operator learns to distrust both.
  const f = await backupFixture();
  try {
    const g0 = await gather(pg!, readConfig({}));
    const justStarted = await staleSbx(f, { ageMin: 12 * 60, startedMin: 2 });
    const reallyStale = await staleSbx(f, { ageMin: 12 * 60, startedMin: 20 * 60 });
    const g = await gather(pg!, readConfig({}));
    expect(g.metrics.staleBackups).toBe(g0.metrics.staleBackups + 1);
    expect(g.staleBackupDetail).toContain(reallyStale);
    expect(g.staleBackupDetail).not.toContain(justStarted);
    // The number in the body is unprotected RUNNING time, not the backup's age:
    // 20 h since the box came up on a 12-h-old copy reads as 12 h, not 20 h.
    expect(g.staleBackupDetail).toMatch(new RegExp(`${reallyStale} \\(host_[^,]+, 1[12](\\.\\d)?h running since last backup\\)`));
  } finally {
    await dropFixture(f);
  }
});

dbTest('a longer backup_interval_min scales the threshold instead of paging hourly', async () => {
  // 6 h is the FLOOR (throughput-bound, so it must not shrink for a short
  // interval); above a 60-min interval the 6× multiple takes over. A sandbox
  // deliberately backed up every 4 h is judged against 24 h.
  const f = await backupFixture();
  try {
    const before = (await gather(pg!, readConfig({}))).metrics.staleBackups;
    await staleSbx(f, { ageMin: 20 * 60, set: 'backup_interval_min = 240' });   // 20 h < 24 h
    expect((await gather(pg!, readConfig({}))).metrics.staleBackups).toBe(before);
    await staleSbx(f, { ageMin: 26 * 60, set: 'backup_interval_min = 240' });   // 26 h > 24 h
    expect((await gather(pg!, readConfig({}))).metrics.staleBackups).toBe(before + 1);
    // ...and a 5-minute interval is still judged against the 6 h floor: the
    // fleet cannot beat its round trip just because someone asked it to.
    await staleSbx(f, { ageMin: 120, set: 'backup_interval_min = 5' });
    expect((await gather(pg!, readConfig({}))).metrics.staleBackups).toBe(before + 1);
  } finally {
    await dropFixture(f);
  }
});

// ── 2026-08-12: the platform destroyed recoverable customer data and nothing ──
// ── paged. The alert that closes that, and the trap it had to step around.  ──
//
// sbx_01KZP370WDB8DGYNAQM1B875VR — a live customer sandbox, 14 clean start/stop
// cycles, 9 completed backups over two days, parked by its owner at 08:03:51 —
// was deleted by the reconciler at 09:31:34 with cause 'reconcile: stuck
// starting, guest dead', while holding a COMPLETED 4.87 GB backup that was still
// in S3 the next day. Every check above stayed green, because nothing was
// unhealthy. A customer asked us about it thirty hours later.
//
// These fixtures write the tombstone as a real UPDATE of deleted_at, because
// sandbox_deletions is written by a TRIGGER on the NULL → NOT NULL edge
// (migration 0038). An INSERT of a pre-deleted row would leave no ledger row and
// would test the query against data production never produces.
const RD = 'sbx_rdestroyed_';
let rdOrg = '', rdTpl = '';

async function rdSandbox(o: { suffix: string; cause: string | null; backup: boolean; state?: string }): Promise<string> {
  if (!rdOrg) { rdOrg = await makeOrg(pg!); rdTpl = await makeTemplate(pg!); }
  const id = `${RD}${o.suffix}_${Date.now()}`;
  await pg!`INSERT INTO sandboxes (id, org_id, template_id, state, cpu, ram_mb, disk_gb, created_at)
            VALUES (${id}, ${rdOrg}, ${rdTpl}, ${o.state ?? 'failed-start'}, 1, 512, 2, now())`;
  await pg!`UPDATE sandboxes
               SET backup_state  = ${o.backup ? 'completed' : null},
                   backup_s3_key = ${o.backup ? `prod/backups/${id}.tar.zst` : null},
                   error_message = ${o.cause}
             WHERE id = ${id}`;
  await pg!`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${id}`;
  return id;
}

async function rdCleanup() {
  await pg!`DELETE FROM sandbox_deletions WHERE sandbox_id LIKE ${RD + '%'}`;
  await pg!`DELETE FROM sandbox_billing_watermark WHERE sandbox_id LIKE ${RD + '%'}`;
  await pg!`DELETE FROM sandboxes WHERE id LIKE ${RD + '%'}`;
}

dbTest('ONE sandbox destroyed with a live backup pages — and names itself', async () => {
  await rdCleanup();
  const before = (await gather(pg!, readConfig({}))).metrics.restorableDestroyed;
  const id = await rdSandbox({ suffix: 'incident', cause: 'reconcile: stuck starting, guest dead', backup: true });
  try {
    const g = await gather(pg!, readConfig({}));
    expect(g.failed, 'the query must type-check against the real schema').toEqual([]);
    expect(g.metrics.restorableDestroyed, 'one destruction is one incident').toBe(before + 1);
    expect(g.destroyedDetail, 'the page must name the sandbox').toContain(id);
    expect(g.destroyedDetail, 'and the recorded cause').toContain('stuck starting, guest dead');

    const a = evaluate(g.metrics, readConfig({}), Number.MAX_SAFE_INTEGER, g.cordonedDetail, g.destroyedDetail);
    expect(a.map((x) => x.key)).toContain('restorable_destroyed');
    expect(a.find((x) => x.key === 'restorable_destroyed')!.severity).toBe('critical');
  } finally {
    await rdCleanup();
  }
});

dbTest('an ordinary USER delete of a backed-up sandbox does NOT page', async () => {
  // 743 user deletes in the ledger, 162 of them holding a completed backup.
  // Paging on those is paging on people using the product.
  await rdCleanup();
  const before = (await gather(pg!, readConfig({}))).metrics.restorableDestroyed;
  const id = await rdSandbox({ suffix: 'userdel', cause: null, backup: true, state: 'stopped' });
  try {
    const g = await gather(pg!, readConfig({}));
    // The DELTA, not the absolute: this suite shares a database and other
    // fixtures may legitimately be in the window. What must hold is that OUR
    // user delete adds nothing — neither to the count nor to the page body.
    expect(g.metrics.restorableDestroyed, 'a user deleting their own sandbox is not an incident').toBe(before);
    expect(g.destroyedDetail, 'and it is never named in the page').not.toContain(id);
  } finally {
    await rdCleanup();
  }
});

// ── 2026-08-17: the alert said "not a user delete" about a user delete ──────
//
// 14:14:20Z it paged: "1 sandbox(es) DESTROYED BY THE PLATFORM ... recoverable
// customer data we deleted, not a user delete". sbx_01KZGZQ6WD… had failed to
// start at 14:11:22 on a duplicate-guest-IP refusal (#681); the customer
// retried into three 503s over two minutes, read its secrets, wrote them
// somewhere safe, and issued DELETE /v1/sandboxes/… at 14:13:27 — 200, their
// own org, their own API key.
//
// error_message <> '' cannot carry the claim the alert makes. It means the
// SANDBOX had an error, and a customer deleting a box after a failed start is
// an ordinary way for one to end. The audit log has the distinction: a user
// delete is action='sandbox.delete' with actor_type='api_key' (or a user),
// while everything the platform does is actor_type='system' under host.*.
//
// MEASURED over 30 days before narrowing it, because loosening a data-loss
// alert is the dangerous direction: 7 ledger rows matched the old predicate,
// 1 had a user-actor delete (today's false page), 6 did not and still fire —
// including sbx_01KZP370WDB8DGYNAQM1B875VR, the 2026-08-12 reconciler deletion
// this whole check was built for.

async function rdAudit(sandboxId: string, actorType: string | null, action = 'sandbox.delete') {
  await pg!`INSERT INTO audit_events (id, action, resource_id, actor_type, created_at)
            VALUES (${'aud_test_' + sandboxId + '_' + action}, ${action}, ${sandboxId}, ${actorType}, now())`;
}

dbTest('a USER delete of a sandbox that CARRIED AN ERROR does not page', async () => {
  // The exact 2026-08-17 shape, and the one the old predicate could not see:
  // a failed start leaves error_message set, so every customer who deletes
  // after one was reported as data the platform destroyed.
  await rdCleanup();
  const before = (await gather(pg!, readConfig({}))).metrics.restorableDestroyed;
  const id = await rdSandbox({ suffix: 'usererr', cause: 'resume: guest IP 10.42.1.101 is already reserved', backup: true });
  try {
    await rdAudit(id, 'api_key');
    const g = await gather(pg!, readConfig({}));
    expect(g.failed, 'the query must type-check against the real schema').toEqual([]);
    expect(g.metrics.restorableDestroyed, 'the customer asked for this delete').toBe(before);
    expect(g.destroyedDetail, 'and it is never named in the page').not.toContain(id);
  } finally {
    await pg!`DELETE FROM audit_events WHERE resource_id LIKE ${RD + '%'}`;
    await rdCleanup();
  }
});

dbTest('a PLATFORM delete still pages even though the platform audits itself', async () => {
  // The other side, and the one that makes this a fix rather than a silencer.
  // The platform writes its own audit rows (host.sandbox.delete.done,
  // actor_type='system'). Matching on ANY audit row would suppress every real
  // incident; only a NON-system actor on action='sandbox.delete' counts as
  // "the user asked".
  await rdCleanup();
  const before = (await gather(pg!, readConfig({}))).metrics.restorableDestroyed;
  const id = await rdSandbox({ suffix: 'platform', cause: 'reconcile: stuck starting, guest dead', backup: true });
  try {
    await rdAudit(id, 'system', 'host.sandbox.delete.done');
    const g = await gather(pg!, readConfig({}));
    expect(g.metrics.restorableDestroyed, 'a system-actor audit row is the platform auditing ITSELF').toBe(before + 1);
    expect(g.destroyedDetail).toContain(id);
  } finally {
    await pg!`DELETE FROM audit_events WHERE resource_id LIKE ${RD + '%'}`;
    await rdCleanup();
  }
});

dbTest('a user delete recorded on a DIFFERENT sandbox does not excuse this one', async () => {
  // The exclusion is keyed on resource_id. A neighbouring user delete in the
  // same window must not suppress a real destruction.
  await rdCleanup();
  const before = (await gather(pg!, readConfig({}))).metrics.restorableDestroyed;
  const victim = await rdSandbox({ suffix: 'victim', cause: 'reconcile: stuck starting, guest dead', backup: true });
  try {
    await rdAudit('sbx_rdestroyed_someone_else', 'api_key');
    const g = await gather(pg!, readConfig({}));
    expect(g.metrics.restorableDestroyed).toBe(before + 1);
    expect(g.destroyedDetail).toContain(victim);
  } finally {
    await pg!`DELETE FROM audit_events WHERE resource_id LIKE ${RD + '%'}`;
    await rdCleanup();
  }
});

dbTest('the auto_delete_days RETENTION sweep does NOT page — the trap this check had to avoid', async () => {
  // THE ADJACENT-ALERT TRAP, caught with data before it shipped. The obvious
  // predicate — had_backup AND a non-empty error_message — matches 18 rows over
  // the ledger's whole life (2026-08-01 22:05 → 2026-08-13), and TWELVE of them
  // are this: an archived sandbox whose customer-configured auto_delete_days
  // expired, still carrying a stale error_message from some earlier failure. In
  // the last 24 hours the naive predicate matched 6 and the true one matched 0.
  // It would have paged six times on its first day for a retention policy
  // working correctly, and been muted inside a week.
  //
  // prev_state='archived' is exactly that sweep and nothing else: all 54 ledger
  // rows carrying it were written by that one statement, which has never written
  // any other prev_state.
  await rdCleanup();
  const before = (await gather(pg!, readConfig({}))).metrics.restorableDestroyed;
  await rdSandbox({
    suffix: 'retention', backup: true, state: 'archived',
    cause: 'read stop-meta: open /var/platinum/data/vms/…/stop.json: no such file or directory' });
  try {
    const g = await gather(pg!, readConfig({}));
    expect(g.metrics.restorableDestroyed, 'a customer-configured retention expiring is not us destroying data')
      .toBe(before);
  } finally {
    await rdCleanup();
  }
});

// ── AND THE HARD DELETES, WHICH THIS CHECK COULD NOT SEE AT ALL ─────────────
//
// #633 keyed on sandbox_deletions, and until migration 0044 that ledger fired on
// UPDATE OF deleted_at only. So the most destructive path on the platform — a
// hard `DELETE FROM sandboxes`, after which the S3 object has nothing left to
// restore onto — was also the one that never paged. Measured on prod 2026-08-14:
// 972 ledger rows against 2 666 tombstoned sandboxes.
//
// The fixtures below hard-delete for real, because the ledger row is written by
// a trigger; inserting a synthetic row would test the query against data
// production never produces.
async function rdHardDelete(o: { suffix: string; backup: boolean; state?: string; tombstonedDaysAgo?: number }): Promise<string> {
  if (!rdOrg) { rdOrg = await makeOrg(pg!); rdTpl = await makeTemplate(pg!); }
  const id = `${RD}${o.suffix}_${Date.now()}`;
  await pg!`INSERT INTO sandboxes (id, org_id, template_id, state, cpu, ram_mb, disk_gb, created_at)
            VALUES (${id}, ${rdOrg}, ${rdTpl}, ${o.state ?? 'failed-start'}, 1, 512, 2, now())`;
  await pg!`UPDATE sandboxes
               SET backup_state  = ${o.backup ? 'completed' : null},
                   backup_s3_key = ${o.backup ? `prod/backups/${id}.tar.zst` : null}
             WHERE id = ${id}`;
  if (o.tombstonedDaysAgo !== undefined) {
    await pg!`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${id}`;
    await pg!`UPDATE sandboxes SET deleted_at = now() - make_interval(days => ${o.tombstonedDaysAgo}) WHERE id = ${id}`;
  }
  await pg!`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
  await pg!`DELETE FROM sandboxes WHERE id = ${id}`;
  return id;
}

dbTest('a LIVE sandbox hard-deleted with a completed backup PAGES — and the page carries the S3 key', async () => {
  // The 2026-08-12 incident was attributable only because it was a TOMBSTONE, so
  // 0038's UPDATE trigger fired. Had the same reaper hard-deleted the row, the
  // report's own sentence — "Without it this would have been unattributable" —
  // would have been the outcome. This is that case.
  await rdCleanup();
  const before = (await gather(pg!, readConfig({}))).metrics.restorableDestroyed;
  const id = await rdHardDelete({ suffix: 'harddel', backup: true, state: 'running' });
  try {
    const g = await gather(pg!, readConfig({}));
    expect(g.failed, 'the query must type-check against the real schema').toEqual([]);
    expect(g.metrics.restorableDestroyed, 'a hard delete is the WORST case, not an invisible one').toBe(before + 1);
    expect(g.destroyedDetail).toContain(id);
    expect(g.destroyedDetail, 'the page must say the row is unrecoverable').toContain('HARD DELETE');
    // There is no sandbox row left to look up: the key IS the remaining handle.
    expect(g.destroyedDetail, 'and carry the only surviving handle on the data')
      .toContain(`prod/backups/${id}.tar.zst`);
    const a = evaluate(g.metrics, readConfig({}), Number.MAX_SAFE_INTEGER, g.cordonedDetail, g.destroyedDetail);
    expect(a.find((x) => x.key === 'restorable_destroyed')?.severity).toBe('critical');
  } finally {
    await rdCleanup();
  }
});

dbTest('a hard delete with NO error_message still pages — the operator-at-a-psql-prompt case', async () => {
  // error_message is the "the platform did this, a user did not" tell for a
  // TOMBSTONE. It is not admitted as a filter for hard deletes: no user-facing
  // path hard-deletes a sandbox (three DELETE statements against sandboxes exist
  // in apps/api, all in reconciler.ts, all system), and a hand-typed DELETE
  // leaves error_message empty — which is exactly the event that must page
  // loudest, not the one that gets filtered out.
  await rdCleanup();
  const before = (await gather(pg!, readConfig({}))).metrics.restorableDestroyed;
  await rdHardDelete({ suffix: 'psql', backup: true, state: 'running' });
  try {
    expect((await gather(pg!, readConfig({}))).metrics.restorableDestroyed).toBe(before + 1);
  } finally {
    await rdCleanup();
  }
});

dbTest('the 30-day RETENTION purge does NOT page — the adjacent-alert trap, again', async () => {
  // Hard deletes are admitted without the error_message test, so the noise this
  // check spent #633 learning to avoid has to be excluded by something else. It
  // is excluded by the 60-minute window itself, at zero extra predicate: the
  // purge can only ever delete a row whose deleted_at is ≥30 days old, and the
  // trigger keeps that original timestamp instead of stamping now(). A live box
  // destroyed outright has deleted_at = now and is always in the window.
  //
  // Without this the check would page on every routine retention purge of a
  // backed-up sandbox — prod holds 2 666 tombstones, so it would be muted in a
  // day, which is precisely how #633's naive predicate would have died.
  await rdCleanup();
  const before = (await gather(pg!, readConfig({}))).metrics.restorableDestroyed;
  const id = await rdHardDelete({ suffix: 'retention30', backup: true, state: 'stopped', tombstonedDaysAgo: 31 });
  try {
    const g = await gather(pg!, readConfig({}));
    expect(g.metrics.restorableDestroyed, 'retention reaping an old tombstone on schedule is not an incident')
      .toBe(before);
    expect(g.destroyedDetail).not.toContain(id);
  } finally {
    await rdCleanup();
  }
});

dbTest('a system-destroyed sandbox with NO backup does not page — there was nothing to keep', async () => {
  // 76 of the 78 system-destroyed rows on prod hold nothing recoverable, mostly
  // creates that never booted. That is a reliability problem, not a data-loss
  // one, and other checks in this file already own it.
  await rdCleanup();
  const before = (await gather(pg!, readConfig({}))).metrics.restorableDestroyed;
  await rdSandbox({ suffix: 'nobackup', cause: 'reconcile: creating cmd terminal', backup: false });
  try {
    expect((await gather(pg!, readConfig({}))).metrics.restorableDestroyed).toBe(before);
  } finally {
    await rdCleanup();
  }
});

// guest_disk_full: a running box at >=95% of its own disk for over 10 minutes.
// The cron is stateless between runs, so the first sighting is kept in
// region_state and the page waits until the box has stayed full that long.
dbTest('guest_disk_full counts a box only once it has stayed full for the window, by its bytes', async () => {
  const GIB = 1024 ** 3;
  const org = await makeOrg(pg!);
  const tpl = await makeTemplate(pg!);
  const host = await makeHost(pg!, { state: 'ready' });
  try {
    const full = await makeSandbox(pg!, { orgId: org, templateId: tpl, hostId: host }, { state: 'running', diskGb: 500 });
    const fine = await makeSandbox(pg!, { orgId: org, templateId: tpl, hostId: host }, { state: 'running', diskGb: 500 });
    const vm = (used: number, avail: number) => pg!.json({ usedPct: used, totalBytes: 500 * GIB, availBytes: avail * GIB, at: new Date().toISOString() });
    // Reported 63%, but only 10 GB of 500 left: full by its bytes.
    await pg!`UPDATE sandboxes SET metadata = jsonb_build_object('vmDisk', ${vm(63, 10)}::jsonb) WHERE id = ${full}`;
    await pg!`UPDATE sandboxes SET metadata = jsonb_build_object('vmDisk', ${vm(50, 250)}::jsonb) WHERE id = ${fine}`;
    await pg!`DELETE FROM region_state WHERE key = 'alert.guest_disk_full_since'`;
    const cfg = readConfig({});
    const t0 = Date.now();
    const first = await trackGuestDiskFull(pg!, cfg, t0);
    expect(first.ids, 'just seen full: not yet').not.toContain(full);
    const later = await trackGuestDiskFull(pg!, cfg, t0 + 11 * 60_000);
    expect(later.ids).toContain(full);
    expect(later.ids).not.toContain(fine);
    expect(later.detail).toContain(full);
    // No app_config row: limits.disk_autogrow_max_gb is its default 0, so the page says why.
    expect(later.detail).toContain(`${full} 98% of 500 GB [autogrow off: limits.disk_autogrow_max_gb is 0`);
    expect(evaluate({ ...(await gather(pg!, cfg)).metrics, guestDiskFull: later.count }, cfg, 0, '', '', '', '', later.detail)
      .some((a) => a.key === 'guest_disk_full')).toBe(true);
    // It frees space: it leaves the map, and a new fill starts the window again.
    await pg!`UPDATE sandboxes SET metadata = jsonb_build_object('vmDisk', ${vm(40, 300)}::jsonb) WHERE id = ${full}`;
    expect((await trackGuestDiskFull(pg!, cfg, t0 + 12 * 60_000)).ids).not.toContain(full);
    await pg!`UPDATE sandboxes SET metadata = jsonb_build_object('vmDisk', ${vm(96, 5)}::jsonb) WHERE id = ${full}`;
    expect((await trackGuestDiskFull(pg!, cfg, t0 + 13 * 60_000)).ids).not.toContain(full);
    expect((await trackGuestDiskFull(pg!, cfg, t0 + 24 * 60_000)).ids).toContain(full);
    // A stopped box is not paged.
    await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${full}`;
    expect((await trackGuestDiskFull(pg!, cfg, t0 + 30 * 60_000)).ids).not.toContain(full);
  } finally {
    await pg!`DELETE FROM region_state WHERE key = 'alert.guest_disk_full_since'`;
    await pg!`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await pg!`DELETE FROM templates WHERE id = ${tpl}`;
    await pg!`DELETE FROM hosts WHERE id = ${host}`;
    await cleanupOrg(pg!, org);
  }
});

// fleet_capacity_low counts whole boxes: a host with all the RAM in the world
// and no CPU left has room for none.
dbTest('fleetSlots counts the fewest boxes any of CPU, RAM and disk can still take', async () => {
  const cfg = { ...readConfig({}), boxCpu: 16, boxRamMb: 65536, boxDiskGb: 100 };
  const base = (await gather(pg!, cfg)).metrics.fleetSlots as number;
  const host = await makeHost(pg!, { state: 'ready' });
  try {
    // RAM never the limit here (room for hundreds of boxes at any sane ratio);
    // the CPU ratio is whatever app_config says, 1.0 when it says nothing.
    const [r] = await pg!`SELECT COALESCE((SELECT (value #>> '{}')::float8 FROM app_config
                            WHERE key = 'overcommit.cpu_alloc_ratio' AND jsonb_typeof(value) = 'number'), 1.0) AS ratio` as any[];
    const set = (cpuTotal: number, diskFreeGb: number) => pg!`UPDATE hosts
        SET pool = 'general', cpu_total = ${cpuTotal}, cpu_allocated = 0, ram_total_mb = ${65536 * 1000}, ram_allocated_mb = 0,
            disk_total_gb = ${diskFreeGb}, disk_allocated_gb = 0, last_heartbeat = now(), metadata = '{}'::jsonb WHERE id = ${host}`;
    await set(32, 10_000);
    expect((await gather(pg!, cfg)).metrics.fleetSlots, 'CPU for two boxes: two').toBe(base + Math.floor(32 * Number(r.ratio) / 16));
    await set(32 * 16, 150);
    expect((await gather(pg!, cfg)).metrics.fleetSlots, 'disk for one 100 GB box: one').toBe(base + 1);
  } finally {
    await pg!`DELETE FROM hosts WHERE id = ${host}`;
  }
});
