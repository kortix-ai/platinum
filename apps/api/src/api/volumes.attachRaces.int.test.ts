// AN ATTACH SENDS ITS MOUNT ROW BEHIND ITS CHECKS, AND A DONE ATTACH'S
// COMPLETION WRITES ITS MOUNT WITH ITS FINALIZE: NEITHER CHANGES WHO WINS A RACE.
//
// The attach transaction sends the mount row in the batch that takes the
// volume's locks and runs its checks (api/volumes.ts): the row is on the wire
// before the client has read the checks' answers. Each race here parks the
// attach on the lock a delete, an exclusive create or a writer takes, changes
// the volume under that lock, and lets the attach go: it is refused as it was
// when each statement was awaited, with no mount row and no host command left.
//
// The completion of a done attach sends the mount's mounted write with the
// command's finalize and COMMIT (api/hosts.ts, vol/hostApi.ts
// mountLandedStatements), guarded on that finalize having written the row: a
// completion that lost the command to a reaper or to its own duplicate writes
// no mount.
//
// Drives the real routes against real Postgres; a stand-in host claims and
// completes commands through the real host endpoints when it is let run.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from '../vol/paths';
import { sandboxVolumesRoute } from './volumes';
import { hostsRoute } from './hosts';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'd'.repeat(64);
let ORG = '', HOST = '', TPL = '';
const HOOK = `wh_test_${process.pid}`;
const sbxIds: string[] = [];
const volIds: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', c.req.path.startsWith('/internal/hosts/')
    ? { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: HOST, scopes: ['host:*'] }
    : { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxVolumesRoute);
app.route('/internal/hosts', hostsRoute);
const post = async (path: string, body?: unknown): Promise<Response> => app.request(path, {
  method: 'POST', ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
});
const attach = (sbx: string, body: Record<string, unknown>) => post(`/v1/sandboxes/${sbx}/volumes/${encodeURIComponent('/data')}`, body);
/** What a detach of the mount, named by its path or its id, is answered. */
const detach = async (sbx: string, mount = '/data') => {
  const res = await app.request(`/v1/sandboxes/${sbx}/volumes/${encodeURIComponent(mount)}`, { method: 'DELETE' });
  return [res.status, ((await res.json()) as any).code];
};

/** The mount whose next attach the stand-in host fails. */
let failOnce = '';

/** What the stand-in host sends for a claimed command, as the real one does. */
function completionOf(c: any) {
  if (failOnce === (c.payload.mount?.mountId ?? c.payload.attachmentId)) {
    failOnce = '';
    return { commandId: c.id, status: 'failed', errorMessage: 'the host could not attach it', result: { code: 'device_open_failed' } };
  }
  if (c.op === 'volume.mount') {
    const m = c.payload.mount;
    return { commandId: c.id, status: 'done', errorMessage: '',
      result: { mountId: m.mountId, guestDevice: '/dev/vdb', generation: m.generation, mountedCommitId: m.commit.commitId, deviceId: `vol${m.generation}`, serial: `pv-${m.mountId.slice(-6)}` } };
  }
  return { commandId: c.id, status: 'done', errorMessage: '', result: {} };
}

// The stand-in host: off while a test drives the host side itself.
const ANSWERS = new Set(['volume.mount', 'volume.share.attach', 'volume.unmount', 'volume.share.detach']);
let hostOn = true;
let running = true;
const hostLoop = (async () => {
  while (running) {
    if (!DB_READY || !HOST || !hostOn) { await Bun.sleep(20); continue; }
    const cmds = (await (await post(`/internal/hosts/${HOST}/commands/poll?max=8&wait_ms=100`)).json().catch(() => [])) as any[];
    for (const c of Array.isArray(cmds) ? cmds : []) {
      if (!ANSWERS.has(c.op)) continue;
      await post(`/internal/hosts/${HOST}/commands/complete`, completionOf(c));
    }
  }
})();

async function sandbox(state = 'running'): Promise<string> {
  const id = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state });
  sbxIds.push(id);
  return id;
}

async function blockVolume(): Promise<{ id: string; name: string; head: string }> {
  const id = newVolumeId();
  const head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${id}, ${ORG}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${HOST}, 1, 1, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  volIds.push(id);
  return { id, name: id.toLowerCase(), head };
}

async function sharedVolume(): Promise<{ id: string; name: string }> {
  const id = newVolumeId();
  await pg`INSERT INTO volumes (id, type, driver, org_id, size_gb, state, name, fs_type)
           VALUES (${id}, 'vol', 'vold', ${ORG}, 1, 'available', ${id.toLowerCase()}, 'sharedfs')`;
  volIds.push(id);
  return { id, name: id.toLowerCase() };
}

