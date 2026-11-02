// A host's volume.commit command finished inside the submit that lands its
// commit (submitCommit finish): the command ends with the head CAS, its
// waiters hear at that commit, and the host's completion that follows is a
// duplicate. A submit that rolls back, or does not land on the head, leaves
// the command to the host as before, and so does a host that sends no command.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';
import { hostsRoute } from '../api/hosts';

const pg = intPg();
let orgId = '';
let hostId = '';
let otherHostId = '';
const vols: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'e'.repeat(64);

const app = new Hono<{ Variables: { auth: any } }>();
let currentAuth: any;
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', hostsRoute);
const complete = async (host: string, body: any) => {
  currentAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: host, scopes: ['host:*'] };
  const r = await app.request(`/${host}/commands/complete`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() as any };
};

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  otherHostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1' WHERE id IN (${hostId}, ${otherHostId})`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commit_meta WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_billing_intervals WHERE resource_id = ${v}`.catch(() => {});
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id IN (${hostId}, ${otherHostId})`;
  await pg`DELETE FROM hosts WHERE id IN (${hostId}, ${otherHostId})`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function mounted(): Promise<{ vol: string; head: string; mount: string; sbx: string }> {
  const vol = newVolumeId();
  const head = newCommitId();
  const mount = newMountId();
  const sbx = 'sbx_' + mount.slice(3);
  vols.push(vol);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq)
           VALUES (${vol}, ${orgId}, ${vol.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${vol}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${vol}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${mount}, ${vol}, ${orgId}, ${sbx}, ${hostId}, '/data', 1, ${head}, ${head}, 'mounted')`;
  return { vol, head, mount, sbx };
}

/** A volume.commit the host has taken (picked, acked), as the API commit route enqueues it. */
async function takenCommand(host: string, sbx: string, mount: string): Promise<string> {
  const id = `cmd_${newCommitId().slice(3)}`;
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, picked_at, acked_at, attempts, max_attempts, visibility_timeout_s)
           VALUES (${id}, ${host}, ${sbx}, 'volume.commit', ${pg.json({ sandboxId: sbx, mountId: mount, reason: 'api' })}, 'in_progress', now(), now(), 0, 1, 300)`;
  return id;
}

/** What vold completes a fast commit with (CommitResult, Ref cleared). */
const fastResult = (commitId: string, durationMs = 41) =>
  ({ commitId, outcome: 'fast', headCommitId: commitId, overwritten: [], skipped: [], overwrittenCount: 0, durationMs });

const submit = async (host: string, m: { vol: string; head: string; mount: string }, commitId: string, extra: Record<string, unknown> = {}) => {
  const { hostSubmitCommit } = await import('./hostApi');
  return hostSubmitCommit(host, {
    volumeId: m.vol, mountId: m.mount, commitId, baseCommitId: m.head, generation: 1,
    imageSha: sha('3'), indexSha: sha('4'), sizeBytes: 1073741824, ...extra,
  });
};

const row = async (id: string) => (await pg`SELECT status, result, finished_at, attempts, error_message FROM host_commands WHERE id = ${id}`)[0]!;

dbTest('a submit that lands on the head finishes its command in the same transaction, with the host\'s result', async () => {
  const m = await mounted();
  const cmd = await takenCommand(hostId, m.sbx, m.mount);
  const commitId = newCommitId();
  const r = await submit(hostId, m, commitId, { command: { ids: [cmd], result: fastResult(commitId) } });
  expect(r).toMatchObject({ status: 200, body: { outcome: 'fast', headCommitId: commitId, commandsFinished: [cmd] } });
  const c = await row(cmd);
  expect(c.status).toBe('done');
  expect(c.result).toEqual(fastResult(commitId));
  expect(c.finished_at).toBeTruthy();
  expect(Number(c.attempts)).toBe(1);
  // One transaction: the head and the command moved together.
  const [v] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${m.vol}`;
  expect(v!.head_commit_id).toBe(commitId);
});

dbTest('the command\'s waiter (the API commit route) wakes on the submit, with the finished row', async () => {
  const { waitForCommandRow } = await import('../sandboxEvents');
  const { waitForCommand } = await import('../api/_helpers');
  const m = await mounted();
  const cmd = await takenCommand(hostId, m.sbx, m.mount);
  const commitId = newCommitId();
  const woke = waitForCommandRow<any>(cmd, 5000);
  const waited = waitForCommand(cmd, 5000);
  const t0 = Date.now();
  await submit(hostId, m, commitId, { command: { ids: [cmd], result: fastResult(commitId) } });
  const w = await woke;
  expect(w.woken).toBe(true);
  expect(w.payload).toMatchObject({ id: cmd, status: 'done', result: fastResult(commitId) });
  const got = await waited;
  expect(got).toMatchObject({ id: cmd, status: 'done' });
  // Woken by the event, not found by a backstop re-read 250 ms on.
  expect(Date.now() - t0).toBeLessThan(2000);
});

