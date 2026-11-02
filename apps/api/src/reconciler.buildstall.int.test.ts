// Fence for the "template stuck building forever on a LIVE host" stall-detector
// (the "I2" fix, 2026-07-23) — against a real Postgres (own hosts/templates/
// commands, cleaned up after), because the interesting bugs here are SQL-shaped:
// the JOIN conditions, the h.state<>'lost' partition against a host-loss reaper,
// the NULL-vs-stale distinction on build_last_output_at, and the atomic-claim
// idempotency guard.
//
// THE BUG this closes: build_last_output_at (schema.ts) is stamped on every
// POST to /internal/hosts/:id/build-logs, but nothing read it. A template stuck
// state='building' whose HOST is perfectly alive (heartbeating fine) but whose
// build has gone silent had no backstop short of the build op's own 100-min
// visibility_timeout — the §3.15 wedge-guard only fires once the host_command
// has ALREADY gone terminal, which a truly wedged-but-still-claimed command
// never does.
//
// reconcileStalledTemplateBuilds (reconciler.ts) is the fix: gated on a LIVE
// (pending/in_progress) build command whose host is NOT 'lost' (the exact
// complement of a host-loss reaper, e.g. PR #190's reconcileWedgedTemplateBuilds,
// which only acts when the host IS 'lost' — the two can never claim the same
// row) and whose build_last_output_at has gone stale past
// PT_BUILD_STALL_TIMEOUT_MS. Terminalizes both the host_command and the
// template (mirroring the real /commands/complete ratification shape) and
// best-effort enqueues template.build_cancel to the host, same as the user
// -facing /:id/cancel route.
//
// REDESIGN (provider-migration hardening, Phase 5): the detector no longer keys
// off a single conflated timestamp. It distinguishes PROGRESS (build_last_output
// _at — advanced only on defensible work: real output, measured cpu/io movement,
// or a legitimate paused-for-boot freeze) from LIVENESS (build_last_heartbeat_at
// — advanced on every heartbeat, incl. a bare "still alive" one). It fires only
// when PROGRESS is stale while LIVENESS is fresh: a wedged child on a live host.
// A bare log-goroutine heartbeat now feeds LIVENESS only, so it can no longer
// mask a wedged build (the old model's false-NEGATIVE). build_last_heartbeat_at
// IS NOT NULL is also the agent-CAPABILITY gate for enforcement, and
// PT_BUILD_STALL_ENFORCE=0 is the fleet OBSERVE-ONLY kill-switch. See the
// per-test cases below and hosts/host-agent's buildio tests for the host half.
import { expect, test, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeTemplate, makeHost, makeHostCommand } from './test/factories';
import { reconcileStalledTemplateBuilds, PT_BUILD_STALL_TIMEOUT_MS, PT_BUILD_START_GRACE_MS, stallEnforcementEnabled } from './reconciler';

const agoDate = (ms: number) => new Date(Date.now() - ms);
// Comfortable margin either side of the exact threshold so CI clock jitter
// (query planning + network latency between the app and DB) can never flip
// the boundary test's verdict — a few seconds is negligible against a
// 10-minute default threshold but plenty to absorb realistic jitter.
const BOUNDARY_MARGIN_MS = 5_000;

let pg: ReturnType<typeof postgres> | null = null;
const hostIds: string[] = [];
const tplIds: string[] = [];

async function host(opts: Parameters<typeof makeHost>[1] = {}): Promise<string> {
  const id = await makeHost(pg!, opts);
  hostIds.push(id);
  return id;
}
async function tpl(opts: Parameters<typeof makeTemplate>[1] = {}): Promise<string> {
  const id = await makeTemplate(pg!, opts);
  tplIds.push(id);
  return id;
}

beforeAll(() => {
  if (DB_READY) pg = intPg();
});

afterAll(async () => {
  if (!pg) return;
  for (const t of tplIds) await pg`DELETE FROM host_commands WHERE payload->>'templateId' = ${t}`;
  for (const t of tplIds) await pg`DELETE FROM templates WHERE id = ${t}`;
  for (const h of hostIds) await pg`DELETE FROM host_events WHERE host_id = ${h}`;
  for (const h of hostIds) await pg`DELETE FROM hosts WHERE id = ${h}`;
  await pg.end();
});

