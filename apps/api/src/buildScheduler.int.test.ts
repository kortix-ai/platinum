// Builds queue as pending rows in the control plane and drain to whichever host
// has a free build slot. Real Postgres, real placement, own fixtures.
//
// PROD 2026-10-24: one host held 8 builds while other hosts were idle; one
// build waited 73 min for a slot. See buildScheduler.ts.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from './test/factories';
import { reconcileQueuedBuilds, lineageAvoidHosts, BUILD_REBALANCE_AFTER_S } from './buildScheduler';
import { pickHealthyBuildHost } from './api/templates';
import { DEFAULT_HOST_BUILD_SLOTS as SLOTS } from './buildOps';

const REGION = 'fr-par';
let pg: ReturnType<typeof postgres> | null = null;
const hostIds: string[] = [];
const tplIds: string[] = [];
let ORG = '';
let seq = 0;

// The freshest heartbeat in the region, so a tie with another test's host
// still resolves to the host this test means.
async function host(): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready', region: REGION, lastHeartbeat: new Date(Date.now() + 60_000) });
  hostIds.push(id);
  return id;
}
async function build(hostId: string, opts: { status?: string; ageS?: number; name?: string; orgId?: string | null; finished?: boolean } = {}) {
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
  await pg`DELETE FROM host_commands WHERE host_id = ANY(${hostIds})`;
  await pg`DELETE FROM host_events WHERE host_id = ANY(${hostIds})`;
  await pg`DELETE FROM templates WHERE id = ANY(${tplIds})`;
  await pg`DELETE FROM hosts WHERE id = ANY(${hostIds})`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('placement prefers a host with a free build slot over a fresher, full one', async () => {
  const full = await host();
  for (let i = 0; i < SLOTS; i++) await build(full, { status: 'in_progress' });
  const idle = await host();
  await pg!`UPDATE hosts SET last_heartbeat = now() WHERE id = ${idle}`; // older than `full`
  const pick = await pickHealthyBuildHost(REGION);
  expect(pick?.id).toBe(idle);
  expect(pick?.freeSlots).toBe(SLOTS);
});

dbTest('THE INCIDENT: a build waiting on a full host moves to an idle one', async () => {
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
  // Fill every ready host in the region, including other tests' leftovers.
  const others = await pg!`SELECT id FROM hosts WHERE region = ${REGION} AND state = 'ready'`;
  const a = await host();
  const b = await host();
  for (const h of [...others.map((r: any) => r.id as string), a, b]) {
    for (let i = 0; i < SLOTS; i++) await build(h, { status: 'in_progress' });
  }
  const waiting = await build(a, { ageS: BUILD_REBALANCE_AFTER_S + 30 });
  await reconcileQueuedBuilds();
  expect(await hostOf(waiting.cmd)).toBe(a);
  await pg!`DELETE FROM host_commands WHERE status = 'in_progress' AND host_id = ANY(${others.map((r: any) => r.id as string)})
              AND id LIKE 'cmd_sched_%'`;
});

dbTest('a lineage that fails on one host but builds on another avoids the failing host', async () => {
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
  // The avoided host goes last even when it is the freshest and emptiest.
  await pg!`UPDATE hosts SET last_heartbeat = now() + interval '2 minutes' WHERE id = ${bad}`;
  const pick = await pickHealthyBuildHost(REGION, null, { avoidHostIds: [bad] });
  expect(pick?.id).not.toBe(bad);
  const [ev] = await pg!`SELECT count(*)::int n FROM host_events WHERE host_id = ${bad} AND kind = 'template_build_lineage_failing'`;
  expect(ev!.n).toBeGreaterThan(0);
});

dbTest('END TO END: 8 builds over 2 hosts — placed by load, claimed by slot, drained when a slot frees', async () => {
  const { claimHostCommands } = await import('./hostCommandClaim');
  // Only this test's hosts may take builds in the region.
  await pg!`UPDATE hosts SET state = 'draining' WHERE region = ${REGION} AND state = 'ready'`;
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
  await pg!`UPDATE hosts SET state = 'ready' WHERE region = ${REGION} AND state = 'draining' AND id <> ALL(${hostIds})`;
});
