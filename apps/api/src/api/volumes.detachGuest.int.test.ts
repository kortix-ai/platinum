// A detach whose guest unmount the host could not run (the guest did not
// answer) changed nothing. The host now answers guest_unavailable
// (host-agent vol_attach.go volCmdUnmount): the mount goes back to mounted and
// the caller's retry sends a new detach, which goes through.
//
// Prod 2026-11-05, Kortix /drives/me: the host answered commit_failed for the
// same failure, the control plane parked the mount as unflushed, and every
// retry answered 503 commit_failed without sending anything: the detach could
// never finish while the disk stayed attached. The second test pins that
// contrast, so a change to either half shows here.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newVolumeId } from '../vol/paths';
import { onVolCommandComplete } from '../vol/hostApi';
import { onSandboxState, reportMount, volMountsForCommand } from '../vol/mounts';
import { db } from '../db/client';
import { sandboxVolumesRoute } from './volumes';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'b'.repeat(64);
let ORG = '', hostId = '', tpl = '', volId = '', volName = '';
const sbxIds: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxVolumesRoute);

const attach = (sbx: string, body: Record<string, unknown>) => app.request(`/v1/sandboxes/${sbx}/volumes/_`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const detach = async (sbx: string, path: string, query = '') => app.request(`/v1/sandboxes/${sbx}/volumes/${encodeURIComponent(path)}${query}`, { method: 'DELETE' });

// The stand-in host: completes every volume.mount; fails the next volume.unmount
// with `unmountFailure` (then clears it) and completes later ones. Each
// completion goes through onVolCommandComplete, as the real one does.
let hostRunning = true;
type Failure = { code: string; message: string; holders?: { pid: number; comm: string }[]; unmounted?: true };
let unmountFailure = null as Failure | null;
let completionLagMs = 0;
// The host works on every volume.unmount for as long as this is set.
let unmountsRun = false;
const taken: string[] = [];
let finalCommit = null as { commitId: string; outcome: string } | null;
const hostLoop = (async () => {
  while (hostRunning) {
    if (DB_READY && hostId) {
      const mounts = await pg`UPDATE host_commands SET status = 'done', result = '{}'::jsonb
                              WHERE host_id = ${hostId} AND op = 'volume.mount' AND status = 'pending' RETURNING id`;
      for (const r of mounts) await pg`UPDATE volume_mounts SET state = 'mounted' WHERE command_id = ${r.id} AND state = 'pending'`;
      if (unmountsRun) {
        taken.push(...(await pg`UPDATE host_commands SET status = 'in_progress', picked_at = now()
                                 WHERE host_id = ${hostId} AND op = 'volume.unmount' AND status = 'pending' RETURNING id`).map((r: any) => r.id));
      }
      const unmounts = unmountsRun ? [] : await pg`SELECT id, sandbox_id, payload FROM host_commands WHERE host_id = ${hostId} AND op = 'volume.unmount'
                                 AND (status = 'pending' OR status = 'in_progress' AND id = ANY(${taken}::text[]))` as any[];
      for (const u of unmounts) {
        const fail: Failure | null = unmountFailure as Failure | null;
        unmountFailure = null;
        const body = fail
          ? { status: 'failed' as const, result: { code: fail.code, retryable: true, holders: fail.holders ?? null, ...(fail.unmounted ? { unmounted: true } : {}) }, errorMessage: fail.message }
          : { status: 'done' as const, result: { finalCommit } };
        await pg`UPDATE host_commands SET status = ${body.status}, result = ${pg.json(body.result)},
                   error_message = ${fail?.message ?? null}, finished_at = now() WHERE id = ${u.id}`;
        // Prod's order, made wide: the command reads finished well before its completion moves the
        // mount row (hosts.ts runs onVolCommandComplete after the commit, unawaited, for an unmount).
        await Bun.sleep(completionLagMs);
        await onVolCommandComplete({ id: u.id, op: 'volume.unmount', hostId, sandboxId: u.sandbox_id, payload: u.payload }, body, null);
      }
    }
    await Bun.sleep(30);
  }
})();

async function mountedSandbox(path: string): Promise<{ sbx: string; mountId: string }> {
  unmountsRun = false;
  const sbx = await makeSandbox(pg, { orgId: ORG, templateId: tpl, hostId }, { state: 'running' });
  sbxIds.push(sbx);
  const r = await attach(sbx, { mount_path: path, volume: volName });
  expect(r.status, await r.clone().text()).toBe(201);
  return { sbx, mountId: ((await r.json()) as any).id };
}
const mountRow = async (id: string) => (await pg`SELECT state, unmounted_at FROM volume_mounts WHERE id = ${id}`)[0] as { state: string; unmounted_at: Date | null };
const unmountsOf = async (sbx: string) => (await pg`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${sbx} AND op = 'volume.unmount'`)[0].n as number;

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 5, vol_config_fingerprint = ${FP} WHERE id = ${hostId}`;
  tpl = await makeTemplate(pg);
  volId = newVolumeId(); volName = volId.toLowerCase();
  const head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${volId}, ${ORG}, ${volName}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 1, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${volId}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${volId}`;
});