dbTest('(a) a LIVE host with a FRESH build_last_output_at is never touched — the false-positive safeguard', async () => {
  // Stands in for a build that's legitimately SIGSTOP-paused for a co-resident
  // guest boot: the host-side heartbeat fix keeps build_last_output_at fresh
  // throughout the freeze, so from here it's indistinguishable from an
  // actively-progressing build. Must survive untouched.
  const h = await host({ state: 'ready', lastHeartbeat: new Date() });
  const t = await tpl({ state: 'building', hostId: h, buildLastOutputAt: new Date() });
  const cmd = await makeHostCommand(pg!, { hostId: h, templateId: t }, { op: 'template.build_from_image' });

  await reconcileStalledTemplateBuilds();

  const [tplRow] = await pg!`SELECT state FROM templates WHERE id = ${t}`;
  expect(tplRow.state).toBe('building');
  const [cmdRow] = await pg!`SELECT status FROM host_commands WHERE id = ${cmd}`;
  expect(cmdRow.status).toBe('pending');
});

dbTest('(b) a wedged child (PROGRESS stale, supervisor heartbeat FRESH) on a LIVE host is failed', async () => {
  // New progress-vs-liveness model: build_last_output_at (PROGRESS) is stale past
  // the threshold, but build_last_heartbeat_at (LIVENESS) is fresh — the outer
  // supervisor is alive and heartbeating, the CHILD wedged. This is the exact
  // shape a chatty log goroutine used to mask; it must now be caught.
  const h = await host({ state: 'ready', lastHeartbeat: new Date() });
  const t = await tpl({
    state: 'building', hostId: h,
    buildLastOutputAt: agoDate(PT_BUILD_STALL_TIMEOUT_MS + BOUNDARY_MARGIN_MS),
    buildLastHeartbeatAt: new Date(),
  });
  const cmd = await makeHostCommand(pg!, { hostId: h, templateId: t }, { op: 'template.build_from_spec' });

  await reconcileStalledTemplateBuilds();

  const [cmdRow] = await pg!`SELECT status, finished_at, error_message FROM host_commands WHERE id = ${cmd}`;
  expect(cmdRow.status).toBe('failed');
  expect(cmdRow.finished_at).not.toBeNull();
  expect(cmdRow.error_message ?? '').toContain('no output');

  const [tplRow] = await pg!`SELECT state, build_logs FROM templates WHERE id = ${t}`;
  expect(tplRow.state, 'must terminalize to failed, mirroring the real ratification shape').toBe('failed');
  expect(tplRow.build_logs ?? '').toContain('stalled/wedged build');

  // Best-effort host-side cleanup: a template.build_cancel must be enqueued to
  // the SAME (still-reachable) host so it actually kills whatever's left of
  // the wedged process instead of leaking a buildGate slot forever.
  const cancelCmds = await pg!`SELECT * FROM host_commands WHERE payload->>'templateId' = ${t} AND op = 'template.build_cancel'`;
  expect(cancelCmds.length).toBe(1);
  expect(cancelCmds[0].host_id).toBe(h);
  expect(cancelCmds[0].status).toBe('pending');

  // recordHostEvent is fire-and-forget (hostEvents.ts) — give the async insert
  // a beat, same pattern as the sibling host-loss reaper's own int tests.
  await new Promise((r) => setTimeout(r, 250));
  const evs = await pg!`SELECT kind FROM host_events WHERE host_id = ${h} AND kind = 'template_build_stalled'`;
  expect(evs.length).toBeGreaterThanOrEqual(1);
});

