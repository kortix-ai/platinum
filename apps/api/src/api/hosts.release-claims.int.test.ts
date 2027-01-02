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
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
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
            NULL, '', ${sha(id.slice(-1))}, ${sha('e')}, 1073741824, true, '{}'::jsonb)`;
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

// Rig 2026-11-02 (vvsmall, allen-metal): the agent restarted two minutes into a
// volume.unmount. The restarted agent failed the claim, the mount sat 'unmounting'
// until the stuck-command reaper put it back to mounted with "the detach did not
// finish; detach again", and an attach of the same volume at the same path then
// answered 503 until someone detached it by hand. The detach is sent again to the
// new agent instead (it is idempotent on the host), under a command the row names.
async function detaching(o: { sandboxState?: string; resumes?: number; half?: boolean } = {}) {
  const vol = newVolumeId(), head = newCommitId(), mount = newMountId();
  VOLS.push(vol);
  await pg!`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq)
            VALUES (${vol}, ${ORG}, ${vol.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 1)`;
  await pg!`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
            VALUES (${head}, ${vol}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg!`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${vol}`;
  const sbx = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: o.sandboxState ?? 'running' });
  const payload = { sandboxId: sbx, mountId: mount, commit: true, ...(o.resumes ? { detachResumes: o.resumes } : {}), ...(o.half ? { unmounted: true } : {}) };
  const cmd = await makeHostCommand(pg!, { hostId: HOST, sandboxId: sbx }, { op: 'volume.unmount', status: 'in_progress', maxAttempts: policyFor('volume.unmount').maxAttempts });
  await pg!`UPDATE host_commands SET payload = ${pg!.json(payload)}, picked_at = now() - interval '20 seconds', acked_at = now() - interval '20 seconds'
             WHERE id = ${cmd}`;
  await pg!`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state, command_id)
            VALUES (${mount}, ${vol}, ${ORG}, ${sbx}, ${HOST}, '/v', 1, ${head}, ${head}, 'unmounting', ${cmd})`;
  return { sbx, mount, cmd, vol };
}
const mountRow = async (id: string) => (await pg!`SELECT state, command_id, unmounted_at, error FROM volume_mounts WHERE id = ${id}`)[0] as any;
const unmountsOf = (mount: string) => pg!`SELECT id, status, payload FROM host_commands
  WHERE host_id = ${HOST} AND op = 'volume.unmount' AND payload->>'mountId' = ${mount} ORDER BY created_at`;