afterAll(async () => {
  hostRunning = false;
  await hostLoop;
  if (!DB_READY) return;
  await pg`DELETE FROM volume_mounts WHERE sandbox_id = ANY(${sbxIds}::text[])`;
  await pg`DELETE FROM host_commands WHERE sandbox_id = ANY(${sbxIds}::text[])`;
  await pg`DELETE FROM sandboxes WHERE id = ANY(${sbxIds}::text[])`;
  await pg`DELETE FROM volume_commits WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volumes WHERE id = ${volId}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('a detach the guest did not answer stays mounted, and the retry sends it again and goes through', async () => {
  const { sbx, mountId } = await mountedSandbox('/drives/me');
  unmountFailure = { code: 'guest_unavailable', message: 'guest unmount: guest vsock unreachable after 3s: EOF; the detach changed nothing' };
  const first = await detach(sbx, '/drives/me');
  expect(first.status).toBe(503);
  expect(((await first.json()) as any).code).toBe('guest_unavailable');
  expect((await mountRow(mountId)).state).toBe('mounted');

  const again = await detach(sbx, '/drives/me');
  expect(again.status, await again.clone().text()).toBe(200);
  expect(await unmountsOf(sbx)).toBe(2);
  const row = await mountRow(mountId);
  expect(row.state).toBe('unmounted');
  expect(row.unmounted_at).not.toBeNull();
}, 30_000);

// Two detaches of one mount: a client that asks again because its first call
// took long, or was answered "retry". The second one ended the mount at once,
// 200 with no commit, whatever the host was doing with the disk.
async function twoDetaches(path: string, query = '', sandboxState = 'running', row = 'unmounting') {
  const { sbx, mountId } = await mountedSandbox(path);
  unmountsRun = true;
  const first = detach(sbx, path, query);
  while (!(await pg`SELECT 1 FROM host_commands WHERE sandbox_id = ${sbx} AND op = 'volume.unmount' AND status = 'in_progress'`).length) await Bun.sleep(10);
  await pg`UPDATE sandboxes SET state = ${sandboxState} WHERE id = ${sbx}`;
  // A stop parks the mounts a moment after the sandbox reads stopped.
  if (row === 'parked') await onSandboxState(sbx, sandboxState);
  const second = detach(sbx, path, query);
  expect(await Promise.race([second.then((r) => r.status), Bun.sleep(400).then(() => 'waits')])).toBe('waits');
  expect(await mountRow(mountId)).toEqual({ state: row, unmounted_at: null });
  return { sbx, mountId, answers: async () => { unmountsRun = false; return Promise.all([first, second]); } };
}

const SAVE = '', DROP = '?commit=false';
const codeOf = async (r: Response) => [r.status, ((await r.json()) as any).code];

dbTest('a second detach waits for the one that runs, and both answers name its commit; one that asks the other way is refused', async () => {
  // Nor does it end the mount when the sandbox stops meanwhile: its host is still at it.
  for (const [path, way, other, sandboxState, row] of [['/drives/slow', SAVE, DROP, 'running'], ['/drives/slowdrop', DROP, SAVE, 'running'],
    ['/drives/slowstop', SAVE, DROP, 'stopping'], ['/drives/slowstopped', SAVE, DROP, 'stopped'], ['/drives/slowparked', SAVE, DROP, 'stopped', 'parked']] as const) {
    const commitId = newCommitId();
    const { sbx, mountId, answers } = await twoDetaches(path, way, sandboxState, row);
    expect(await codeOf(await detach(sbx, path, other)), path).toEqual([409, 'detach_in_progress']);
    if (way === SAVE) finalCommit = { commitId, outcome: 'fast' };
    // A save that ran already when the first of them asked for none has landed all the same.
    else await pg`INSERT INTO volume_commits (id, volume_id, org_id, kind, author_kind, mount_id, image_sha, index_sha, size_bytes, s3_written, created_at)
                  SELECT ${commitId}, ${volId}, ${ORG}, 'side', 'sandbox', ${mountId}, ${sha('2')}, ${sha('e')}, 1073741824, true, created_at + interval '1 ms'
                    FROM host_commands WHERE sandbox_id = ${sbx} AND op = 'volume.unmount'`;
    try {
      for (const r of await answers()) {
        expect(r.status).toBe(200);
        expect(((await r.json()) as any).commit.commit_id).toBe(commitId);
      }
    } finally { finalCommit = null; }
    expect((await mountRow(mountId)).state).toBe('unmounted');
    expect(await unmountsOf(sbx)).toBe(1);
  }
}, 30_000);

/** Detaches that come at once: all have read the mount by the time the first of them may change it, and `meanwhile` happens. */
async function atOnce(sbx: string, path: string, mountId: string, queries: readonly string[], meanwhile?: (tx: any) => Promise<unknown>): Promise<Response[]> {
  let answers!: Promise<Response[]>;
  await pg.begin(async (tx: any) => {
    await tx`SELECT 1 FROM volume_mounts WHERE id = ${mountId} FOR UPDATE`;
    answers = Promise.all(queries.map((q) => detach(sbx, path, q)));
    while ((await pg`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%volume_mounts%'`).length < queries.length) await Bun.sleep(10);
    await meanwhile?.(tx);
  });
  return answers;
}

