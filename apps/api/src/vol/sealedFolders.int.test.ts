// A FOLDER THAT A MOVE BETWEEN BLOCK AND SHARED CLOSED OPENS AGAIN.
//
// While a mount is off, the move keeps the folder under it closed (immutable),
// so that nothing is written to the sandbox's own disk. The folder must take
// files again once the mount is gone for good, and not before: what is written
// while the volume is away is hidden when it comes back.
//
// Whole moves of a drive without files (convertDrive, rollbackDrive) and the
// real detach route. Stand-ins: the block gateway, the file API, the host, and
// its guests, whose agent closes and opens a share's folder as the real one does.
import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();

const dir = mkdtempSync(join(tmpdir(), 'pt-sealed-folders-'));
const gen = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
  '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=127.0.0.1',
  '-addext', 'subjectAltName=IP:127.0.0.1']);
if (gen.exitCode !== 0) throw new Error(`openssl: ${gen.stderr.toString()}`);
const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
const port = probe.port;
probe.stop(true);
process.env.PT_VSOCK_PROXY_PORT = String(port);
process.env.PT_VSOCK_PROXY_CA = join(dir, 'cert.pem');
process.env.PT_CACHE_GRANT_ACTIVE_KID = 'sealed-folders-int';
process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 53).toString('base64url');

/** The sandboxes whose folder is closed now, those whose image cannot close one, those that do not answer, and every call. */
const closed = new Set<string>();
const unable = new Set<string>();
const silent = new Set<string>();
const calls: Array<[string, string]> = [];
/** What the next call of a kind waits for: before it reaches the guest, or with its answer. */
const held = new Map<string, { until: Promise<void>; at: 'way' | 'answer' }>();
async function guest(sandbox: string, cmd: string[]) {
  const how = cmd.at(-1)!;
  calls.push([sandbox, how]);
  const h = held.get(how);
  held.delete(how);
  if (h?.at === 'way') await h.until;
  if (silent.has(sandbox)) throw new Error('no answer');
  const can = !unable.has(sandbox);
  if (can) how === '-i' ? closed.delete(sandbox) : closed.add(sandbox);
  if (h?.at === 'answer') await h.until;
  return { ok: true, exit_code: can || how === '-i' ? 0 : 127 };
}
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({ ...realInvm, execInvm: guest, upkeepInvm: (sandbox: string, body: { cmd: string[] }) => guest(sandbox, body.cmd) }));
/** The next call of a kind waits until this is called. */
function hold(how: '+i' | '-i', at: 'way' | 'answer') {
  let go!: () => void;
  held.set(how, { until: new Promise((r) => { go = r; }), at });
  return go;
}

// The block gateway of an empty drive, and the file API of an empty shared volume.
const gateway = Bun.serve({
  hostname: '127.0.0.1', port,
  tls: { cert: readFileSync(join(dir, 'cert.pem')), key: readFileSync(join(dir, 'key.pem')) },
  fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === '/v1/vol-gw/ls') return Response.json({ entries: [], nextCursor: null });
    return Response.json({ code: 'bad_request', error: `stand-in has no ${path}` }, { status: 400 });
  },
});
let fence = 0;
const fileApi = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    const stamp = '0'.repeat(20);
    if (u.pathname.endsWith('/conversion-fence')) return Response.json({ token: `t${req.method === 'POST' ? ++fence : fence}`, frozen: u.searchParams.get('state') === 'frozen' });
    if (u.pathname.endsWith('/usage')) return Response.json({ bytes: 0, files: 0 });
    if (/\/(list|head)$/.test(u.pathname)) return Response.json({ stamp, entries: [], next_cursor: null });
    return Response.json({ code: 'bad_request', error: `stand-in has no ${u.pathname}` }, { status: 400 });
  },
});

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } = await import('../test/factories');
const { loadConfig, volLimits } = await import('../config');
const { newCommitId, newMountId, newVolumeId } = await import('./paths');
const { __setSharedfsFilesForTests } = await import('./sharedfsFiles');
const { convertDrive, recoverVolumeMoves, rollbackDrive } = await import('./driveToShared');
const { retryHeldMounts } = await import('./optionalMounts');
const { openSealedFolders } = await import('./sealedFolders');
const { sandboxVolumesRoute } = await import('../api/volumes');