dbTest('a detach the old agent was running is sent again to the new agent, and its completion ends the mount', async () => {
  const { sbx, mount, cmd } = await detaching();
  const body = await (await release(HOST)).json() as any;
  expect(body.ops).toContain('volume.unmount');
  expect((await row(cmd)).status).toBe('failed');
  const cmds = await unmountsOf(mount);
  expect(cmds).toHaveLength(2);
  const again = cmds[1]!;
  expect(again.status).toBe('pending');
  expect(again.payload).toEqual({ sandboxId: sbx, mountId: mount, commit: true, detachResumes: 1 });
  expect(await mountRow(mount)).toMatchObject({ state: 'unmounting', command_id: again.id });

  // The new agent runs it: the mount ends, as any detach's completion ends it.
  await pg!`UPDATE host_commands SET status = 'in_progress', picked_at = now(), acked_at = now() WHERE id = ${again.id}`;
  asHost = HOST;
  const res = await app.request(`/${HOST}/commands/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ commandId: again.id, status: 'done', result: { finalCommit: null } }),
  });
  expect(res.status).toBe(200);
  // The volume half of a completion runs just after its commit.
  let m = await mountRow(mount);
  for (let i = 0; i < 100 && m.state !== 'unmounted'; i++) { await Bun.sleep(20); m = await mountRow(mount); }
  expect(m.state).toBe('unmounted');
  expect(m.unmounted_at).not.toBeNull();
});

dbTest('the heartbeat finds a detach the agent no longer holds and sends it again', async () => {
  const { mount, cmd } = await detaching();
  const { failVolCommandsOfDeadAgent } = await import('../vol/hostApi');
  await failVolCommandsOfDeadAgent(HOST, []);
  expect((await row(cmd)).status).toBe('failed');
  const cmds = await unmountsOf(mount);
  expect(cmds.map((c: any) => c.status)).toEqual(['failed', 'pending']);
  expect((await mountRow(mount)).command_id).toBe(cmds[1]!.id);
});

dbTest('a detach still held by the running agent is left alone', async () => {
  const { mount, cmd } = await detaching();
  const { failVolCommandsOfDeadAgent } = await import('../vol/hostApi');
  await failVolCommandsOfDeadAgent(HOST, [cmd]);
  expect((await row(cmd)).status).toBe('in_progress');
  expect(await unmountsOf(mount)).toHaveLength(1);
  await pg!`UPDATE host_commands SET status = 'done' WHERE id = ${cmd}`;
});

dbTest('not sent again when the sandbox stopped meanwhile, or after the third time', async () => {
  for (const o of [{ sandboxState: 'stopping' }, { resumes: 3 }]) {
    const { mount, cmd } = await detaching(o);
    await release(HOST);
    expect((await row(cmd)).status).toBe('failed');
    expect(await unmountsOf(mount)).toHaveLength(1);
    // The stuck-command reaper takes it from here, as before.
    expect(await mountRow(mount)).toMatchObject({ state: 'unmounting', command_id: cmd });
  }
});

// The re-sent detach can reach the new agent while its volume daemon is still
// coming back. The host answers volume_unavailable (it changed nothing), and the
// mount is NOT parked unflushed as a failed final commit would be: it stays
// 'unmounting' and the detach is sent again a moment later.
dbTest('a detach the volume daemon could not take yet is sent again, and the mount is never parked unflushed', async () => {
  process.env.PT_DETACH_RESEND_DELAY_MS = '30';
  try {
    const { mount, cmd } = await detaching();
    asHost = HOST;
    const res = await app.request(`/${HOST}/commands/complete`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commandId: cmd, status: 'failed', errorMessage: 'volume daemon unavailable on this host; the detach changed nothing',
        result: { code: 'volume_unavailable', retryable: true } }),
    });
    expect(res.status).toBe(200);
    let cmds = await unmountsOf(mount);
    for (let i = 0; i < 100 && cmds.length < 2; i++) { await Bun.sleep(20); cmds = await unmountsOf(mount); }
    expect(cmds.map((c: any) => c.status)).toEqual(['failed', 'pending']);
    expect(cmds[1]!.payload).toMatchObject({ mountId: mount, detachResumes: 1 });
    expect(await mountRow(mount)).toMatchObject({ state: 'unmounting', command_id: cmds[1]!.id });
  } finally { delete process.env.PT_DETACH_RESEND_DELAY_MS; }
});

// Half done: the guest has unmounted the volume, and its disk is still in the VM (a
// guest that stands still does not let go of one). The mount serves nothing and its
// disk is still open: it is not mounted again, and its volume is not free.
const answer = async (cmd: string, status: 'done' | 'failed', result: Record<string, unknown>, also: Record<string, unknown> = {}) => {
  asHost = HOST;
  const res = await app.request(`/${HOST}/commands/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ commandId: cmd, status, result, ...(status === 'failed' ? { errorMessage: 'as the host says it' } : {}), ...also }),
  });
  expect(res.status).toBe(200);
};
const HALF_DONE = expect.stringContaining('its host has not released the disk yet');
/** The mount's row once it is in `state`: the volume half of a completion runs just after its commit. */
async function until(mount: string, state: string) {
  let m = await mountRow(mount);
  for (let i = 0; i < 100 && m.state !== state; i++) { await Bun.sleep(20); m = await mountRow(mount); }
  expect(m.state).toBe(state);
  return m;
}
async function detachNo(mount: string, n: number) {
  let cmds = await unmountsOf(mount);
  for (let i = 0; i < 100 && cmds.length < n; i++) { await Bun.sleep(20); cmds = await unmountsOf(mount); }
  expect(cmds).toHaveLength(n);
  return cmds[n - 1]! as { id: string; payload: any };
}

