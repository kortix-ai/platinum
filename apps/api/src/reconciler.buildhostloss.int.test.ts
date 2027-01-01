// Fence for the "template stuck building forever" host-loss fix.
//
// THE BUG: a template.build_* host_command is enqueued to ONE specific host
// (pickBuildHost, api/templates.ts). If that host crashes/goes 'lost'/is
// partitioned BEFORE it ever claims the command, the command sits
// status='pending' forever with sandbox_id NULL — and nothing reaps it: the
// §3/§3.2 pending-command sweeps in reconciler.ts both require sandbox_id IS
// NOT NULL, §1.5's host-loss failover only reschedules sandboxes, and the
// §3.15 wedge-guard only fires once the host_command has ALREADY gone
// terminal (a stuck-'pending' row never does). The template row polls
// state='building' forever.
//
// reconcileWedgedTemplateBuilds (reconciler.ts) is the fix: symmetric to §1.5,
// gated on hosts.state='lost' past the SAME HOST_LOST_GRACE_MS, preferring
// re-enqueue onto a fresh host over failing outright, with its own bounded
// (PT_BUILD_HOST_LOSS_MAX_ATTEMPTS) retry budget that never touches the
// stuck command's own attempts/max_attempts column (that stays a pure
// content-failure signal per hostCommandPolicy.ts).
//
// These tests run against a REAL Postgres (own hosts/templates/commands,
// cleaned up after) because the interesting bugs here are SQL-shaped: the
// JOIN conditions, the atomic-claim idempotency guard, and the templates.host_id
// pin move are exactly what a source-introspection fence can't verify.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeTemplate, makeHost, makeHostCommand } from './test/factories';
import { reconcileWedgedTemplateBuilds, BUILD_HOST_LOSS_EXTRA_ATTEMPTS } from './reconciler';

const MIN_MS = 60_000;
const agoDate = (ms: number) => new Date(Date.now() - ms);
const MAX_TOTAL = 1 + BUILD_HOST_LOSS_EXTRA_ATTEMPTS; // 1 original + N host-loss retries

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
  // host_commands has no FK to templates, so clean it explicitly before the
  // template rows go; host_commands DOES cascade off hosts, but we delete it
  // explicitly too so a mid-test failure can't leak rows tied to a template
  // we're about to remove.
  for (const t of tplIds) await pg`DELETE FROM host_commands WHERE payload->>'templateId' = ${t}`;
  for (const t of tplIds) await pg`DELETE FROM templates WHERE id = ${t}`;
  for (const h of hostIds) await pg`DELETE FROM host_events WHERE host_id = ${h}`;
  for (const h of hostIds) await pg`DELETE FROM hosts WHERE id = ${h}`;
  await pg.end();
});

