// A mount commit still running is not a failure, and asking again joins it.
//
// A commit on a big volume can run for minutes. The route used to answer one
// still running after its wait with 503 commit_failed, which the SDKs retry,
// and every retry queued another volume.commit behind the first. Now a client
// that sends `Prefer: respond-async` gets 202 with the command id and polls;
// any repeat (a poll, or an older SDK's retry of the 503) waits on the same
// command. Drives the real route against real Postgres; the test plays the
// host and finishes each commit when it chooses.

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newVolumeId } from '../vol/paths';
import { COMMIT_HOLDS, sandboxVolumesRoute, volumesRoute } from './volumes';
import { SERVER_IDLE_TIMEOUT_S } from '../limits';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'a'.repeat(64);
let ORG = '', hostId = '', tpl = '', volId = '', volName = '', head = '';
const sbxIds: string[] = [];
const nodeVols: string[] = [];
const extraHosts: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxVolumesRoute);
app.route('/v1/volumes', volumesRoute);

const ASYNC = { prefer: 'respond-async, wait=1' };
const commit = (sbx: string, body: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  app.request(`/v1/sandboxes/${sbx}/volumes/%2Fdata/commit`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
const commitCommands = (sbx: string) =>
  pg`SELECT id, status FROM host_commands WHERE sandbox_id = ${sbx} AND op = 'volume.commit' ORDER BY created_at`;
const finish = (id: string, status: 'done' | 'failed', result: unknown, error: string | null = null) =>
  pg`UPDATE host_commands SET status = ${status}, result = ${pg.json(result as any)}, error_message = ${error}, finished_at = now() WHERE id = ${id}`;

// A running sandbox with /data mounted (the mount command finished at once).
async function mountedSandbox(): Promise<string> {
  const sbx = await makeSandbox(pg, { orgId: ORG, templateId: tpl, hostId }, { state: 'running' });
  sbxIds.push(sbx);
  const attaching = app.request(`/v1/sandboxes/${sbx}/volumes/_`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mount_path: '/data', volume: volName }),
  });
  for (let i = 0; i < 100; i++) {
    const done = await pg`UPDATE host_commands SET status = 'done', result = '{}'::jsonb
                           WHERE sandbox_id = ${sbx} AND op = 'volume.mount' AND status = 'pending' RETURNING id`;
    for (const r of done) await pg`UPDATE volume_mounts SET state = 'mounted' WHERE command_id = ${r.id}`;
    if (done.length) break;
    await Bun.sleep(20);
  }
  expect((await attaching).status).toBe(201);
  return sbx;
}

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 5, vol_config_fingerprint = ${FP} WHERE id = ${hostId}`;
  tpl = await makeTemplate(pg);
  volId = newVolumeId(); volName = volId.toLowerCase();
  head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${volId}, ${ORG}, ${volName}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 1, 'git')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${volId}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${volId}`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_mounts WHERE volume_id = ${volId}`;
  if (nodeVols.length) {
    await pg`DELETE FROM volume_mounts WHERE volume_id IN ${pg(nodeVols)}`;
    await pg`DELETE FROM volume_node_replicas WHERE volume_id IN ${pg(nodeVols)}`;
    await pg`UPDATE volumes SET head_commit_id = NULL WHERE id IN ${pg(nodeVols)}`;
    await pg`DELETE FROM volume_commits WHERE volume_id IN ${pg(nodeVols)}`;
    await pg`DELETE FROM volumes WHERE id IN ${pg(nodeVols)}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id IN ${pg([hostId, ...extraHosts])}`;
  await pg`DELETE FROM volume_commits WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volumes WHERE id = ${volId}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg(sbxIds)}`;
  await pg`DELETE FROM sandboxes WHERE id IN ${pg(sbxIds)}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('a commit still running answers 202, and every repeat joins the one command', async () => {
  const sbx = await mountedSandbox();
  const first = await commit(sbx, {}, ASYNC);
  expect(first.status).toBe(202);
  expect(first.headers.get('location')).toBe(`/v1/sandboxes/${sbx}/volumes/%2Fdata/commit`);
  const a = await first.json() as any;
  expect(a.command_id).toMatch(/^cmd_/);

  // A fresh request, a poll by id, and a request that does not wait all name the same command.
  const again = await commit(sbx, {}, ASYNC);
  expect(again.status).toBe(202);
  expect((await again.json() as any).command_id).toBe(a.command_id);
  const poll = await commit(sbx, { command_id: a.command_id }, ASYNC);
  expect(poll.status).toBe(202);
  expect((await commit(sbx, { wait: false })).status).toBe(202);

  // An older client (no Prefer) resending its 503: it waits on the same command and gets its answer.
  const legacy = commit(sbx);
  await Bun.sleep(300);
  await finish(a.command_id, 'done', {});
  const r = await legacy;
  expect(r.status).toBe(200);
  expect((await r.json() as any).outcome).toBe('noop');
  expect((await commitCommands(sbx)).length).toBe(1);

  // Polled after it finished: the command's own answer, not a new commit.
  const late = await commit(sbx, { command_id: a.command_id }, ASYNC);
  expect(late.status).toBe(200);
  expect((await commitCommands(sbx)).length).toBe(1);

  // Once it has finished, the next commit is a new command.
  const next = await commit(sbx, {}, ASYNC);
  expect(next.status).toBe(202);
  expect((await next.json() as any).command_id).not.toBe(a.command_id);
  expect((await commitCommands(sbx)).length).toBe(2);
}, 90_000);