dbTest('(c) boundary: just UNDER the threshold survives, just OVER it fails', async () => {
  const h = await host({ state: 'ready', lastHeartbeat: new Date() });

  const tUnder = await tpl({
    state: 'building', hostId: h,
    buildLastOutputAt: agoDate(PT_BUILD_STALL_TIMEOUT_MS - BOUNDARY_MARGIN_MS),
    buildLastHeartbeatAt: new Date(),
  });
  const cmdUnder = await makeHostCommand(pg!, { hostId: h, templateId: tUnder }, { op: 'template.build_from_image' });

  const tOver = await tpl({
    state: 'building', hostId: h,
    buildLastOutputAt: agoDate(PT_BUILD_STALL_TIMEOUT_MS + BOUNDARY_MARGIN_MS),
    buildLastHeartbeatAt: new Date(),
  });
  const cmdOver = await makeHostCommand(pg!, { hostId: h, templateId: tOver }, { op: 'template.build_from_image' });

  await reconcileStalledTemplateBuilds();

  const [underTpl] = await pg!`SELECT state FROM templates WHERE id = ${tUnder}`;
  expect(underTpl.state, 'just inside the grace window must survive').toBe('building');
  const [underCmd] = await pg!`SELECT status FROM host_commands WHERE id = ${cmdUnder}`;
  expect(underCmd.status).toBe('pending');

  const [overTpl] = await pg!`SELECT state FROM templates WHERE id = ${tOver}`;
  expect(overTpl.state, 'just past the grace window must fail').toBe('failed');
  const [overCmd] = await pg!`SELECT status FROM host_commands WHERE id = ${cmdOver}`;
  expect(overCmd.status).toBe('failed');
});

dbTest('(d1) a host that is state=\'lost\' is NEVER touched by this pass — that is the dead-host reaper\'s job', async () => {
  // Same staleness that would fail a LIVE host above, but the host itself is
  // 'lost' — this pass must gate on h.state <> 'lost' and leave it strictly
  // alone so a future/sibling host-loss reaper (gated on h.state='lost', e.g.
  // PR #190's reconcileWedgedTemplateBuilds) is the only one that can ever
  // act on this row. Proves the two reapers partition on host state and can
  // never race each other over the same command.
  const h = await host({ state: 'lost', lastHeartbeat: agoDate(20 * 60_000) });
  const t = await tpl({
    state: 'building', hostId: h,
    buildLastOutputAt: agoDate(PT_BUILD_STALL_TIMEOUT_MS + BOUNDARY_MARGIN_MS),
    buildLastHeartbeatAt: new Date(),
  });
  const cmd = await makeHostCommand(pg!, { hostId: h, templateId: t }, { op: 'template.build_from_image' });

  await reconcileStalledTemplateBuilds();

  const [tplRow] = await pg!`SELECT state FROM templates WHERE id = ${t}`;
  expect(tplRow.state).toBe('building');
  const [cmdRow] = await pg!`SELECT status FROM host_commands WHERE id = ${cmd}`;
  expect(cmdRow.status).toBe('pending');
});

dbTest('(d2) a template with NO live build command is never touched — that is the §3.15 wedge-guard\'s job', async () => {
  const h = await host({ state: 'ready', lastHeartbeat: new Date() });
  const t = await tpl({
    state: 'building', hostId: h,
    buildLastOutputAt: agoDate(PT_BUILD_STALL_TIMEOUT_MS + BOUNDARY_MARGIN_MS),
    buildLastHeartbeatAt: new Date(),
  });
  // Only a TERMINAL command exists for this template — §3.15 (created_at-based,
  // no live command) is the reaper responsible for this shape, not this pass.
  await makeHostCommand(pg!, { hostId: h, templateId: t }, { op: 'template.build_from_image', status: 'failed' });

  await reconcileStalledTemplateBuilds();

  const [tplRow] = await pg!`SELECT state FROM templates WHERE id = ${t}`;
  expect(tplRow.state, 'no live command → out of scope for this reaper').toBe('building');
});