dbTest('re-enqueues onto a fresh healthy host and moves the template host pin', async () => {
  const deadHost = await host({ state: 'lost', lastHeartbeat: agoDate(20 * MIN_MS) }); // well past HOST_LOST_GRACE_MS (10 min)
  // Region-pinned to a REAL known DC ('fr-par', part of DEFAULT_REGIONS) rather
  // than left unscoped: pickHealthyBuildHost's ORDER BY last_heartbeat DESC picks
  // the globally freshest 'ready' host with NO region filter, so on a shared dev
  // Postgres with a real host-agent heartbeating (not a test fixture) an
  // unscoped assertion on "which host won" is a genuine, reproduced flake — this
  // pins the candidate set to hosts THIS test controls.
  const freshHost = await host({ state: 'ready', lastHeartbeat: new Date(), region: 'fr-par' });
  const t = await tpl({ state: 'building', hostId: deadHost, region: 'fr-par' });
  const cmd = await makeHostCommand(pg!, { hostId: deadHost, templateId: t }, { op: 'template.build_from_image' });

  await reconcileWedgedTemplateBuilds();

  const [oldCmd] = await pg!`SELECT status, finished_at FROM host_commands WHERE id = ${cmd}`;
  expect(oldCmd.status).toBe('failed');
  expect(oldCmd.finished_at).not.toBeNull();

  const [tplRow] = await pg!`SELECT state, host_id FROM templates WHERE id = ${t}`;
  expect(tplRow.state, 'template must stay building — a healthy host took over the build').toBe('building');
  expect(tplRow.host_id, 'the rootfs pin must move to the new host (rootfs is host-local)').toBe(freshHost);

  const newCmds = await pg!`SELECT * FROM host_commands WHERE payload->>'templateId' = ${t} AND id <> ${cmd}`;
  expect(newCmds.length).toBe(1);
  expect(newCmds[0].host_id).toBe(freshHost);
  expect(newCmds[0].status).toBe('pending');
  expect(newCmds[0].op).toBe('template.build_from_image');
  expect(newCmds[0].attempts).toBe(0); // a FRESH command, not a bumped-attempts resurrection of the old one

  // recordHostEvent is fire-and-forget (hostEvents.ts: "the promise is detached
  // on purpose — the caller MUST NOT await it") — give the async insert a beat.
  // Without this the assertion below is a genuine, observed flake (caught in review:
  // a bare re-run of this suite failed here with 0 rows before this fix).
  await new Promise((r) => setTimeout(r, 250));
  const evs = await pg!`SELECT kind FROM host_events WHERE host_id = ${freshHost} AND kind = 'template_build_host_lost_retry'`;
  expect(evs.length).toBeGreaterThanOrEqual(1);
});

dbTest('a Railpack build whose host was lost is taken over only by a host that has Railpack', async () => {
  const deadHost = await host({ state: 'lost', lastHeartbeat: agoDate(20 * MIN_MS) });
  const rolled = await host({ state: 'ready', lastHeartbeat: agoDate(20_000), region: 'fr-par' });
  await host({ state: 'ready', lastHeartbeat: new Date(), region: 'fr-par' });   // fresher, and cannot
  await pg!`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"railpackV":1}'::jsonb WHERE id = ${rolled}`;
  const t = await tpl({ state: 'building', hostId: deadHost, region: 'fr-par' });
  const cmd = await makeHostCommand(pg!, { hostId: deadHost, templateId: t }, { op: 'template.build_from_git' });
  await pg!`UPDATE host_commands SET payload = payload || '{"builder":"railpack"}'::jsonb WHERE id = ${cmd}`;

  await reconcileWedgedTemplateBuilds();

  const next = await pg!`SELECT host_id, payload->>'builder' AS builder FROM host_commands WHERE payload->>'templateId' = ${t} AND id <> ${cmd}`;
  expect(next.map((c: any) => [c.host_id, c.builder])).toEqual([[rolled, 'railpack']]);
});

dbTest('a build with a store of its own whose host was lost is taken over by a host that has such stores, last by one that had no room', async () => {
  const deadHost = await host({ state: 'lost', lastHeartbeat: agoDate(20 * MIN_MS) });
  const able = await host({ state: 'ready', lastHeartbeat: agoDate(30_000), region: 'fr-par' });
  const full = await host({ state: 'ready', lastHeartbeat: agoDate(10_000), region: 'fr-par' });
  await host({ state: 'ready', lastHeartbeat: new Date(), region: 'fr-par' });   // fresher, and cannot
  await pg!`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"ownStoreV":1}'::jsonb WHERE id IN (${able}, ${full})`;
  const t = await tpl({ state: 'building', hostId: deadHost, region: 'fr-par' });
  const cmd = await makeHostCommand(pg!, { hostId: deadHost, templateId: t }, { op: 'template.build_from_git' });
  const says = { store: 'own', dockerfile: 'as it was', noRoomOn: [full] };
  await pg!`UPDATE host_commands SET payload = payload || ${pg!.json(says)} WHERE id = ${cmd}`;

  await reconcileWedgedTemplateBuilds();

  const next = await pg!`SELECT host_id, payload FROM host_commands WHERE payload->>'templateId' = ${t} AND id <> ${cmd}`;
  expect(next.map((c: any) => [c.host_id, c.payload])).toEqual([[able, expect.objectContaining(says)]]);
});