/** A live mount of `vol` by another sandbox, as a create or attach leaves it. */
async function otherMount(tx: any, volId: string, cols: { exclusive?: boolean; head?: string | null }) {
  const other = await sandbox();
  await tx`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, generation,
             base_commit_id, mounted_commit_id, state, exclusive)
           VALUES (${newMountId()}, ${volId}, ${ORG}, ${other}, ${HOST}, '/other', '', false, 1, ${cols.head ?? null}, ${cols.head ?? null},
             'mounted', ${cols.exclusive ?? false})`;
}

/** A create that takes `vol` for its sandbox alone, as an exclusive mount or as its root disk: prepared here, its rows written by `create` in its transaction. */
async function oneWriter(vol: { name: string }, as: 'exclusive' | 'root') {
  const { prepareRootMount } = await import('../vol/rootVolume');
  const { prepareMounts } = await import('../vol/mounts');
  const { writeCreateMounts } = await import('../vol/createMounts');
  const id = await sandbox();
  const mount = as === 'root' ? await prepareRootMount(ORG, { volume: vol.name } as any, {} as any, 1, { kind: 'system', id: null } as any)
    : (await prepareMounts(ORG, [{ mountPath: '/work', volume: vol.name, readOnly: false, subdir: '', exclusive: true } as any], { subimageWaitMs: 0, mayCreateSubdirs: false }))[0]!;
  return { id, create: (tx: any) => writeCreateMounts(tx, id, ORG, HOST, [mount], TPL, [], false) };
}

/** `sbxs` had `vol` at /data, a move took it off, and its control plane died: the mounts are only in the move's journal. */
const movedOff = (vol: { id: string }, sbxs: string[], required = true) => pg`INSERT INTO volume_move_recovery (volume_id, slots, frozen)
  VALUES (${vol.id}, ${pg.json(sbxs.map((sandboxId) => ({ sandboxId, hostId: HOST, mountPath: '/data', subPath: '', readOnly: false, required })))}, false)`;
const journalOf = (vol: { id: string }) => pg`SELECT jsonb_array_length(slots) AS n FROM volume_move_recovery WHERE volume_id = ${vol.id}`;

/**
 * Hold `lock` (exclusively, as a delete or an exclusive create takes it) while
 * an attach starts and parks on it, run `under` inside that transaction, then
 * commit and answer the attach's response.
 */
async function attachUnderLock(lock: string, sbx: string, body: Record<string, unknown>, under: (tx: any) => Promise<void>): Promise<Response> {
  let res!: Promise<Response>;
  await pg.begin(async (tx: any) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${lock}))`;
    res = attach(sbx, body);
    await parkedOn(lock);
    await under(tx);
  });
  return res;
}

/** Until something waits for `lock`: the attach reads and prepares outside its transaction, then parks on it. */
async function parkedOn(lock: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const [w] = await pg`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND objid = (hashtext(${lock})::bigint & 4294967295)::oid`;
    if (w!.n > 0) return;
    await Bun.sleep(20);
  }
}

/** Until some statement of this database waits for a row lock. */
async function rowWaiter(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const [w] = await pg`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`;
    if (w!.n > 0) return;
    await Bun.sleep(20);
  }
  throw new Error('nothing waited for the row');
}

/** A sandbox's mounts, as its owner reads them. */
const mountsOf = async (sbx: string) => ((await (await app.request(`/v1/sandboxes/${sbx}/volumes`)).json()) as any).mounts as any[];
const liveRows = (sbx: string) => pg`SELECT id, state FROM volume_mounts WHERE sandbox_id = ${sbx} AND unmounted_at IS NULL`;
const commandsOf = (sbx: string) => pg`SELECT id, op FROM host_commands WHERE sandbox_id = ${sbx}`;

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 5, vol_config_fingerprint = ${FP},
             metadata = coalesce(metadata, '{}'::jsonb) || '{"sharedfsV": 1}'::jsonb WHERE id = ${HOST}`;
  await pg`INSERT INTO webhooks (id, org_id, url, events) VALUES (${HOOK}, ${ORG}, 'http://127.0.0.1:9/hook', '["sandbox.volume_mount_updated"]'::jsonb)`;
});

