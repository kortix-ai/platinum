// A manual re-capture (POST /internal/admin/templates/:id/capture, admin.ts) takes `stateful-<id>` again on one host.
// The template's burst captures there (`-vcpu<N>`, `-ram<M>`, `-vcpu<N>-ram<M>`) are separate images, each from its
// own builder, which that capture does not refresh: Prod us-node1 2026-12-17, the base captured again at 22:17, its
// burst captures still from 12-16 23:54 and 12-17 03:55. So once the base lands, they are dropped on that host
// (seedBaker.ts dropBurstCapturesOn) and the maintain loop bakes them again; a create meanwhile restores the plain
// capture there (api/sandboxes.burstRamMb.int.test.ts 'granted, host has only the plain capture').
//
// Driven through captureStatefulTemplate against real Postgres. The "host" here is the test: it boots each builder
// (state running), completes its template.snapshot and its cleanup delete.
//
// Run:
//   DATABASE_URL=... bun test src/seedBaker.recaptureBurst.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeHost, makeTemplate, cleanupOrg } from './test/factories';
import {
  BUILDER_ORG_ID, BURST_RECAPTURE_DROP_REASON, captureStatefulTemplate, dropBurstCapturesOn, ensurePoolOrg,
  __isBuiltForTests, __resetBakeOwnersForTests, __setBuiltForTests, __setBurstDropWaitsForTests,
} from './seedBaker';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', OTHER = '', TPL = '', NEIGHBOUR = '';
let fakeHost: ReturnType<typeof setInterval> | undefined;

const meta = (names: string[]) => ({
  cpu_used_pct: 5, mem_used_pct: 5, load1: 1, cpuBurstV: 1,
  diskUsage: { fsTotalBytes: 7_450_000_000_000, fsAvailBytes: 4_000_000_000_000 },
  snapshotTemplates: names.map((name) => ({ name })),
});
const base = () => `stateful-${TPL}`;
const vcpu = () => `${base()}-vcpu8`;
const both = () => `${base()}-vcpu8-ram16384`;
const neighbour = () => `stateful-${NEIGHBOUR}-vcpu8`;

async function hostReady(id: string, names: string[]) {
  await pg!`UPDATE hosts
               SET state = 'ready', proxy_reachable = true,
                   cpu_total = 1000000, cpu_allocated = 0, ram_total_mb = 386303, ram_allocated_mb = 0,
                   disk_total_gb = 6000, disk_allocated_gb = 0, gpu_total = 0, gpu_allocated = 0,
                   last_heartbeat = now(), metadata = ${pg!.json(meta(names))}::jsonb
             WHERE id = ${id}`;
}
const listed = async (id: string) => ((await pg!`SELECT metadata->'snapshotTemplates' AS s FROM hosts WHERE id = ${id}`)[0].s as any[])
  .map((e) => e.name).sort();
const drops = async (id: string) => (await pg!`
  SELECT payload->>'name' AS name, payload->>'reason' AS reason FROM host_commands
   WHERE host_id = ${id} AND op = 'template.drop_snapshot' ORDER BY payload->>'name'`).map((r) => [r.name, r.reason]);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await ensurePoolOrg();
  ORG = await makeOrg(pg, { internal: true });                 // internal: never held for credit or plan
  HOST = await makeHost(pg, { id: `host_recap_${process.pid}_${Date.now().toString(36)}`, state: 'ready' });
  OTHER = await makeHost(pg, { id: `host_recap2_${process.pid}_${Date.now().toString(36)}`, state: 'ready' });
  for (const id of [TPL, NEIGHBOUR] = [await makeTemplate(pg, { state: 'ready' }), await makeTemplate(pg, { state: 'ready' })]) {
    await pg`UPDATE templates SET org_id = ${ORG}, capture = 'stateful', capture_condition = NULL WHERE id = ${id}`;
  }
  // The fake host: a builder boots, its template.snapshot and its cleanup delete complete.
  fakeHost = setInterval(() => {
    void pg!`UPDATE sandboxes SET state = 'running'
              WHERE org_id = ${BUILDER_ORG_ID} AND template_id = ${TPL} AND state = 'provisioning' AND deleted_at IS NULL`.catch(() => {});
    void pg!`UPDATE host_commands SET status = 'done', finished_at = now()
              WHERE host_id IN (${HOST}, ${OTHER}) AND op IN ('template.snapshot', 'sandbox.delete') AND status IN ('pending', 'in_progress')`.catch(() => {});
  }, 50);
  __resetBakeOwnersForTests();
  __setBurstDropWaitsForTests({ gapMs: 0, maxWaitMs: 0, pollMs: 20 });
});