dbTest('build_last_output_at IS NULL is never treated as stale (pre-heartbeat-fix rollout safety)', async () => {
  // A host-agent binary predating the heartbeat fix never populates this
  // column at all — even with an old picked_at / created_at, "no data yet"
  // must never be conflated with "stalled". Otherwise every in-flight build
  // on a not-yet-upgraded host would false-kill the moment this reaper ships.
  const h = await host({ state: 'ready', lastHeartbeat: new Date() });
  const t = await tpl({ state: 'building', hostId: h, buildLastOutputAt: null });
  const cmd = await makeHostCommand(pg!, { hostId: h, templateId: t },
    { op: 'template.build_from_image', createdAt: agoDate(3 * 60 * 60_000) });

  await reconcileStalledTemplateBuilds();

  const [tplRow] = await pg!`SELECT state FROM templates WHERE id = ${t}`;
  expect(tplRow.state).toBe('building');
  const [cmdRow] = await pg!`SELECT status FROM host_commands WHERE id = ${cmd}`;
  expect(cmdRow.status).toBe('pending');
});

dbTest('is idempotent — a second consecutive run is a no-op on an already-handled row', async () => {
  const h = await host({ state: 'ready', lastHeartbeat: new Date() });
  const t = await tpl({
    state: 'building', hostId: h,
    buildLastOutputAt: agoDate(PT_BUILD_STALL_TIMEOUT_MS + BOUNDARY_MARGIN_MS),
    buildLastHeartbeatAt: new Date(),
  });
  const cmd = await makeHostCommand(pg!, { hostId: h, templateId: t }, { op: 'template.build_from_git' });

  await reconcileStalledTemplateBuilds();
  const afterFirst = await pg!`SELECT id, op, status FROM host_commands WHERE payload->>'templateId' = ${t}`;
  expect(afterFirst.length).toBe(2); // the original (now failed) + one template.build_cancel

  await reconcileStalledTemplateBuilds();
  const afterSecond = await pg!`SELECT id FROM host_commands WHERE payload->>'templateId' = ${t}`;
  expect(afterSecond.length, 'a second run must not re-claim or double-enqueue').toBe(2);

  const [cmdRow] = await pg!`SELECT status FROM host_commands WHERE id = ${cmd}`;
  expect(cmdRow.status).toBe('failed');
  const [tplRow] = await pg!`SELECT state FROM templates WHERE id = ${t}`;
  expect(tplRow.state).toBe('failed');
});

dbTest('a template that already left \'building\' concurrently is never re-terminalized', async () => {
  // Mirrors the sibling host-loss reaper's own "mid-cancel" guard: if the
  // template raced to some other terminal state before we get to the second
  // UPDATE, the command is still correctly claimed (failed) but the template
  // row itself must never be clobbered a second time or double-fire side
  // effects.
  const h = await host({ state: 'ready', lastHeartbeat: new Date() });
  const t = await tpl({
    state: 'ready', hostId: h, // already resolved by the time this pass runs
    buildLastOutputAt: agoDate(PT_BUILD_STALL_TIMEOUT_MS + BOUNDARY_MARGIN_MS),
    buildLastHeartbeatAt: new Date(),
  });
  const cmd = await makeHostCommand(pg!, { hostId: h, templateId: t }, { op: 'template.build_from_image' });

  await reconcileStalledTemplateBuilds();

  // state='building' guard in both the candidate SELECT and the template
  // UPDATE means a 'ready' row is never a candidate in the first place.
  const [tplRow] = await pg!`SELECT state FROM templates WHERE id = ${t}`;
  expect(tplRow.state).toBe('ready');
  const [cmdRow] = await pg!`SELECT status FROM host_commands WHERE id = ${cmd}`;
  expect(cmdRow.status, 'a command against a non-building template is out of scope entirely').toBe('pending');
});

// ── New progress-vs-liveness redesign fences (Phase 5) ──────────────────────

