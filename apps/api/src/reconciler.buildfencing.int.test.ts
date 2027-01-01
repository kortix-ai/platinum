// Build-attempt FENCING + credential-safety + log-authz fences (provider-
// migration hardening, Phases 4 + 5). Against a real Postgres (own hosts/
// templates/commands/events, cleaned up after) — every guard here is SQL-shaped
// (atomic claims, JOIN op allow-lists, jsonb secret scrubs, the /build-logs
// obsolete-attempt UPDATE) so a source-only fence can't verify it.
//
// Covers the test-matrix items not owned by the sibling buildhostloss/buildstall
// suites:
//   - a partitioned old host still 'in_progress' is NEVER replayed (strictly-
//     pending recovery — the interim build-attempt fence)
//   - a host that RECOVERED (no longer 'lost') is left strictly alone
//   - recovery is atomic (old failed + exactly one replacement, never a half
//     state) — the property that makes a crash between claim and enqueue resume
//   - a private-repo credential is NEVER replayed to a replacement host, and is
//     scrubbed from the terminalized command's payload (no durable secret in
//     "terminal command history")
//   - the replacement pick honours the region boundary — a null-region legacy
//     template is pinned to the lost host's region, never an arbitrary global host
//   - template.build_cancel never counts as a live producing command / retry
//   - /build-logs from an OBSOLETE (superseded/finished) host is rejected 409 and
//     cannot move current progress/liveness timestamps; a bare heartbeat advances
//     LIVENESS only, a real chunk advances PROGRESS too.

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeTemplate, makeHost, makeHostCommand } from './test/factories';
import { reconcileWedgedTemplateBuilds } from './reconciler';
import { hostsRoute } from './api/hosts';

const MIN_MS = 60_000;
const agoDate = (ms: number) => new Date(Date.now() - ms);

let pg: ReturnType<typeof postgres> | null = null;
const hostIds: string[] = [];
const tplIds: string[] = [];

async function host(opts: Parameters<typeof makeHost>[1] = {}): Promise<string> {
  const id = await makeHost(pg!, opts); hostIds.push(id); return id;
}
async function tpl(opts: Parameters<typeof makeTemplate>[1] = {}): Promise<string> {
  const id = await makeTemplate(pg!, opts); tplIds.push(id); return id;
}

