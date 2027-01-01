// POST /internal/hosts/:id/sandboxes/:sbxId/guest-caps — a create's guest caps,
// sent by the host AFTER the create's completion (host-agent
// volBootCapsAfterComplete) so the completion no longer waits for the guest RPC.
// The caps are evidence about the TEMPLATE (recordSandboxGuestCaps), so the
// route takes them only for this host's own sandbox.create of this sandbox.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { hostsRoute } from './hosts';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let hostId = '';
let otherHostId = '';
let templateId = '';
const sandboxIds: string[] = [];

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((err: any, c) => c.json({ error: String(err?.message ?? err) }, 500));
app.route('/', hostsRoute);

const post = (host: string, sbx: string, body: unknown) => app.request(`/${host}/sandboxes/${sbx}/guest-caps`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const templateCaps = async () =>
  (await pg!`SELECT guest_caps, guest_caps_at FROM templates WHERE id = ${templateId}`)[0] as { guest_caps: string[] | null; guest_caps_at: Date | null };

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  otherHostId = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg, { hostId });
  currentAuth = { orgId: 'org_admin', apiKeyId: 'host-key', role: 'host', hostId, scopes: ['host:*'] };
});

afterAll(async () => {
  if (!pg) return;
  for (const id of sandboxIds) await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
  for (const id of sandboxIds) await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id IN (${hostId}, ${otherHostId})`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest("a host's own create of the sandbox records its guest caps on the template", async () => {
  const sbx = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'running' });
  sandboxIds.push(sbx);
  const create = await makeHostCommand(pg!, { hostId, sandboxId: sbx }, { op: 'sandbox.create', status: 'done', finishedAt: new Date() });
  await pg!`UPDATE templates SET guest_caps = NULL, guest_caps_at = NULL WHERE id = ${templateId}`;

  const res = await post(hostId, sbx, { commandId: create, guestCaps: ['vol1', 'exec'] });
  expect(res.status).toBe(200);
  const t = await templateCaps();
  expect(t.guest_caps).toEqual(['exec', 'vol1']);
  expect(t.guest_caps_at).not.toBeNull();
});

dbTest('caps for any other command, sandbox or host are refused and record nothing', async () => {
  const sbx = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'running' });
  const elsewhere = await makeSandbox(pg!, { orgId, templateId, hostId: otherHostId }, { state: 'running' });
  sandboxIds.push(sbx, elsewhere);
  const start = await makeHostCommand(pg!, { hostId, sandboxId: sbx }, { op: 'sandbox.start', status: 'done', finishedAt: new Date() });
  const create = await makeHostCommand(pg!, { hostId, sandboxId: sbx }, { op: 'sandbox.create', status: 'done', finishedAt: new Date() });
  const foreign = await makeHostCommand(pg!, { hostId: otherHostId, sandboxId: elsewhere }, { op: 'sandbox.create', status: 'done', finishedAt: new Date() });
  await pg!`UPDATE templates SET guest_caps = NULL, guest_caps_at = NULL WHERE id = ${templateId}`;

  expect((await post(hostId, sbx, { commandId: start, guestCaps: ['vol1'] })).status).toBe(404);            // a start is not evidence
  expect((await post(hostId, elsewhere, { commandId: create, guestCaps: ['vol1'] })).status).toBe(404);     // the create was of another sandbox
  expect((await post(hostId, elsewhere, { commandId: foreign, guestCaps: ['vol1'] })).status).toBe(404);    // another host's command
  expect((await post(otherHostId, elsewhere, { commandId: foreign, guestCaps: ['vol1'] })).status).toBe(403); // acting as another host
  expect((await post(hostId, sbx, { commandId: create, guestCaps: 'vol1' })).status).toBe(400);
  expect((await post(hostId, sbx, { commandId: 'nope', guestCaps: ['vol1'] })).status).toBe(400);
  expect((await post(hostId, sbx, { commandId: create, guestCaps: Array.from({ length: 65 }, (_, i) => `c${i}`) })).status).toBe(400);
  expect((await templateCaps()).guest_caps).toBeNull();
});