dbTest('a build that carried variables fails instead of running elsewhere without them, and they are scrubbed', async () => {
  const deadHost = await host({ state: 'lost', lastHeartbeat: agoDate(20 * MIN_MS) });
  await host({ state: 'ready', lastHeartbeat: new Date(), region: 'fr-par' });
  const t = await tpl({ state: 'building', hostId: deadHost, region: 'fr-par' });
  const cmd = await makeHostCommand(pg!, { hostId: deadHost, templateId: t }, { op: 'template.build_from_git' });
  await pg!`UPDATE host_commands SET payload = payload || ${pg!.json({ buildEnv: { NPM_TOKEN: 's3cret' } })} WHERE id = ${cmd}`;

  await reconcileWedgedTemplateBuilds();

  expect((await pg!`SELECT state FROM templates WHERE id = ${t}`)[0].state).toBe('failed');
  const cmds = await pg!`SELECT id, payload FROM host_commands WHERE payload->>'templateId' = ${t}`;
  expect(cmds.map((c: any) => c.id)).toEqual([cmd]);
  expect(cmds[0].payload).not.toHaveProperty('buildEnv');
});

dbTest('a host lost WITHIN the grace period is left alone (false-kill safety)', async () => {
  // Just barely 'lost' — well under HOST_LOST_GRACE_MS (10 min). A healthy host
  // DOES exist too, so a wrongly-firing reaper here would have somewhere to go —
  // proving the grace gate, not a "no host available" false negative, is what's
  // holding it back.
  const deadHost = await host({ state: 'lost', lastHeartbeat: agoDate(2 * MIN_MS) });
  await host({ state: 'ready', lastHeartbeat: new Date() });
  const t = await tpl({ state: 'building', hostId: deadHost });
  const cmd = await makeHostCommand(pg!, { hostId: deadHost, templateId: t }, { op: 'template.build_from_spec' });

  await reconcileWedgedTemplateBuilds();

  const [row] = await pg!`SELECT status FROM host_commands WHERE id = ${cmd}`;
  expect(row.status, 'a briefly-lost host must NOT get its build failed').toBe('pending');
  const [tplRow] = await pg!`SELECT state, host_id FROM templates WHERE id = ${t}`;
  expect(tplRow.state).toBe('building');
  expect(tplRow.host_id).toBe(deadHost);
});

dbTest('no healthy build host, WITHIN capacity-wait deadline → WAITS (not failed, retry not consumed)', async () => {
  // Phase-4 recovery state machine: a build host is lost + retry budget remains,
  // but NO healthy replacement is free this cycle. The reaper must NOT fail the
  // template on the spot and must NOT consume a retry — it leaves the command
  // 'pending' so a later cycle retries the instant a host frees up, and emits a
  // waiting_for_replacement event. Host lost only ~12 min: past the 10-min grace
  // but well inside the 10+20 = 30-min capacity-wait deadline.
  const deadHost = await host({ state: 'lost', lastHeartbeat: agoDate(12 * MIN_MS) });
  // Region string that resolves to NO datacenters (resolveRegionToDatacenters
  // returns null for an unrecognized region) → deterministically "no healthy host"
  // regardless of other 'ready' hosts in the shared test DB.
  const t = await tpl({ state: 'building', hostId: deadHost, region: 'zz-nonexistent-test-region' });
  const cmd = await makeHostCommand(pg!, { hostId: deadHost, templateId: t }, { op: 'template.build_from_context' });

  await reconcileWedgedTemplateBuilds();

  const [row] = await pg!`SELECT status FROM host_commands WHERE id = ${cmd}`;
  expect(row.status, 'no-capacity within deadline must LEAVE the command pending, not terminalize it').toBe('pending');
  const [tplRow] = await pg!`SELECT state, host_id FROM templates WHERE id = ${t}`;
  expect(tplRow.state, 'template must keep polling building while waiting for capacity').toBe('building');
  expect(tplRow.host_id, 'host pin unchanged while waiting').toBe(deadHost);

  await new Promise((r) => setTimeout(r, 250));
  const waiting = await pg!`SELECT kind FROM host_events WHERE host_id = ${deadHost} AND kind = 'template_build_waiting_for_replacement'`;
  expect(waiting.length, 'must emit a waiting_for_replacement event').toBeGreaterThanOrEqual(1);
  const failedEv = await pg!`SELECT kind FROM host_events WHERE host_id = ${deadHost} AND kind = 'template_build_host_lost'`;
  expect(failedEv.length, 'must NOT emit a terminal host_lost event while still waiting').toBe(0);
});