dbTest('CAPABILITY GATE: an OLD agent (build_last_heartbeat_at NULL) is NEVER enforced, even with stale progress', async () => {
  // The redesign gates enforcement on the agent emitting the new lifecycle
  // heartbeat (build_last_heartbeat_at IS NOT NULL). An agent that predates it
  // never populates that column, so its builds are structurally exempt — no
  // false-kills during a fleet rollout. It DOES still populate build_last_output
  // _at (old agents produce real logs), which is why that column is useless as a
  // capability signal and must NOT be what gates enforcement.
  const h = await host({ state: 'ready', lastHeartbeat: new Date() });
  const t = await tpl({
    state: 'building', hostId: h,
    buildLastOutputAt: agoDate(PT_BUILD_STALL_TIMEOUT_MS + BOUNDARY_MARGIN_MS), // stale progress
    buildLastHeartbeatAt: null,                                                 // old agent: no lifecycle heartbeat
  });
  const cmd = await makeHostCommand(pg!, { hostId: h, templateId: t }, { op: 'template.build_from_image' });

  await reconcileStalledTemplateBuilds();

  const [tplRow] = await pg!`SELECT state FROM templates WHERE id = ${t}`;
  expect(tplRow.state, 'an old (non-capable) agent must never be stall-enforced').toBe('building');
  const [cmdRow] = await pg!`SELECT status FROM host_commands WHERE id = ${cmd}`;
  expect(cmdRow.status).toBe('pending');
});

dbTest('BOTH timestamps stale (whole agent went quiet) is NOT stall-killed — left to host-loss', async () => {
  // If build_last_heartbeat_at (LIVENESS) is ALSO stale, the whole agent went
  // silent — that is a host-loss/crash shape, handled by §1.55 (host lost) or the
  // §3.1 visibility timeout, NOT this reaper. Firing here would race those and
  // could act on a host that is actually about to be marked 'lost'.
  const h = await host({ state: 'ready', lastHeartbeat: new Date() });
  const t = await tpl({
    state: 'building', hostId: h,
    buildLastOutputAt: agoDate(PT_BUILD_STALL_TIMEOUT_MS + BOUNDARY_MARGIN_MS),
    buildLastHeartbeatAt: agoDate(PT_BUILD_STALL_TIMEOUT_MS + BOUNDARY_MARGIN_MS), // supervisor also silent
  });
  const cmd = await makeHostCommand(pg!, { hostId: h, templateId: t }, { op: 'template.build_from_image' });

  await reconcileStalledTemplateBuilds();

  const [tplRow] = await pg!`SELECT state FROM templates WHERE id = ${t}`;
  expect(tplRow.state, 'a fully-silent agent is out of scope for the wedged-child reaper').toBe('building');
  const [cmdRow] = await pg!`SELECT status FROM host_commands WHERE id = ${cmd}`;
  expect(cmdRow.status).toBe('pending');
});

dbTest('template.build_cancel is NEVER treated as a stalled producing build', async () => {
  // A build_cancel command matched the old `LIKE template.build_%` and could be
  // treated as the stalled build itself. With the exact producing-op allow-list
  // it can't: a template whose ONLY live command is a cancel is out of scope.
  const h = await host({ state: 'ready', lastHeartbeat: new Date() });
  const t = await tpl({
    state: 'building', hostId: h,
    buildLastOutputAt: agoDate(PT_BUILD_STALL_TIMEOUT_MS + BOUNDARY_MARGIN_MS),
    buildLastHeartbeatAt: new Date(),
  });
  const cmd = await makeHostCommand(pg!, { hostId: h, templateId: t }, { op: 'template.build_cancel' });

  await reconcileStalledTemplateBuilds();

  const [tplRow] = await pg!`SELECT state FROM templates WHERE id = ${t}`;
  expect(tplRow.state, 'a lone build_cancel is not a producing build to stall-kill').toBe('building');
  const [cmdRow] = await pg!`SELECT status FROM host_commands WHERE id = ${cmd}`;
  expect(cmdRow.status).toBe('pending');
});

