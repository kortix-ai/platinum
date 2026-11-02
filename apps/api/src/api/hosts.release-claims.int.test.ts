// A HOST AGENT THAT RESTARTED GIVES BACK WHAT ITS PREDECESSOR HELD.
//
// Prod, 2026-10-17 00:17:24, the deploy-hosts canary roll of 51.158.248.122: a create
// claimed in the old agent's last poll was acked and never run. It stayed in_progress
// (its visibility timeout is 40 min) while the client's wait ran out on a box nothing
// was building. The new agent calls /commands/release-claims before its first poll;
// every acked claim older than that call belongs to a process that no longer exists.
//
// Real Postgres, the real route.

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { hostsRoute } from './hosts';
import { policyFor } from '../hostCommandPolicy';
import { newCommitId, newMergeJobId, newMountId, newVolumeId } from '../vol/paths';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', HOST = '', OTHER = '';
const VOLS: string[] = [];
const FP = 'a'.repeat(64);
const sha = (c: string) => c.repeat(64).slice(0, 64);

const app = new Hono<{ Variables: { auth: any } }>();
let asHost = '';
app.use('*', async (c, next) => {
  c.set('auth', { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: asHost, scopes: ['host:*'] });
  await next();
});
app.route('/', hostsRoute);

const release = (hostId: string) => {
  asHost = hostId;
  return app.request(`/${hostId}/commands/release-claims`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
};

/** A claim as the old agent left it: in_progress, picked and (unless told) acked. */
async function claim(hostId: string, op: string, o: { maxAttempts?: number; acked?: boolean } = {}) {
  const sbx = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'provisioning' });
  const id = await makeHostCommand(pg!, { hostId, sandboxId: sbx }, { op, status: 'in_progress', maxAttempts: o.maxAttempts ?? 1 });
  await pg!`UPDATE host_commands SET picked_at = now() - interval '5 seconds',
             acked_at = ${o.acked === false ? null : pg!`now() - interval '5 seconds'`} WHERE id = ${id}`;
  return id;
}
const row = async (id: string) => (await pg!`SELECT status, attempts, picked_at, acked_at, error_message FROM host_commands WHERE id = ${id}`)[0] as any;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  OTHER = await makeHost(pg, { state: 'ready' });
  // HOST is also a volume gateway, for the merge case.
  await pg`UPDATE hosts SET vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1' WHERE id = ${HOST}`;
});
afterAll(async () => {
  if (!pg) return;
  for (const v of VOLS) {
    await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id IN (${HOST}, ${OTHER})`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM hosts WHERE id IN (${HOST}, ${OTHER})`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('a create the old agent acked and never ran fails NOW with the reason, not at its 40 min timeout', async () => {
  const create = await claim(HOST, 'sandbox.create');
  const res = await release(HOST);
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.failed).toBeGreaterThanOrEqual(1);
  expect(body.ops).toContain('sandbox.create');
  const r = await row(create);
  expect(r.status).toBe('failed');
  expect(r.error_message).toContain('host agent restarted');
});

dbTest('an op with attempts left is re-queued for the new agent, not failed', async () => {
  const del = await claim(HOST, 'sandbox.delete', { maxAttempts: 2 });
  await release(HOST);
  const r = await row(del);
  expect(r.status).toBe('pending');
  expect(r.picked_at).toBeNull();
  expect(r.acked_at).toBeNull();
  expect(r.attempts).toBe(1);
});

// Prod 2026-10-29 22:04:56, a deliberate roll of node-5: a drive mount's volume.sync
// died with the agent and was failed, leaving the mount behind head until the minute
// reconcile. A sync (and a change-log apply) is safe to run again, so the policy gives
// it the attempt the release needs.
for (const op of ['volume.sync', 'volume.logapply']) {
  dbTest(`a ${op} the old agent was running is re-queued for the new agent`, async () => {
    const id = await claim(HOST, op, { maxAttempts: policyFor(op).maxAttempts });
    const body = await (await release(HOST)).json() as any;
    expect(body.ops).toContain(op);
    const r = await row(id);
    expect(r.status).toBe('pending');
    expect(r.picked_at).toBeNull();
    expect(r.acked_at).toBeNull();
    expect(r.attempts).toBe(1);
  });
}

// Prod 2026-10-30 01:20, a host roll: the gateway agent died mid-merge and release-claims
// failed its volume.gateway.merge, but the batch's jobs stayed running under that failed
// command, so the volume's FIFO (and every writer waiting on head) held until the minute
// merge reaper found them. The merge is not re-queued as it was sent (its payload pins the
// head it merged onto, and a re-queued row also survives a visibility-timeout reap without
// the deadline doubling a slow merge needs); its jobs go back to the FIFO now, nobody
// charged, and the next batch is sent on the head as it is.
dbTest('a merge the old agent was running sends its jobs on at once, not at the minute reaper', async () => {
  const { dispatchMerge } = await import('../vol/commits');
  const vol = newVolumeId(), head = newCommitId(), side = newCommitId(), job = newMergeJobId();
  VOLS.push(vol);
  const commit = (id: string, onHead: boolean, baseId: string | null) => pg!`
    INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, base_id, author_kind, mount_id, sub_path,
                                image_sha, index_sha, size_bytes, s3_written, stats)
    VALUES (${id}, ${vol}, ${ORG}, ${onHead ? 1 : null}, ${onHead}, ${onHead ? 'init' : 'side'}, ${baseId}, 'system',
            ${onHead ? null : newMountId()}, '', ${sha(id.slice(-1))}, ${sha('e')}, 1073741824, true, '{}'::jsonb)`;
  await pg!`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
              gateway_host_id, vol_format, commit_seq)
            VALUES (${vol}, ${ORG}, ${vol.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${HOST}, 1, 1)`;
  await commit(head, true, null);
  await pg!`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${vol}`;
  await commit(side, false, head);
  await pg!`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, sub_path) VALUES (${job}, ${vol}, ${side}, '')`;
  const cmd = await dispatchMerge(vol);
  expect(cmd).toBeTruthy();
  await pg!`UPDATE host_commands SET status = 'in_progress', picked_at = now() - interval '5 seconds', acked_at = now() - interval '5 seconds'
             WHERE id = ${cmd}`;

  const body = await (await release(HOST)).json() as any;
  expect(body.ops).toContain('volume.gateway.merge');
  expect((await row(cmd!)).status).toBe('failed');
  const [j] = await pg!`SELECT state, attempts, command_id FROM volume_merge_jobs WHERE id = ${job}`;
  expect([j!.state, Number(j!.attempts), j!.command_id]).toEqual(['pending', 0, null]);
  // Its short outage backoff over, the next batch goes to the gateway.
  await pg!`UPDATE volume_merge_jobs SET not_before = NULL WHERE id = ${job}`;
  const next = await dispatchMerge(vol);
  expect(next).toBeTruthy();
  expect(next).not.toBe(cmd);
});

dbTest('an UNACKED claim is left to the poll redelivery, which hands it to the new agent', async () => {
  const create = await claim(HOST, 'sandbox.create', { acked: false });
  await release(HOST);
  expect((await row(create)).status).toBe('in_progress');
});

dbTest("another host's claims are not touched", async () => {
  const theirs = await claim(OTHER, 'sandbox.create');
  await release(HOST);
  expect((await row(theirs)).status).toBe('in_progress');
});

dbTest("a host cannot release another host's claims", async () => {
  const theirs = await claim(OTHER, 'sandbox.create');
  asHost = HOST;
  const res = await app.request(`/${OTHER}/commands/release-claims`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  expect(res.status).toBeGreaterThanOrEqual(400);
  expect((await row(theirs)).status).toBe('in_progress');
});

dbTest('nothing held: a no-op that says so', async () => {
  await pg!`UPDATE host_commands SET status = 'done' WHERE host_id = ${HOST} AND status = 'in_progress'`;
  const body = await (await release(HOST)).json() as any;
  expect(body).toMatchObject({ ok: true, retried: 0, failed: 0 });
});