afterAll(async () => {
  running = false; await hostLoop;
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM webhook_deliveries WHERE webhook_id = ${HOOK}`;
  await pg`DELETE FROM webhooks WHERE id = ${HOOK}`;
  await pg`DELETE FROM volume_mounts WHERE sandbox_id IN ${pg(sbxIds)} OR volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM volume_commits WHERE volume_id IN ${pg(volIds)}`;
  await pg`UPDATE volumes SET head_commit_id = NULL WHERE id IN ${pg(volIds)}`;
  await pg`DELETE FROM volumes WHERE id IN ${pg(volIds)}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg(sbxIds)}`;
  await pg`DELETE FROM sandboxes WHERE id IN ${pg(sbxIds)}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

// What a lost host still sends is judged by who has had the volume since (vol/commits.ts keptLateSave).
dbTest('a mount is dated when it is written, not when its transaction began', async () => {
  const { writeCreateMounts } = await import('../vol/createMounts');
  const { prepareMounts } = await import('../vol/mounts');
  const { db } = await import('../db/client');
  const { sql } = await import('drizzle-orm');
  const vol = await blockVolume();
  const clock = async () => (await pg`SELECT clock_timestamp() AS t`)[0]!.t as Date;
  const dated = async (sbx: string) => (await pg`SELECT created_at FROM volume_mounts WHERE sandbox_id = ${sbx}`)[0]!.created_at as Date;

  const made = await sandbox();
  const prepared = await prepareMounts(ORG, [{ mountPath: '/data', volume: vol.name, readOnly: false, subdir: '' } as any], { subimageWaitMs: 0, mayCreateSubdirs: false });
  let from = new Date(0);
  await db.transaction(async (tx: any) => {
    await tx.execute(sql`SELECT 1`);
    await Bun.sleep(30);
    from = await clock();
    await writeCreateMounts(tx, made, ORG, HOST, prepared, TPL, [], false);
  });
  expect((await dated(made)).getTime()).toBeGreaterThanOrEqual(from.getTime());

  // The attach waits for the lock that a sandbox with the volume to itself holds.
  const late = await sandbox();
  let answer!: Promise<Response>;
  await pg.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`rootvol:${vol.id}`}))`;
    answer = attach(late, { volume: vol.name });
    await parkedOn(`rootvol:${vol.id}`);
    await Bun.sleep(30);
    from = await clock();
  });
  expect((await answer).status).toBeLessThan(300);
  expect((await dated(late)).getTime()).toBeGreaterThanOrEqual(from.getTime());
});

dbTest('a delete that commits while the attach waits on the volume lock refuses the attach and leaves no mount row', async () => {
  const vol = await blockVolume();
  const sbx = await sandbox();
  const res = await attachUnderLock(`rootvol:${vol.id}`, sbx, { volume: vol.name }, async (tx) => {
    await tx`UPDATE volumes SET deleted_at = now(), state = 'deleted' WHERE id = ${vol.id}`;
  });
  expect(res.status, await res.clone().text()).toBe(404);
  expect(((await res.json()) as any).code).toBe('volume_not_found');
  expect(await liveRows(sbx)).toHaveLength(0);
  expect(await commandsOf(sbx)).toHaveLength(0);
}, 30_000);

dbTest('a volume removed outright while the attach waits is refused as not found, not with the mount insert\'s own error', async () => {
  // The mount row's insert fails on its foreign key; the check before it
  // answers first and is the refusal.
  const vol = await blockVolume();
  const sbx = await sandbox();
  const res = await attachUnderLock(`rootvol:${vol.id}`, sbx, { volume: vol.name }, async (tx) => {
    await tx`UPDATE volumes SET head_commit_id = NULL WHERE id = ${vol.id}`;
    await tx`DELETE FROM volume_commits WHERE volume_id = ${vol.id}`;
    await tx`DELETE FROM volumes WHERE id = ${vol.id}`;
  });
  expect(res.status, await res.clone().text()).toBe(404);
  expect(((await res.json()) as any).code).toBe('volume_not_found');
  expect(await liveRows(sbx)).toHaveLength(0);
  expect(await commandsOf(sbx)).toHaveLength(0);
}, 30_000);

dbTest('an exclusive mount that lands while the attach waits refuses it (409 volume_in_use), required or optional, with no mount row', async () => {
  for (const required of [true, false]) {
    const vol = await blockVolume();
    const sbx = await sandbox();
    const res = await attachUnderLock(`rootvol:${vol.id}`, sbx, { volume: vol.name, ...(required ? {} : { required: false }) }, async (tx) => {
      await otherMount(tx, vol.id, { exclusive: true, head: vol.head });
    });
    expect(res.status, await res.clone().text()).toBe(409);
    expect(((await res.json()) as any).code).toBe('volume_in_use');
    expect(await liveRows(sbx)).toHaveLength(0);
    expect(await commandsOf(sbx)).toHaveLength(0);
  }
}, 30_000);

dbTest('a sandbox created on the volume as its root disk while the attach waits stays its one writer: the attach is refused, unless it is pinned to a version', async () => {
  const { prepareRootMount } = await import('../vol/rootVolume');
  const { writeCreateMounts } = await import('../vol/createMounts');
  const { db } = await import('../db/client');
  for (const [name, body, status] of [
    ['read-write', {}, 409], ['optional', { required: false }, 409], ['read-only', { read_only: true }, 409], ['pinned', { read_only: true, ref: '' }, 201],
  ] as Array<[string, Record<string, unknown>, number]>) {
    const vol = await blockVolume();
    const [sbx, boots] = [await sandbox(), await sandbox()];
    const root = await prepareRootMount(ORG, { volume: vol.name } as any, {} as any, 1, { kind: 'system', id: null } as any);
    // The create's own transaction: its lock, its row and its checks. The attach prepares beside it and sees no root disk yet.
    let res!: Promise<Response>;
    await db.transaction(async (tx: any) => {
      await writeCreateMounts(tx, boots, ORG, HOST, [root], TPL, [], false);
      res = attach(sbx, { volume: vol.name, ...body, ...('ref' in body ? { ref: vol.head } : {}) });
      await parkedOn(`rootvol:${vol.id}`);
    });
    const r = await res;
    expect(r.status, `${name}: ${await r.clone().text()}`).toBe(status);
    if (status === 409) expect(((await r.json()) as any).code, name).toBe('root_volume_in_use');
    expect((await liveRows(boots)).length, name).toBe(1);
    expect((await liveRows(sbx)).length, name).toBe(status === 409 ? 0 : 1);
    expect((await commandsOf(sbx)).length, name).toBe(status === 409 ? 0 : 1);
  }
}, 60_000);

// A volume that changes between block and shared is off its sandboxes for a
// moment. The move, or the next pass over its journal when its control plane
// died, puts each mount back.
dbTest('a mount a move puts back never lands beside a sandbox that took the volume for itself meanwhile: it waits, and its owner reads why', async () => {
  const { recoverVolumeMoves } = await import('../vol/driveToShared');
  const { volMountsForCommand } = await import('../vol/mounts');
  const { db } = await import('../db/client');
  for (const as of ['exclusive', 'root'] as const) for (const state of ['running', 'stopped'] as const) for (const required of [true, false])
    for (const when of ['before it is prepared', 'once it is prepared', 'while it waits for the volume'] as const) {
      const name = `${as}, ${when}: ${state}, ${required ? 'required' : 'optional'}`;
      const vol = await blockVolume();
      const sbx = await sandbox(state);
      const other = await oneWriter(vol, as);
      await movedOff(vol, [sbx], required);
      let back!: Promise<void>;
      if (when === 'before it is prepared') {
        await db.transaction(other.create);
        back = recoverVolumeMoves();
      } else if (when === 'once it is prepared') {
        await pg.begin(async (tx: any) => {
          await tx`SELECT 1 FROM sandboxes WHERE id = ${sbx} FOR UPDATE`;
          back = recoverVolumeMoves();
          await rowWaiter();
          await db.transaction(other.create);
        });
      } else {
        await db.transaction(async (tx: any) => { await other.create(tx); back = recoverVolumeMoves(); await parkedOn(`rootvol:${vol.id}`); });
      }
      await back;
      const mounts = await mountsOf(sbx);
      expect(mounts, name).toHaveLength(1);
      expect(mounts[0], name).toMatchObject({ mount_path: '/data', required, attempts: 0, state: state === 'stopped' ? 'parked' : 'pending', retry_at: state === 'stopped' ? null : expect.any(String),
        code: as === 'root' ? 'root_volume_in_use' : 'volume_in_use', error: expect.stringContaining(as === 'root' ? 'root disk' : 'mounted exclusively') });
      expect(await commandsOf(sbx), name).toHaveLength(0);
      // A start opens every mount it finds but one that waits.
      if (state === 'stopped') expect((await db.transaction((tx: any) => volMountsForCommand(tx, sbx, HOST, 'sandbox.start', true))).volMounts ?? [], name).toEqual([]);
      expect(await journalOf(vol), name).toHaveLength(0);
    }
  // A mount that waits is settled for the passes that come back for another of the same move.
  const vol = await blockVolume();
  const [waits, starting] = [await sandbox(), await sandbox('starting')];
  await db.transaction((await oneWriter(vol, 'exclusive')).create);
  await movedOff(vol, [waits, starting]);
  await recoverVolumeMoves();
  expect([(await mountsOf(waits)).length, (await mountsOf(starting)).length, (await journalOf(vol)).length]).toEqual([1, 0, 1]);
  await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${starting}`;
  await recoverVolumeMoves();
  expect([(await mountsOf(waits)).length, (await mountsOf(starting)).length, (await journalOf(vol)).length]).toEqual([1, 1, 0]);
}, 120_000);