dbTest('a mount that another boot or another host has by the time it may be detached is left to it', async () => {
  for (const state of ['running', 'stopped']) {
    for (const moved of [{ generation: 2 }, { host_id: null }]) {
      const path = `/drives/moved-${state}-${Object.keys(moved)[0]!.slice(0, 4)}`;
      const { sbx, mountId } = await mountedSandbox(path);
      await pg`UPDATE sandboxes SET state = ${state} WHERE id = ${sbx}`;
      const [r] = await atOnce(sbx, path, mountId, [SAVE], (tx) => tx`UPDATE volume_mounts SET ${tx(moved)} WHERE id = ${mountId}`);
      expect(await codeOf(r!), path).toEqual([409, 'mount_state_changed']);
      expect(await mountRow(mountId)).toEqual({ state: 'mounted', unmounted_at: null });
      expect(await unmountsOf(sbx)).toBe(0);
    }
  }
}, 30_000);

/** A detach that its host has ended, and the control plane that took the answer ended before it wrote that to the mount. */
async function untoldDetach(sbx: string, mountId: string, status: 'done' | 'failed' | 'in_progress' | 'pending', result: Record<string, unknown>, commit = true, host = hostId) {
  const cmd = `cmd_untold_${mountId}`;
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, result, finished_at)
           VALUES (${cmd}, ${host}, ${sbx}, 'volume.unmount', ${pg.json({ sandboxId: sbx, mountId, commit })}, ${status}, ${pg.json(result as any)}, now())`;
  await pg`UPDATE volume_mounts SET state = 'unmounting', command_id = ${cmd}, host_id = ${host} WHERE id = ${mountId}`;
}

dbTest('a detach that is over ends its mount, whoever asks; one that asks the other way finds none', async () => {
  for (const [path, way, other] of [['/drives/over', SAVE, DROP], ['/drives/overdrop', DROP, SAVE]] as const) {
    for (const ask of [way, other]) {
      const { sbx, mountId } = await mountedSandbox(path);
      const commitId = newCommitId();
      await untoldDetach(sbx, mountId, 'done', { finalCommit: way === SAVE ? { commitId, outcome: 'fast' } : null }, way === SAVE);
      const r = await detach(sbx, path, ask);
      expect((await mountRow(mountId)).state, `${path}${ask}`).toBe('unmounted');
      if (ask === other) expect(await codeOf(r)).toEqual([404, 'mount_not_found']);
      else expect([r.status, ((await r.json()) as any).commit?.commit_id]).toEqual([200, way === SAVE ? commitId : undefined]);
      expect(await unmountsOf(sbx)).toBe(1);
    }
  }
}, 30_000);

dbTest('a detach that the stop of its sandbox has overtaken: both are told that its save failed; one that its host never took is not waited for', async () => {
  const { sbx, mountId, answers } = await twoDetaches('/drives/overtaken', SAVE, 'stopped', 'parked');
  unmountFailure = { code: 'commit_failed', message: 'the last save failed' };
  completionLagMs = 200;
  try {
    for (const r of await answers()) expect(await codeOf(r)).toEqual([503, 'commit_failed']);
    // Told only once the mount says it as well: asked again any sooner, it ended there.
    expect(await mountRow(mountId)).toEqual({ state: 'unflushed', unmounted_at: null });
  } finally { completionLagMs = 0; }
  await reportMount(hostId, mountId, { state: 'unmounted', dirtyBytes: 0, generation: 1 });
  expect([(await mountRow(mountId)).state, await unmountsOf(sbx)]).toEqual(['unmounted', 1]);

  // Started again meanwhile, the sandbox has the volume back: detached is not the answer then, nor is
  // "retry", which a client does by itself: it could drop what was written since.
  const back = await twoDetaches('/drives/back', SAVE, 'stopped', 'parked');
  await pg`UPDATE sandboxes SET state = 'starting' WHERE id = ${back.sbx}`;
  expect((await volMountsForCommand(db, back.sbx, hostId, 'sandbox.start', true)).volMounts).toMatchObject([{ mountId: back.mountId, generation: 2 }]);
  for (const r of await back.answers()) {
    expect(r.status).toBe(409);
    const body = await r.json();
    expect(body).toMatchObject({ code: 'detach_interrupted' });
    expect(body).not.toHaveProperty('retryable');
  }
  expect(await mountRow(back.mountId)).toEqual({ state: 'pending', unmounted_at: null });

  const lost = await makeHost(pg, { state: 'lost' });
  try {
    // Nor is one that has failed by now, half done or not, as the stop has closed the mount; nor an
    // attach or a pull that the stop has overtaken.
    for (const [i, [status, op]] of ([['pending', 'volume.unmount'], ['failed', 'volume.unmount'], ['in_progress', 'volume.mount'], ['in_progress', 'volume.pull']] as const).entries()) {
      const left = await mountedSandbox(`/drives/left-${i}`);
      await untoldDetach(left.sbx, left.mountId, 'pending', {}, true, lost);
      await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${left.sbx}`;
      await onSandboxState(left.sbx, 'stopped');
      expect((await mountRow(left.mountId)).state).toBe('parked');
      await pg`UPDATE host_commands SET status = ${status}, op = ${op}, result = ${pg.json(status === 'failed' ? { unmounted: true } : {})} WHERE host_id = ${lost}`;
      const r = await detach(left.sbx, `/drives/left-${i}`);
      expect([r.status, await r.json()]).toEqual([200, { commit: null }]);
      expect((await mountRow(left.mountId)).state).toBe('unmounted');
    }
  } finally {
    await pg`UPDATE volume_mounts SET host_id = ${hostId} WHERE host_id = ${lost}`;
    await pg`DELETE FROM host_commands WHERE host_id = ${lost}`;
    await pg`DELETE FROM hosts WHERE id = ${lost}`;
  }
}, 30_000);