// Pure kill-switch parse (no DB) — the fail-safe direction of the enforcement
// gate. A non-numeric DISABLE spelling (`off`/`false`/`no`) used to parse to NaN
// → fall back to the enforce default → keep KILLING builds, the dangerous way.
test('KILL-SWITCH: explicit-disable spellings turn enforcement OFF, enable spellings ON, typos fail OFF', () => {
  const prev = process.env.PT_BUILD_STALL_ENFORCE;
  const set = (v: string | undefined) => {
    if (v === undefined) delete process.env.PT_BUILD_STALL_ENFORCE;
    else process.env.PT_BUILD_STALL_ENFORCE = v;
  };
  try {
    for (const v of ['off', 'false', 'no', '0', 'disabled', 'OFF', 'False']) {
      set(v);
      expect(stallEnforcementEnabled(), `"${v}" must NOT enforce`).toBe(false);
    }
    for (const v of ['1', 'on', 'true', 'yes', 'ON', 'Yes']) {
      set(v);
      expect(stallEnforcementEnabled(), `"${v}" must enforce`).toBe(true);
    }
    // Unset preserves the historical default (enforce); the rollout sets =0.
    set(undefined);
    expect(stallEnforcementEnabled(), 'unset defaults to enforce').toBe(true);
    // A typo must fail toward observe-only, never silently keep enforcing.
    set('offf');
    expect(stallEnforcementEnabled(), 'a misspelled disable must NOT enforce').toBe(false);
  } finally {
    set(prev);
  }
});

dbTest('OBSERVE-ONLY (PT_BUILD_STALL_ENFORCE=0): a wedged build is DETECTED but NOT terminalized', async () => {
  // The rollout kill-switch. With enforcement off, a genuinely wedged build
  // (progress stale, supervisor alive, capable agent) still matches the detector
  // and emits a template_build_stall_detected event so ops can validate the
  // false-positive rate — but the template + command are left untouched.
  const prev = process.env.PT_BUILD_STALL_ENFORCE;
  process.env.PT_BUILD_STALL_ENFORCE = '0';
  try {
    expect(stallEnforcementEnabled()).toBe(false);
    const h = await host({ state: 'ready', lastHeartbeat: new Date() });
    const t = await tpl({
      state: 'building', hostId: h,
      buildLastOutputAt: agoDate(PT_BUILD_STALL_TIMEOUT_MS + BOUNDARY_MARGIN_MS),
      buildLastHeartbeatAt: new Date(),
    });
    const cmd = await makeHostCommand(pg!, { hostId: h, templateId: t }, { op: 'template.build_from_image' });

    await reconcileStalledTemplateBuilds();

    const [tplRow] = await pg!`SELECT state FROM templates WHERE id = ${t}`;
    expect(tplRow.state, 'observe-only must never terminalize').toBe('building');
    const [cmdRow] = await pg!`SELECT status FROM host_commands WHERE id = ${cmd}`;
    expect(cmdRow.status, 'observe-only must never claim the command').toBe('pending');

    await new Promise((r) => setTimeout(r, 250));
    const detected = await pg!`SELECT kind FROM host_events WHERE host_id = ${h} AND kind = 'template_build_stall_detected'`;
    expect(detected.length, 'observe-only must still emit a detection event').toBeGreaterThanOrEqual(1);
    const enforced = await pg!`SELECT kind FROM host_events WHERE host_id = ${h} AND kind = 'template_build_stalled'`;
    expect(enforced.length, 'observe-only must NOT emit the terminalized event').toBe(0);
  } finally {
    if (prev === undefined) delete process.env.PT_BUILD_STALL_ENFORCE;
    else process.env.PT_BUILD_STALL_ENFORCE = prev;
  }
});

// ── CASE (B): SUPERVISOR GONE, HOST ALIVE ────────────────────────────────────
//
// The 45m/90m build ceilings live in a goroutine INSIDE the host-agent process.
// A systemd restart — deploy, roll, crash; 32 of them in 8 days on prod — kills
// that supervisor while the podman child keeps running, reparented to init.
// Nothing then owns either side:
//
//   case (a) skips it        the heartbeat is not FRESH
//   host-loss reaper skips it   the host is not lost
//
// Measured 2026-07-29: a template sat in 'building' for 84 minutes and climbing,
// while the matching host-side podman orphans were 4.0-6.3 DAYS old (five of
// them across two hosts). The host half is buildorphan.go; this is the CP half.

