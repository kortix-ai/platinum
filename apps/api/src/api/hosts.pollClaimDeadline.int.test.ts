// hosts.poll_claim_deadline_ms through the real POST /:id/commands/poll (hostCommandClaim.ts claimHostCommandsWithin):
// a first claim with no answer by its deadline (its database connection gone silent: prod 2026-12-09, one host's
// commands reached it 12.5 s after their creates committed) is answered empty at once, not after the long-poll wait;
// what the late claim took is given back when it lands and the host woken; the host's next poll claims without a
// deadline and gets it. And releaseLateClaim gives back only rows still exactly as that claim left them.
import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, makeHostCommand, cleanupOrg } from '../test/factories';
import * as claimModule from '../hostCommandClaim';
import { __setConfigValueForTest } from '../config';
import { hostsRoute } from './hosts';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', hostId = '', tplId = '';
const sbxIds: string[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId, scopes: ['host:*'] }); await next(); });
app.route('/', hostsRoute);
const poll = async () => {
  const t0 = performance.now();
  const res = await app.request(`/${hostId}/commands/poll?max=4&wait_ms=8000`, { method: 'POST' });
  const body = JSON.parse((await res.text()).trim() || '[]') as any[];
  return { status: res.status, ids: body.map((r) => r.id as string), ms: performance.now() - t0 };
};
async function pendingCommand(): Promise<string> {
  const sbx = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: 'stopped' });
  sbxIds.push(sbx);
  return makeHostCommand(pg!, { hostId, sandboxId: sbx }, { op: 'sandbox.start', status: 'pending' });
}
const row = async (id: string) => (await pg!`SELECT status, picked_at, acked_at FROM host_commands WHERE id = ${id}`)[0] as any;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg); tplId = await makeTemplate(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  __setConfigValueForTest('hosts.poll_claim_deadline_ms', 2000);
});
afterAll(async () => {
  __setConfigValueForTest('hosts.poll_claim_deadline_ms', undefined);
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  for (const id of sbxIds) { await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`; await pg`DELETE FROM sandboxes WHERE id = ${id}`; }
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg`DELETE FROM templates WHERE id = ${tplId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('a late first claim answers empty at once; its rows come back and the next poll (no deadline) gets them', async () => {
  const cmd = await pendingCommand();
  const real = claimModule.claimHostCommandsWithin;
  const deadlines: number[] = [];
  // The first claim "goes silent": it answers late (here: right after the poll was answered), as a stuck connection would.
  const spy = spyOn(claimModule, 'claimHostCommandsWithin').mockImplementation(async (h, max, deadlineMs, claim, onLate) => {
    deadlines.push(deadlineMs);
    if (deadlineMs > 0 && deadlines.length === 1) {
      setTimeout(() => { claimModule.claimHostCommands(h, max).then((rows) => { if (rows.length) onLate?.(rows); }); }, 20);
      return { rows: [], late: true };
    }
    return real(h, max, deadlineMs, claim, onLate);
  });
  try {
    const first = await poll();
    expect(first.ids).toEqual([]);
    expect(first.ms).toBeLessThan(1_000);        // not the 8 s long-poll wait
    // The late claim lands, takes the command, and makes it due again: still in progress, picked more than 3 s ago.
    let r: any;
    for (let i = 0; i < 100; i++) {
      r = await row(cmd);
      if (r.picked_at && Date.now() - new Date(r.picked_at).getTime() > 3_000) break;
      await Bun.sleep(10);
    }
    expect(r.status).toBe('in_progress');
    expect(Date.now() - new Date(r.picked_at).getTime()).toBeGreaterThan(3_000);
    const second = await poll();
    expect(second.ids).toEqual([cmd]);
    expect(deadlines[0]).toBe(2000);
    expect(deadlines[1]).toBe(0);                 // right after a late one: no deadline
    await pg!`UPDATE host_commands SET acked_at = now() WHERE id = ${cmd}`;
    await poll();
    expect(deadlines[2]).toBe(2000);              // and back to the deadline after
  } finally { spy.mockRestore(); }
}, 20_000);

dbTest('releaseLateClaim makes due again only rows still as that claim left them, and never marks one untaken', async () => {
  const [a, b, c] = [await pendingCommand(), await pendingCommand(), await pendingCommand()];
  const rows = await claimModule.claimHostCommands(hostId, 50);
  const ours = rows.filter((x: any) => [a, b, c].includes(x.id));
  expect(ours.length).toBe(3);
  await pg!`UPDATE host_commands SET acked_at = now() WHERE id = ${b}`;                                  // the host got it after all
  await pg!`UPDATE host_commands SET picked_at = picked_at + interval '5 seconds' WHERE id = ${c}`;       // a later claim handed it out again
  expect(await claimModule.releaseLateClaim(hostId, ours)).toBe(1);
  // a: still in progress (never "untaken"), and the next claim hands it out again at once.
  expect((await row(a)).status).toBe('in_progress');
  expect((await claimModule.claimHostCommands(hostId, 50)).map((x: any) => x.id)).toEqual([a]);
  expect((await row(b)).status).toBe('in_progress');
  expect((await row(c)).status).toBe('in_progress');
  await pg!`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id IN (${a}, ${b}, ${c})`;
});