dbTest('a detach refused because a file is open refuses the second one too, and the mount stays', async () => {
  const { sbx, mountId, answers } = await twoDetaches('/drives/busy');
  unmountFailure = { code: 'volume_busy', message: 'files are open', holders: [{ pid: 7, comm: 'sh' }] };
  for (const r of await answers()) {
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ code: 'volume_busy', holders: [{ pid: 7, comm: 'sh' }] });
  }
  expect(await mountRow(mountId)).toEqual({ state: 'mounted', unmounted_at: null });
  expect(await unmountsOf(sbx)).toBe(1);
}, 30_000);

dbTest('a detach asked again, as a 503 says, goes to the host again', async () => {
  const { sbx, mountId } = await mountedSandbox('/drives/again');
  unmountFailure = { code: 'volume_unavailable', message: 'volume daemon unavailable on this host; the detach changed nothing' };
  const first = await detach(sbx, '/drives/again');
  expect(first.status).toBe(503);
  expect(await first.json()).toMatchObject({ code: 'unavailable', retryable: true });
  expect(await mountRow(mountId)).toEqual({ state: 'unmounting', unmounted_at: null });
  // Not the other way: what the first caller was told is being saved stays saved.
  expect(await codeOf(await detach(sbx, '/drives/again', DROP))).toEqual([409, 'detach_in_progress']);
  expect(await unmountsOf(sbx)).toBe(1);
  expect((await atOnce(sbx, '/drives/again', mountId, [SAVE, SAVE])).map((r) => r.status)).toEqual([200, 200]);
  expect(await unmountsOf(sbx)).toBe(2);
  expect((await mountRow(mountId)).state).toBe('unmounted');

  // In a sandbox that has stopped nothing is left to refuse: the stop has saved the mount.
  const stopped = await mountedSandbox('/drives/again');
  unmountFailure = { code: 'volume_unavailable', message: 'volume daemon unavailable on this host; the detach changed nothing' };
  expect((await detach(stopped.sbx, '/drives/again')).status).toBe(503);
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${stopped.sbx}`;
  expect((await detach(stopped.sbx, '/drives/again', DROP)).status).toBe(200);
  expect([(await mountRow(stopped.mountId)).state, await unmountsOf(stopped.sbx)]).toEqual(['unmounted', 1]);
}, 30_000);

// The guest has unmounted the volume, and its disk is still in the VM. Stopped or moved
// since, the sandbox has no say in it: the host that has the disk is asked.
const HALF = { code: 'volume_unavailable', unmounted: true, message: 'the volume\'s disk is still in the VM, the detach is not finished' } as const;

dbTest('a detach that is half done says so, and asked again it goes on', async () => {
  const { sbx, mountId } = await mountedSandbox('/drives/half');
  const since = async () => String((await pg`SELECT updated_at::text AS t FROM volume_mounts WHERE id = ${mountId}`)[0].t);
  let began = null as string | null;
  unmountFailure = HALF;
  for (const [on, state] of [[hostId, 'running'], [hostId, 'running'], [hostId, 'stopping'], [null, 'stopped']] as const) {
    await pg`UPDATE sandboxes SET host_id = ${on}, state = ${state} WHERE id = ${sbx}`;
    const r = await detach(sbx, '/drives/half');
    expect(r.status, state).toBe(503);
    expect(await r.json()).toMatchObject({ code: 'unavailable', retryable: true, error: expect.stringContaining('its host has not released the disk yet') });
    expect(await codeOf(await detach(sbx, '/drives/half', DROP))).toEqual([409, 'detach_in_progress']);
    expect(await mountRow(mountId)).toEqual({ state: 'unmounting', unmounted_at: null });
    // How long it takes stays to be seen.
    expect(await since()).toBe(began ??= await since());
    // Next time the guest stands still, and the host says that it changed nothing.
    unmountFailure = { code: 'guest_unavailable', message: 'guest unmount: guest vsock unreachable after 3s: EOF; the detach changed nothing' };
  }
  unmountFailure = null;
  expect((await detach(sbx, '/drives/half')).status).toBe(200);
  expect(await unmountsOf(sbx)).toBe(5);
  expect((await mountRow(mountId)).state).toBe('unmounted');
  // What one of them throws away, a later one does not save.
  const drop = await mountedSandbox('/drives/halfdrop');
  unmountFailure = HALF;
  expect((await detach(drop.sbx, '/drives/halfdrop', DROP)).status).toBe(503);
  expect(await codeOf(await detach(drop.sbx, '/drives/halfdrop'))).toEqual([409, 'detach_in_progress']);
  expect((await detach(drop.sbx, '/drives/halfdrop', DROP)).status).toBe(200);
  expect(await pg`SELECT payload->'commit' AS save FROM host_commands WHERE sandbox_id = ${drop.sbx} AND op = 'volume.unmount'`).toMatchObject([{ save: false }, { save: false }]);
}, 30_000);

dbTest('a detach that turns out half done, or unsaved, by the time it is asked again is asked of its host, also once the sandbox has stopped', async () => {
  for (const state of ['running', 'stopped']) {
    const path = `/drives/halfsoon-${state}`;
    const soon = await twoDetaches(path, SAVE, state);
    const again = atOnce(soon.sbx, path, soon.mountId, [SAVE, SAVE], (tx) => tx`UPDATE host_commands SET status = 'failed', finished_at = now(),
      result = '{"code":"volume_unavailable","retryable":true,"unmounted":true}' WHERE sandbox_id = ${soon.sbx} AND op = 'volume.unmount'`);
    for (const until = Date.now() + 5_000; await unmountsOf(soon.sbx) < 2 && Date.now() < until;) await Bun.sleep(10);
    expect((await soon.answers()).map((r) => r.status), state).toEqual([503, 503]);
    expect((await again).map((r) => r.status), state).toEqual([200, 200]);
    expect(await pg`SELECT payload->'unmounted' AS half FROM host_commands WHERE sandbox_id = ${soon.sbx} AND op = 'volume.unmount' ORDER BY created_at`)
      .toMatchObject([{ half: null }, { half: true }]);
  }
  const unsaved = await mountedSandbox('/drives/unsaved');
  await untoldDetach(unsaved.sbx, unsaved.mountId, 'failed', { code: 'commit_failed', retryable: true });
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${unsaved.sbx}`;
  expect(await codeOf(await detach(unsaved.sbx, '/drives/unsaved', DROP))).toEqual([409, 'detach_in_progress']);
  expect((await detach(unsaved.sbx, '/drives/unsaved')).status).toBe(200);
  expect([(await mountRow(unsaved.mountId)).state, await unmountsOf(unsaved.sbx)]).toEqual(['unmounted', 2]);
}, 30_000);