const pg = intPg();
const FP = 'e'.repeat(64);
let orgId = '', hostId = '', templateId = '';
/** The sandboxes in which a program keeps a file of the volume open, and those whose host does not get a disk attached. */
const busy = new Set<string>();
const failing = new Set<string>();
/** The sandboxes that lost their mount to a move while the folder under it was open. */
const exposed: string[] = [];

/** The host: does what it is asked, and writes the mount rows as its reports would. */
async function hostPass() {
  for (const c of await pg`SELECT id, op, sandbox_id, volume_id FROM host_commands LEFT JOIN LATERAL (SELECT volume_id FROM volume_mounts WHERE command_id = host_commands.id) m ON true
                            WHERE host_id = ${hostId} AND status = 'pending'`) {
    const mount = (set: Record<string, unknown>) => pg`UPDATE volume_mounts SET ${pg(set)} WHERE command_id = ${c.id}`;
    const gone = { state: 'unmounted', unmounted_at: new Date() };
    const moving = (await pg`SELECT 1 FROM volume_move_recovery WHERE volume_id = ${c.volume_id}`).length > 0;
    let result: Record<string, unknown> | null = null;
    if (c.op === 'volume.unmount' && busy.has(c.sandbox_id)) { result = { code: 'volume_busy' }; await mount({ state: 'mounted' }); }
    else if (c.op === 'volume.mount' && failing.has(c.sandbox_id)) { result = { code: 'device_open_failed' }; await mount({ retry_at: new Date(Date.now() + 3600_000) }); }
    else if (c.op === 'volume.unmount') { if (moving && !closed.has(c.sandbox_id)) exposed.push(c.sandbox_id); await mount(gone); }
    else if (c.op === 'volume.share.detach') { closed.delete(c.sandbox_id); await mount(gone); }
    else { if (c.op === 'volume.share.attach') closed.add(c.sandbox_id); await mount({ state: 'mounted' }); }
    await pg`UPDATE host_commands SET status = ${result ? 'failed' : 'done'}, result = ${pg.json((result ?? {}) as any)}, finished_at = now() WHERE id = ${c.id}`;
  }
}
let on = true;
let host: Promise<void> | null = null;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'user', orgId, orgRole: 'owner', apiKeyId: null, userId: null }); await next(); });
app.route('/v1/sandboxes', sandboxVolumesRoute);
/** The owner takes the volume away; what the call answered. */
const detach = async (sandbox: string) => (await app.request(`/v1/sandboxes/${sandbox}/volumes/%2Fdata`, { method: 'DELETE' })).status;

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg);
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET guest_caps = '["vol","vol1.nodefs"]'::jsonb WHERE id = ${templateId}`;
  await pg`UPDATE hosts SET metadata = jsonb_build_object('sharedfsV', 2), state = 'ready', vol_v = 5, vol_config_fingerprint = ${FP},
            internal_ip = '127.0.0.1', proxy_reachable = true WHERE id = ${hostId}`;
  __setSharedfsFilesForTests({ url: `http://127.0.0.1:${fileApi.port}`, token: 't' });
  host = (async () => { for (; on; await Bun.sleep(10)) await hostPass(); })();
}, 60_000);

