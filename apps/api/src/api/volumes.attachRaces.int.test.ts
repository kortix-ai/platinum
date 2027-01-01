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

/** What the stand-in host sends for a claimed command, as the real one does. */
function completionOf(c: any) {
  if (c.op === 'volume.mount') {
    const m = c.payload.mount;
    return { commandId: c.id, status: 'done', errorMessage: '',
      result: { mountId: m.mountId, guestDevice: '/dev/vdb', generation: m.generation, mountedCommitId: m.commit.commitId, deviceId: `vol${m.generation}`, serial: `pv-${m.mountId.slice(-6)}` } };
  }
  return { commandId: c.id, status: 'done', errorMessage: '', result: {} };
}

// The stand-in host: off while a test drives the host side itself.
let hostOn = true;
let running = true;
const hostLoop = (async () => {
  while (running) {
    if (!DB_READY || !HOST || !hostOn) { await Bun.sleep(20); continue; }
    const cmds = (await (await post(`/internal/hosts/${HOST}/commands/poll?max=8&wait_ms=100`)).json().catch(() => [])) as any[];
    for (const c of Array.isArray(cmds) ? cmds : []) {
      if (c.op !== 'volume.mount' && c.op !== 'volume.share.attach') continue;
      await post(`/internal/hosts/${HOST}/commands/complete`, completionOf(c));
    }
  }
})();

async function sandbox(): Promise<string> {
  const id = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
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

const liveRows = (sbx: string) => pg`SELECT id, state FROM volume_mounts WHERE sandbox_id = ${sbx} AND unmounted_at IS NULL`;
const commandsOf = (sbx: string) => pg`SELECT id, op FROM host_commands WHERE sandbox_id = ${sbx}`;

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 5, vol_config_fingerprint = ${FP},
             metadata = coalesce(metadata, '{}'::jsonb) || '{"sharedfsV": 1}'::jsonb WHERE id = ${HOST}`;
});

afterAll(async () => {
  running = false; await hostLoop;
  if (!DB_READY) return pg.end();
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