dbTest('a half done detach whose host has stopped answering is neither ended nor sent, and goes on once the host is back', async () => {
  const { HOST_LOST_ERROR } = await import('../vol/mounts');
  const { sbx, mountId } = await mountedSandbox('/drives/away');
  await untoldDetach(sbx, mountId, 'failed', { code: 'volume_unavailable', retryable: true, unmounted: true });
  try {
    for (const [host, state] of [['lost', 'unmounting'], ['lost', 'lost'], ['gone', 'lost']]) {
      await pg`UPDATE hosts SET state = ${host!} WHERE id = ${hostId}`;
      await pg`UPDATE volume_mounts SET state = ${state!}, error = ${HOST_LOST_ERROR} WHERE id = ${mountId}`;
      const r = await detach(sbx, '/drives/away');
      expect([r.status, await r.json()]).toMatchObject([503, { code: 'unavailable', retryable: true, error: expect.stringContaining('has stopped answering') }]);
      expect(await codeOf(await detach(sbx, '/drives/away', DROP))).toEqual([409, 'detach_in_progress']);
      expect(await mountRow(mountId)).toEqual({ state, unmounted_at: null });
    }
    expect(await unmountsOf(sbx)).toBe(1);
  } finally { await pg`UPDATE hosts SET state = 'ready' WHERE id = ${hostId}`; }
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${sbx}`;
  unmountsRun = true;
  const asked = detach(sbx, '/drives/away');
  while (await unmountsOf(sbx) < 2) await Bun.sleep(10);
  expect(await pg`SELECT state, error FROM volume_mounts WHERE id = ${mountId}`).toMatchObject([{ state: 'unmounting', error: expect.stringContaining('its host has not released the disk yet') }]);
  unmountsRun = false;
  expect((await asked).status).toBe(200);
  expect([(await mountRow(mountId)).state, await unmountsOf(sbx)]).toEqual(['unmounted', 2]);
  // Any other lost mount ends at once, as ever: no host owes an answer.
  for (const [error, status, unmounted] of [[HOST_LOST_ERROR, 'failed', false], [HOST_LOST_ERROR, 'in_progress', false], ['its host restarted without it', 'failed', true]] as const) {
    const gone = await mountedSandbox('/drives/gone');
    await untoldDetach(gone.sbx, gone.mountId, status, { code: 'volume_unavailable', retryable: true, unmounted });
    await pg`UPDATE volume_mounts SET state = 'lost', error = ${error} WHERE id = ${gone.mountId}`;
    expect((await detach(gone.sbx, '/drives/gone')).status).toBe(200);
    expect([(await mountRow(gone.mountId)).state, await unmountsOf(gone.sbx)]).toEqual(['unmounted', 1]);
  }
}, 30_000);

dbTest('of two first detaches that come at once one is sent, and the other waits for it or is refused', async () => {
  const waits = await mountedSandbox('/drives/both');
  expect((await atOnce(waits.sbx, '/drives/both', waits.mountId, [SAVE, SAVE])).map((r) => r.status)).toEqual([200, 200]);
  expect(await unmountsOf(waits.sbx)).toBe(1);
  const refused = await mountedSandbox('/drives/either');
  const answers = await Promise.all((await atOnce(refused.sbx, '/drives/either', refused.mountId, [SAVE, DROP])).map(codeOf));
  expect(answers.sort()).toEqual([[200, undefined], [409, 'detach_in_progress']]);
  expect(await unmountsOf(refused.sbx)).toBe(1);
  // No guest has the third one: the first detach ends it, and the second finds that done.
  const ends = await mountedSandbox('/drives/neither');
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${ends.sbx}`;
  expect((await atOnce(ends.sbx, '/drives/neither', ends.mountId, [SAVE, DROP])).map((r) => r.status)).toEqual([200, 200]);
  expect([(await mountRow(ends.mountId)).state, await unmountsOf(ends.sbx)]).toEqual(['unmounted', 0]);
}, 30_000);