dbTest('a mount that waits since a move is attached once the volume is free, waits on when its host fails it, and stays gone once its owner detached it', async () => {
  const { recoverVolumeMoves } = await import('../vol/driveToShared');
  const { onSandboxState } = await import('../vol/mounts');
  const { retryHeldMounts } = await import('../vol/optionalMounts');
  const { db } = await import('../db/client');
  /** The retry loop's next look at `id`, and the mount after it. */
  const retry = async (sbx: string, id: string) => {
    const [m] = await pg`UPDATE volume_mounts SET retry_at = now() WHERE id = ${id} RETURNING attempts`;
    await retryHeldMounts();
    for (let i = 0; ; i++) {
      const [now] = await mountsOf(sbx);
      if ((now.attempts > m!.attempts && (now.state === 'mounted' || now.retry_at)) || i === 100) return now;
      await Bun.sleep(20);
    }
  };
  for (const ends of ['attached', 'attached, a shared volume by then', 'detached'] as const) {
    const vol = await blockVolume();
    const sbx = await sandbox();
    const other = await oneWriter(vol, 'exclusive');
    await db.transaction(other.create);
    await movedOff(vol, [sbx]);
    await recoverVolumeMoves();
    const [waits] = await mountsOf(sbx);
    expect(waits, ends).toMatchObject({ mount_path: '/data', required: true, state: 'pending', code: 'volume_in_use' });
    const id = waits.id as string;
    expect(await retry(sbx, id), ends).toMatchObject({ id, state: 'pending', code: 'volume_in_use', error: expect.stringContaining(other.id), attempts: 1 });
    expect(await commandsOf(sbx), ends).toHaveLength(0);
    if (ends === 'detached') {
      expect(await detach(sbx), ends).toEqual([200, undefined]);
    }
    // The other sandbox is deleted, and has been for a while.
    await onSandboxState(other.id, 'deleted');
    await pg`UPDATE volume_mounts SET unmounted_at = unmounted_at - interval '2 minutes' WHERE sandbox_id = ${other.id}`;
    if (ends.includes('shared')) await pg`UPDATE volumes SET fs_type = 'sharedfs' WHERE id = ${vol.id}`;
    if (ends === 'detached') {
      await recoverVolumeMoves(); await retryHeldMounts();
      expect(await mountsOf(sbx), ends).toHaveLength(0);
      expect(await commandsOf(sbx), ends).toHaveLength(0);
      continue;
    }
    // No request waits for this attach: a failure on the host does not end it.
    failOnce = id;
    expect(await retry(sbx, id), ends).toMatchObject({ id, required: true, state: 'pending', code: 'device_open_failed', attempts: 3 });
    expect(await retry(sbx, id), ends).toMatchObject({ id, required: true, state: 'mounted', code: null, retry_at: null });
    // Its owner's webhook heard of the wait and of its end.
    const told = async () => (await pg`SELECT payload->'mount' AS m FROM webhook_deliveries WHERE webhook_id = ${HOOK} AND payload->'mount'->>'id' = ${id} ORDER BY id`).map((d: any) => d.m);
    for (let i = 0; i < 100 && (await told()).at(-1)?.state !== 'mounted'; i++) await Bun.sleep(20);
    expect([(await told())[0], (await told()).at(-1)], ends).toMatchObject([{ state: 'pending', code: 'volume_in_use' }, { state: 'mounted', code: null }]);
  }
}, 60_000);