afterAll(async () => {
  on = false;
  await host;
  __setSharedfsFilesForTests(null);
  gateway.stop(true);
  fileApi.stop(true);
  rmSync(dir, { recursive: true, force: true });
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_mounts WHERE org_id = ${orgId}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg`UPDATE volumes SET head_commit_id = NULL WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volume_commits WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
}, 60_000);

/** An empty drive mounted at /data in two running sandboxes, which a move takes in this order. The size is a new volume's: a move back has nothing to grow. */
async function mountedTwice() {
  const id = newVolumeId(), head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq, sync_mode, gateway_host_id)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 1, 'drive', ${hostId})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, sub_path)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', ${'1'.repeat(64)}, ${'2'.repeat(64)}, ${volLimits(orgId).volNewGiB * 1024 ** 3}, true, '')`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  const boxes = [await makeSandbox(pg, { orgId, templateId, hostId }), await makeSandbox(pg, { orgId, templateId, hostId })] as [string, string];
  const mounts = [newMountId(), newMountId()].sort();
  for (const [i, b] of boxes.entries()) {
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, state, required, base_commit_id, mounted_commit_id)
             VALUES (${mounts[i]!}, ${id}, ${orgId}, ${b}, ${hostId}, '/data', 1, 'mounted', false, ${head}, ${head})`;
  }
  const shut = () => boxes.map((b) => closed.has(b));
  const type = async () => (await pg`SELECT fs_type FROM volumes WHERE id = ${id}`)[0]!.fs_type as string;
  return { id, boxes, shut, type };
}
const quiet = { log: () => {} };
/** What a sandbox's row remembers of closed folders, or null. */
const remembered = async (sandbox: string) => (await pg`SELECT metadata->'platinum_sealed_folders' AS f FROM sandboxes WHERE id = ${sandbox}`)[0]!.f as Record<string, number> | null;
/** The minute's pass, once every folder is due. */
async function laterPass() {
  await pg`UPDATE sandboxes SET metadata = jsonb_set(metadata, '{platinum_sealed_folders,/data}', '1') WHERE org_id = ${orgId} AND metadata->'platinum_sealed_folders' ? '/data'`;
  await openSealedFolders();
}

/** A move that fails in its last pass, with both mounts off and `then` done. */
const stopped = (volume: string, then = () => {}) => convertDrive(volume, { ...quiet, beforeFinal: async () => { then(); throw new Error('stopped here (test)'); } });

dbTest('however a move ends, its folders take files once their mount is detached', async () => {
  for (const why of ['a program keeps a file open', 'an image cannot close its folder', 'the last pass fails'] as const) {
    const v = await mountedTwice();
    const [first, second] = v.boxes;
    if (why === 'a program keeps a file open') busy.add(second);
    if (why === 'an image cannot close its folder') unable.add(second);
    let during: boolean[] = [];
    const o = await stopped(v.id, () => { during = v.shut(); });
    expect(o.result, why).not.toBe('converted');
    expect(during, why).toEqual(why === 'the last pass fails' ? [true, true] : []);
    busy.clear();
    expect([await detach(first), v.shut()[0], await detach(second), v.shut()], `${why}: ${o.step} ${o.detail}`).toEqual([200, false, 200, [false, false]]);
    await laterPass();
    expect([await remembered(first), await remembered(second)], why).toEqual([null, null]);
  }

  const v = await mountedTwice();
  expect((await convertDrive(v.id, quiet)).result).toBe('converted');
  await pg`UPDATE sandboxes SET metadata = metadata - 'platinum_sealed_folders' WHERE id = ANY(${v.boxes})`; // as for a volume created shared
  let during: boolean[] = [];
  expect((await rollbackDrive(v.id, { ...quiet, beforeFlip: async () => { during = v.shut(); } })).result).toBe('rolled_back');
  expect([during, await v.type()]).toEqual([[true, true], 'block']);
  expect([await detach(v.boxes[0]), await detach(v.boxes[1]), v.shut()]).toEqual([200, 200, [false, false]]);
  expect(exposed).toEqual([]);
}, 120_000);

dbTest('while a mount waits its folder stays closed; it opens once the volume is detached for good', async () => {
  for (const end of ['it came back', 'it is still away', 'its sandbox is stopped'] as const) {
    const v = await mountedTwice();
    const [first] = v.boxes;
    failing.add(first);
    await stopped(v.id);
    failing.clear();
    await laterPass();
    expect(v.shut()[0], 'closed while the volume is away').toBe(true);
    await pg`DELETE FROM volume_move_recovery WHERE volume_id = ${v.id}`; // the move is over, the mount waits on
    await laterPass();
    expect(v.shut()[0], 'closed while the volume is away').toBe(true);
    if (end === 'it came back') {
      await pg`UPDATE volume_mounts SET retry_at = now() WHERE volume_id = ${v.id} AND retry_at IS NOT NULL`;
      expect(await retryHeldMounts()).toMatchObject({ attached: 1 });
      while ((await pg`SELECT 1 FROM volume_mounts WHERE volume_id = ${v.id} AND state = 'mounted'`).length < 2) await Bun.sleep(10);
    }
    const off = end === 'its sandbox is stopped';
    if (off) await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${first}`;
    expect([await detach(first), v.shut()[0]], end).toEqual([200, off]);
    await laterPass();
    expect(v.shut()[0], 'nobody asks a sandbox that is off').toBe(off);
    if (off) await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${first}`;
    await laterPass();
    expect([v.shut()[0], await remembered(first)], end).toEqual([false, null]);
  }
}, 60_000);

/** A move that waits for the answer of the first folder it closed; its lease has run out, as if its control plane had stopped there. */
async function stalled() {
  const v = await mountedTwice();
  const go = hold('+i', 'answer');
  const run = convertDrive(v.id, quiet);
  while (!v.shut()[0]) await Bun.sleep(10);
  await pg`UPDATE leader_lease SET expires_at = now() - interval '1 second' WHERE scope = ${`drive-to-shared:${v.id}`}`;
  return { ...v, goOn: async () => { go(); expect(await run).toMatchObject({ result: expect.stringMatching(/failed|busy/) }); } };
}

dbTest('a run that lost the volume closes folders after their mounts are gone: they are found and opened', async () => {
  const v = await stalled();
  await recoverVolumeMoves();
  expect([await detach(v.boxes[0]), await detach(v.boxes[1]), v.shut()]).toEqual([200, 200, [false, false]]);
  await v.goOn();
  expect(v.shut(), 'closed by the late run').toEqual([false, true]);
  await laterPass();
  expect([v.shut(), await remembered(v.boxes[1])]).toEqual([[false, false], null]);
}, 60_000);

dbTest('a control plane of the version before, taking over from one that closed a folder, does not lose it', async () => {
  const v = await stalled();
  await pg`DELETE FROM volume_move_recovery WHERE volume_id = ${v.id} AND slots = '[]'`; // all it does with a move that has no mount off
  await recoverVolumeMoves();
  expect([await detach(v.boxes[0]), v.shut()[0]]).toEqual([200, false]);
  await v.goOn();
}, 60_000);

dbTest('a call that reaches the guest late is put right: one that closes and one that opens', async () => {
  for (const forgotten of [false, true]) {
    const v = await mountedTwice();
    const [first, second] = v.boxes;
    // Closes, after the owner detached the volume, and even after nobody expected it any more.
    let go = hold('+i', 'way');
    const run = convertDrive(v.id, quiet);
    while (held.size) await Bun.sleep(10);
    expect([await detach(first), v.shut()[0]]).toEqual([200, false]);
    await (forgotten ? laterPass() : openSealedFolders(first));
    if (forgotten) expect(await remembered(first)).toBeNull();
    const clock = Date.now;
    if (forgotten) Date.now = () => clock() + 31_000;
    go();
    await run;
    Date.now = clock;
    expect(v.shut()[0], 'closed by the late call').toBe(true);
    await laterPass();
    expect([v.shut()[0], await remembered(first)]).toEqual([false, null]);
    if (forgotten) return;

    // Opens, after the volume came back to the path and another move took it off.
    go = hold('-i', 'way');
    const answer = detach(second);
    while (held.size) await Bun.sleep(10);
    closed.add(second);
    await pg`INSERT INTO volume_move_recovery (volume_id, slots, frozen) VALUES (${v.id}, ${pg.json([{ sandboxId: second, mountPath: '/data' }] as any)}, false)`;
    go();
    expect([await answer, v.shut()[1]]).toEqual([200, true]);
    await pg`DELETE FROM volume_move_recovery WHERE volume_id = ${v.id}`;
    // Noted once more while the guest answers: the note is not the one this pass read.
    go = hold('-i', 'answer');
    const pass = laterPass();
    while (held.size) await Bun.sleep(10);
    await pg`UPDATE sandboxes SET metadata = jsonb_set(metadata, '{platinum_sealed_folders,/data}', '2') WHERE id = ${second}`;
    go();
    await pass;
    expect([v.shut()[1], await remembered(second)]).toEqual([false, { '/data': 2 }]);
  }
}, 60_000);

dbTest('a guest that does not answer is asked again later, and the end of a move waits for none', async () => {
  const v = await mountedTwice();
  const [first] = v.boxes;
  const asked = () => calls.filter(([s, how]) => s === first && how === '-i').length;
  await stopped(v.id, () => { silent.add(first); });
  const atTheEnd = asked();
  expect([await detach(first), v.shut()[0]]).toEqual([200, true]);
  const due = ((await remembered(first))?.['/data'] ?? 0) - Date.now() / 1000;
  silent.clear();
  await openSealedFolders(); // not due yet
  await laterPass();
  expect(v.shut()[0], 'open once it answers').toBe(false);
  await laterPass();
  expect([atTheEnd, due > 200 && due < 400, asked(), await remembered(first)]).toEqual([0, true, 2, null]);
}, 60_000);
