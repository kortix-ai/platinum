// The root disk and the exclusive mounts of a deleted sandbox end on their
// host's word, or with a lost host; never because time passed. Their open row
// is what keeps a second writer off the volume, and a delete that failed
// leaves the first one running.
import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { sql } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';

const pg = intPg();
const FP = 'd'.repeat(64);
const TEN_MIN = 10 * 60_000;
let orgId = '';
let templateId = '';
let hostA = '';
const hosts: string[] = [];
const vols: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  templateId = await makeTemplate(pg, {});
  hostA = await host('ready');
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  if (vols.length) {
    await pg`DELETE FROM volume_mounts WHERE volume_id IN ${pg(vols)}`;
    await pg`DELETE FROM volume_commits WHERE volume_id IN ${pg(vols)}`;
    await pg`DELETE FROM volumes WHERE id IN ${pg(vols)}`;
  }
  await pg`DELETE FROM host_events WHERE host_id IN ${pg(hosts)}`;
  await pg`DELETE FROM host_commands WHERE host_id IN ${pg(hosts)}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${orgId})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id IN ${pg(hosts)}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function host(state: string, silentMs = 0): Promise<string> {
  const id = await makeHost(pg, { state, lastHeartbeat: new Date(Date.now() - silentMs) });
  await pg`UPDATE hosts SET vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1' WHERE id = ${id}`;
  hosts.push(id);
  return id;
}

type Made = { vol: string; sbx: string; mount: string };
/** A volume, and a sandbox deleted `ago` whose mount of it is still open. `path` '/' is a root disk; `plain` an ordinary mount. */
async function left(path: '/work' | '/', o: { ago?: string | null; on?: string | null; state?: string; dirty?: number; plain?: boolean } = {}): Promise<Made> {
  const [vol, head] = [newVolumeId(), newCommitId()];
  vols.push(vol);
  const on = o.on === undefined ? hostA : o.on;
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, gateway_host_id, vol_format, commit_seq, mount_path, sync_mode)
           VALUES (${vol}, ${orgId}, ${vol.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostA}, 1, 1, null, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${vol}, ${orgId}, 1, true, 'init', 'system', ${'1'.repeat(64)}, ${'2'.repeat(64)}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${vol}`;
  const ago = o.ago === undefined ? '20 minutes' : o.ago;
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId: on }, { state: ago ? 'deleted' : 'running' });
  if (ago) await pg`UPDATE sandboxes SET deleted_at = now() - ${ago}::interval WHERE id = ${sbx}`;
  const mount = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, generation, base_commit_id, mounted_commit_id, state, exclusive, dirty_bytes, updated_at)
           VALUES (${mount}, ${vol}, ${orgId}, ${sbx}, ${on}, ${path}, '', false, 1, ${head}, ${head}, ${o.state ?? 'mounted'}, ${path !== '/' && !o.plain}, ${o.dirty ?? 0}, now() - interval '1 hour')`;
  return { vol, sbx, mount };
}
const row = async (m: Made) => (await pg`SELECT state, dirty_bytes::int AS dirty, unmounted_at IS NOT NULL AS ended, error FROM volume_mounts WHERE id = ${m.mount}`)[0] as any;
const nextWriter = async (m: Made) => {
  const { prepareMounts } = await import('./mounts');
  return prepareMounts(orgId, [{ mountPath: '/work', volume: m.vol, readOnly: false, subdir: '', exclusive: true }], { subimageWaitMs: 500, mayCreateSubdirs: false })
    .then(() => 'ok', (e: any) => e?.code ?? String(e));
};