const ABANDON_MS = 1_200_000;

dbTest('(b) THE PROD CASE: heartbeat stopped on a LIVE host — the build is abandoned', async () => {
  // Exactly the prod row: progress AND heartbeat both stale by the same amount
  // (they froze together when the supervisor died), host still 'ready'.
  const h = await host({ state: 'ready', lastHeartbeat: new Date() });
  const t = await tpl({ state: 'building', hostId: h,
    buildLastOutputAt: agoDate(5_064_000 / 1000 * 1000) });
  await pg!`UPDATE templates SET build_last_heartbeat_at = ${agoDate(5_064_000)},
              build_last_output_at = ${agoDate(5_064_000)} WHERE id = ${t}`;
  const cmd = await makeHostCommand(pg!, { hostId: h, templateId: t }, { op: 'template.build_from_context' });

  await reconcileStalledTemplateBuilds();

  if (!stallEnforcementEnabled()) return; // observe-only fleet gate
  const [tplRow] = await pg!`SELECT state, build_logs FROM templates WHERE id = ${t}`;
  expect(tplRow.state).toBe('failed');
  const [cmdRow] = await pg!`SELECT status FROM host_commands WHERE id = ${cmd}`;
  expect(cmdRow.status).toBe('failed');
});

dbTest('(b) a brief agent restart is NOT an abandoned build', async () => {
  // The whole reason case (b) uses a longer grace than case (a): restarts are
  // normal and frequent. A heartbeat that stopped a minute ago must survive, or
  // every deploy would fail every in-flight build on the fleet.
  const h = await host({ state: 'ready', lastHeartbeat: new Date() });
  const t = await tpl({ state: 'building', hostId: h, buildLastOutputAt: new Date() });
  await pg!`UPDATE templates SET build_last_heartbeat_at = ${agoDate(60_000)},
              build_last_output_at = ${agoDate(60_000)} WHERE id = ${t}`;
  await makeHostCommand(pg!, { hostId: h, templateId: t }, { op: 'template.build_from_context' });

  await reconcileStalledTemplateBuilds();

  const [tplRow] = await pg!`SELECT state FROM templates WHERE id = ${t}`;
  expect(tplRow.state).toBe('building');
});

dbTest('(b) the boundary: just inside the abandon grace survives, just outside does not', async () => {
  const h = await host({ state: 'ready', lastHeartbeat: new Date() });

  const safe = await tpl({ state: 'building', hostId: h, buildLastOutputAt: new Date() });
  await pg!`UPDATE templates SET build_last_heartbeat_at = ${agoDate(ABANDON_MS - BOUNDARY_MARGIN_MS * 12)},
              build_last_output_at = ${new Date()} WHERE id = ${safe}`;
  await makeHostCommand(pg!, { hostId: h, templateId: safe }, { op: 'template.build_from_context' });

  const doomed = await tpl({ state: 'building', hostId: h, buildLastOutputAt: new Date() });
  await pg!`UPDATE templates SET build_last_heartbeat_at = ${agoDate(ABANDON_MS + BOUNDARY_MARGIN_MS * 12)},
              build_last_output_at = ${new Date()} WHERE id = ${doomed}`;
  await makeHostCommand(pg!, { hostId: h, templateId: doomed }, { op: 'template.build_from_context' });

  await reconcileStalledTemplateBuilds();

  const [s1] = await pg!`SELECT state FROM templates WHERE id = ${safe}`;
  expect(s1.state).toBe('building');
  if (!stallEnforcementEnabled()) return;
  const [s2] = await pg!`SELECT state FROM templates WHERE id = ${doomed}`;
  expect(s2.state).toBe('failed');
});

