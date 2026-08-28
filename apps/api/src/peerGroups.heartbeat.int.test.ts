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