dbTest('a half done detach goes on until the disk is out of the VM', async () => {
  process.env.PT_DETACH_RESEND_DELAY_MS = '30';
  try {
    const { mount, cmd } = await detaching();
    await answer(cmd, 'failed', { code: 'volume_unavailable', retryable: true, unmounted: true });
    const second = await detachNo(mount, 2);
    expect(second.payload).toMatchObject({ detachResumes: 1, unmounted: true });
    expect(await mountRow(mount)).toMatchObject({ state: 'unmounting', command_id: second.id, error: HALF_DONE });
    // "The guest did not answer, nothing changed" is this try's word, not the detach's.
    await answer(second.id, 'failed', { code: 'guest_unavailable', retryable: true });
    const third = await detachNo(mount, 3);
    expect(third.payload).toMatchObject({ detachResumes: 2, unmounted: true });
    expect((await mountRow(mount)).state).toBe('unmounting');
    // The first one pages, the ones that say the same again do not.
    const kinds = async () => (await pg!`SELECT kind FROM host_events WHERE host_id = ${HOST} AND context->>'commandId' = ANY(${[cmd, second.id]}::text[]) ORDER BY ts`).map((e: any) => e.kind);
    for (let i = 0; i < 100 && (await kinds()).length < 2; i++) await Bun.sleep(20);
    expect(await kinds()).toEqual(['cmd_failed', 'cmd_failed_benign']);
    // The disk is out and the last save failed: the host goes on with that, no detach does.
    await answer(third.id, 'failed', { code: 'commit_failed', retryable: true });
    await until(mount, 'unflushed');
    await detachNo(mount, 3);
  } finally { delete process.env.PT_DETACH_RESEND_DELAY_MS; }
});

dbTest('past its quick tries a half done detach is sent again by the reapers; any other one is given back', async () => {
  const { runReapers } = await import('../vol/gc');
  const half = await detaching({ half: true, resumes: 3 }), other = await detaching({ resumes: 3 });
  // Its host was done; the control plane ended before it took the mount off.
  const lost = await detaching({ half: true });
  const all = [half, other, lost];
  await pg!`UPDATE host_commands SET status = CASE WHEN id = ${lost.cmd} THEN 'done' ELSE 'failed' END, finished_at = now() - interval '3 minutes'
             WHERE id = ANY(${all.map((d) => d.cmd)}::text[])`;
  await pg!`UPDATE volume_mounts SET updated_at = now() - interval '3 minutes' WHERE id = ANY(${all.map((d) => d.mount)}::text[])`;
  const since = async () => String((await pg!`SELECT updated_at::text AS t FROM volume_mounts WHERE id = ${half.mount}`)[0]!.t);
  const began = await since();
  await runReapers();
  expect(await mountRow(other.mount)).toMatchObject({ state: 'mounted', error: expect.stringContaining('detach again') });
  const next = await detachNo(half.mount, 2);
  expect(next.payload.unmounted).toBe(true);
  await answer((await detachNo(lost.mount, 2)).id, 'done', { finalCommit: null });
  await until(lost.mount, 'unmounted');
  expect(await mountRow(half.mount)).toMatchObject({ state: 'unmounting', command_id: next.id });
  // Not while it runs, however long, nor right after it failed; and how long the detach takes stays to be seen.
  await pg!`UPDATE host_commands SET created_at = now() - interval '3 minutes' WHERE id = ${next.id}`;
  await runReapers();
  await answer(next.id, 'failed', { code: 'guest_unavailable', retryable: true });
  await runReapers();
  await detachNo(half.mount, 2);
  expect(await mountRow(half.mount)).toMatchObject({ state: 'unmounting', command_id: next.id });
  expect(await since()).toBe(began);
}, 30_000);

dbTest('a half done detach that goes on for more than an hour is asked again once an hour', async () => {
  const { runReapers } = await import('../vol/gc');
  const due = [await halfDone('3 minutes'), await halfDone('61 minutes')], not = [await halfDone('1 minute'), await halfDone('59 minutes', { sandboxState: 'stopping' })];
  const waits = (d: { mount: string }, ago: string) => pg!`UPDATE volume_mounts SET updated_at = now() - ${ago}::interval WHERE id = ${d.mount}`;
  for (const d of [due[0]!, not[0]!]) await waits(d, '58 minutes');
  for (const d of [due[1]!, not[1]!]) await waits(d, '62 minutes');
  await runReapers();
  for (const d of due) await detachNo(d.mount, 2);
  for (const d of not) await detachNo(d.mount, 1);
  // Its sandbox stops: at once, as its VM is gone now, and as often as at first.
  await ends(not[1]!.sbx, 'stopped');
  const next = await detachNo(not[1]!.mount, 2);
  await tried(next.id, '3 minutes');
  await runReapers();
  await detachNo(not[1]!.mount, 3);
}, 30_000);