dbTest('no healthy build host, capacity-wait deadline ELAPSED → template terminalizes to failed', async () => {
  // Same "no healthy host" shape, but the host has now been unreachable far past
  // the 10-min grace + 20-min capacity-wait deadline (35 min) — a permanently
  // capacity-starved region must eventually surface the failure, not poll forever.
  const deadHost = await host({ state: 'lost', lastHeartbeat: agoDate(35 * MIN_MS) });
  const t = await tpl({ state: 'building', hostId: deadHost, region: 'zz-nonexistent-test-region' });
  const cmd = await makeHostCommand(pg!, { hostId: deadHost, templateId: t }, { op: 'template.build_from_context' });

  await reconcileWedgedTemplateBuilds();

  const [row] = await pg!`SELECT status FROM host_commands WHERE id = ${cmd}`;
  expect(row.status).toBe('failed');
  const [tplRow] = await pg!`SELECT state, build_logs FROM templates WHERE id = ${t}`;
  expect(tplRow.state).toBe('failed');
  expect(tplRow.build_logs ?? '').toContain('capacity-wait deadline');

  await new Promise((r) => setTimeout(r, 250));
  const evs = await pg!`SELECT kind FROM host_events WHERE host_id = ${deadHost} AND kind = 'template_build_host_lost'`;
  expect(evs.length).toBeGreaterThanOrEqual(1);
});

dbTest('retry budget exhausted → fails even though a healthy host is free', async () => {
  const deadHost = await host({ state: 'lost', lastHeartbeat: agoDate(20 * MIN_MS) });
  await host({ state: 'ready', lastHeartbeat: new Date() }); // budget must gate BEFORE this is even consulted
  const t = await tpl({ state: 'building', hostId: deadHost });
  // Seed (MAX_TOTAL - 1) prior terminal attempts for this template; the one
  // live command under test brings the count to exactly MAX_TOTAL.
  for (let i = 0; i < MAX_TOTAL - 1; i++) {
    await makeHostCommand(pg!, { hostId: deadHost, templateId: t }, { op: 'template.build_from_image', status: 'failed' });
  }
  const cmd = await makeHostCommand(pg!, { hostId: deadHost, templateId: t }, { op: 'template.build_from_image' });

  await reconcileWedgedTemplateBuilds();

  const [row] = await pg!`SELECT status FROM host_commands WHERE id = ${cmd}`;
  expect(row.status).toBe('failed');
  const [tplRow] = await pg!`SELECT state, build_logs FROM templates WHERE id = ${t}`;
  expect(tplRow.state).toBe('failed');
  expect(tplRow.build_logs ?? '').toContain('budget exhausted');
});

dbTest("a template that already left 'building' (e.g. mid-cancel) is never touched", async () => {
  // Guards the template.build_cancel edge case: POST /:id/cancel synchronously
  // flips the template to 'failed' BEFORE enqueueing template.build_cancel, so
  // by the time this reaper looks, t.state <> 'building' already — the JOIN's
  // `t.state = 'building'` guard must exclude it even though the op still
  // matches the `op LIKE 'template.build_%'` filter (build_cancel does too).
  const deadHost = await host({ state: 'lost', lastHeartbeat: agoDate(20 * MIN_MS) });
  const t = await tpl({ state: 'failed', hostId: deadHost });
  const cmd = await makeHostCommand(pg!, { hostId: deadHost, templateId: t }, { op: 'template.build_cancel' });

  await reconcileWedgedTemplateBuilds();

  const [row] = await pg!`SELECT status FROM host_commands WHERE id = ${cmd}`;
  expect(row.status, 'a non-building template must never have its stray command touched').toBe('pending');
});

