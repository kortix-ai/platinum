// A MOVE BETWEEN BLOCK AND SHARED LEAVES NO FOLDER CLOSED.
//
// While a mount is off, the move keeps the folder under it closed (immutable),
// so that nothing is written to the sandbox's own disk. The guest agent opens
// the folder of a share it takes off. Under a block mount the move opens it,
// however it ended: else the volume's owner detaches it and is left with a
// folder that takes no file, not even from root.
//
// Whole moves, through convertDrive and rollbackDrive, of a drive without
// files. Stand-ins: the block gateway, the file API, the host, and its guests,
// whose agent closes and opens a share's folder as the real one does.
import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();

const dir = mkdtempSync(join(tmpdir(), 'pt-d2s-folders-'));
const gen = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
  '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=127.0.0.1',
  '-addext', 'subjectAltName=IP:127.0.0.1']);
if (gen.exitCode !== 0) throw new Error(`openssl: ${gen.stderr.toString()}`);
const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
const port = probe.port;
probe.stop(true);
process.env.PT_VSOCK_PROXY_PORT = String(port);
process.env.PT_VSOCK_PROXY_CA = join(dir, 'cert.pem');
process.env.PT_CACHE_GRANT_ACTIVE_KID = 'd2s-folders-int';
process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 53).toString('base64url');

/** The sandboxes whose folder is closed now, those ever asked, those whose image cannot close one, and what a guest waits for before it answers. */
const closed = new Set<string>();
const asked = new Set<string>();
const unable = new Set<string>();
let answers: Promise<void> | null = null;
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: async (sandbox: string, cmd: string[]) => {
    asked.add(sandbox);
    const can = !unable.has(sandbox);
    if (can) cmd.at(-1) === '-i' ? closed.delete(sandbox) : closed.add(sandbox);
    await answers;
    return { ok: true, exit_code: can ? 0 : 127 };
  },
}));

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

const pg = intPg();
const FP = 'e'.repeat(64);
let orgId = '', hostId = '', templateId = '';
/** The sandboxes in which a program keeps a file of the volume open, and those whose host does not get a disk attached. */
const busy = new Set<string>();
const failing = new Set<string>();
/** The sandboxes that lost their mount while the folder under it was open. */
const exposed: string[] = [];

/** The host: does what it is asked, and writes the mount rows as its reports would. */
async function hostPass() {
  for (const c of await pg`SELECT id, op, sandbox_id FROM host_commands WHERE host_id = ${hostId} AND status = 'pending'`) {
    const mount = (set: Record<string, unknown>) => pg`UPDATE volume_mounts SET ${pg(set)} WHERE command_id = ${c.id}`;
    const gone = { state: 'unmounted', unmounted_at: new Date() };
    let result: Record<string, unknown> | null = null;
    if (c.op === 'volume.unmount' && busy.has(c.sandbox_id)) { result = { code: 'volume_busy' }; await mount({ state: 'mounted' }); }
    else if (c.op === 'volume.mount' && failing.has(c.sandbox_id)) { result = { code: 'device_open_failed' }; await mount({ retry_at: new Date(Date.now() + 3600_000) }); }
    else if (c.op === 'volume.unmount') { if (!closed.has(c.sandbox_id)) exposed.push(c.sandbox_id); await mount(gone); }
    else if (c.op === 'volume.share.detach') { closed.delete(c.sandbox_id); await mount(gone); }
    else { if (c.op === 'volume.share.attach') closed.add(c.sandbox_id); await mount({ state: 'mounted' }); }
    await pg`UPDATE host_commands SET status = ${result ? 'failed' : 'done'}, result = ${pg.json((result ?? {}) as any)}, finished_at = now() WHERE id = ${c.id}`;
  }
}
let on = true;
let host: Promise<void> | null = null;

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