afterAll(async () => {
  if (!pg) return;
  if (fakeHost) clearInterval(fakeHost);
  __setBurstDropWaitsForTests({ gapMs: 5_000, maxWaitMs: 120_000, pollMs: 1_000 });
  await pg`DELETE FROM host_commands WHERE host_id IN (${HOST}, ${OTHER})`;
  await pg`DELETE FROM host_events WHERE host_id IN (${HOST}, ${OTHER})`;
  await pg`DELETE FROM sandboxes WHERE template_id IN (${TPL}, ${NEIGHBOUR})`;
  await pg`DELETE FROM templates WHERE id IN (${TPL}, ${NEIGHBOUR})`;
  await pg`DELETE FROM hosts WHERE id IN (${HOST}, ${OTHER})`;
  await cleanupOrg(pg, ORG);
  await pg.end();
}, 60_000);

dbTest("a manual re-capture drops the template's burst captures on the host it captured on, and nothing else", async () => {
  await pg!`DELETE FROM host_commands WHERE host_id IN (${HOST}, ${OTHER})`;
  // The base and its burst captures on both hosts, from an earlier capture; another template's burst capture beside them.
  for (const id of [HOST, OTHER]) await hostReady(id, [base(), vcpu(), both(), neighbour()]);
  for (const n of [vcpu(), both()]) __setBuiltForTests(`${HOST}|${n}`, true);
  __setBuiltForTests(`${OTHER}|${vcpu()}`, true);
  __resetBakeOwnersForTests();
  expect(await captureStatefulTemplate(TPL, HOST, { dropBurstCaptures: true })).toBe(true);
  // Its burst captures there: dropped (reason recapture), off the host's list, and no longer held as built here.
  expect(await drops(HOST)).toEqual([[vcpu(), BURST_RECAPTURE_DROP_REASON], [both(), BURST_RECAPTURE_DROP_REASON]].sort());
  expect(await listed(HOST)).toEqual([base(), neighbour()].sort());
  expect([__isBuiltForTests(`${HOST}|${vcpu()}`), __isBuiltForTests(`${HOST}|${both()}`)]).toEqual([false, false]);
  // The other host and the other template: untouched.
  expect(await drops(OTHER)).toEqual([]);
  expect(await listed(OTHER)).toEqual([base(), vcpu(), both(), neighbour()].sort());
  expect(__isBuiltForTests(`${OTHER}|${vcpu()}`)).toBe(true);
});

dbTest('a capture that does not ask for it (a rebuild\'s re-capture, the maintain loop) drops nothing', async () => {
  await pg!`DELETE FROM host_commands WHERE host_id IN (${HOST}, ${OTHER})`;
  await hostReady(HOST, [base(), vcpu(), both()]);
  __resetBakeOwnersForTests();
  expect(await captureStatefulTemplate(TPL, HOST)).toBe(true);
  expect(await drops(HOST)).toEqual([]);
  expect(await listed(HOST)).toEqual([base(), vcpu(), both()].sort());
});