for (const path of ['/work', '/'] as const) {
  dbTest(`the mount of a deleted sandbox at ${path} stays for as long as its host holds it or does not answer`, async () => {
    const { reapDeletedSandboxMounts } = await import('./gc');
    const held = { known: true, closed: false, clean: false, generation: 1, onDisk: ['1'] };
    const back = await left(path);
    const cases: Record<string, { m: Made; answer: any }> = {
      running: { m: await left(path), answer: held },
      'running, deleted 2 hours ago': { m: await left(path, { ago: '2 hours' }), answer: held },
      'only on its disk': { m: await left(path), answer: { known: false, onDisk: ['1'] } },
      'no answer': { m: await left(path), answer: null },
      'closed, not saved': { m: await left(path), answer: { known: true, closed: true, clean: false, dirtyBytes: 4096, lastError: 'object store away', onDisk: ['1'] } },
      'holds nothing': { m: await left(path, { dirty: 5 }), answer: { known: false, onDisk: [] } },
      'holds nothing, sandbox restored meanwhile': { m: back, answer: { known: false, onDisk: [] } },
    };
    const answers = new Map(Object.values(cases).map((c) => [c.m.mount, c.answer]));
    const ask = async (_h: string, id: string) => {
      if (id === back.mount) await pg`UPDATE sandboxes SET deleted_at = NULL, state = 'restoring' WHERE id = ${back.sbx}`;
      return answers.get(id) ?? null;
    };
    const told: unknown[] = [];
    const alerts = spyOn(await import('../observability'), 'captureMessage').mockImplementation((_m, _l, c) => { if (c?.alertKey === 'vol_mount_deleted_still_held' && answers.has(c.mountId as string)) told.push(c.mountId); });
    try { for (const full of [false, true]) await reapDeletedSandboxMounts({ full, ask }); } finally { alerts.mockRestore(); }
    // The hourly pass tells of one still held an hour after its delete; the minute's never does.
    expect(told).toEqual([cases['running, deleted 2 hours ago']!.m.mount]);
    const got = Object.fromEntries(await Promise.all(Object.entries(cases).map(async ([k, c]) => { const r = await row(c.m); return [k, [r.state, r.ended, r.dirty]]; })));
    expect(got).toEqual({
      running: ['mounted', false, 0], 'running, deleted 2 hours ago': ['mounted', false, 0],
      'only on its disk': ['mounted', false, 0], 'no answer': ['mounted', false, 0],
      'closed, not saved': ['unflushed', false, 4096], 'holds nothing': ['unmounted', true, 0],
      'holds nothing, sandbox restored meanwhile': ['mounted', false, 0],
    });
    expect((await row(cases['holds nothing']!.m)).error).toContain('may not have been saved');
    expect([await nextWriter(cases.running!.m), await nextWriter(cases['holds nothing']!.m)]).toEqual([path === '/' ? 'root_volume_in_use' : 'volume_in_use', 'ok']);
  });
}