/** Until some backend of this database waits on a lock while running a statement matching `re`. */
async function lockWaitOn(re: RegExp, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const rows = await pg`SELECT query FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (rows.some((r: any) => re.test(String(r.query)))) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`no backend waited on a lock for ${re}`);
}

dbTest('a submit that rolls back leaves the command open; the host completes it as before', async () => {
  const m = await mounted();
  const elsewhere = await mounted();
  const cmd = await takenCommand(hostId, m.sbx, m.mount);
  const commitId = newCommitId();
  // Another transaction records the same commit id (on another volume)
  // after the submit read it as new: the submit's commit insert, the first
  // of the write batch that carries the command's finish, waits on it and
  // then fails on the key, and the whole transaction rolls back.
  let submitted!: Promise<{ ok: boolean; code?: string }>;
  await pg.begin(async (t) => {
    await t`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
            VALUES (${commitId}, ${elsewhere.vol}, ${orgId}, null, false, 'side', 'system', ${sha('5')}, ${sha('6')}, 1073741824, true)`;
    submitted = submit(hostId, m, commitId, { command: { ids: [cmd], result: fastResult(commitId) } })
      .then(() => ({ ok: true }), (e: any) => ({ ok: false, code: e?.code }));
    await lockWaitOn(/insert into "volume_commits"/i);
  });
  expect(await submitted).toEqual({ ok: false, code: '23505' });
  const c = await row(cmd);
  expect(c.status).toBe('in_progress');
  expect(c.finished_at).toBeNull();
  const [v] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${m.vol}`;
  expect(v!.head_commit_id).toBe(m.head);
  // vold retries the same request; this time it lands and finishes the command.
  await pg`DELETE FROM volume_commits WHERE id = ${commitId}`;
  const r = await submit(hostId, m, commitId, { command: { ids: [cmd], result: fastResult(commitId) } });
  expect(r).toMatchObject({ status: 200, body: { outcome: 'fast', commandsFinished: [cmd] } });
  expect((await row(cmd)).status).toBe('done');
});

dbTest('a refused submit leaves the command open', async () => {
  const m = await mounted();
  const cmd = await takenCommand(hostId, m.sbx, m.mount);
  await pg`UPDATE volume_mounts SET read_only = true WHERE id = ${m.mount}`;
  const commitId = newCommitId();
  const r = await submit(hostId, m, commitId, { command: { ids: [cmd], result: fastResult(commitId) } });
  expect(r).toMatchObject({ status: 409, body: { code: 'read_only_mount' } });
  expect((await row(cmd)).status).toBe('in_progress');
});