/** An empty drive mounted at /data in two running sandboxes, and waiting in a stopped one. The size is a new volume's: a move back has nothing to grow. */
async function mountedTwice() {
  const id = newVolumeId(), head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq, sync_mode, gateway_host_id)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 1, 'drive', ${hostId})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, sub_path)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', ${'1'.repeat(64)}, ${'2'.repeat(64)}, ${volLimits(orgId).volNewGiB * 1024 ** 3}, true, '')`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  const box = async (state: string, mount: string, retryAt: Date | null) => {
    const sandbox = await makeSandbox(pg, { orgId, templateId, hostId }, { state });
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, state, required, retry_at, base_commit_id, mounted_commit_id)
             VALUES (${newMountId()}, ${id}, ${orgId}, ${sandbox}, ${hostId}, '/data', 1, ${mount}, false, ${retryAt}, ${head}, ${head})`;
    return sandbox;
  };
  const boxes = [await box('running', 'mounted', null), await box('running', 'mounted', null)];
  const stopped = await box('stopped', 'parked', new Date(Date.now() + 3600_000));
  const both = (b: string[]) => b.sort().join(' ');
  const shut = () => both([...closed].filter((b) => boxes.includes(b)));
  const type = async () => (await pg`SELECT fs_type FROM volumes WHERE id = ${id}`)[0]!.fs_type as string;
  return { id, boxes, stopped, all: both([...boxes]), shut, type };
}
const quiet = { log: () => {} };

dbTest('a move that does not go through, and one back to block, open every folder they closed; under a share it is the guest agent\'s', async () => {
  for (const why of ['a program keeps a file open', 'an image cannot close its folder', 'the last pass fails', 'a mount cannot go back yet'] as const) {
    const v = await mountedTwice();
    const [first, second] = v.boxes as [string, string];
    if (why === 'a program keeps a file open') busy.add(second);
    if (why === 'an image cannot close its folder') unable.add(second);
    if (why === 'a mount cannot go back yet') failing.add(first);
    let during = '';
    const o = await convertDrive(v.id, { ...quiet, beforeFinal: async () => { during = v.shut(); throw new Error('stopped here (test)'); } });
    expect(o.result, why).not.toBe('converted');
    expect(during, why).toBe(why.startsWith('a program') || why.startsWith('an image') ? '' : v.all);
    expect([await v.type(), v.shut(), asked.has(v.stopped)], `${why}: ${o.step} ${o.detail}`).toEqual(['block', '', false]);
  }

  const v = await mountedTwice();
  expect((await convertDrive(v.id, quiet)).result).toBe('converted');
  expect([await v.type(), v.shut()]).toEqual(['sharedfs', v.all]);
  let during = '';
  expect((await rollbackDrive(v.id, { ...quiet, beforeFlip: async () => { during = v.shut(); } })).result).toBe('rolled_back');
  expect([during, await v.type(), v.shut()]).toEqual([v.all, 'block', '']);
  expect(exposed).toEqual([]);
}, 120_000);

dbTest('a control plane that dies once it closed a folder: the next one opens it', async () => {
  const v = await mountedTwice();
  let revive!: () => void;
  answers = new Promise((r) => { revive = r; });
  const run = convertDrive(v.id, quiet);
  for (let i = 0; !v.shut() && i < 500; i++) await Bun.sleep(10);
  expect(v.shut()).toBe(v.boxes[0]!);
  answers = null;
  expect((await pg`SELECT slots, frozen FROM volume_move_recovery WHERE volume_id = ${v.id}`)[0]).toEqual({ slots: [], frozen: false });
  await pg`UPDATE leader_lease SET expires_at = now() - interval '1 second' WHERE scope = ${`drive-to-shared:${v.id}`}`;
  await recoverVolumeMoves();
  expect(v.shut()).toBe('');
  expect(await pg`SELECT 1 FROM volume_move_recovery WHERE volume_id = ${v.id}`).toHaveLength(0);
  revive();
  expect(await run).toMatchObject({ result: 'failed' });
  expect(await v.type()).toBe('block');
}, 60_000);
