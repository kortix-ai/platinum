// The LAST link in the peer-group chain: does the heartbeat RESPONSE actually
// carry the groups?
//
// Every other link is covered — the policy (peerGroups.test.ts), the query
// (peerGroups.int.test.ts), the wire shape both languages agree on
// (peerGroups.wire.test.ts + peer_wire_test.go), and what the agent does with
// them (l2iso_test.go). None of them sees this one, and this one is where a
// merge that dropped a field, or a guard that returns early, would land.
//
// It fails the same silent way as the rest: the field goes missing, the agent
// reads absence as "authorise nothing", and every peer element is withdrawn.
// Nothing errors. Guest-to-guest traffic simply stops being allowed again.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeTemplate, makeHost, makeOrg, makeSandbox, cleanupOrg } from './test/factories';
import { resetPeerGroupCache } from './peerGroups';
import { juicefsFilesystemRecoveryHeartbeatIntakeToken } from './juicefsQuotaRecovery';

const { hostsRoute } = await import('./api/hosts');

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', tplId = '', hostId = '', otherHost = '';
let cellA = '', cellB = '', plainVm = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', {
    role: 'host',
    hostId: c.req.header('x-test-host-id') ?? '',
    apiKeyId: 'key_test', orgId: 'org_admin',
  });
  await next();
});
app.route('/h', hostsRoute);
app.onError((e, c) => c.json({ error: String(e) }, 400));

/** One heartbeat, as the agent sends it. */
async function beat(asHost: string, body: Record<string, unknown> = {}) {
  resetPeerGroupCache();
  const res = await app.request(`/h/${asHost}/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-host-id': asHost },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) as any };
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  tplId = await makeTemplate(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  otherHost = await makeHost(pg, { state: 'ready' });
  cellA = await makeSandbox(pg, { orgId, templateId: tplId, hostId }, { state: 'running' });
  cellB = await makeSandbox(pg, { orgId, templateId: tplId, hostId }, { state: 'running' });
  plainVm = await makeSandbox(pg, { orgId, templateId: tplId, hostId }, { state: 'running' });
  await pg`UPDATE sandboxes SET runtime = 'cell' WHERE id IN (${cellA}, ${cellB})`;
  await pg`UPDATE sandboxes SET runtime = 'microvm' WHERE id = ${plainVm}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${orgId})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${tplId}`;
  await pg`DELETE FROM hosts WHERE id IN (${hostId}, ${otherHost})`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('the heartbeat response carries the peer group for a running cell pair', async () => {
  const { status, body } = await beat(hostId);
  expect(status).toBe(200);
  expect(body.peerGroups, 'the field must be PRESENT on the response').toBeDefined();
  expect(Array.isArray(body.peerGroups)).toBe(true);
  expect(body.peerGroups.length).toBe(1);
  expect(body.peerGroups[0].id).toBe(orgId);
  expect([...body.peerGroups[0].sandboxes].sort()).toEqual([cellA, cellB].sort());
  // The microVM on the same host is not a cell and must not be peered with one.
  expect(body.peerGroups[0].sandboxes).not.toContain(plainVm);
});

dbTest('ALWAYS PRESENT, even when empty — absence would mean something else', async () => {
  // The agent reads an absent field as "authorise nothing" and withdraws
  // everything. That is the right reading of silence for an allowlist, which is
  // exactly why the CP must never be silent by accident: a host with no cells
  // has to say so, rather than leave the agent to infer it.
  const { status, body } = await beat(otherHost);
  expect(status).toBe(200);
  expect(body.peerGroups).toBeDefined();
  expect(body.peerGroups).toEqual([]);
});

dbTest('a host is only told about ITS OWN cells', async () => {
  // The group is scoped by host_id, and the heartbeat is host-authenticated, so
  // one host learning another's sandbox ids would be both a leak and a bug that
  // makes the agent try to peer TAPs it does not have.
  const { body } = await beat(otherHost);
  const ids = (body.peerGroups ?? []).flatMap((g: any) => g.sandboxes);
  expect(ids).not.toContain(cellA);
  expect(ids).not.toContain(cellB);
});

dbTest('a stopped peer disappears from the very next beat', async () => {
  await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${cellB}`;
  try {
    const { body } = await beat(hostId);
    // One remaining cell authorises nothing, so the group leaves the wire
    // entirely rather than shrinking to a member that can pair with nobody.
    expect(body.peerGroups).toEqual([]);
  } finally {
    await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${cellB}`;
  }
});

dbTest('a host cannot ask for another host\'s heartbeat', async () => {
  // hostSelfGuard, checked here because this response now carries sandbox ids.
  const res = await app.request(`/h/${hostId}/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-host-id': otherHost },
    body: '{}',
  });
  expect(res.status).toBe(403);
});

// ── agent rollback ──────────────────────────────────────────────────────────