dbTest('a mount a move has off can be detached once it is back, and stays gone then, while the move still waits for another sandbox', async () => {
  const { recoverVolumeMoves } = await import('../vol/driveToShared');
  const { db } = await import('../db/client');
  for (const back of ['mounted', 'mounted, a shared volume', 'pending', 'parked'] as const) {
    const vol = back.includes('shared') ? await sharedVolume() : await blockVolume();
    const [sbx, starting] = [await sandbox(), await sandbox('starting')];
    await movedOff(vol, [sbx, starting]);
    const id = newMountId();
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, state)
             VALUES (${id}, ${vol.id}, ${ORG}, ${sbx}, ${HOST}, '/data', 1, 'unmounting')`;
    const refused = [[503, 'volume_converting'], [503, 'volume_converting']];
    expect([await detach(sbx), await detach(sbx, id)], `${back}, coming off`).toEqual(refused);
    expect((await liveRows(sbx)).map((r: any) => r.state), back).toEqual(['unmounting']);
    await pg`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE id = ${id}`;
    expect([await detach(sbx), await detach(sbx, id)], `${back}, off`).toEqual(refused);
    expect(await detach(await sandbox()), back).toEqual([404, 'mount_not_found']);

    // Back: attached, waiting for a sandbox that took the volume meanwhile, or for the next start of its own.
    if (back === 'pending') await db.transaction((await oneWriter(vol, 'exclusive')).create);
    if (back === 'parked') await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${sbx}`;
    await recoverVolumeMoves();
    const [state] = back.split(',') as [string];
    expect((await liveRows(sbx)).map((r: any) => r.state), back).toEqual([state]);
    // A detach that is refused leaves it in the move's hands.
    let late!: Promise<any>;
    await pg.begin(async (tx: any) => {
      await tx`UPDATE volume_mounts SET state = 'pulling' WHERE sandbox_id = ${sbx} AND unmounted_at IS NULL`;
      late = detach(sbx);
      await rowWaiter();
    });
    expect(await late, back).toEqual([409, 'mount_state_changed']);
    expect((await journalOf(vol))[0]!.n, back).toBe(2);
    await pg`UPDATE volume_mounts SET state = ${state} WHERE sandbox_id = ${sbx} AND unmounted_at IS NULL`;
    expect(await detach(sbx), back).toEqual([200, undefined]);
    await recoverVolumeMoves();
    expect([(await liveRows(sbx)).length, (await journalOf(vol)).map((r: any) => r.n)], back).toEqual([0, [1]]);
    await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${starting}`;
    await recoverVolumeMoves();
    expect([(await liveRows(sbx)).length, (await liveRows(starting)).length, (await journalOf(vol)).length], back).toEqual([0, 1, 0]);
  }
}, 60_000);

dbTest('a mount a move has off keeps its path: an attach there is asked to retry, and one over a mount that waits ends that one for good', async () => {
  const { recoverVolumeMoves } = await import('../vol/driveToShared');
  const { db } = await import('../db/client');
  const asked = async (sbx: string, path: string, body: Record<string, unknown>) => {
    const res = await post(`/v1/sandboxes/${sbx}/volumes/${encodeURIComponent(path)}`, body);
    return [res.status, ((await res.json()) as any).code ?? undefined];
  };
  const names = async (sbx: string) => (await mountsOf(sbx)).map((m) => `${m.mount_path} ${m.volume_name} ${m.state}`).sort();
  const [vol, taken, other] = [await blockVolume(), await blockVolume(), await blockVolume()];
  const [sbx, waits, starting, later] = [await sandbox(), await sandbox(), await sandbox('starting'), await sandbox('starting')];
  await db.transaction((await oneWriter(taken, 'exclusive')).create);
  await movedOff(taken, [waits, later]);

  // Off, the first time since the attach asked for its sandbox's lock: its path and one below it, for another volume and for its own.
  let first!: Promise<any>;
  await pg.begin(async (tx: any) => {
    await tx`SELECT 1 FROM sandboxes WHERE id = ${sbx} FOR UPDATE`;
    first = asked(sbx, '/data', { volume: other.name });
    await rowWaiter();
    await movedOff(vol, [sbx, starting]);
  });
  expect(await first).toEqual([503, 'volume_converting']);
  for (const [path, body] of [['/data/sub', { volume: other.name }], ['/data', { volume: vol.name }], ['/data', { volume: other.name, required: false }]] as const) {
    expect(await asked(sbx, path, body), `${path} ${JSON.stringify(body)}`).toEqual([503, 'volume_converting']);
  }
  expect(await asked(sbx, '/else', { volume: other.name })).toEqual([201, undefined]);
  expect(await asked(await sandbox(), '/data', { volume: other.name })).toEqual([201, undefined]);

  // Back, while both moves still wait for another sandbox: as with any mount.
  await recoverVolumeMoves();
  expect(await names(sbx)).toEqual([`/data ${vol.name} mounted`, `/else ${other.name} mounted`]);
  expect(await asked(sbx, '/data', { volume: other.name })).toEqual([409, 'path_exists']);
  expect(await asked(sbx, '/data', { volume: vol.name })).toEqual([200, undefined]);
  expect(await names(waits)).toEqual([`/data ${taken.name} pending`]);
  expect(await asked(waits, '/data', { volume: other.name })).toEqual([201, undefined]);
  await pg`UPDATE sandboxes SET state = 'running' WHERE id IN ${pg([starting, later])}`;
  await recoverVolumeMoves();
  expect(await names(waits)).toEqual([`/data ${other.name} mounted`]);
  expect([...await journalOf(vol), ...await journalOf(taken)]).toHaveLength(0);
}, 60_000);

dbTest('a mount detached while a pass of its move waits for another sandbox is not put back by that pass', async () => {
  const { recoverVolumeMoves } = await import('../vol/driveToShared');
  const vol = await blockVolume();
  const [slow, sbx] = [await sandbox('starting'), await sandbox()];
  await movedOff(vol, [slow, sbx]);
  await recoverVolumeMoves();
  expect((await liveRows(sbx)).map((r: any) => r.state)).toEqual(['mounted']);
  await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${slow}`;
  const claimed = async (of: string) => {
    for (let i = 0; i < 200; i++, await Bun.sleep(20)) {
      const got = (await (await post(`/internal/hosts/${HOST}/commands/poll?max=8`)).json()) as any[];
      const cmd = got.find((c) => c.sandboxId === of || c.payload?.sandboxId === of);
      if (cmd) return cmd;
    }
    throw new Error(`no command for ${of}`);
  };
  hostOn = false;
  await Bun.sleep(150);
  try {
    const pass = recoverVolumeMoves();
    const attaching = await claimed(slow);
    const gone = detach(sbx);
    await post(`/internal/hosts/${HOST}/commands/complete`, completionOf(await claimed(sbx)));
    expect(await gone).toEqual([200, undefined]);
    await post(`/internal/hosts/${HOST}/commands/complete`, completionOf(attaching));
    hostOn = true;
    await pass;
  } finally {
    hostOn = true;
  }
  expect([(await liveRows(sbx)).length, (await liveRows(slow)).length, (await journalOf(vol)).length]).toEqual([0, 1, 0]);
}, 30_000);