// A commit the host has picked may already have frozen the guest: a write
// made after that is not in it, so a later request must not be handed it.
dbTest('a commit already running is not joined: one follow-up starts after the request, and later requests join that', async () => {
  const sbx = await mountedSandbox();
  const a = (await (await commit(sbx, {}, ASYNC)).json() as any).command_id;
  await pg`UPDATE host_commands SET status = 'in_progress', picked_at = now() WHERE id = ${a}`;
  // ... the guest writes here, after A froze ...
  const bAt = new Date((await pg`SELECT now() AS t`)[0].t);
  const b = await commit(sbx, {}, ASYNC);
  expect(b.status).toBe(202);
  const follow = (await b.json() as any).command_id;
  expect(follow).not.toBe(a);
  const [row] = await pg`SELECT created_at, picked_at FROM host_commands WHERE id = ${follow}`;
  expect(new Date(row.created_at).getTime()).toBeGreaterThanOrEqual(bAt.getTime());
  expect(row.picked_at).toBeNull();
  // Every request until the host takes the follow-up joins it; A's poll still answers for A.
  for (let i = 0; i < 3; i++) expect((await (await commit(sbx, {}, ASYNC)).json() as any).command_id).toBe(follow);
  expect((await (await commit(sbx, { command_id: a }, ASYNC)).json() as any).command_id).toBe(a);
  expect((await commitCommands(sbx)).length).toBe(2);
  // Once the host has picked the follow-up too, the next request gets its own.
  await pg`UPDATE host_commands SET status = 'in_progress', picked_at = now() WHERE id = ${follow}`;
  const c = (await (await commit(sbx, {}, ASYNC)).json() as any).command_id;
  expect([a, follow]).not.toContain(c);
  expect((await commitCommands(sbx)).length).toBe(3);
}, 90_000);

dbTest('a commit that failed keeps its error code', async () => {
  const sbx = await mountedSandbox();
  const first = await commit(sbx, {}, ASYNC);
  expect(first.status).toBe(202);
  const { command_id } = await first.json() as any;
  await finish(command_id, 'failed', { code: 'commit_failed', retryable: true }, 'commit_failed: s3 put: 503');
  const r = await commit(sbx, { command_id }, ASYNC);
  expect(r.status).toBe(503);
  expect((await r.json() as any).code).toBe('commit_failed');
}, 90_000);

// A save of a few GB runs past the server's 60 s idle timeout: a client that
// did not ask for 202s is held up to 75 s, the request's idle timeout lifted,
// and gets the commit's answer when it lands in that time.
dbTest('a commit waited on without Prefer lifts the request idle timeout and answers when it lands', async () => {
  const sbx = await mountedSandbox();
  const idle: number[] = [];
  const server = { timeout: (_req: Request, s: number) => { idle.push(s); } };
  const held = app.request(`/v1/sandboxes/${sbx}/volumes/%2Fdata/commit`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ wait: true }),
  }, server);
  let cmd: string | undefined;
  for (let i = 0; i < 100 && !cmd; i++) {
    cmd = (await commitCommands(sbx))[0]?.id;
    if (!cmd) await Bun.sleep(20);
  }
  await Bun.sleep(200);
  expect(idle[0]).toBe(COMMIT_HOLDS.mountIdleS);
  await finish(cmd!, 'done', {});
  const r = await held;
  expect(r.status).toBe(200);
  expect((await r.json() as any).outcome).toBe('noop');
}, 90_000);