dbTest('the late word on a refused detach does not end the one sent after it', async () => {
  const { sbx, mountId } = await mountedSandbox('/drives/late');
  unmountFailure = { code: 'volume_busy', message: 'files are open', holders: [] };
  completionLagMs = 400;
  try {
    const first = detach(sbx, '/drives/late');
    while (!(await pg`SELECT 1 FROM host_commands WHERE sandbox_id = ${sbx} AND op = 'volume.unmount' AND status = 'failed'`).length) await Bun.sleep(10);
    expect((await detach(sbx, '/drives/late')).status).toBe(200);
    expect((await first).status).toBe(409);
  } finally { completionLagMs = 0; }
  expect(await unmountsOf(sbx)).toBe(2);
  expect((await mountRow(mountId)).state).toBe('unmounted');
}, 30_000);

dbTest('the same failure answered as commit_failed parks the mount, and the retry sends nothing', async () => {
  const { sbx, mountId } = await mountedSandbox('/drives/parked');
  unmountFailure = { code: 'commit_failed', message: 'guest vsock unreachable after 3s: EOF' };
  completionLagMs = 300;   // the 503 must wait for the parking, not race it
  try {
    expect(await codeOf(await detach(sbx, '/drives/parked'))).toEqual([503, 'commit_failed']);
  } finally {
    completionLagMs = 0;
  }
  expect((await mountRow(mountId)).state).toBe('unflushed');
  const again = await detach(sbx, '/drives/parked');
  expect(again.status).toBe(503);
  expect(((await again.json()) as any).code).toBe('commit_failed');
  expect(await unmountsOf(sbx)).toBe(1);
}, 30_000);