// A control plane from before "half done" gives such a mount back after two minutes, and the
// row keeps the name of that detach. The mount is in use again, or its user has detached it anew.
dbTest('a mount that was given back is not detached by its old detach when its host is lost', async () => {
  const { runReapers } = await import('../vol/gc');
  const { hostVolSave } = await import('../vol/hostApi');
  const back = await halfDone(), elsewhere = await halfDone(), under = await halfDone(), pulls = await detaching();
  for (const d of [back, elsewhere]) await pg!`UPDATE volume_mounts SET state = 'mounted', error = 'the detach did not finish; detach again' WHERE id = ${d.mount}`;
  await pg!`UPDATE volume_mounts SET state = 'pulling' WHERE id = ${pulls.mount}`;
  await pg!`UPDATE host_commands SET op = 'volume.pull' WHERE id = ${pulls.cmd}`;
  await pg!`UPDATE hosts SET state = 'lost' WHERE id = ${HOST}`;
  try {
    await runReapers();
    for (const d of [back, elsewhere, under, pulls]) expect((await mountRow(d.mount)).state).toBe('lost');
    expect((await mountRow(pulls.mount)).command_id).toBe(pulls.cmd);
    expect(await started(elsewhere.sbx, OTHER)).toMatchObject([{ mountId: elsewhere.mount, generation: 2 }]);
  } finally { await pg!`UPDATE hosts SET state = 'ready' WHERE id = ${HOST}`; }
  await hostVolSave(HOST, [back, under].map((d) => ({ mountId: d.mount, generation: 1, dirtyBytes: 0 })), true);
  await runReapers();
  expect((await mountRow(back.mount)).state).toBe('mounted');
  await detachNo(back.mount, 1);
  await detachNo(under.mount, 2);
}, 30_000);

// Whatever becomes of the sandbox meanwhile, only the host knows whether all of the
// volume is saved: nothing but its answer ends the mount.
/** Detaches past their quick tries, the last one failed this long ago. */
async function halfDone(ago = '3 minutes', o: { sandboxState?: string; half?: boolean } = {}) {
  const d = await detaching({ half: true, resumes: 3, ...o });
  await tried(d.cmd, ago);
  return d;
}
const tried = (cmd: string, ago: string) => pg!`UPDATE host_commands SET status = 'failed', finished_at = now() - ${ago}::interval WHERE id = ${cmd}`;
/** The host ends the sandbox's own command, and says what became of the sandbox. */
async function ends(sbx: string, state: 'stopped' | 'deleted', result: Record<string, unknown> = {}) {
  const cmd = await makeHostCommand(pg!, { hostId: HOST, sandboxId: sbx }, { op: state === 'stopped' ? 'sandbox.stop' : 'sandbox.delete', status: 'in_progress' });
  await answer(cmd, 'done', result, { sandboxStateUpdate: { sandboxId: sbx, state } });
}
/** The volumes that the sandbox's next start on `host` mounts. */
async function started(sbx: string, host: string) {
  const { db } = await import('../db/client');
  const { volMountsForCommand } = await import('../vol/mounts');
  await pg!`UPDATE hosts SET vol_v = 17 WHERE id = ${host}`;
  return (await volMountsForCommand(db, sbx, host, 'sandbox.start', true)).volMounts;
}

dbTest('a stop leaves a half done detach to its host, which is asked at once and then until it answers', async () => {
  const { runReapers } = await import('../vol/gc');
  const half = await halfDone('0 s', { sandboxState: 'stopping' }), other = await halfDone('0 s', { sandboxState: 'stopping', half: false });
  const runs = await halfDone('0 s'); // another sandbox's, its next try is not due
  for (const d of [half, other]) await ends(d.sbx, 'stopped');
  await until(other.mount, 'parked');
  let last = await detachNo(half.mount, 2);
  await detachNo(runs.mount, 1);
  // It may be lost on its way, or its host be away: again each time. And it goes to the
  // host that has the disk, though the sandbox has moved to another one.
  await pg!`UPDATE sandboxes SET host_id = ${OTHER} WHERE id = ${half.sbx}`;
  for (const n of [3, 4, 5]) {
    expect(await mountRow(half.mount)).toMatchObject({ state: 'unmounting', command_id: last.id, unmounted_at: null, error: HALF_DONE });
    await tried(last.id, '3 minutes');
    await runReapers();
    last = await detachNo(half.mount, n);
    expect(last.payload.unmounted).toBe(true);
  }
  await answer(last.id, 'done', { finalCommit: null });
  expect((await until(half.mount, 'unmounted')).unmounted_at).not.toBeNull();
}, 30_000);