// The edge answers a response whose headers take 90 s with an HTML 504 that
// carries no command id (infra/caddy/Caddyfile response_header_timeout), and
// the server closes a request idle for SERVER_IDLE_TIMEOUT_S unless lifted.
dbTest('every synchronous commit hold answers inside the edge budget', () => {
  const EDGE_MS = 90_000;
  // The command's hold plus a queued commit's merge, every route.
  expect(COMMIT_HOLDS.mountMs + COMMIT_HOLDS.mergeGraceMs).toBeLessThanOrEqual(85_000);
  expect(COMMIT_HOLDS.asyncMs + COMMIT_HOLDS.mergeGraceMs).toBeLessThan(SERVER_IDLE_TIMEOUT_S * 1000);
  expect(COMMIT_HOLDS.mountIdleS * 1000).toBeGreaterThan(COMMIT_HOLDS.mountMs + COMMIT_HOLDS.mergeGraceMs);
  expect(COMMIT_HOLDS.mountIdleS * 1000).toBeLessThan(EDGE_MS);
  // A publish is not lifted: it answers before the idle timeout, and before an
  // older SDK's 70 s request timeout, with the typed 503.
  expect(COMMIT_HOLDS.publishMs).toBeLessThan(SERVER_IDLE_TIMEOUT_S * 1000);
  expect(COMMIT_HOLDS.asyncMs).toBeLessThan(SERVER_IDLE_TIMEOUT_S * 1000);
});

const publish = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  app.request(`/v1/volumes/${volName}/commit`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });

dbTest('a publish still running answers 202 with its command ids, and a poll by them answers the head', async () => {
  const sbx = await mountedSandbox();
  const [{ id: mountId }] = await pg`SELECT id FROM volume_mounts WHERE sandbox_id = ${sbx}`;
  const first = await publish({ mount_id: mountId }, ASYNC);
  expect(first.status).toBe(202);
  expect(first.headers.get('preference-applied')).toBe('respond-async');
  const a = await first.json() as any;
  expect(a.state).toBe('running');
  expect(a.command_ids).toHaveLength(1);
  expect(a.commits[0]).toMatchObject({ mount_id: mountId, sandbox_id: sbx, command_id: a.command_ids[0] });

  // Still running: the poll answers 202 again, with no new command.
  const again = await publish({ command_ids: a.command_ids }, ASYNC);
  expect(again.status).toBe(202);
  expect((await again.json() as any).command_ids).toEqual(a.command_ids);
  expect((await commitCommands(sbx)).length).toBe(1);

  await finish(a.command_ids[0], 'done', {});
  const done = await publish({ command_ids: a.command_ids }, ASYNC);
  expect(done.status).toBe(200);
  const r = await done.json() as any;
  expect(r.commit_id).toBe(head);
  expect(r.commits).toEqual([{ mount_id: mountId, sandbox_id: sbx, commit_id: head, outcome: 'noop' }]);
  expect((await commitCommands(sbx)).length).toBe(1);
}, 90_000);