dbTest('a failed capture drops nothing: the burst captures stay as they were', async () => {
  await pg!`DELETE FROM host_commands WHERE host_id IN (${HOST}, ${OTHER})`;
  const nb = `stateful-${NEIGHBOUR}`;
  await hostReady(HOST, [nb, neighbour()]);
  __resetBakeOwnersForTests();
  // The fake host never boots this template's builder: the host fails it.
  const failer = setInterval(() => {
    void pg!`UPDATE sandboxes SET state = 'failed-start', error_message = 'test: no host agent'
              WHERE org_id = ${BUILDER_ORG_ID} AND template_id = ${NEIGHBOUR} AND state = 'provisioning' AND deleted_at IS NULL`.catch(() => {});
  }, 50);
  try {
    expect(await captureStatefulTemplate(NEIGHBOUR, HOST, { dropBurstCaptures: true })).toBe(false);
    expect(await drops(HOST)).toEqual([]);
    expect(await listed(HOST)).toEqual([nb, neighbour()].sort());
  } finally { clearInterval(failer); }
});

dbTest("the drop waits for that host's restores of a burst capture, with it off the host's list meanwhile", async () => {
  await pg!`DELETE FROM host_commands WHERE host_id IN (${HOST}, ${OTHER})`;
  await hostReady(HOST, [base(), vcpu()]);
  const sbx = `sbx_recap_${process.pid}`;
  const [{ id: restore }] = await pg!`
    INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
    VALUES (${`cmd_recap_${process.pid}`}, ${HOST}, ${sbx}, 'sandbox.restore_clone', ${pg!.json({ sandboxId: sbx, templateName: vcpu() })}::jsonb, 'in_progress', now())
    RETURNING id`;
  __setBurstDropWaitsForTests({ gapMs: 0, maxWaitMs: 10_000, pollMs: 20 });
  try {
    let done = false;
    const run = dropBurstCapturesOn(HOST, base()).finally(() => { done = true; });
    await Bun.sleep(300);
    // Out of the host's list at once (no new create picks it), not dropped while its restore runs.
    expect([done, await drops(HOST), await listed(HOST)]).toEqual([false, [], [base()]]);
    // A beat lists it again while the host still has it: taken out again.
    await hostReady(HOST, [base(), vcpu()]);
    await Bun.sleep(200);
    expect(await listed(HOST)).toEqual([base()]);
    await pg!`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${restore}`;
    expect(await run).toEqual([vcpu()]);
    expect(await drops(HOST)).toEqual([[vcpu(), BURST_RECAPTURE_DROP_REASON]]);
  } finally {
    __setBurstDropWaitsForTests({ gapMs: 0, maxWaitMs: 0, pollMs: 20 });
    await pg!`DELETE FROM host_commands WHERE id = ${restore}`;
  }
});

dbTest('a burst capture baked again while the drop waited (a leader that did not hold it) is kept, not dropped', async () => {
  await pg!`DELETE FROM host_commands WHERE host_id IN (${HOST}, ${OTHER})`;
  await hostReady(HOST, [base(), vcpu(), both()]);
  __setBurstDropWaitsForTests({ gapMs: 400, maxWaitMs: 0, pollMs: 20 });
  try {
    const run = dropBurstCapturesOn(HOST, base());
    await Bun.sleep(100);
    // The leader's builder for -vcpu8 reaches its capture during the drop's wait.
    await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
              VALUES (${`cmd_recap_snap_${process.pid}`}, ${HOST}, ${`sbx_recap_b_${process.pid}`}, 'template.snapshot',
                      ${pg!.json({ sandboxId: `sbx_recap_b_${process.pid}`, templateName: vcpu() })}::jsonb, 'in_progress', now())`;
    expect(await run).toEqual([both()]);
    expect(await drops(HOST)).toEqual([[both(), BURST_RECAPTURE_DROP_REASON]]);
  } finally {
    __setBurstDropWaitsForTests({ gapMs: 0, maxWaitMs: 0, pollMs: 20 });
  }
});

dbTest('the admin capture endpoint asks for the drop', async () => {
  const src = readFileSync(join(import.meta.dir, 'api', 'admin.ts'), 'utf8');
  expect(src).toContain('void captureStatefulTemplate(id, host, { dropBurstCaptures: true })');
});
