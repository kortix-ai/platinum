// The /commands/poll route marks a host as answered when it answers, so with
// placement.repoll_grace_ms > 0 it still counts as polling for that long
// (commandWake.ts BETWEEN TWO POLLS): the agent asks again within tens of ms, and in that
// gap placement.prefer_polling_hosts must still see it, or a burst built in the gap all
// goes to the other host (prod 2026-12-23 15:21Z: 71 / 31). A poll whose client went away
// answers nobody, so it leaves no mark.
import { afterAll, afterEach, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, makeHostCommand, cleanupOrg } from '../test/factories';
import { resetWaiters, waitingHostIds } from '../commandWake';
import { hostsRoute } from './hosts';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', hostId = '', tplId = '';
const sbxIds: string[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId, scopes: ['host:*'] }); await next(); });
app.route('/', hostsRoute);
const poll = async (waitMs: number, signal?: AbortSignal) => {
  const res = await app.request(`/${hostId}/commands/poll?max=4&wait_ms=${waitMs}`, { method: 'POST', signal });
  return JSON.parse((await res.text()).trim() || '[]') as any[];
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg); tplId = await makeTemplate(pg);
  hostId = await makeHost(pg, { state: 'ready' });
});
afterEach(() => { resetWaiters(); });
const G = 60_000;   // the grace the scheduler would pass (placement.repoll_grace_ms)
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  for (const id of sbxIds) { await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`; await pg`DELETE FROM sandboxes WHERE id = ${id}`; }
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg`DELETE FROM templates WHERE id = ${tplId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('a long-poll that ran out with no work leaves its host counted as polling', async () => {
  expect(waitingHostIds(G)).not.toContain(hostId);
  expect(await poll(50)).toEqual([]);
  expect(waitingHostIds(G)).toContain(hostId);
});

dbTest('a poll answered at once with work leaves the mark too: the agent asks again while it runs it', async () => {
  const sbx = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: 'stopped' });
  sbxIds.push(sbx);
  const cmd = await makeHostCommand(pg!, { hostId, sandboxId: sbx }, { op: 'sandbox.start', status: 'pending' });
  expect((await poll(8000)).map((r) => r.id)).toContain(cmd);
  expect(waitingHostIds(G)).toContain(hostId);
  await pg!`DELETE FROM host_commands WHERE id = ${cmd}`;
});

dbTest('a poll whose client went away answers nobody and leaves no mark', async () => {
  const ac = new AbortController();
  const p = poll(20_000, ac.signal).catch(() => []);
  await new Promise((r) => setTimeout(r, 100));   // the route is waiting now
  expect(waitingHostIds(G)).toContain(hostId);       // a live waiter
  ac.abort();
  await p;
  await new Promise((r) => setTimeout(r, 50));
  expect(waitingHostIds(G)).not.toContain(hostId);
});