// A minimal app that mounts the real hostsRoute under an auth-injecting
// middleware so the /build-logs route runs against the real DB with a host
// credential the test controls (via the x-test-host-id header). hostSelfGuard
// only needs auth.hostId to equal the :id in the path.
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  const hostId = c.req.header('x-test-host-id') ?? '';
  c.set('auth', { role: 'host', hostId, apiKeyId: 'key_test', orgId: 'org_admin' });
  await next();
});
app.route('/h', hostsRoute);
// POST /build-logs as `asHost` (path id + credential both = asHost, so
// hostSelfGuard passes and the authz turns entirely on the LIVE-producing-command
// EXISTS check under test).
const postBuildLogs = (asHost: string, body: unknown) =>
  app.request(`/h/${asHost}/build-logs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-host-id': asHost },
    body: JSON.stringify(body),
  });

beforeAll(() => { if (DB_READY) pg = intPg(); });
afterAll(async () => {
  if (!pg) return;
  for (const t of tplIds) await pg`DELETE FROM host_commands WHERE payload->>'templateId' = ${t}`;
  for (const t of tplIds) await pg`DELETE FROM templates WHERE id = ${t}`;
  for (const h of hostIds) await pg`DELETE FROM host_events WHERE host_id = ${h}`;
  for (const h of hostIds) await pg`DELETE FROM host_commands WHERE host_id = ${h}`;
  for (const h of hostIds) await pg`DELETE FROM hosts WHERE id = ${h}`;
  await pg.end();
});

// ── Phase 4: strictly-pending recovery fence ────────────────────────────────

dbTest('a partitioned old host still IN_PROGRESS is NEVER replayed (no double-builder)', async () => {
  // The core build-attempt fence: an in_progress command means the (possibly
  // just-partitioned, not truly dead) old host MIGHT still be building. Replaying
  // it would spawn a second builder whose later manifest PUT could clobber the
  // replacement's artifact. Recovery is restricted to STRICTLY pending commands.
  const deadHost = await host({ state: 'lost', lastHeartbeat: agoDate(15 * MIN_MS), region: 'fr-par' });
  await host({ state: 'ready', lastHeartbeat: new Date(), region: 'fr-par' }); // a replacement IS available
  const t = await tpl({ state: 'building', hostId: deadHost, region: 'fr-par' });
  const cmd = await makeHostCommand(pg!, { hostId: deadHost, templateId: t },
    { op: 'template.build_from_image', status: 'in_progress' });

  await reconcileWedgedTemplateBuilds();

  const [row] = await pg!`SELECT status FROM host_commands WHERE id = ${cmd}`;
  expect(row.status, 'an in_progress build must NOT be terminalized/replayed').toBe('in_progress');
  const newCmds = await pg!`SELECT id FROM host_commands WHERE payload->>'templateId' = ${t} AND id <> ${cmd}`;
  expect(newCmds.length, 'no replacement builder may be spawned for an in_progress build').toBe(0);
  const [tplRow] = await pg!`SELECT state FROM templates WHERE id = ${t}`;
  expect(tplRow.state).toBe('building');
});

dbTest('a host that RECOVERED (no longer lost) is left strictly alone', async () => {
  // The candidate SELECT gates on h.state='lost'; a host that re-heartbeated back
  // to 'ready' since going quiet is not a candidate at all — its pending build is
  // its own to run. (The claim UPDATE additionally re-checks host still-lost, so
  // even a recovery racing between SELECT and claim can't cause a false kill.)
  const recoveredHost = await host({ state: 'ready', lastHeartbeat: new Date(), region: 'fr-par' });
  const t = await tpl({ state: 'building', hostId: recoveredHost, region: 'fr-par' });
  const cmd = await makeHostCommand(pg!, { hostId: recoveredHost, templateId: t }, { op: 'template.build_from_image' });

  await reconcileWedgedTemplateBuilds();

  const [row] = await pg!`SELECT status FROM host_commands WHERE id = ${cmd}`;
  expect(row.status, 'a recovered host keeps its own build').toBe('pending');
  const [tplRow] = await pg!`SELECT state FROM templates WHERE id = ${t}`;
  expect(tplRow.state).toBe('building');
});

dbTest('recovery is atomic: old command failed + EXACTLY ONE replacement (crash-resumable by construction)', async () => {
  // claim + host-pin move + replacement enqueue run in ONE transaction, so there
  // is never a "terminalized old command with no replacement" corpse: a crash
  // mid-recovery rolls the whole thing back and the next cycle retries. Observed
  // externally: the old command is failed AND exactly one new pending command
  // exists on the new host — never a partial state.
  const deadHost = await host({ state: 'lost', lastHeartbeat: agoDate(15 * MIN_MS), region: 'fr-par' });
  const freshHost = await host({ state: 'ready', lastHeartbeat: new Date(), region: 'fr-par' });
  const t = await tpl({ state: 'building', hostId: deadHost, region: 'fr-par' });
  const cmd = await makeHostCommand(pg!, { hostId: deadHost, templateId: t }, { op: 'template.build_from_spec' });

  await reconcileWedgedTemplateBuilds();

  const [oldCmd] = await pg!`SELECT status FROM host_commands WHERE id = ${cmd}`;
  expect(oldCmd.status).toBe('failed');
  const newCmds = await pg!`SELECT host_id, status FROM host_commands WHERE payload->>'templateId' = ${t} AND id <> ${cmd}`;
  expect(newCmds.length, 'exactly one replacement, never zero-or-two (atomic)').toBe(1);
  expect(newCmds[0].host_id).toBe(freshHost);
  expect(newCmds[0].status).toBe('pending');
  const [tplRow] = await pg!`SELECT host_id FROM templates WHERE id = ${t}`;
  expect(tplRow.host_id, 'host pin moved to the replacement in the same tx').toBe(freshHost);
});

// ── Phase 4: private-repo credential safety ─────────────────────────────────

// Whole in the command, or sealed in it for a host that asks (buildToken.ts).
for (const [how, secret] of [['', { token: 'FAKE-REPO-TOKEN-not-a-real-credential' }], [', sealed', { token: '', tokenSealed: { n: 'fake', c: 'fake' } }]] as const)
dbTest(`a private-repo token${how} is NEVER replayed to a replacement + is scrubbed from terminal history`, async () => {
  const deadHost = await host({ state: 'lost', lastHeartbeat: agoDate(15 * MIN_MS), region: 'fr-par' });
  const freshHost = await host({ state: 'ready', lastHeartbeat: new Date(), region: 'fr-par' });
  const t = await tpl({ state: 'building', hostId: deadHost, region: 'fr-par' });
  // A from-git build carrying a raw repo token in its payload (exactly as
  // templates.ts /from-git enqueues it).
  const cmd = await makeHostCommand(pg!, { hostId: deadHost, templateId: t }, { op: 'template.build_from_git' });
  // A clearly-fake, non-secret-shaped placeholder (must not look like a real PAT
  // or the secret scanner would flag this test file).
  await pg!`UPDATE host_commands SET payload = payload || ${pg!.json(secret)}::jsonb WHERE id = ${cmd}`;

  await reconcileWedgedTemplateBuilds();

  // (1) NOT replayed: no new build command on the fresh host.
  const newCmds = await pg!`SELECT id FROM host_commands WHERE payload->>'templateId' = ${t} AND id <> ${cmd}`;
  expect(newCmds.length, 'a credentialed build must NOT be auto-replayed to a replacement host').toBe(0);
  // (2) template failed with an actionable, credential-specific reason.
  const [tplRow] = await pg!`SELECT state, build_logs FROM templates WHERE id = ${t}`;
  expect(tplRow.state).toBe('failed');
  expect(tplRow.build_logs ?? '').toContain('private-repo credential');
  // (3) SCRUBBED from the terminalized command's payload — no durable secret.
  const [oldCmd] = await pg!`SELECT status, payload FROM host_commands WHERE id = ${cmd}`;
  expect(oldCmd.status).toBe('failed');
  expect(oldCmd.payload?.token, 'the raw token must be scrubbed from the terminalized command').toBeUndefined();
  expect(oldCmd.payload).not.toHaveProperty('tokenSealed');
});

// ── Phase 4: region / control-plane boundary ────────────────────────────────

dbTest('a NULL-region legacy template is pinned to the lost host region — never an arbitrary global host', async () => {
  // A null-region template on a lost host. The ONLY healthy host is in a
  // resolvable region (nl-ams). WITHOUT the region fallback the replacement pick
  // was pickHealthyBuildHost(undefined) → "anywhere" → it would grab the nl-ams
  // host cross-region (rootfs is host/region-local — wrong). WITH the fallback it
  // pins to the DEAD HOST's region; here that region is deliberately unresolvable,
  // so the pick returns null and the build WAITS instead of jumping the boundary.
  // (Unresolvable region → deterministic "no replacement" regardless of any hosts
  // left over from sibling tests in this shared-DB suite.)
  const deadHost = await host({ state: 'lost', lastHeartbeat: agoDate(15 * MIN_MS), region: 'zz-fence-region-a' });
  const otherRegionHost = await host({ state: 'ready', lastHeartbeat: new Date(), region: 'nl-ams' });
  const t = await tpl({ state: 'building', hostId: deadHost, region: null }); // legacy null-region row
  const cmd = await makeHostCommand(pg!, { hostId: deadHost, templateId: t }, { op: 'template.build_from_image' });

  await reconcileWedgedTemplateBuilds();

  const onOther = await pg!`SELECT id FROM host_commands WHERE host_id = ${otherRegionHost} AND payload->>'templateId' = ${t}`;
  expect(onOther.length, 'must NOT re-enqueue across the region boundary onto the nl-ams host').toBe(0);
  const [row] = await pg!`SELECT status FROM host_commands WHERE id = ${cmd}`;
  expect(row.status, 'null-region pinned to (unresolvable) dead-host region → wait, never grab a foreign host').toBe('pending');
});

dbTest('a NULL-region template DOES recover within its own (lost host) region', async () => {
  // Same shape, but now a healthy host exists in the dead host's region (fr-par):
  // the null-region fallback resolves to fr-par and the build recovers WITHIN that
  // region. Assert on the picked host's REGION (not a specific id) so a fr-par
  // host left over from a sibling test can't flake this.
  const deadHost = await host({ state: 'lost', lastHeartbeat: agoDate(15 * MIN_MS), region: 'fr-par' });
  await host({ state: 'ready', lastHeartbeat: new Date(), region: 'fr-par' });
  const t = await tpl({ state: 'building', hostId: deadHost, region: null });
  const cmd = await makeHostCommand(pg!, { hostId: deadHost, templateId: t }, { op: 'template.build_from_image' });

  await reconcileWedgedTemplateBuilds();

  const newCmds = await pg!`
    SELECT h.region FROM host_commands hc JOIN hosts h ON h.id = hc.host_id
     WHERE hc.payload->>'templateId' = ${t} AND hc.id <> ${cmd}`;
  expect(newCmds.length).toBe(1);
  expect(newCmds[0].region, 'recovered within the dead host region').toBe('fr-par');
});

// ── Phase 4: producing-op allow-list (cancel excluded) ──────────────────────

dbTest('template.build_cancel is NOT a live producing command — a lost host with only a cancel is left alone', async () => {
  // A build_cancel matched the old LIKE 'template.build_%' and could be replayed
  // as if it were a build. With the exact allow-list it isn't a candidate.
  const deadHost = await host({ state: 'lost', lastHeartbeat: agoDate(15 * MIN_MS), region: 'fr-par' });
  await host({ state: 'ready', lastHeartbeat: new Date(), region: 'fr-par' });
  const t = await tpl({ state: 'building', hostId: deadHost, region: 'fr-par' });
  const cancel = await makeHostCommand(pg!, { hostId: deadHost, templateId: t }, { op: 'template.build_cancel', status: 'pending' });

  await reconcileWedgedTemplateBuilds();

  const [row] = await pg!`SELECT status FROM host_commands WHERE id = ${cancel}`;
  expect(row.status, 'a lone build_cancel is not a producing build to recover').toBe('pending');
  const newCmds = await pg!`SELECT id FROM host_commands WHERE payload->>'templateId' = ${t} AND id <> ${cancel}`;
  expect(newCmds.length).toBe(0);
});

dbTest('retry-budget count ignores template.build_cancel rows', async () => {
  // A user who cancelled once then hit a genuine host-loss must still get the
  // full host-loss retry budget: cancel rows are not build ATTEMPTS. Seed many
  // cancels + one live build; the reaper must still re-enqueue (budget intact).
  const deadHost = await host({ state: 'lost', lastHeartbeat: agoDate(15 * MIN_MS), region: 'fr-par' });
  const freshHost = await host({ state: 'ready', lastHeartbeat: new Date(), region: 'fr-par' });
  const t = await tpl({ state: 'building', hostId: deadHost, region: 'fr-par' });
  // Enough cancels that, if they COUNTED as attempts, the budget (1 + default 2)
  // would be blown and the build would fail instead of recover.
  for (let i = 0; i < 5; i++) {
    await makeHostCommand(pg!, { hostId: deadHost, templateId: t }, { op: 'template.build_cancel', status: 'failed' });
  }
  const cmd = await makeHostCommand(pg!, { hostId: deadHost, templateId: t }, { op: 'template.build_from_image' });

  await reconcileWedgedTemplateBuilds();

  const [tplRow] = await pg!`SELECT state FROM templates WHERE id = ${t}`;
  expect(tplRow.state, 'cancels must not exhaust the retry budget').toBe('building');
  const newBuilds = await pg!`SELECT host_id FROM host_commands WHERE payload->>'templateId' = ${t} AND op = 'template.build_from_image' AND status = 'pending'`;
  expect(newBuilds.length).toBe(1);
  expect(newBuilds[0].host_id).toBe(freshHost);
});

// ── Phase 5: /build-logs authz + progress-vs-liveness ───────────────────────

dbTest('/build-logs from an OBSOLETE host (no live producing command) is rejected 409 and moves NO timestamps', async () => {
  // After a host-loss failover the OLD host's build command is terminalized. If
  // it were still allowed to POST /build-logs it could clobber the NEW builder's
  // progress + reset the stall clock. The authz now requires a LIVE producing
  // command on the requesting host, so a superseded/historical host gets 409 and
  // touches nothing.
  const oldHost = await host({ state: 'ready', lastHeartbeat: new Date(), region: 'fr-par' });
  const t = await tpl({ state: 'building', hostId: null, region: 'fr-par', buildLastOutputAt: agoDate(5 * MIN_MS), buildLastHeartbeatAt: agoDate(5 * MIN_MS) });
  // The old host's command is already terminal (failover terminalized it).
  await makeHostCommand(pg!, { hostId: oldHost, templateId: t }, { op: 'template.build_from_image', status: 'failed' });

  const before = await pg!`SELECT build_last_output_at, build_last_heartbeat_at, build_logs FROM templates WHERE id = ${t}`;
  const res = await postBuildLogs(oldHost, { templateId: t, chunk: 'obsolete host output\n', progress: true });
  expect(res.status, 'an obsolete attempt must be refused').toBe(409);

  const after = await pg!`SELECT build_last_output_at, build_last_heartbeat_at, build_logs FROM templates WHERE id = ${t}`;
  expect(after[0].build_last_output_at?.getTime()).toBe(before[0].build_last_output_at?.getTime());
  expect(after[0].build_last_heartbeat_at?.getTime()).toBe(before[0].build_last_heartbeat_at?.getTime());
  expect(after[0].build_logs, 'an obsolete host must not append to current build logs').toBe(before[0].build_logs);

  // And the rejection is recorded for the incident timeline.
  await new Promise((r) => setTimeout(r, 250));
  const evs = await pg!`SELECT kind FROM host_events WHERE host_id = ${oldHost} AND kind = 'build_output_rejected_obsolete'`;
  expect(evs.length).toBeGreaterThanOrEqual(1);
});

dbTest('/build-logs from the CURRENT builder: bare heartbeat advances LIVENESS only; real output advances PROGRESS', async () => {
  const builder = await host({ state: 'ready', lastHeartbeat: new Date(), region: 'fr-par' });
  const t = await tpl({ state: 'building', hostId: null, region: 'fr-par', buildLastOutputAt: agoDate(30 * MIN_MS), buildLastHeartbeatAt: agoDate(30 * MIN_MS) });
  await makeHostCommand(pg!, { hostId: builder, templateId: t }, { op: 'template.build_from_image', status: 'in_progress' });

  // (1) A bare liveness heartbeat (empty chunk, progress:false) advances
  //     build_last_heartbeat_at but NOT build_last_output_at.
  const r1 = await postBuildLogs(builder, { templateId: t, chunk: '', progress: false });
  expect(r1.status).toBe(200);
  const a1 = await pg!`SELECT build_last_output_at, build_last_heartbeat_at FROM templates WHERE id = ${t}`;
  expect(a1[0].build_last_heartbeat_at.getTime(), 'liveness advanced').toBeGreaterThan(agoDate(2 * MIN_MS).getTime());
  expect(a1[0].build_last_output_at.getTime(), 'a bare heartbeat must NOT advance progress').toBeLessThan(agoDate(20 * MIN_MS).getTime());

  // (2) A real output chunk advances PROGRESS (and liveness).
  const r2 = await postBuildLogs(builder, { templateId: t, chunk: 'Step 3/9 : RUN pip install\n', progress: true });
  expect(r2.status).toBe(200);
  const a2 = await pg!`SELECT build_last_output_at, build_phase, build_logs FROM templates WHERE id = ${t}`;
  expect(a2[0].build_last_output_at.getTime(), 'real output advanced progress').toBeGreaterThan(agoDate(2 * MIN_MS).getTime());
  expect(a2[0].build_logs ?? '').toContain('pip install');
});