dbTest('a mount a move puts back on a free volume is mounted again, or opened by the next start of a stopped sandbox', async () => {
  const { recoverVolumeMoves } = await import('../vol/driveToShared');
  const { volMountsForCommand } = await import('../vol/mounts');
  const { db } = await import('../db/client');
  for (const state of ['running', 'stopped'] as const) {
    const vol = await blockVolume();
    const sbx = await sandbox(state);
    await movedOff(vol, [sbx]);
    await recoverVolumeMoves();
    expect(await mountsOf(sbx), state).toMatchObject([{ mount_path: '/data', state: state === 'running' ? 'mounted' : 'parked', code: null, retry_at: null, mounted_commit_id: vol.head }]);
    if (state === 'stopped') expect((await db.transaction((tx: any) => volMountsForCommand(tx, sbx, HOST, 'sandbox.start', true))).volMounts, state).toHaveLength(1);
  }
}, 30_000);

dbTest('a writer that takes the last slot of a shared volume while the attach waits refuses it (409 sharedfs_writers_full), with no mount row', async () => {
  const prev = process.env.PT_SHAREDFS_WRITERS_PER_VOLUME;
  process.env.PT_SHAREDFS_WRITERS_PER_VOLUME = '1';
  try {
    const vol = await sharedVolume();
    const sbx = await sandbox();
    const res = await attachUnderLock(`sharedfs:${vol.id}`, sbx, { volume: vol.name }, async (tx) => {
      await otherMount(tx, vol.id, {});
    });
    expect(res.status, await res.clone().text()).toBe(409);
    expect(((await res.json()) as any).code).toBe('sharedfs_writers_full');
    expect(await liveRows(sbx)).toHaveLength(0);
    expect(await commandsOf(sbx)).toHaveLength(0);
    // A read-only mount takes no slot: it attaches beside the full volume.
    const ro = await attach(sbx, { volume: vol.name, read_only: true });
    expect(ro.status, await ro.clone().text()).toBe(201);
    expect((await liveRows(sbx)).map((r: any) => r.state)).toEqual(['mounted']);
  } finally {
    if (prev === undefined) delete process.env.PT_SHAREDFS_WRITERS_PER_VOLUME; else process.env.PT_SHAREDFS_WRITERS_PER_VOLUME = prev;
  }
}, 30_000);