// A commit the host queued for a merge that does not finish: the merge wait
// ends at the request's deadline, not 30 s after the command, and the answer
// is the queued commit (a publish's barrier is not met: 202).
dbTest('a queued merge is waited on only until the request deadline', async () => {
  const sbx = await mountedSandbox();
  const [{ id: mountId }] = await pg`SELECT id FROM volume_mounts WHERE sandbox_id = ${sbx}`;
  const side = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${side}, ${volId}, ${ORG}, false, 'side', 'system', ${sha('2')}, ${sha('e')}, 1073741824, true)`;
  const queued = { commitId: side, outcome: 'queued', mergeJobId: 'vmj_never', headCommitId: head };

  const cmd = (await (await commit(sbx, {}, ASYNC)).json() as any).command_id;
  await finish(cmd, 'done', queued);
  let t = Date.now();
  const r = await commit(sbx, { command_id: cmd }, ASYNC);
  expect(r.status).toBe(200);
  expect(await r.json()).toMatchObject({ commit_id: side, outcome: 'queued' });
  expect(Date.now() - t).toBeLessThan(1_000 + COMMIT_HOLDS.mergeGraceMs + 3_000);

  const p = await (await publish({ mount_id: mountId }, ASYNC)).json() as any;
  await finish(p.command_ids[0], 'done', queued);
  t = Date.now();
  const polled = await publish({ command_ids: p.command_ids }, ASYNC);
  expect(polled.status).toBe(202);
  expect(Date.now() - t).toBeLessThan(1_000 + 3_000);
}, 90_000);

dbTest('a publish poll names only commits of this volume', async () => {
  const sbx = await mountedSandbox();
  const own = (await (await commit(sbx, {}, ASYNC)).json() as any).command_id;
  expect((await publish({ command_ids: ['cmd_nope'] }, ASYNC)).status).toBe(404);
  expect((await publish({ command_ids: [own, 'cmd_nope'] }, ASYNC)).status).toBe(404);
  expect((await publish({ command_ids: 'x' }, ASYNC)).status).toBe(400);
  await finish(own, 'done', {});
});

dbTest('a poll names only a commit of this mount', async () => {
  const sbx = await mountedSandbox();
  const r = await commit(sbx, { command_id: 'cmd_nope' }, ASYNC);
  expect(r.status).toBe(404);
});

// A node attachment has no writer of its own on its host: the host's replica
// is the one writer of every attachment there. A publish commits each replica
// once (the command names the replica), never each attachment: those failed
// mount_gone on the host and the publish answered 404.
async function nodeVolume(): Promise<{ id: string; name: string; head: string }> {
  const id = newVolumeId(); const name = id.toLowerCase();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode, head_commit_id)
           VALUES (${id}, ${ORG}, ${name}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 1, 'drive', NULL)`;
  nodeVols.push(id);
  const at = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${at}, ${id}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${at} WHERE id = ${id}`;
  return { id, name, head: at };
}
async function nodeAttachments(vol: { id: string; head: string }, replica: string, host: string, n: number): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const sbx = await makeSandbox(pg, { orgId: ORG, templateId: tpl, hostId: host }, { state: 'running' });
    sbxIds.push(sbx);
    const mid = `vm_ns_${Math.random().toString(36).slice(2, 12)}`;
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state,
                                        share_requested, share_effective, replica_id)
             VALUES (${mid}, ${vol.id}, ${ORG}, ${sbx}, ${host}, '/shared', 1, ${vol.head}, ${vol.head}, 'mounted', 'node', 'node', ${replica})`;
    out.push(sbx);
  }
  return out;
}
const nodeReplica = async (vol: { id: string; head: string }, host: string) => {
  const id = `vnr_ns_${Math.random().toString(36).slice(2, 12)}`;
  await pg`INSERT INTO volume_node_replicas (id, volume_id, org_id, host_id, epoch, state, mounted_commit_id) VALUES (${id}, ${vol.id}, ${ORG}, ${host}, 1, 'open', ${vol.head})`;
  return id;
};
const publishTo = (name: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  app.request(`/v1/volumes/${name}/commit`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
const volCommits = (vol: string) =>
  pg`SELECT c.id, c.host_id, c.sandbox_id, c.payload->>'mountId' AS mount_id FROM host_commands c
      WHERE c.op = 'volume.commit' AND c.sandbox_id IN (SELECT sandbox_id FROM volume_mounts WHERE volume_id = ${vol}) ORDER BY c.created_at`;

dbTest('a publish of a node-shared volume commits its replica once, not each sandbox on it', async () => {
  const v = await nodeVolume();
  const replica = await nodeReplica(v, hostId);
  await nodeAttachments(v, replica, hostId, 3);
  const first = await publishTo(v.name, {}, ASYNC);
  expect(first.status).toBe(202);
  const a = await first.json() as any;
  const cmds = await volCommits(v.id);
  expect(cmds.map((x: any) => [x.mount_id, x.host_id])).toEqual([[replica, hostId]]);
  expect(a.command_ids).toEqual([cmds[0].id]);
  expect(a.commits).toEqual([{ replica_id: replica, host_id: hostId, sandbox_id: cmds[0].sandbox_id, command_id: cmds[0].id }]);

  // A repeat while it is pending joins it; the poll by its id answers the commit.
  expect((await (await publishTo(v.name, {}, ASYNC)).json() as any).command_ids).toEqual(a.command_ids);
  await finish(a.command_ids[0], 'done', {});
  const done = await publishTo(v.name, { command_ids: a.command_ids }, ASYNC);
  expect(done.status).toBe(200);
  const r = await done.json() as any;
  expect(r.commit_id).toBe(v.head);
  expect(r.commits).toEqual([{ replica_id: replica, host_id: hostId, sandbox_id: cmds[0].sandbox_id, commit_id: v.head, outcome: 'noop' }]);
  expect((await volCommits(v.id)).length).toBe(1);
}, 90_000);

dbTest('a publish of a volume with replicas on two hosts commits each once, and a failed one names its host', async () => {
  const v = await nodeVolume();
  const hostB = await makeHost(pg, { state: 'ready' });
  extraHosts.push(hostB);
  const [ra, rb] = [await nodeReplica(v, hostId), await nodeReplica(v, hostB)];
  await nodeAttachments(v, ra, hostId, 3);
  await nodeAttachments(v, rb, hostB, 2);
  const a = await (await publishTo(v.name, {}, ASYNC)).json() as any;
  const cmds = await volCommits(v.id);
  expect(cmds.map((x: any) => `${x.mount_id}@${x.host_id}`).sort()).toEqual([`${ra}@${hostId}`, `${rb}@${hostB}`].sort());
  expect(a.command_ids.slice().sort()).toEqual(cmds.map((x: any) => x.id).sort());

  // Every replica committed: success, one entry per host.
  for (const x of cmds) await finish(x.id, 'done', {});
  const ok = await publishTo(v.name, { command_ids: a.command_ids }, ASYNC);
  expect(ok.status).toBe(200);
  const body = await ok.json() as any;
  expect(body.commits.map((x: any) => `${x.replica_id}@${x.host_id}:${x.outcome}`).sort()).toEqual([`${ra}@${hostId}:noop`, `${rb}@${hostB}:noop`].sort());

  // The next publish: host B's replica closed while its commit waited. The
  // answer is a retryable failure naming host B, not a 404 for the volume.
  const b = await (await publishTo(v.name, {}, ASYNC)).json() as any;
  const next = (await volCommits(v.id)).slice(2);
  expect(next.length).toBe(2);
  for (const x of next) {
    if (x.host_id === hostB) await finish(x.id, 'failed', { code: 'mount_gone' }, 'mount_gone: no such mount');
    else await finish(x.id, 'done', {});
  }
  const failed = await publishTo(v.name, { command_ids: b.command_ids }, ASYNC);
  expect(failed.status).toBe(503);
  const e = await failed.json() as any;
  expect(e).toMatchObject({ code: 'commit_failed', retryable: true, host_id: hostB, replica_id: rb });
  expect(e.error).toContain(hostB);
}, 90_000);

// A pull runs a commit and a remount and can outlast the request: it is held
// under the edge budget like a commit, answers 202 to a client that asked,
// and a pull sent while the mount is already pulling joins that pull rather
// than being refused as not running.
const pull = (sbx: string, body: Record<string, unknown> = {}, headers: Record<string, string> = {}, server?: unknown) =>
  app.request(`/v1/sandboxes/${sbx}/volumes/%2Fdata/pull`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  }, server);
const pullCommands = (sbx: string) =>
  pg`SELECT id, status FROM host_commands WHERE sandbox_id = ${sbx} AND op = 'volume.pull' ORDER BY created_at`;
// The host's answer to a pull: the command ends and the mount is mounted again.
async function finishPull(sbx: string, id: string, result: Record<string, unknown>) {
  await finish(id, 'done', { mountedCommitId: head, generation: 2, ...result });
  await pg`UPDATE volume_mounts SET state = 'mounted', generation = 2 WHERE sandbox_id = ${sbx}`;
}

dbTest('a pull still running answers 202, and a pull sent while it runs joins it', async () => {
  const sbx = await mountedSandbox();
  const first = await pull(sbx, {}, ASYNC);
  expect(first.status).toBe(202);
  expect(first.headers.get('location')).toBe(`/v1/sandboxes/${sbx}/volumes/%2Fdata/pull`);
  const a = await first.json() as any;
  expect(a.state).toBe('running');
  expect(a.command_id).toMatch(/^cmd_/);

  // A resend (the mount is pulling) and a poll by id both name the same pull.
  const again = await pull(sbx, {}, ASYNC);
  expect(again.status).toBe(202);
  expect((await again.json() as any).command_id).toBe(a.command_id);
  expect((await pull(sbx, { command_id: a.command_id }, ASYNC)).status).toBe(202);

  // An older client resending without Prefer waits on that pull, its idle timeout lifted.
  const idle: number[] = [];
  const legacy = pull(sbx, {}, {}, { timeout: (_req: Request, s: number) => { idle.push(s); } });
  await Bun.sleep(300);
  expect(idle[0]).toBe(COMMIT_HOLDS.mountIdleS);
  await finishPull(sbx, a.command_id, {});
  const r = await legacy;
  expect(r.status).toBe(200);
  expect(await r.json()).toMatchObject({ commit: null, head_commit_id: head, mounted_commit_id: head, generation: 2 });
  expect((await pullCommands(sbx)).length).toBe(1);

  // Polled after it finished: the pull's own answer, no new pull.
  const late = await pull(sbx, { command_id: a.command_id }, ASYNC);
  expect(late.status).toBe(200);
  expect((await pullCommands(sbx)).length).toBe(1);

  // The mount is mounted again: the next pull is a new command.
  const next = await pull(sbx, {}, ASYNC);
  expect(next.status).toBe(202);
  expect((await next.json() as any).command_id).not.toBe(a.command_id);
  expect((await pullCommands(sbx)).length).toBe(2);
}, 90_000);

dbTest('a pull poll names only a pull of this mount', async () => {
  const sbx = await mountedSandbox();
  const own = (await (await commit(sbx, {}, ASYNC)).json() as any).command_id;
  expect((await pull(sbx, { command_id: 'cmd_nope' }, ASYNC)).status).toBe(404);
  // A commit command of the same mount is not a pull.
  expect((await pull(sbx, { command_id: own }, ASYNC)).status).toBe(404);
  expect((await pull(sbx, { command_id: 5 }, ASYNC)).status).toBe(400);
  const other = await mountedSandbox();
  const theirs = (await (await pull(other, {}, ASYNC)).json() as any).command_id;
  expect((await pull(sbx, { command_id: theirs }, ASYNC)).status).toBe(404);
  await finish(own, 'done', {});
  await finishPull(other, theirs, {});
}, 90_000);

dbTest('a pull that failed keeps its error code, and a queued merge is waited on only until the deadline', async () => {
  const sbx = await mountedSandbox();
  const a = (await (await pull(sbx, {}, ASYNC)).json() as any).command_id;
  await finish(a, 'failed', { code: 'commit_failed', retryable: true }, 'commit_failed: s3 put: 503');
  const failed = await pull(sbx, { command_id: a }, ASYNC);
  expect(failed.status).toBe(503);
  expect((await failed.json() as any).code).toBe('commit_failed');
  await pg`UPDATE volume_mounts SET state = 'mounted' WHERE sandbox_id = ${sbx}`;

  const side = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${side}, ${volId}, ${ORG}, false, 'side', 'system', ${sha('3')}, ${sha('e')}, 1073741824, true)`;
  const b = (await (await pull(sbx, {}, ASYNC)).json() as any).command_id;
  await finishPull(sbx, b, { commit: { commitId: side, outcome: 'queued', mergeJobId: 'vmj_never', headCommitId: head } });
  const t = Date.now();
  const r = await pull(sbx, { command_id: b }, ASYNC);
  expect(r.status).toBe(200);
  expect((await r.json() as any).commit).toMatchObject({ commit_id: side, outcome: 'queued' });
  expect(Date.now() - t).toBeLessThan(1_000 + COMMIT_HOLDS.mergeGraceMs + 3_000);
}, 90_000);

// The host's pull command is done before its completion moves the mount out
// of 'pulling'. A pull sent in between must not be handed the finished pull:
// its commit holds nothing written since.
dbTest('a finished pull is never joined: a new pull starts once the mount settles, or the answer is a retryable 503', async () => {
  const sbx = await mountedSandbox();
  const a = (await (await pull(sbx, {}, ASYNC)).json() as any).command_id;
  await finish(a, 'done', { mountedCommitId: head, generation: 2 });

  // The mount stays 'pulling': retryable, and no second pull and no stale 200.
  const stuck = await pull(sbx, {}, ASYNC);
  expect(stuck.status).toBe(503);
  expect(await stuck.json()).toMatchObject({ code: 'commit_failed', retryable: true });
  expect((await pullCommands(sbx)).length).toBe(1);

  // The completion lands during the wait: a new pull starts.
  setTimeout(() => { void pg`UPDATE volume_mounts SET state = 'mounted', generation = 2 WHERE sandbox_id = ${sbx}`.execute(); }, 200);
  const next = await pull(sbx, {}, { prefer: 'respond-async, wait=3' });
  expect(next.status).toBe(202);
  const b = (await next.json() as any).command_id;
  expect(b).not.toBe(a);
  expect((await pullCommands(sbx)).length).toBe(2);

  // A poll that asks not to wait still reads the command once.
  await finishPull(sbx, b, { generation: 3 });
  const now = await pull(sbx, { command_id: b }, { prefer: 'respond-async, wait=0' });
  expect(now.status).toBe(200);
  expect((await now.json() as any).generation).toBe(3);
}, 90_000);
