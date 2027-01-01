// Builds queue as pending rows in the control plane and drain to whichever host
// has a free build slot. Real Postgres, real placement, own fixtures.
//
// PROD 2026-10-24: one host held 8 builds while other hosts were idle; one
// build waited 73 min for a slot. See buildScheduler.ts.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from './test/factories';
import { reconcileQueuedBuilds, lineageAvoidHosts, buildMoveTarget, BUILD_REBALANCE_AFTER_S } from './buildScheduler';
import { pickHealthyBuildHost } from './api/templates';
import { DEFAULT_HOST_BUILD_SLOTS as SLOTS } from './buildOps';
import { NO_ROOM_HOST } from './buildRetry';

const REGION = 'fr-par';
let pg: ReturnType<typeof postgres> | null = null;
const hostIds: string[] = [];
const tplIds: string[] = [];
let ORG = '';
let seq = 0;

async function host(): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready', region: REGION, lastHeartbeat: new Date() });
  hostIds.push(id);
  return id;
}
// Placement breaks ties at random, so each test runs with only its own hosts
// ready in the region. Hosts it parks are restored in afterAll.
const parked = new Set<string>();
async function isolate(): Promise<void> {
  const rows = await pg!`UPDATE hosts SET state = 'draining' WHERE region = ${REGION} AND state = 'ready' RETURNING id`;
  for (const r of rows as any[]) if (!hostIds.includes(r.id)) parked.add(r.id);
}
async function build(hostId: string, opts: { status?: string; ageS?: number; name?: string; orgId?: string | null; finished?: boolean; error?: string } = {}) {
  const tpl = await makeTemplate(pg!, { state: opts.finished ? 'ready' : 'building', hostId, region: REGION });
  tplIds.push(tpl);
  if (opts.name || opts.orgId) await pg!`UPDATE templates SET name = ${opts.name ?? tpl}, org_id = ${opts.orgId ?? null} WHERE id = ${tpl}`;
  const id = `cmd_sched_${Date.now().toString(36)}_${seq++}`;
  const status = opts.status ?? 'pending';
  await pg!`INSERT INTO host_commands (id, host_id, op, payload, status, created_at, picked_at, acked_at, finished_at)
            VALUES (${id}, ${hostId}, 'template.build_from_context', ${pg!.json({ templateId: tpl })}, ${status},
                    now() - (${opts.ageS ?? 600} || ' seconds')::interval,
                    ${status === 'in_progress' ? new Date() : null}, ${status === 'in_progress' ? new Date() : null},
                    ${opts.finished ? new Date() : null})`;
  if (opts.error) await pg!`UPDATE host_commands SET error_message = ${opts.error} WHERE id = ${id}`;
  return { cmd: id, tpl };
}
const hostOf = async (cmd: string) => (await pg!`SELECT host_id FROM host_commands WHERE id = ${cmd}`)[0]!.host_id as string;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
});
afterAll(async () => {
  if (!pg) return;
  if (parked.size) await pg`UPDATE hosts SET state = 'ready' WHERE id = ANY(${[...parked]})`;
  await pg`DELETE FROM host_commands WHERE host_id = ANY(${hostIds})`;
  await pg`DELETE FROM host_events WHERE host_id = ANY(${hostIds})`;
  await pg`DELETE FROM templates WHERE id = ANY(${tplIds})`;
  await pg`DELETE FROM hosts WHERE id = ANY(${hostIds})`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('placement prefers a host with a free build slot over a fresher, full one', async () => {
  await isolate();
  const full = await host();
  for (let i = 0; i < SLOTS; i++) await build(full, { status: 'in_progress' });
  const idle = await host();
  await pg!`UPDATE hosts SET last_heartbeat = now() - interval '30 seconds' WHERE id = ${idle}`; // older than `full`
  const pick = await pickHealthyBuildHost(REGION);
  expect(pick?.id).toBe(idle);
  expect(pick?.freeSlots).toBe(SLOTS);
});

dbTest('THE INCIDENT: a build waiting on a full host moves to an idle one', async () => {
  await isolate();
  const full = await host();
  for (let i = 0; i < SLOTS; i++) await build(full, { status: 'in_progress' });
  const waiting = await build(full, { ageS: BUILD_REBALANCE_AFTER_S + 30 });
  const idle = await host();

  await reconcileQueuedBuilds();
  expect(await hostOf(waiting.cmd)).toBe(idle);
  const [t] = await pg!`SELECT host_id FROM templates WHERE id = ${waiting.tpl}`;
  expect(t!.host_id).toBe(idle);
  // Still undelivered: the idle host claims it like any other pending build.
  const [c] = await pg!`SELECT status, picked_at FROM host_commands WHERE id = ${waiting.cmd}`;
  expect(c!.status).toBe('pending');
  expect(c!.picked_at).toBeNull();
});

dbTest('a build the host is about to claim, or already has, never moves', async () => {
  await isolate();
  const full = await host();
  for (let i = 0; i < SLOTS; i++) await build(full, { status: 'in_progress' });
  const young = await build(full, { ageS: 1 });
  const idle = await host();
  await reconcileQueuedBuilds();
  expect(await hostOf(young.cmd)).toBe(full);

  // A host with a free slot keeps its own pending build: it claims it next poll.
  const roomy = await host();
  const own = await build(roomy, { ageS: BUILD_REBALANCE_AFTER_S + 30 });
  await reconcileQueuedBuilds();
  expect(await hostOf(own.cmd)).toBe(roomy);
  expect(idle).toBeTruthy();
});

dbTest('no move when no other host has a free slot', async () => {
  await isolate();
  const a = await host();
  const b = await host();
  for (const h of [a, b]) {
    for (let i = 0; i < SLOTS; i++) await build(h, { status: 'in_progress' });
  }
  const waiting = await build(a, { ageS: BUILD_REBALANCE_AFTER_S + 30 });
  await reconcileQueuedBuilds();
  expect(await hostOf(waiting.cmd)).toBe(a);
});

dbTest('a lineage that fails on one host but builds on another avoids the failing host', async () => {
  await isolate();
  const bad = await host();
  const good = await host();
  for (let i = 0; i < 3; i++) {
    const f = await build(bad, { status: 'failed', finished: true, name: `acme-image-${(0xa0000000 + i).toString(16)}`, orgId: ORG });
    await pg!`UPDATE host_commands SET finished_at = now() WHERE id = ${f.cmd}`;
  }
  await build(good, { status: 'done', finished: true, name: 'acme-image-b0000001', orgId: ORG });
  expect(await lineageAvoidHosts(ORG, 'acme-image-c0000002')).toEqual([bad]);
  // Another lineage of the same org is unaffected.
  expect(await lineageAvoidHosts(ORG, 'other-image-c0000002')).toEqual([]);
  // The avoided host goes last even though it is as empty as the other.
  const pick = await pickHealthyBuildHost(REGION, null, { avoidHostIds: [bad] });
  expect(pick?.id).not.toBe(bad);
  // recordHostEvent writes in the background: wait for the row, bounded.
  let events = 0;
  for (let i = 0; i < 100 && events === 0; i++) {
    events = Number((await pg!`SELECT count(*)::int n FROM host_events
                                WHERE host_id = ${bad} AND kind = 'template_build_lineage_failing'`)[0]!.n);
    if (events === 0) await new Promise((r) => setTimeout(r, 20));
  }
  expect(events).toBeGreaterThan(0);
});

dbTest('a roll kill, a reaped build or an input that cannot build says nothing about the host', async () => {
  await isolate();
  const rolled = await host();
  const good = await host();
  const fail = (lineage: string, error: string, i: number) =>
    build(rolled, { status: 'failed', finished: true, name: `${lineage}-${(0xd0000000 + i).toString(16)}`, orgId: ORG, error });
  const ok = (lineage: string) =>
    build(good, { status: 'done', finished: true, name: `${lineage}-e0000001`, orgId: ORG });

  await fail('roll-image', 'host-agent restarted mid-op — the build/archive/backup process was killed by the roll; marked failed on startup so it terminalizes immediately (retryable) instead of zombying until the visibility timeout', 0);
  await fail('roll-image', 'podman build: exit status 1 [reconcile: in_progress past visibility_timeout, host-agent crash?]', 1);
  await ok('roll-image');
  expect(await lineageAvoidHosts(ORG, 'roll-image-f0000002')).toEqual([]);

  // Nor does a build it had no room for: a disk that is full now is not later.
  await fail('room-image', NO_ROOM_HOST, 0);
  await ok('room-image');
  expect(await lineageAvoidHosts(ORG, 'room-image-f0000002')).toEqual([]);

  // Their broken revision failed here; their fixed one built elsewhere.
  await fail('input-image', 'extract build context: exit status 2: gzip: stdin: invalid compressed data--format violated', 0);
  await fail('input-image', 'podman build: exit status 125\nError: dockerfile parse error line 3: unknown instruction: RUNN', 1);
  await ok('input-image');
  expect(await lineageAvoidHosts(ORG, 'input-image-f0000002')).toEqual([]);

  // A RUN step exiting 1 is how broken egress looks: still the host's.
  await fail('egress-image', "podman build: exit status 1\nError: building at STEP \"RUN curl -fsSL https://x\": while running runtime: exit status 1", 0);
  await ok('egress-image');
  expect(await lineageAvoidHosts(ORG, 'egress-image-f0000002')).toEqual([rolled]);
  // So is a full disk.
  await fail('disk-image', 'podman build: exit status 1\nwrite /var/lib/containers: no space left on device', 0);
  await ok('disk-image');
  expect(await lineageAvoidHosts(ORG, 'disk-image-f0000002')).toEqual([rolled]);
});

dbTest('END TO END: 8 builds over 2 hosts — placed by load, claimed by slot, drained when a slot frees', async () => {
  await isolate();
  const { claimHostCommands } = await import('./hostCommandClaim');
  const a = await host();
  const b = await host();
  const placed: { cmd: string; host: string }[] = [];
  for (let i = 0; i < 8; i++) {
    const pick = await pickHealthyBuildHost(REGION);
    expect([a, b]).toContain(pick!.id);
    const { cmd } = await build(pick!.id, { ageS: 0 });
    placed.push({ cmd, host: pick!.id });
  }
  // Placement spread the burst instead of piling it on the freshest host.
  expect(placed.filter((p) => p.host === a).length).toBe(4);
  expect(placed.filter((p) => p.host === b).length).toBe(4);

  // Each host is handed exactly its slots; the rest stay pending, off the clock.
  const poll = async (h: string) => {
    const rows = await claimHostCommands(h, 4);
    if (rows.length) await pg!`UPDATE host_commands SET acked_at = now() WHERE id = ANY(${rows.map((r: any) => r.id)})`;
    return rows.length;
  };
  expect(await poll(a)).toBe(SLOTS);
  expect(await poll(b)).toBe(SLOTS);
  expect(await poll(a)).toBe(0);

  // B works through all 4 of its builds while A's first 2 still run.
  const finishB = () => pg!`UPDATE host_commands SET status = 'done', finished_at = now()
                             WHERE host_id = ${b} AND status = 'in_progress'`;
  await finishB();
  expect(await poll(b)).toBe(SLOTS);
  await finishB();
  // B is idle. A's 2 waiting builds must not sit behind A's slots.
  await pg!`UPDATE host_commands SET created_at = now() - interval '1 hour'
             WHERE host_id = ${a} AND status = 'pending'`;
  await reconcileQueuedBuilds();
  const [{ n: moved }] = await pg!`SELECT count(*)::int n FROM host_commands WHERE host_id = ${b} AND status = 'pending'`;
  expect(moved).toBe(2);
  expect(await poll(b)).toBe(SLOTS);
  const [{ n: leftOnA }] = await pg!`SELECT count(*)::int n FROM host_commands WHERE host_id = ${a} AND status = 'pending'`;
  expect(leftOnA).toBe(0);
});

dbTest('a move skips full and lineage-avoided hosts without a GPU for a GPU host with a free slot', async () => {
  await isolate();
  const src = await host();
  for (let i = 0; i < SLOTS; i++) await build(src, { status: 'in_progress' });
  const { cmd } = await build(src, { ageS: BUILD_REBALANCE_AFTER_S + 60 });
  const full = await host();
  for (let i = 0; i < SLOTS; i++) await build(full, { status: 'in_progress' });
  const gpu = await host();
  await pg!`UPDATE hosts SET gpu_total = 1 WHERE id = ${gpu}`;
  // A first pick still prefers the host without a GPU, full or not: the build waits there.
  expect((await pickHealthyBuildHost(REGION, src))?.id).toBe(full);
  // The move ranks GPU hosts last only among the hosts that can run it now.
  expect(await buildMoveTarget({ orgId: null, name: 'gpu-move', region: REGION }, src)).toBe(gpu);
  await reconcileQueuedBuilds();
  expect(await hostOf(cmd)).toBe(gpu);
  // A host the lineage keeps failing on does not hide it either, free slot or not.
  await isolate();
  const src2 = await host();
  const bad = await host();
  const gpu2 = await host();
  await pg!`UPDATE hosts SET gpu_total = 1 WHERE id = ${gpu2}`;
  for (let i = 0; i < 3; i++) await build(bad, { status: 'failed', finished: true, name: `gpumove-image-${(0xa1000000 + i).toString(16)}`, orgId: ORG });
  await build(src2, { status: 'done', finished: true, name: 'gpumove-image-b1000001', orgId: ORG });
  const lineage = { orgId: ORG, name: 'gpumove-image-c1000002', region: REGION };
  expect(await lineageAvoidHosts(ORG, lineage.name)).toEqual([bad]);
  expect(await buildMoveTarget(lineage, src2)).toBe(gpu2);
});

dbTest('a first pick takes a healthy GPU host over a host without one the lineage keeps failing on', async () => {
  await isolate();
  const bad = await host();
  const gpu = await host();
  await pg!`UPDATE hosts SET gpu_total = 1 WHERE id = ${gpu}`;
  const pick = async () => (await pickHealthyBuildHost(REGION, null, { avoidHostIds: [bad] }))?.id;
  expect(await pick()).toBe(gpu);
  // Another host without a GPU still comes before the GPU host, and a cordoned GPU host after every other.
  const good = await host();
  await build(good, { status: 'in_progress' });
  expect(await pick()).toBe(good);
  await pg!`UPDATE hosts SET state = 'draining' WHERE id = ${good}`;
  await pg!`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"cordoned":"true"}'::jsonb WHERE id = ${gpu}`;
  expect(await pick()).toBe(bad);
});

dbTest('a host without a GPU and with a free slot still beats a GPU host for a move', async () => {
  await isolate();
  const src = await host();
  const gpu = await host();
  await pg!`UPDATE hosts SET gpu_total = 1 WHERE id = ${gpu}`;
  const cpu = await host();
  await build(cpu, { status: 'in_progress' });   // busier than the GPU host, one slot left
  expect(await buildMoveTarget({ orgId: null, name: 'cpu-first', region: REGION }, src)).toBe(cpu);
});

dbTest('with every healthy host full, a build waits rather than move to a cordoned or stale host', async () => {
  await isolate();
  const src = await host();
  const full = await host();
  for (let i = 0; i < SLOTS; i++) await build(full, { status: 'in_progress' });
  const cordoned = await host();
  await pg!`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"cordoned":"true"}'::jsonb WHERE id = ${cordoned}`;
  const stale = await host();
  await pg!`UPDATE hosts SET last_heartbeat = now() - interval '120 seconds' WHERE id = ${stale}`;
  expect(await buildMoveTarget({ orgId: null, name: 'wait-here', region: REGION }, src)).toBeNull();
});

dbTest('an app\'s build goes to a host that has Railpack, and once its command says so it stays on such hosts', async () => {
  const roll = (id: string) => pg!`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"railpackV":1}'::jsonb WHERE id = ${id}`;
  const rollBack = (id: string) => pg!`UPDATE hosts SET metadata = metadata - 'railpackV' WHERE id = ${id}`;
  await isolate();
  const old = await host(), rolled = await host();
  await roll(rolled);
  for (let i = 0; i < SLOTS; i++) await build(rolled, { status: 'in_progress' });
  const pick = async (railpack?: 'prefer' | 'require') => { const h = await pickHealthyBuildHost(REGION, null, { railpack }); return h && [h.id, h.railpack]; };
  // Any other build goes where there is a slot. An app's waits for the host that can build it.
  expect(await pick()).toEqual([old, false]);
  expect(await pick('prefer')).toEqual([rolled, true]);
  // A cordon still comes first, and a fleet that was not rolled still answers.
  await pg!`UPDATE hosts SET metadata = metadata || '{"cordoned":"true"}'::jsonb WHERE id = ${rolled}`;
  expect(await pick('prefer')).toEqual([old, false]);
  await pg!`UPDATE hosts SET metadata = metadata - 'cordoned' WHERE id = ${rolled}`;
  // Queued behind the full host: the free one cannot run it, so only another build moves there.
  const railpack = await build(rolled), plain = await build(rolled);
  await pg!`UPDATE host_commands SET payload = payload || '{"builder":"railpack"}'::jsonb WHERE id = ${railpack.cmd}`;
  await reconcileQueuedBuilds();
  expect([await hostOf(railpack.cmd), await hostOf(plain.cmd)]).toEqual([rolled, old]);
  const queued = { orgId: null, name: 'app-queued', region: REGION, payload: { builder: 'railpack' } };
  expect(await buildMoveTarget(queued, rolled)).toBeNull();
  // Another host is rolled: it moves there. Rolled back: it does not.
  const rolled2 = await host();
  await roll(rolled2);
  expect(await buildMoveTarget(queued, rolled)).toBe(rolled2);
  await rollBack(rolled2);
  expect(await buildMoveTarget(queued, rolled)).toBeNull();
  await roll(rolled2);
  await reconcileQueuedBuilds();
  expect(await hostOf(railpack.cmd)).toBe(rolled2);
  // What an agent might say that is not a version is no capability.
  for (const v of ['"1"', '0', 'true', 'null']) {
    await pg!`UPDATE hosts SET metadata = metadata || jsonb_build_object('railpackV', ${v}::text::jsonb) WHERE id IN (${rolled}, ${rolled2})`;
    expect(await pick('require')).toBeNull();
  }
});

dbTest('a build that must have a store of its own waits for a host that has such stores, and one that had no room for it is no better place', async () => {
  const roll = (id: string, v: unknown = 1) => pg!`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || ${pg!.json({ ownStoreV: v } as any)} WHERE id = ${id}`;
  await isolate();
  const old = await host(), able = await host();
  const pick = async (ownStore: boolean) => (await pickHealthyBuildHost(REGION, null, { ownStore }))?.id ?? null;
  // Not one host has them: no answer, though both are free. Nor is what an agent might say that is not a version.
  for (const v of [undefined, '1', 0, true, null]) {
    if (v !== undefined) await roll(able, v);
    expect(await pick(true), String(v)).toBeNull();
  }
  await roll(able);
  for (let i = 0; i < SLOTS; i++) await build(able, { status: 'in_progress' });
  expect([await pick(false), await pick(true)]).toEqual([old, able]);
  // Queued behind the full host: the free one cannot run it, so only another build moves there.
  const own = await build(able), plain = await build(able);
  const says = (more: object) => pg!`UPDATE host_commands SET payload = payload || ${pg!.json({ store: 'own', ...more } as any)} WHERE id = ${own.cmd}`;
  await says({});
  await reconcileQueuedBuilds();
  expect([await hostOf(own.cmd), await hostOf(plain.cmd)]).toEqual([able, old]);
  // Nor one that had no room for it. Another host that has them can.
  const full = await host();
  await roll(full);
  await says({ noRoomOn: [full] });
  await reconcileQueuedBuilds();
  expect(await hostOf(own.cmd)).toBe(able);
  const other = await host();
  await roll(other);
  await build(other, { status: 'in_progress' });   // busier than the one without room
  await reconcileQueuedBuilds();
  expect(await hostOf(own.cmd)).toBe(other);
});