dbTest('an attach that nothing races mounts, block and shared, and its row is mounted in the commit that finishes its command', async () => {
  for (const vol of [await blockVolume(), await sharedVolume()]) {
    const sbx = await sandbox();
    const res = await attach(sbx, { volume: vol.name });
    expect(res.status, await res.clone().text()).toBe(201);
    const body = await res.json() as any;
    expect(body.state).toBe('mounted');
    const [row] = await pg`SELECT m.state, c.status, c.finished_at FROM volume_mounts m JOIN host_commands c ON c.id = m.command_id WHERE m.id = ${body.id}`;
    expect([row.state, row.status]).toEqual(['mounted', 'done']);
  }
}, 30_000);

dbTest('a completion that lost its command to a reaper, or to its own duplicate, writes no mount', async () => {
  hostOn = false;
  await Bun.sleep(150);
  try {
    for (const vol of [await blockVolume(), await sharedVolume()]) {
      // Lost to a reaper: the command failed while the host still ran it.
      const sbx = await sandbox();
      const pending = attach(sbx, { volume: vol.name });
      let cmd: any;
      for (let i = 0; i < 100 && !cmd; i++) {
        await Bun.sleep(20);
        const got = (await (await post(`/internal/hosts/${HOST}/commands/poll?max=8`)).json()) as any[];
        cmd = got.find((c) => c.sandboxId === sbx || c.payload?.sandboxId === sbx);
      }
      expect(cmd).toBeTruthy();
      await pg`UPDATE host_commands SET status = 'failed', finished_at = now(), error_message = 'reaped' WHERE id = ${cmd.id}`;
      const late = await (await post(`/internal/hosts/${HOST}/commands/complete`, completionOf(cmd))).json() as any;
      expect(late.duplicate).toBe(true);
      expect((await liveRows(sbx)).map((r: any) => r.state)).toEqual(['pending']);
      expect((await pending).status).toBe(503);

      // Lost to a reaper that failed the command after the completion read
      // it unfinished, while its finalize waited on the row: the finalize
      // writes nothing, and neither does the mount write behind it.
      const sbx3 = await sandbox();
      const pending3 = attach(sbx3, { volume: vol.name });
      let cmd3: any;
      for (let i = 0; i < 100 && !cmd3; i++) {
        await Bun.sleep(20);
        const got = (await (await post(`/internal/hosts/${HOST}/commands/poll?max=8`)).json()) as any[];
        cmd3 = got.find((c) => c.sandboxId === sbx3 || c.payload?.sandboxId === sbx3);
      }
      let raced!: Promise<any>;
      await pg.begin(async (tx: any) => {
        await tx`SELECT id FROM host_commands WHERE id = ${cmd3.id} FOR UPDATE`;
        raced = post(`/internal/hosts/${HOST}/commands/complete`, completionOf(cmd3)).then((r) => r.json());
        for (let i = 0; i < 100; i++) {
          const [w] = await tx`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'transactionid' AND NOT granted`;
          if (w.n > 0) break;
          await Bun.sleep(20);
        }
        await tx`UPDATE host_commands SET status = 'failed', finished_at = now(), error_message = 'reaped' WHERE id = ${cmd3.id}`;
      });
      expect((await raced).duplicate).toBe(true);
      expect((await liveRows(sbx3)).map((r: any) => r.state)).toEqual(['pending']);
      expect((await pending3).status).toBe(503);

      // Its own duplicate: two copies of one completion at once. One
      // finalizes and mounts; the other is a duplicate and writes nothing.
      const sbx2 = await sandbox();
      const pending2 = attach(sbx2, { volume: vol.name });
      let cmd2: any;
      for (let i = 0; i < 100 && !cmd2; i++) {
        await Bun.sleep(20);
        const got = (await (await post(`/internal/hosts/${HOST}/commands/poll?max=8`)).json()) as any[];
        cmd2 = got.find((c) => c.sandboxId === sbx2 || c.payload?.sandboxId === sbx2);
      }
      const answers = await Promise.all([1, 2].map(async () => (await post(`/internal/hosts/${HOST}/commands/complete`, completionOf(cmd2))).json() as Promise<any>));
      expect(answers.filter((a) => a.ok).length).toBe(2);
      expect(answers.filter((a) => a.duplicate).length).toBe(1);
      expect((await pending2).status).toBe(201);
      expect((await liveRows(sbx2)).map((r: any) => r.state)).toEqual(['mounted']);
    }
  } finally {
    hostOn = true;
  }
}, 60_000);