dbTest('started again before its host has answered, a sandbox comes up without the volume; what was not saved stays, and says why', async () => {
  const { runReapers } = await import('../vol/gc');
  const { reportMount } = await import('../vol/mounts');
  const half = await halfDone('0 s', { sandboxState: 'stopping' });
  await ends(half.sbx, 'stopped');
  const asked = await detachNo(half.mount, 2);
  for (const host of [HOST, OTHER]) expect(await started(half.sbx, host)).toEqual([]);
  expect(await mountRow(half.mount)).toMatchObject({ state: 'unmounting', command_id: asked.id, error: HALF_DONE });
  await answer(asked.id, 'failed', { code: 'commit_failed', retryable: true });
  for (const _ of [1, 2]) {
    expect(await until(half.mount, 'unflushed')).toMatchObject({ unmounted_at: null, error: 'as the host says it' });
    expect(await started(half.sbx, HOST)).toEqual([]);
    await runReapers();
  }
  await detachNo(half.mount, 2); // the host goes on with that by itself, and says when it is saved
  await reportMount(HOST, half.mount, { state: 'unmounted', dirtyBytes: 0, generation: 1 });
  await until(half.mount, 'unmounted');
}, 30_000);

dbTest('a stop around the first try of a detach: the answer that it is half done counts, unless the sandbox was started again', async () => {
  const isHalf = (cmd: string) => answer(cmd, 'failed', { code: 'volume_unavailable', retryable: true, unmounted: true });
  const said = await detaching({ sandboxState: 'stopping' }), half = await detaching({ sandboxState: 'stopping' }), again = await detaching({ sandboxState: 'stopping' });
  await isHalf(said.cmd);
  await ends(said.sbx, 'stopped');
  expect((await detachNo(said.mount, 2)).payload.unmounted).toBe(true);
  for (const d of [half, again]) { await ends(d.sbx, 'stopped'); await until(d.mount, 'parked'); }
  expect(await started(again.sbx, HOST)).toMatchObject([{ mountId: again.mount, generation: 2 }]);
  for (const d of [half, again]) await isHalf(d.cmd);
  expect(await until(half.mount, 'unmounting')).toMatchObject({ error: HALF_DONE });
  expect(await mountRow(again.mount)).toMatchObject({ state: 'pending', command_id: null });
}, 30_000);

dbTest('a deleted sandbox keeps a half done detach until its host has answered', async () => {
  const { reapDeletedSandboxMounts } = await import('../vol/gc');
  const saved = await halfDone('0 s'), unsaved = await halfDone('0 s'), other = await halfDone('0 s', { half: false }), unheard = await detaching();
  for (const d of [saved, unsaved, other]) await ends(d.sbx, 'deleted');
  await until(other.mount, 'unmounted');
  const [a, b] = [await detachNo(saved.mount, 2), await detachNo(unsaved.mount, 2)];
  // What a deleted sandbox leaves behind otherwise is ended by its age.
  for (const d of [saved, unsaved, unheard]) await pg!`UPDATE sandboxes SET deleted_at = now() - interval '11 minutes' WHERE id = ${d.sbx}`;
  for (const full of [false, true]) await reapDeletedSandboxMounts({ full });
  await until(unheard.mount, 'unmounted');
  for (const d of [saved, unsaved]) expect(await mountRow(d.mount)).toMatchObject({ state: 'unmounting', unmounted_at: null, error: HALF_DONE });
  await answer(a.id, 'done', { finalCommit: null });
  await answer(b.id, 'failed', { code: 'commit_failed', retryable: true });
  await until(saved.mount, 'unmounted');
  expect(await until(unsaved.mount, 'unflushed')).toMatchObject({ unmounted_at: null, error: 'as the host says it' });
}, 30_000);