dbTest('is idempotent — a second consecutive run is a no-op on already-handled rows', async () => {
  const deadHost = await host({ state: 'lost', lastHeartbeat: agoDate(20 * MIN_MS) });
  const freshHost = await host({ state: 'ready', lastHeartbeat: new Date(), region: 'fr-par' }); // scoped — see the first test's comment
  const t = await tpl({ state: 'building', hostId: deadHost, region: 'fr-par' });
  const cmd = await makeHostCommand(pg!, { hostId: deadHost, templateId: t }, { op: 'template.build_from_git' });

  await reconcileWedgedTemplateBuilds();
  const afterFirst = await pg!`SELECT id FROM host_commands WHERE payload->>'templateId' = ${t}`;
  expect(afterFirst.length).toBe(2); // old (failed) + one fresh re-enqueue

  // Running it again must not re-claim the now-'failed' old command, must not
  // touch the freshly-enqueued 'pending' one (its host is 'ready', not 'lost'),
  // and must not mint a second re-enqueue.
  await reconcileWedgedTemplateBuilds();
  const afterSecond = await pg!`SELECT id, status, host_id FROM host_commands WHERE payload->>'templateId' = ${t}`;
  expect(afterSecond.length).toBe(2);
  const [tplRow] = await pg!`SELECT host_id FROM templates WHERE id = ${t}`;
  expect(tplRow.host_id).toBe(freshHost);
});

// ── Adversarial additions (independent review, 2026-07-23) ─────────────────
// The tests above are the author's own fence. These attack the three claims
// the writeup leans on hardest: (1) the atomic-claim idempotency actually
// holds under REAL concurrent execution (not just "run it twice sequentially"),
// (2) the attempt-budget boundary is exactly where the code says it is (off-
// by-one is the classic bug here), and (3) a host that recovers is provably
// never touched, not just "a lost-long-enough host was never selected".

dbTest('TRUE concurrency: two overlapping reconciler ticks racing the SAME stuck command never both re-enqueue', async () => {
  // Promise.all — not two sequential awaits — so both invocations' SELECTs can
  // race each other for real before either claim UPDATE lands, exercising the
  // exact "conditional atomic UPDATE, check RETURNING length" claim under
  // genuine concurrent access to the same Postgres rows (sequential runs, as
  // the 'is idempotent' test above does, only prove the SECOND pass sees the
  // FIRST pass's already-committed write — a weaker guarantee than this).
  const deadHost = await host({ state: 'lost', lastHeartbeat: agoDate(20 * MIN_MS) });
  const freshHost = await host({ state: 'ready', lastHeartbeat: new Date(), region: 'fr-par' }); // scoped — see the first test's comment
  const t = await tpl({ state: 'building', hostId: deadHost, region: 'fr-par' });
  const cmd = await makeHostCommand(pg!, { hostId: deadHost, templateId: t }, { op: 'template.build_from_image' });

  await Promise.all([reconcileWedgedTemplateBuilds(), reconcileWedgedTemplateBuilds()]);

  const rows = await pg!`SELECT id, status, host_id FROM host_commands WHERE payload->>'templateId' = ${t}`;
  // Exactly 2 rows total: the original (now failed) + exactly ONE re-enqueue.
  // A double-re-enqueue bug would show up here as 3 rows (old + two new pending
  // commands, i.e. two live builds racing on the same template).
  expect(rows.length, 'must never mint two replacement commands for one claimed row').toBe(2);
  const [origRow] = rows.filter((r: any) => r.id === cmd);
  expect(origRow.status).toBe('failed');
  const liveRows = rows.filter((r: any) => r.id !== cmd);
  expect(liveRows.length, 'exactly one live re-enqueue must exist, not zero or two').toBe(1);
  expect(liveRows[0].status).toBe('pending');
  expect(liveRows[0].host_id).toBe(freshHost);

  const [tplRow] = await pg!`SELECT host_id FROM templates WHERE id = ${t}`;
  expect(tplRow.host_id).toBe(freshHost);
});

