// A cell's state change reaches its host's peer group on the NEXT beat, not
// after the fleet-wide cache runs out.
//
// The group is read from a 10 s cache (PEER_GROUP_CACHE_MS) and the host beats
// every 5 s, so a cell that restarted used to wait up to 15 s before its peers
// were allowed to reach it again — measured 10-15 s on dev, with the ensemble
// acking through the bucket the whole time. The completion handler is the
// write that makes a cell 'running' (or not), so it drops the cache.
//
// Every beat here goes through the cache UNTOUCHED — unlike the heartbeat test
// next door, which resets it per beat and so could never see this.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeTemplate, makeHost, makeOrg, makeSandbox, makeHostCommand, cleanupOrg } from './test/factories';
import { resetPeerGroupCache } from './peerGroups';

const { hostsRoute } = await import('./api/hosts');

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', tplId = '', hostId = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'host', hostId: c.req.header('x-test-host-id') ?? '', apiKeyId: 'key_test', orgId: 'org_admin' });
  await next();
});
app.route('/h', hostsRoute);
app.onError((e, c) => c.json({ error: String(e) }, 400));

const post = (path: string, body: unknown) => app.request(`/h/${hostId}${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-test-host-id': hostId },
  body: JSON.stringify(body),
});

/** One heartbeat, as the agent sends it, through whatever the cache holds. */
async function members(): Promise<string[]> {
  const res = await post('/heartbeat', {});
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  return (body.peerGroups ?? []).flatMap((g: any) => g.sandboxes).sort();
}

/** The host reporting a lifecycle command done, with the state it left the sandbox in. */
async function complete(sandboxId: string, op: string, state: string) {
  const commandId = await makeHostCommand(pg!, { hostId, sandboxId }, { op, status: 'in_progress' });
  const res = await post('/commands/complete', {
    commandId, status: 'done',
    sandboxStateUpdate: { sandboxId, state, ...(state === 'running' ? { internalIp: '10.42.0.77' } : {}) },
  });
  expect(res.status).toBe(200);
  const [row] = await pg!`SELECT state FROM sandboxes WHERE id = ${sandboxId}`;
  expect((row as any).state, `${op} -> ${state} was not applied`).toBe(state);
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  tplId = await makeTemplate(pg);
  hostId = await makeHost(pg, { state: 'ready' });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${orgId})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${tplId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('a cell that finishes starting is in its group on the very next beat', async () => {
  const a = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: 'running', runtime: 'cell' });
  const b = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: 'starting', runtime: 'cell' });

  // Warm the cache while B is still starting: A alone authorises nothing.
  resetPeerGroupCache();
  expect(await members()).toEqual([]);

  await complete(b, 'sandbox.start', 'running');
  // Well inside PEER_GROUP_CACHE_MS. Without the drop this beat is answered
  // from the warm cache and B's peers stay locked out for up to 10 s more.
  expect(await members(), 'the started cell waited out the peer-group cache').toEqual([a, b].sort());
});

dbTest('a cell that stops leaves its group on the very next beat', async () => {
  // The stop direction matters to the host too: cell_stop.go picks handoff vs
  // preserve from the group it last heard. A group that still lists a peer
  // that already stopped makes the next stop wait out a handoff to nobody.
  const ids = (await pg!`SELECT id FROM sandboxes WHERE org_id = ${orgId} AND state = 'running'`).map((r: any) => r.id);
  expect(ids.length).toBe(2);
  resetPeerGroupCache();
  expect(await members()).toEqual([...ids].sort());

  await pg!`UPDATE sandboxes SET state = 'stopping' WHERE id = ${ids[0]}`;
  await complete(ids[0], 'sandbox.stop', 'stopped');
  expect(await members(), 'the stopped cell is still in the group the host is told').toEqual([]);
});

dbTest('a microVM completion leaves the cache alone', async () => {
  // The drop costs one fleet-wide read on the next beat. Cells are rare;
  // microVM completions are every create, stop and start on the fleet, and an
  // uncached per-beat read is exactly what became 52% of DB time next door
  // (warmCandidates). So the drop is gated on runtime = 'cell'.
  const [cell] = (await pg!`SELECT id FROM sandboxes WHERE org_id = ${orgId} AND state = 'running'`).map((r: any) => r.id);
  const vm = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: 'starting' });
  resetPeerGroupCache();
  expect(await members()).toEqual([]);

  // A cell becomes 'running' behind the cache's back — no completion, so the
  // only thing that could surface it on the next beat is a cache drop.
  const sneaky = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: 'running', runtime: 'cell' });
  await complete(vm, 'sandbox.start', 'running');
  expect(await members(), 'a microVM completion dropped the peer-group cache').toEqual([]);

  // And the cache does expire on its own: the bound this test relies on.
  resetPeerGroupCache();
  expect(await members()).toEqual([cell, sneaky].sort());
});