dbTest('a retry of a landed submit is idempotent: the command keeps the first result, and is named finished again', async () => {
  const m = await mounted();
  const cmd = await takenCommand(hostId, m.sbx, m.mount);
  const commitId = newCommitId();
  const body = { command: { ids: [cmd], result: fastResult(commitId) } };
  const first = await submit(hostId, m, commitId, body);
  expect(first.body.commandsFinished).toEqual([cmd]);
  const before = await row(cmd);
  // The head moves on (another writer) before the lost answer is retried.
  const [{ commit_seq }] = await pg`SELECT commit_seq FROM volumes WHERE id = ${m.vol}`;
  const later = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${later}, ${m.vol}, ${orgId}, ${Number(commit_seq) + 1}, true, 'fast', 'system', ${sha('5')}, ${sha('6')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${later}, commit_seq = commit_seq + 1 WHERE id = ${m.vol}`;
  const again = await submit(hostId, m, commitId, { command: { ids: [cmd], result: fastResult(commitId, 99) } });
  expect(again).toMatchObject({ status: 200, body: { outcome: 'fast', commandsFinished: [cmd] } });
  const after = await row(cmd);
  expect(after.result).toEqual(fastResult(commitId));
  expect(after.finished_at).toEqual(before.finished_at);
  expect(Number(after.attempts)).toBe(1);
});

dbTest('a late completion is a duplicate: a failure after the landed submit does not overwrite its success', async () => {
  const m = await mounted();
  const cmd = await takenCommand(hostId, m.sbx, m.mount);
  const commitId = newCommitId();
  await submit(hostId, m, commitId, { command: { ids: [cmd], result: fastResult(commitId) } });
  const dupDone = await complete(hostId, { commandId: cmd, status: 'done', result: fastResult(commitId) });
  expect(dupDone).toMatchObject({ status: 200, body: { ok: true, duplicate: true } });
  const late = await complete(hostId, { commandId: cmd, status: 'failed', errorMessage: 'context deadline exceeded', result: { code: 'commit_failed', retryable: true } });
  expect(late).toMatchObject({ status: 200, body: { ok: true, duplicate: true } });
  const c = await row(cmd);
  expect(c.status).toBe('done');
  expect(c.result).toEqual(fastResult(commitId));
  expect(c.error_message).toBeNull();
  expect(Number(c.attempts)).toBe(1);
});

dbTest('an old host sends no command: the submit leaves it alone and the completion finishes it as before', async () => {
  const m = await mounted();
  const cmd = await takenCommand(hostId, m.sbx, m.mount);
  const commitId = newCommitId();
  const r = await submit(hostId, m, commitId);
  expect(r.status).toBe(200);
  expect(r.body.commandsFinished).toBeUndefined();
  expect((await row(cmd)).status).toBe('in_progress');
  const done = await complete(hostId, { commandId: cmd, status: 'done', result: fastResult(commitId, 57) });
  expect(done).toMatchObject({ status: 200, body: { ok: true } });
  expect(done.body.duplicate).toBeUndefined();
  const c = await row(cmd);
  expect(c.status).toBe('done');
  expect(c.result).toEqual(fastResult(commitId, 57));
  expect(Number(c.attempts)).toBe(1);
});

dbTest('a commit that is queued for a merge leaves its command to the host (it waits for the merge)', async () => {
  const m = await mounted();
  const cmd = await takenCommand(hostId, m.sbx, m.mount);
  // The head moved past the mount's base: its commit is a side commit.
  const [{ commit_seq }] = await pg`SELECT commit_seq FROM volumes WHERE id = ${m.vol}`;
  const other = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${other}, ${m.vol}, ${orgId}, ${Number(commit_seq) + 1}, true, 'fast', 'system', ${sha('7')}, ${sha('8')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${other}, commit_seq = commit_seq + 1 WHERE id = ${m.vol}`;
  const commitId = newCommitId();
  // A host planning for a fast-forward: the control plane does not take the
  // plan for what happened.
  const r = await submit(hostId, m, commitId, { command: { ids: [cmd], result: fastResult(commitId) } });
  expect(r).toMatchObject({ status: 200, body: { outcome: 'queued' } });
  expect(r.body.commandsFinished).toBeUndefined();
  expect((await row(cmd)).status).toBe('in_progress');
});

dbTest('only this host\'s open volume.commit commands of this mount are finished, and only with this commit as the answer', async () => {
  const m = await mounted();
  const m2 = await mounted();
  const own = await takenCommand(hostId, m.sbx, m.mount);
  const otherMount = await takenCommand(hostId, m2.sbx, m2.mount);
  const otherHost = await takenCommand(otherHostId, m.sbx, m.mount);
  const failed = await takenCommand(hostId, m.sbx, m.mount);
  await pg`UPDATE host_commands SET status = 'failed', finished_at = now(), error_message = 'reaped' WHERE id = ${failed}`;
  const pull = `cmd_${newCommitId().slice(3)}`;
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, picked_at)
           VALUES (${pull}, ${hostId}, ${m.sbx}, 'volume.pull', ${pg.json({ sandboxId: m.sbx, mountId: m.mount })}, 'in_progress', now())`;
  const commitId = newCommitId();
  const r = await submit(hostId, m, commitId, { command: { ids: [own, otherMount, otherHost, failed, pull], result: fastResult(commitId) } });
  expect(r.body.commandsFinished).toEqual([own]);
  expect((await row(own)).status).toBe('done');
  for (const id of [otherMount, otherHost, pull]) expect((await row(id)).status).toBe('in_progress');
  expect((await row(failed))).toMatchObject({ status: 'failed', error_message: 'reaped' });
  // A result naming another commit is no answer to this one.
  const cmd2 = await takenCommand(hostId, m.sbx, m.mount);
  const next = newCommitId();
  const wrong = await submit(hostId, { ...m, head: commitId }, next, { imageSha: sha('9'), command: { ids: [cmd2], result: fastResult(commitId) } });
  expect(wrong).toMatchObject({ status: 200, body: { outcome: 'fast' } });
  expect(wrong.body.commandsFinished).toBeUndefined();
  expect((await row(cmd2)).status).toBe('in_progress');
});

dbTest('a command this control plane cannot take is dropped, never a reason to refuse the commit', async () => {
  const m = await mounted();
  const cmd = await takenCommand(hostId, m.sbx, m.mount);
  const commitId = newCommitId();
  const ids = Array.from({ length: 17 }, (_, i) => (i === 0 ? cmd : `cmd_x${i}`));
  const r = await submit(hostId, m, commitId, { command: { ids, result: fastResult(commitId) } });
  expect(r).toMatchObject({ status: 200, body: { outcome: 'fast' } });
  expect(r.body.commandsFinished).toBeUndefined();
  expect((await row(cmd)).status).toBe('in_progress');
});

dbTest('a retry after a lost reply wakes the command\'s waiter again, with the recorded row', async () => {
  const { waitForCommandRow } = await import('../sandboxEvents');
  const m = await mounted();
  const cmd = await takenCommand(hostId, m.sbx, m.mount);
  const commitId = newCommitId();
  await submit(hostId, m, commitId, { command: { ids: [cmd], result: fastResult(commitId) } });
  // A waiter that missed that wake (another control plane ran the submit,
  // or it crashed between its commit and the wake) hears the retry.
  const woke = waitForCommandRow<any>(cmd, 5000);
  const t0 = Date.now();
  const again = await submit(hostId, m, commitId, { command: { ids: [cmd], result: fastResult(commitId, 99) } });
  expect(again.body.commandsFinished).toEqual([cmd]);
  const w = await woke;
  expect(w.woken).toBe(true);
  expect(w.payload).toMatchObject({ id: cmd, status: 'done', result: fastResult(commitId) });
  expect(Date.now() - t0).toBeLessThan(1000);
});