dbTest('a half done detach of a lost host waits for it, whatever becomes of the sandbox, and goes on once the host is back', async () => {
  const { reapDeletedSandboxMounts, runReapers } = await import('../vol/gc');
  const { hostVolSave } = await import('../vol/hostApi');
  const back = await halfDone(), elsewhere = await halfDone(), deleted = await halfDone(), reported = await halfDone();
  const mounted = await detaching(), first = await detaching(), late = await detaching(), died = await detaching(), over = await halfDone();
  await pg!`UPDATE volume_mounts SET state = 'mounted', command_id = NULL WHERE id = ${mounted.mount}`;
  await pg!`UPDATE volume_mounts SET state = 'lost', error = 'its host restarted without it' WHERE id = ANY(${[reported.mount, over.mount]}::text[])`;
  await pg!`UPDATE sandboxes SET deleted_at = now() - interval '11 minutes' WHERE id = ANY(${[deleted.sbx, over.sbx]}::text[])`;
  // Its host was done with this one, and the control plane ended before it took the mount off.
  await pg!`UPDATE host_commands SET status = 'done' WHERE id = ${back.cmd}`;
  await pg!`UPDATE hosts SET state = 'lost' WHERE id = ${HOST}`;
  const waiting = [back, elsewhere, deleted];
  try {
    await runReapers();
    for (const full of [false, true]) await reapDeletedSandboxMounts({ full });
    await until(over.mount, 'unmounted'); // its host has said that it is gone
    for (const d of [...waiting, mounted, first, late, died]) expect(await mountRow(d.mount)).toMatchObject({ state: 'lost', unmounted_at: null, error: expect.stringContaining('its host stopped answering') });
    // Started elsewhere, the sandbox comes up without the volume, and that is not the detach's end.
    expect(await started(elsewhere.sbx, OTHER)).toEqual([]);
    await pg!`UPDATE sandboxes SET host_id = ${OTHER} WHERE id = ${elsewhere.sbx}`;
    expect(await mountRow(elsewhere.mount)).toMatchObject({ state: 'lost', unmounted_at: null });
    // One that had not come that far may have changed nothing: mounted again, as ever.
    expect(await started(first.sbx, OTHER)).toMatchObject([{ mountId: first.mount, generation: 2 }]);
    for (const d of waiting) await detachNo(d.mount, 1);
  } finally { await pg!`UPDATE hosts SET state = 'ready' WHERE id = ${HOST}`; }
  // The host lists what it still has. What its sandbox uses is mounted again, this is not.
  await hostVolSave(HOST, [...waiting, mounted].map((d) => ({ mountId: d.mount, generation: 1, dirtyBytes: 0 })), true);
  expect((await mountRow(mounted.mount)).state).toBe('mounted');
  for (const d of waiting) expect((await mountRow(d.mount)).state).toBe('lost');
  await runReapers();
  for (const d of waiting) {
    const next = await detachNo(d.mount, 2);
    expect(await mountRow(d.mount)).toMatchObject({ state: 'unmounting', command_id: next.id, error: HALF_DONE });
    await answer(next.id, 'done', { finalCommit: null });
    await until(d.mount, 'unmounted');
  }
  // So does one it still had, which could not save; what it has said to be gone stays so, until the next start.
  await answer(late.cmd, 'failed', { code: 'commit_failed', retryable: true });
  await release(HOST);
  await pg!`UPDATE host_commands SET finished_at = now() - interval '3 minutes' WHERE id = ANY(${[late.cmd, died.cmd]}::text[])`;
  await runReapers();
  await answer((await detachNo(late.mount, 2)).id, 'failed', { code: 'commit_failed', retryable: true });
  expect(await until(late.mount, 'unflushed')).toMatchObject({ error: 'as the host says it' });
  for (const d of [died, reported]) await detachNo(d.mount, 1);
  expect(await mountRow(reported.mount)).toMatchObject({ state: 'lost', error: 'its host restarted without it' });
  expect(await started(reported.sbx, HOST)).toEqual([]);
  await until(reported.mount, 'unmounted');
}, 30_000);

dbTest('a half done detach ends with its host once that is given up, and not before', async () => {
  const { runReapers } = await import('../vol/gc');
  const { endMountsLeftOnLostHosts, __setListeningSinceForTest } = await import('../reconciler');
  const half = await halfDone(), unmarked = await halfDone(), other = await detaching(), reported = await halfDone();
  await pg!`UPDATE volume_mounts SET state = 'lost', error = 'its host restarted without it' WHERE id = ${reported.mount}`;
  const silent = (ago: string) => pg!`UPDATE hosts SET state = 'lost', last_heartbeat = now() - ${ago}::interval WHERE id = ${HOST}`;
  __setListeningSinceForTest(null);
  try {
    await silent('9 minutes');
    await runReapers();
    await pg!`UPDATE volume_mounts SET state = 'unmounting' WHERE id = ${unmarked.mount}`;
    await endMountsLeftOnLostHosts();
    expect(await mountRow(half.mount)).toMatchObject({ state: 'lost', unmounted_at: null });
    expect(await mountRow(unmarked.mount)).toMatchObject({ state: 'unmounting', unmounted_at: null });
    await silent('11 minutes');
    await endMountsLeftOnLostHosts();
    for (const d of [half, unmarked]) {
      const m = await until(d.mount, 'unmounted');
      expect([m.unmounted_at === null, m.error]).toEqual([false, expect.stringContaining('what it had not saved by then is gone')]);
    }
    expect(await mountRow(other.mount)).toMatchObject({ state: 'lost', unmounted_at: null });
    expect(await mountRow(reported.mount)).toMatchObject({ state: 'lost', error: 'its host restarted without it' });
  } finally { await pg!`UPDATE hosts SET state = 'ready', last_heartbeat = now() WHERE id = ${HOST}`; }
}, 30_000);

