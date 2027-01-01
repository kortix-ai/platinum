// POST /internal/hosts/:id/sandboxes/:sbxId/replica-arrived — a peer host
// reports it holds a warm copy of a sandbox's stop-snapshot. The row it writes
// makes that host the winning /resume target for the sandbox, so the route takes
// it only from a host the CP sent a sandbox.warm_chunks for that sandbox at that
// snap_version. Before (batch 9 review, 2026-11-16): any host key could name any
// sandbox in the region and pull its next resume — RAM, disk, sealed secrets —
// onto itself; a stale version also echoed the current one back.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { hostsRoute } from './hosts';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let srcHost = '';
let peerHost = '';
let rogueHost = '';
let templateId = '';
const sandboxIds: string[] = [];

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((err: any, c) => c.json({ error: String(err?.message ?? err) }, 500));
app.route('/', hostsRoute);

const asHost = (hostId: string) => { currentAuth = { orgId: 'org_admin', apiKeyId: `key-${hostId}`, role: 'host', hostId, scopes: ['host:*'] }; };
const arrive = (host: string, sbx: string, snapVersion: unknown) => app.request(`/${host}/sandboxes/${sbx}/replica-arrived`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ snapVersion }),
});
const replicas = async (sbx: string) =>
  (await pg!`SELECT host_id, snap_version::int AS snap_version FROM sandbox_replicas WHERE sandbox_id = ${sbx} ORDER BY host_id`) as any[];
async function warmSent(hostId: string, sbx: string, snapVersion: number) {
  const id = await makeHostCommand(pg!, { hostId, sandboxId: sbx }, { op: 'sandbox.warm_chunks', status: 'claimed' });
  await pg!`UPDATE host_commands SET payload = ${pg!.json({ sandboxId: sbx, snapVersion })} WHERE id = ${id}`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  orgId = await makeOrg(pg);
  srcHost = await makeHost(pg, { state: 'ready' });
  peerHost = await makeHost(pg, { state: 'ready' });
  rogueHost = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg, { hostId: srcHost });
});

afterAll(async () => {
  if (!pg) return;
  for (const id of sandboxIds) {
    await pg`DELETE FROM sandbox_replicas WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id IN (${srcHost}, ${peerHost}, ${rogueHost})`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function stoppedSandbox(snapVersion: number) {
  const sbx = await makeSandbox(pg!, { orgId, templateId, hostId: srcHost }, { state: 'stopped' });
  sandboxIds.push(sbx);
  await pg!`UPDATE sandboxes SET snap_version = ${snapVersion} WHERE id = ${sbx}`;
  return sbx;
}

dbTest('the peer the CP sent the warm to records its replica', async () => {
  const sbx = await stoppedSandbox(3);
  await warmSent(peerHost, sbx, 3);
  asHost(peerHost);
  const res = await arrive(peerHost, sbx, 3);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
  expect(await replicas(sbx)).toEqual([{ host_id: peerHost, snap_version: 3 }]);
  // Idempotent: a repeat just bumps warmed_at.
  expect((await arrive(peerHost, sbx, 3)).status).toBe(200);
  expect((await replicas(sbx)).length).toBe(1);
});

dbTest('a host that was never sent the warm is refused and records nothing', async () => {
  const sbx = await stoppedSandbox(5);
  await warmSent(peerHost, sbx, 5);          // the warm went to the peer, not the rogue
  asHost(rogueHost);
  const res = await arrive(rogueHost, sbx, 5);
  expect(res.status).toBe(409);
  expect(((await res.json()) as any).code).toBe('not_dispatched');
  // A warm of another version is not evidence for this one either.
  await warmSent(rogueHost, sbx, 4);
  expect((await arrive(rogueHost, sbx, 5)).status).toBe(409);
  // Nor is another sandbox's warm.
  const other = await stoppedSandbox(5);
  await warmSent(rogueHost, other, 5);
  expect((await arrive(rogueHost, sbx, 5)).status).toBe(409);
  // Acting as another host stays the self-guard's 403.
  expect((await arrive(peerHost, sbx, 5)).status).toBe(403);
  expect(await replicas(sbx)).toEqual([]);
});

dbTest('a stale arrival is ignored without echoing the current version', async () => {
  const sbx = await stoppedSandbox(7);
  await warmSent(peerHost, sbx, 6);
  asHost(peerHost);
  const res = await arrive(peerHost, sbx, 6);
  expect(res.status).toBe(200);
  const j: any = await res.json();
  expect(j).toEqual({ ok: true, ignored: 'stale snap_version' });
  expect(JSON.stringify(j)).not.toContain('7');
  expect(await replicas(sbx)).toEqual([]);
});

dbTest('junk versions are a 400', async () => {
  const sbx = await stoppedSandbox(1);
  asHost(peerHost);
  for (const v of [undefined, '1', 1.5, Number.MAX_SAFE_INTEGER + 2]) {
    expect((await arrive(peerHost, sbx, v)).status).toBe(400);
  }
});