dbTest('attempt budget boundary: exactly ONE retry short of exhaustion still re-enqueues', async () => {
  // MAX_TOTAL - 2 prior terminal attempts + the one live command under test =
  // attemptsSoFar == MAX_TOTAL - 1, i.e. budgetLeft = (MAX_TOTAL-1 < MAX_TOTAL)
  // = true — the last chance the budget allows. Paired with the existing
  // "retry budget exhausted" test (which seeds MAX_TOTAL-1 prior + 1 live =
  // exactly MAX_TOTAL), this pins down the EXACT transition point rather than
  // just one side of it — an off-by-one here would either fail one retry too
  // early or grant one too many.
  const deadHost = await host({ state: 'lost', lastHeartbeat: agoDate(20 * MIN_MS) });
  const freshHost = await host({ state: 'ready', lastHeartbeat: new Date(), region: 'fr-par' }); // scoped — see the first test's comment
  const t = await tpl({ state: 'building', hostId: deadHost, region: 'fr-par' });
  for (let i = 0; i < MAX_TOTAL - 2; i++) {
    await makeHostCommand(pg!, { hostId: deadHost, templateId: t }, { op: 'template.build_from_image', status: 'failed' });
  }
  const cmd = await makeHostCommand(pg!, { hostId: deadHost, templateId: t }, { op: 'template.build_from_image' });

  await reconcileWedgedTemplateBuilds();

  const [row] = await pg!`SELECT status FROM host_commands WHERE id = ${cmd}`;
  expect(row.status, 'the claimed old command is always terminalized regardless of outcome').toBe('failed');
  const [tplRow] = await pg!`SELECT state, host_id FROM templates WHERE id = ${t}`;
  expect(tplRow.state, 'template must stay building — this is still within budget').toBe('building');
  expect(tplRow.host_id).toBe(freshHost);
  const newCmds = await pg!`SELECT id FROM host_commands WHERE payload->>'templateId' = ${t} AND id <> ${cmd} AND status = 'pending'`;
  expect(newCmds.length).toBe(1);
});

dbTest('a host that recovers (lost → ready) before the reaper runs is never touched — no false-kill', async () => {
  // Simulates the flap-back-to-ready race: the host WAS 'lost' past the grace
  // period, but by the time reconcileWedgedTemplateBuilds actually runs its
  // candidate SELECT, a fresh heartbeat has already flipped it back to
  // 'ready' (exactly what POST /:id/heartbeat's auto-revert-from-lost does in
  // production). The candidate query's `h.state = 'lost'` predicate must
  // exclude it outright — proving the gate is genuinely on CURRENT host
  // state, not a cached/stale read.
  const recoveredHost = await host({ state: 'lost', lastHeartbeat: agoDate(20 * MIN_MS) });
  const t = await tpl({ state: 'building', hostId: recoveredHost });
  const cmd = await makeHostCommand(pg!, { hostId: recoveredHost, templateId: t }, { op: 'template.build_from_image' });

  // The host recovers: fresh heartbeat, state flips back to 'ready' — mirrors
  // hosts.ts's `CASE WHEN state = 'lost' THEN 'ready' ELSE state END`.
  await pg!`UPDATE hosts SET state = 'ready', last_heartbeat = now() WHERE id = ${recoveredHost}`;

  await reconcileWedgedTemplateBuilds();

  const [row] = await pg!`SELECT status FROM host_commands WHERE id = ${cmd}`;
  expect(row.status, 'a build on a host that has since recovered must NEVER be false-killed').toBe('pending');
  const [tplRow] = await pg!`SELECT state, host_id FROM templates WHERE id = ${t}`;
  expect(tplRow.state).toBe('building');
  expect(tplRow.host_id).toBe(recoveredHost);
});