dbTest('(b) a build with a fresh heartbeat AND fresh output is still never touched', async () => {
  // Widening the query must not have weakened the original safeguard.
  const h = await host({ state: 'ready', lastHeartbeat: new Date() });
  const t = await tpl({ state: 'building', hostId: h, buildLastOutputAt: new Date() });
  await pg!`UPDATE templates SET build_last_heartbeat_at = ${new Date()},
              build_last_output_at = ${new Date()} WHERE id = ${t}`;
  await makeHostCommand(pg!, { hostId: h, templateId: t }, { op: 'template.build_from_context' });

  await reconcileStalledTemplateBuilds();

  const [tplRow] = await pg!`SELECT state FROM templates WHERE id = ${t}`;
  expect(tplRow.state).toBe('building');
});

// ── (C) delivered, never started (PROD 2026-10-24) ─────────────────────────
// A build the host acked and never sent one byte or heartbeat for. Before (C)
// only the 100 min visibility timeout reaped it.
async function delivered(pickedAgoMs: number, tplOpts: Parameters<typeof makeTemplate>[1] = {}) {
  const h = await host({ state: 'ready', lastHeartbeat: new Date() });
  const t = await tpl({ state: 'building', hostId: h, buildLastOutputAt: null, buildLastHeartbeatAt: null, ...tplOpts });
  const cmd = await makeHostCommand(pg!, { hostId: h, templateId: t }, { op: 'template.build_from_context', status: 'in_progress' });
  await pg!`UPDATE host_commands SET picked_at = ${agoDate(pickedAgoMs)}, acked_at = ${agoDate(pickedAgoMs)} WHERE id = ${cmd}`;
  return { h, t, cmd };
}

dbTest('(C) a delivered build that never started is failed after the start grace, with its own reason', async () => {
  if (!stallEnforcementEnabled()) return;
  const { t, cmd, h } = await delivered(PT_BUILD_START_GRACE_MS + BOUNDARY_MARGIN_MS);
  await reconcileStalledTemplateBuilds();
  const [tplRow] = await pg!`SELECT state, build_logs FROM templates WHERE id = ${t}`;
  expect(tplRow.state).toBe('failed');
  expect(tplRow.build_logs).toContain('the host never started it');
  const [cmdRow] = await pg!`SELECT status, error_message FROM host_commands WHERE id = ${cmd}`;
  expect(cmdRow.status).toBe('failed');
  expect(cmdRow.error_message).toContain('never started');
  // recordHostEvent writes in the background: wait for the row, bounded.
  let events = 0;
  for (let i = 0; i < 100 && events === 0; i++) {
    events = Number((await pg!`SELECT count(*)::int n FROM host_events
                                WHERE host_id = ${h} AND kind = 'template_build_never_started'`)[0].n);
    if (events === 0) await new Promise((r) => setTimeout(r, 20));
  }
  expect(events).toBe(1);
});

dbTest('(C) inside the start grace a delivered build is left alone (context download runs first)', async () => {
  const { t } = await delivered(PT_BUILD_START_GRACE_MS - 60_000);
  await reconcileStalledTemplateBuilds();
  const [tplRow] = await pg!`SELECT state FROM templates WHERE id = ${t}`;
  expect(tplRow.state).toBe('building');
});

dbTest('(C) an old agent streaming output without a heartbeat is never caught by (C)', async () => {
  const { t } = await delivered(PT_BUILD_START_GRACE_MS + BOUNDARY_MARGIN_MS, { buildLastOutputAt: new Date() });
  await reconcileStalledTemplateBuilds();
  const [tplRow] = await pg!`SELECT state FROM templates WHERE id = ${t}`;
  expect(tplRow.state).toBe('building');
});

dbTest('(C) an undelivered (pending) build is never caught by (C): it has no start to miss', async () => {
  const h = await host({ state: 'ready', lastHeartbeat: new Date() });
  const t = await tpl({ state: 'building', hostId: h, buildLastOutputAt: null, buildLastHeartbeatAt: null });
  await makeHostCommand(pg!, { hostId: h, templateId: t }, { op: 'template.build_from_context', createdAt: agoDate(PT_BUILD_START_GRACE_MS * 3) });
  await reconcileStalledTemplateBuilds();
  const [tplRow] = await pg!`SELECT state FROM templates WHERE id = ${t}`;
  expect(tplRow.state).toBe('building');
});