dbTest('a delete of the sandbox by a host that is back: what it says of the volume stays, and where it says nothing it is asked', async () => {
  const { HOST_LOST_ERROR } = await import('../vol/mounts');
  const unsaved = await halfDone('0 s'), unsaid = await halfDone('0 s');
  await pg!`UPDATE volume_mounts SET state = 'lost', error = ${HOST_LOST_ERROR} WHERE id = ANY(${[unsaved.mount, unsaid.mount]}::text[])`;
  await ends(unsaved.sbx, 'deleted', { volUnflushed: [{ mountId: unsaved.mount, generation: 1, dirtyBytes: 4096, error: 'no answer from the store' }] });
  expect(await until(unsaved.mount, 'unflushed')).toMatchObject({ unmounted_at: null, error: 'no answer from the store' });
  await ends(unsaid.sbx, 'deleted');
  const asked = await detachNo(unsaid.mount, 2);
  expect(await mountRow(unsaid.mount)).toMatchObject({ state: 'unmounting', command_id: asked.id, unmounted_at: null });
  await detachNo(unsaved.mount, 1);
}, 30_000);

// The volume stays open on its host until the disk is out, so its saves go on, fail and land.
dbTest('what the host reports of the volume meanwhile neither ends a half done detach nor mounts the volume again', async () => {
  const { runReapers } = await import('../vol/gc');
  const { HOST_LOST_ERROR, reportMount } = await import('../vol/mounts');
  const half = await halfDone(), lost = await halfDone('0 s');
  await pg!`UPDATE volume_mounts SET updated_at = now() - interval '3 minutes' WHERE id = ${half.mount}`;
  await pg!`UPDATE volume_mounts SET state = 'lost', error = ${HOST_LOST_ERROR} WHERE id = ${lost.mount}`;
  const figures = async (mount: string) => (await pg!`SELECT state, error, dirty_bytes::int AS dirty, updated_at::text AS since FROM volume_mounts WHERE id = ${mount}`)[0]!;
  for (const d of [half, lost]) {
    const was = await figures(d.mount);
    await reportMount(HOST, d.mount, { state: 'unflushed', dirtyBytes: 4096, error: 'no answer from the store', generation: 1 });
    expect(await figures(d.mount)).toEqual({ ...was, dirty: 4096 });
    await reportMount(HOST, d.mount, { state: 'mounted', dirtyBytes: 0, generation: 1 });
    expect(await figures(d.mount)).toEqual({ ...was, dirty: 0 });
  }
  await runReapers();
  await detachNo(half.mount, 2);
  // What ends it is that the disk is closed, or gone.
  await reportMount(HOST, half.mount, { state: 'unmounted', dirtyBytes: 0, generation: 1 });
  await until(half.mount, 'unmounted');
  const gone = await halfDone('0 s');
  await reportMount(HOST, gone.mount, { state: 'lost', error: 'its host restarted without it', generation: 1 });
  expect(await mountRow(gone.mount)).toMatchObject({ state: 'lost', error: 'its host restarted without it' });
}, 30_000);