dbTest('a rolled-back agent stops advertising isolate, rather than keeping a stale claim', async () => {
  // The heartbeat's metadata merge writes only keys that are PRESENT, so an
  // agent that predates advertisedRunnerKinds() would have left the last value
  // in place: the scheduler keeps placing cells on a host that can no longer run
  // one, and the old agent ignores runtime/orgId, mints no credential and starts
  // no gateway. The cell boots with no storage configuration at all.
  const beatWith = async (body: Record<string, unknown>) => {
    const res = await app.request(`/h/${hostId}/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-host-id': hostId },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);
  };
  const kinds = async () => {
    const [row] = await pg!`SELECT metadata->'runnerKinds' AS rk FROM hosts WHERE id = ${hostId}`;
    return (row as any).rk;
  };

  // A current agent advertises both.
  await beatWith({ runnerKinds: ['microvm', 'isolate'], cpuUsedPct: 1 });
  expect(await kinds()).toEqual(['microvm', 'isolate']);

  // It can narrow the claim while still sending the field.
  await beatWith({ runnerKinds: ['microvm'], cpuUsedPct: 1 });
  expect(await kinds()).toEqual(['microvm']);

  // …and back up, so this is not just a one-way ratchet.
  await beatWith({ runnerKinds: ['microvm', 'isolate'], cpuUsedPct: 1 });
  expect(await kinds()).toEqual(['microvm', 'isolate']);

  // THE ROLLBACK: the field is gone entirely. The claim must go with it.
  await beatWith({ cpuUsedPct: 1 });
  expect(await kinds(), 'a stale isolate claim survived an agent rollback').toBeNull();
});

dbTest('the withdrawal preserves unrelated metadata while recording legacy recovery uncertainty', async () => {
  // What I first tried to assert here was "no extra UPDATE fires", using xmin.
  // That cannot work: the heartbeat rewrites the row every beat anyway to move
  // last_heartbeat, so xmin changes regardless and says nothing about the
  // metadata statement. The premise was wrong, not the guard.
  //
  // What IS observable: once the key is gone, repeated legacy beats leave the
  // unrelated metadata untouched. Each authenticated beat also records its
  // recovery observation; omission must remain unknown, never healthy.
  await pg!`UPDATE hosts SET metadata = '{"cpu_used_pct":1,"keepMe":"yes"}'::jsonb WHERE id = ${hostId}`;
  const read = async () => (await pg!`SELECT metadata FROM hosts WHERE id = ${hostId}`)[0] as any;
  const before = (await read()).metadata;
  for (let i = 0; i < 3; i++) {
    await app.request(`/h/${hostId}/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-host-id': hostId },
      body: JSON.stringify({}),
    });
  }
  const after = (await read()).metadata;
  expect(after.runnerKinds, 'the key must stay gone').toBeUndefined();
  expect(after.keepMe, 'the withdrawal stripped an unrelated key').toBe('yes');
  const { juicefsRootRecoveryObservation: observation, juicefsQuotaHandoffV, juicefsRecoveryIntake, ...unrelated } = after;
  expect(unrelated).toEqual(before);
  expect(juicefsQuotaHandoffV, 'legacy heartbeat explicitly withdraws handoff capability').toBe(0);
  expect(observation.reported).toBe(false);
  expect(observation.incident).toBeNull();
  expect(Number.isFinite(Date.parse(observation.observedAt))).toBe(true);
  // Omission is explicitly unknown, not a healthy no-incident witness. It
  // remains recorded for diagnostics, but may never complete the intake.
  const intake = { rootIncidentReported: false, incident: null, quotaSignals: [], rootSignals: [], gitSignals: [], gitManifestComplete: false };
  const token = juicefsFilesystemRecoveryHeartbeatIntakeToken(intake);
  expect(juicefsRecoveryIntake).toEqual({ token, completedToken: null });
});

dbTest('an explicit null root incident is a certified healthy recovery witness', async () => {
  const { status } = await beat(hostId, { juicefsRootRecoveryIncident: null });
  expect(status).toBe(200);
  const [row] = await pg!`SELECT metadata FROM hosts WHERE id = ${hostId}`;
  const metadata = (row as any).metadata;
  expect(metadata.juicefsRootRecoveryObservation).toMatchObject({ reported: true, incident: null });
  const intake = { rootIncidentReported: true, incident: null, quotaSignals: [], rootSignals: [], gitSignals: [], gitManifestComplete: false };
  const token = juicefsFilesystemRecoveryHeartbeatIntakeToken(intake);
  expect(metadata.juicefsRecoveryIntake).toEqual({ token, completedToken: token });
});

dbTest('and the statement itself carries the existence guard', async () => {
  // The reason for the guard is not correctness but churn: without it a legacy
  // heartbeat issues the same no-op UPDATE every five seconds, on every host,
  // forever. That cost is invisible from outside the process, so it is pinned in
  // the source instead — the same way the sharedVolumeGatewayMetrics rollback
  // below it is.
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const src = readFileSync(join(import.meta.dir, 'api', 'hosts.ts'), 'utf8');
  const i = src.indexOf('if (body.runnerKinds === undefined) {');
  expect(i, 'the rollback withdrawal is gone').toBeGreaterThan(0);
  const block = src.slice(i, i + 700);
  expect(block).toContain("- 'runnerKinds'");
  expect(block, 'the UPDATE is unguarded and will fire on every legacy beat')
    .toContain("? 'runnerKinds'");
});