dbTest('a host is asked only about what may have ended: not right after the delete, not under an open command, not once silent', async () => {
  const { reapDeletedSandboxMounts } = await import('./gc');
  const nothing = { known: false, onDisk: [] };
  const silent = await host('ready', 90_000);
  const m = {
    due: await left('/work', { ago: '3 minutes' }),
    justDeleted: await left('/work', { ago: '1 minute' }),
    alive: await left('/work', { ago: null }),
    starting: await left('/work', { state: 'pending' }),
    unflushed: await left('/work', { state: 'unflushed', dirty: 3 }),
    silent: await left('/work', { on: silent }),
    old: await left('/work', { ago: '5 hours', state: 'parked' }),
    noHost: await left('/work', { on: null, state: 'pending' }),
    purged: await left('/work', { state: 'parked' }),
    plain: await left('/work', { plain: true }),
    plainNew: await left('/work', { plain: true, ago: '3 minutes' }),
  };
  await makeHostCommand(pg, { hostId: hostA, sandboxId: m.starting.sbx }, { op: 'sandbox.start', status: 'in_progress' });
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${m.purged.sbx}`;
  await pg`DELETE FROM sandboxes WHERE id = ${m.purged.sbx}`;
  const asked = new Set<string>();
  const ask = async (_h: string, id: string) => { asked.add(id); return nothing; };
  const names = (ids: (x: Made) => Promise<boolean> | boolean) => Promise.all(Object.entries(m).map(async ([k, x]) => (await ids(x) ? k : ''))).then((l) => l.filter(Boolean));
  await reapDeletedSandboxMounts({ full: false, ask });
  expect(await names((x) => asked.has(x.mount))).toEqual(['due']);
  expect(await names(async (x) => (await row(x)).ended)).toEqual(['due', 'noHost', 'plain']);
  await reapDeletedSandboxMounts({ full: true, ask });
  expect(await names((x) => asked.has(x.mount))).toEqual(['due', 'old', 'purged']);
  expect(await names(async (x) => (await row(x)).ended)).toEqual(['due', 'old', 'noHost', 'purged', 'plain']);
  // The parked ones had nothing unsaved.
  expect((await row(m.old)).error).toBeNull();
});

dbTest('a lost host gives up the single-writer mounts of deleted sandboxes, unflushed ones too, and says what was not saved', async () => {
  const { endSoleMountsOnLostHosts } = await import('./mounts');
  const lost = await host('lost', TEN_MIN + 60_000);
  const m = {
    mounted: await left('/work', { on: lost, dirty: 7, ago: '1 minute' }),
    root: await left('/', { on: lost }),
    unflushed: await left('/work', { on: lost, state: 'unflushed', dirty: 9 }),
    parked: await left('/work', { on: lost, state: 'parked' }),
    deleting: await left('/work', { on: lost }),
    alive: await left('/work', { on: lost, ago: null }),
    plain: await left('/work', { on: lost, plain: true }),
  };
  await makeHostCommand(pg, { hostId: lost, sandboxId: m.deleting.sbx }, { op: 'sandbox.delete', status: 'pending' });
  const ended = async () => (await Promise.all(Object.entries(m).map(async ([k, x]) => ((await row(x)).ended ? k : '')))).filter(Boolean);
  const mine = sql`h.id = ${lost}`;
  // Another region's; then lost, but heard within the ten minutes; then silent, but not found lost.
  await endSoleMountsOnLostHosts(TEN_MIN, sql`${mine} AND FALSE`);
  expect(await ended()).toEqual([]);
  await pg`UPDATE hosts SET last_heartbeat = now() - interval '9 minutes' WHERE id = ${lost}`;
  await endSoleMountsOnLostHosts(TEN_MIN, mine);
  expect(await ended()).toEqual([]);
  await pg`UPDATE hosts SET last_heartbeat = now() - interval '11 minutes', state = 'ready' WHERE id = ${lost}`;
  await endSoleMountsOnLostHosts(TEN_MIN, mine);
  expect(await ended()).toEqual([]);

  await pg`UPDATE hosts SET state = 'lost' WHERE id = ${lost}`;
  for (let i = 0; i < 2; i++) await endSoleMountsOnLostHosts(TEN_MIN, mine);
  expect(await ended()).toEqual(['mounted', 'root', 'unflushed', 'parked', 'deleting']);
  const said = await pg`SELECT context->>'mountId' AS id, (context->>'dirtyBytes')::int AS bytes FROM host_events WHERE host_id = ${lost} AND kind = 'vol_mount_host_lost' ORDER BY 2`;
  expect(said.map((r: any) => [r.id, r.bytes])).toEqual([[m.mounted.mount, 7], [m.unflushed.mount, 9]]);
  expect(await nextWriter(m.unflushed)).toBe('ok');
});

dbTest('a beat that lands while the lost host\'s mounts are being given up keeps them', async () => {
  const { endSoleMountsOnLostHosts } = await import('./mounts');
  const back = await host('lost', TEN_MIN + 60_000);
  const m = await left('/work', { on: back });
  let giveUp: Promise<number>;
  await pg.begin(async (tx: any) => {
    // The host's beat, not committed yet: the pass still reads the old one and waits for this row.
    await tx`UPDATE hosts SET last_heartbeat = now(), state = 'ready' WHERE id = ${back}`;
    giveUp = endSoleMountsOnLostHosts(TEN_MIN, sql`h.id = ${back}`);
    for (let i = 0; i < 100; i++) {
      if ((await pg`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%FOR SHARE%'`).length) return;
      await Bun.sleep(20);
    }
    throw new Error('the pass never waited for the beat');
  });
  expect(await giveUp!).toBe(0);
  expect(await row(m)).toMatchObject({ state: 'mounted', ended: false });
});

dbTest('the reconciler gives them up only once it has itself heard ten minutes of silence', async () => {
  const { endMountsLeftOnLostHosts, __setListeningSinceForTest } = await import('../reconciler');
  const m = await left('/work', { on: await host('lost', TEN_MIN + 60_000) });
  try {
    __setListeningSinceForTest(Date.now() - 9 * 60_000);
    await endMountsLeftOnLostHosts();
    expect((await row(m)).ended).toBe(false);
    __setListeningSinceForTest(Date.now() - 11 * 60_000);
    await endMountsLeftOnLostHosts();
    expect((await row(m)).ended).toBe(true);
  } finally { __setListeningSinceForTest(null); }
});