dbTest('once it is half done a detach goes on, whatever became of the mount while it ran, unless the host has said that the mount is gone', async () => {
  process.env.PT_DETACH_RESEND_DELAY_MS = '1000';
  try {
    const { HOST_LOST_ERROR, reportMount } = await import('../vol/mounts');
    const gone = (m: string) => reportMount(HOST, m, { state: 'lost', error: 'its host restarted without it', generation: 1 });
    const unsaved = async (m: string) => {
      await reportMount(HOST, m, { state: 'unflushed', dirtyBytes: 4096, error: 'no answer from the store', generation: 1 });
      await until(m, 'unflushed');
    };
    const half = { code: 'volume_unavailable', unmounted: true };
    const cases: Array<{ before?: (m: string) => Promise<unknown>; says?: Record<string, unknown>; after?: (m: string) => Promise<unknown>; goesOn: boolean }> = [
      { before: gone, goesOn: false },
      { before: gone, says: { code: 'commit_failed' }, goesOn: false },
      { after: gone, goesOn: false },
      { before: unsaved, goesOn: true },
      { before: (m) => pg!`UPDATE volume_mounts SET state = 'lost', error = ${HOST_LOST_ERROR} WHERE id = ${m}`, goesOn: true },
      // A report that was on its way when the answer came.
      { after: (m) => pg!`UPDATE volume_mounts SET state = 'unflushed' WHERE id = ${m}`, goesOn: true },
    ];
    const ran: Array<(typeof cases)[number] & { mount: string; cmd: string }> = [];
    for (const c of cases) ran.push({ ...c, ...await detaching() });
    for (const c of ran) {
      await c.before?.(c.mount);
      await answer(c.cmd, 'failed', { retryable: true, ...c.says ?? half });
      if (!c.after) continue;
      for (let i = 0; i < 100 && !(await mountRow(c.mount)).error; i++) await Bun.sleep(5);
      await c.after(c.mount);
    }
    for (const [i, c] of [...ran.entries()].reverse()) {
      if (!c.goesOn) {
        await detachNo(c.mount, 1);
        expect(await mountRow(c.mount), `case ${i}`).toMatchObject({ state: 'lost', error: 'its host restarted without it' });
        continue;
      }
      const next = await detachNo(c.mount, 2);
      expect(await mountRow(c.mount), `case ${i}`).toMatchObject({ state: 'unmounting', command_id: next.id, error: HALF_DONE });
    }
    // Also past the quick tries: nobody asks again for one that stays unflushed.
    const last = await detaching({ resumes: 3 });
    await unsaved(last.mount);
    await answer(last.cmd, 'failed', { retryable: true, ...half });
    expect(await until(last.mount, 'unmounting')).toMatchObject({ error: HALF_DONE });
  } finally { delete process.env.PT_DETACH_RESEND_DELAY_MS; }
}, 30_000);

// The control plane that took the host's answer ended before it wrote that to the mount.
dbTest('a detach whose save failed, which the mount was not told, is asked again and not taken for one that changed nothing', async () => {
  const { runReapers } = await import('../vol/gc');
  const runs = await detaching(), stops = await detaching({ sandboxState: 'stopping' }), share = await detaching();
  const mounts = [runs.mount, stops.mount];
  await pg!`UPDATE host_commands SET status = 'failed', result = '{"code": "commit_failed", "retryable": true}', finished_at = now() - interval '3 minutes' WHERE id = ANY(${[runs.cmd, stops.cmd, share.cmd]}::text[])`;
  await pg!`UPDATE host_commands SET op = 'volume.share.detach' WHERE id = ${share.cmd}`;
  await pg!`UPDATE volume_mounts SET updated_at = now() - interval '3 minutes' WHERE id = ANY(${[...mounts, share.mount]}::text[])`;
  await ends(stops.sbx, 'stopped');
  await detachNo(stops.mount, 2);
  await runReapers();
  // A share has nothing to save: its detach came to nothing.
  expect((await mountRow(share.mount)).state).toBe('mounted');
  await detachNo(share.mount, 0);
  for (const mount of mounts) {
    const next = await detachNo(mount, 2);
    expect(next.payload.unmounted).toBe(true);
    expect(await mountRow(mount)).toMatchObject({ state: 'unmounting', command_id: next.id });
    await answer(next.id, 'failed', { code: 'commit_failed', retryable: true });
    expect(await until(mount, 'unflushed')).toMatchObject({ unmounted_at: null, error: 'as the host says it' });
  }
}, 30_000);

dbTest('a start that could not mount another volume does not end a half done detach', async () => {
  const { onVolCommandComplete } = await import('../vol/hostApi');
  const half = await halfDone('0 s'), other = await detaching();
  await pg!`UPDATE volume_mounts SET sandbox_id = ${half.sbx}, mount_path = '/w', state = 'pending', command_id = NULL WHERE id = ${other.mount}`;
  await onVolCommandComplete({ id: 'cmd_create', op: 'sandbox.create', hostId: HOST, sandboxId: half.sbx, payload: {} },
    { status: 'failed', result: { volumeMountFailed: true } }, null);
  expect((await mountRow(other.mount)).state).toBe('failed');
  expect(await mountRow(half.mount)).toMatchObject({ state: 'unmounting', unmounted_at: null });
}, 30_000);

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
