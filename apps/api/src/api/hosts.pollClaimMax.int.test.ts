// hosts.poll_claim_max through the real POST /:id/commands/poll and /commands/ack (hostCommandClaim.ts pollClaimLimit):
// unset, a host asking ?max=4 gets 4 commands per poll, as before; set, one poll hands it what is due up to the knob,
// boots first, and one ack takes the whole batch. Prod us-east 2026-12-15, 100 creates at once: each host took its
// ~50 restores in 12-14 polls of 4 and a create waited p50 204 ms from its commit to the poll that handed it out.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, makeHostCommand, cleanupOrg } from '../test/factories';
import { __setConfigValueForTest } from '../config';
import { hostsRoute } from './hosts';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', hostId = '', tplId = '';
const sbxIds: string[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId, scopes: ['host:*'] }); await next(); });
app.route('/', hostsRoute);
// Exactly what the agent sends (host-agent main.go pollLoop), without the long-poll wait.
const poll = async () => {
  const res = await app.request(`/${hostId}/commands/poll?max=4`, { method: 'POST' });
  expect(res.status).toBe(200);
  return JSON.parse((await res.text()).trim() || '[]') as any[];
};
const ack = async (ids: string[]) => app.request(`/${hostId}/commands/ack`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids }),
});
async function pending(op: string, n: number): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const sbx = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: 'stopped' });
    sbxIds.push(sbx);
    out.push(await makeHostCommand(pg!, { hostId, sandboxId: sbx }, { op, status: 'pending' }));
  }
  return out;
}
const finish = async (ids: string[]) => {
  if (ids.length) await pg!`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id IN ${pg!(ids)}`;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg); tplId = await makeTemplate(pg);
  hostId = await makeHost(pg, { state: 'ready' });
});
afterAll(async () => {
  __setConfigValueForTest('hosts.poll_claim_max', undefined);
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  for (const id of sbxIds) { await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`; await pg`DELETE FROM sandboxes WHERE id = ${id}`; }
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg`DELETE FROM templates WHERE id = ${tplId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('unset: a host asking ?max=4 gets 4 per poll, as before', async () => {
  __setConfigValueForTest('hosts.poll_claim_max', undefined);
  const ids = await pending('sandbox.start', 10);
  const got: number[] = [];
  const seen: string[] = [];
  for (let i = 0; i < 4; i++) {
    const rows = await poll();
    got.push(rows.length);
    seen.push(...rows.map((r) => r.id));
  }
  expect(got).toEqual([4, 4, 2, 0]);
  expect(seen.sort()).toEqual([...ids].sort());
  await finish(ids);
});

dbTest('set: one poll hands the host every due command up to the knob, and one ack takes them all', async () => {
  __setConfigValueForTest('hosts.poll_claim_max', 32);
  try {
    const background = await pending('sandbox.backup', 3);
    const boots = await pending('sandbox.restore_clone', 20);
    const rows = await poll();
    expect(rows.length).toBe(23);
    expect(rows.map((r) => r.id).sort()).toEqual([...background, ...boots].sort());
    expect((await poll()).length).toBe(0);
    const res = await ack(rows.map((r) => r.id));
    expect(res.status).toBe(200);
    const acked = await pg!`SELECT count(*)::int AS n FROM host_commands WHERE id IN ${pg!(rows.map((r) => r.id))} AND acked_at IS NOT NULL`;
    expect(acked[0]!.n).toBe(23);
    await finish([...background, ...boots]);
  } finally { __setConfigValueForTest('hosts.poll_claim_max', undefined); }
});

dbTest('set: when more is due than the knob, user boots still go first', async () => {
  __setConfigValueForTest('hosts.poll_claim_max', 8);
  try {
    const background = await pending('sandbox.backup', 3);   // older than the boots
    const boots = await pending('sandbox.restore_clone', 10);
    const first = await poll();
    expect(first.length).toBe(8);
    expect(first.every((r) => r.op === 'sandbox.restore_clone')).toBe(true);
    const second = await poll();
    expect(second.length).toBe(5);
    expect(second.filter((r) => r.op === 'sandbox.backup').map((r) => r.id).sort()).toEqual([...background].sort());
    await finish([...background, ...boots]);
  } finally { __setConfigValueForTest('hosts.poll_claim_max', undefined); }
});

dbTest('at the ack limit: a poll hands out 64, the ack of 64 is taken, the rest goes on the next poll', async () => {
  // The config refuses more than 64 (REGISTRY max); pollClaimLimit clamps to it too (hostCommandClaim.pollMax.test.ts).
  expect(() => __setConfigValueForTest('hosts.poll_claim_max', 65)).toThrow();
  __setConfigValueForTest('hosts.poll_claim_max', 64);
  try {
    const ids = await pending('sandbox.start', 70);
    const rows = await poll();
    expect(rows.length).toBe(64);
    expect((await ack(rows.map((r) => r.id))).status).toBe(200);
    expect((await poll()).length).toBe(6);
    await finish(ids);
  } finally { __setConfigValueForTest('hosts.poll_claim_max', undefined); }
}, 30_000);
