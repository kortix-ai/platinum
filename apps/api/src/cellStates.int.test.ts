// THE ADMIN WORKERS VIEW: a host reports its cells' celld /state, and only its own.
//
// Host A runs two cells of Worker "shop" and one of "blog"; host B runs a third
// "shop" cell. A's report names all of them plus a plain microVM: only A's own
// cells are kept. "shop" then reads as split across hosts, with B's cell stale.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { ingestCellStates, listWorkers, workerDetail } from './cellStates';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', A = '', B = '', TPL = '', S1 = '', S2 = '', S3 = '', BLOG = '', VM = '', IDLE = '';
const state = (owned: number, extra: Record<string, unknown> = {}) =>
  ({ version: 'v1', draining: 0, owned, residents: owned, rssBytes: 100 * 2 ** 20, handoffFailed: 0, rebalanceFailed: 0, waiting: 0, ...extra });
const rowsOf = async (host: string) =>
  (await pg!`SELECT sandbox_id FROM cell_states WHERE host_id = ${host} ORDER BY sandbox_id`).map((r) => r.sandbox_id);
const mine = async (p: Parameters<typeof listWorkers>[0] = {}) => {
  const page = await listWorkers({ q: ORG, ...p });
  return { ...page, byName: Object.fromEntries(page.rows.map((w) => [w.worker, w])) };
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  A = await makeHost(pg, { state: 'ready' });
  B = await makeHost(pg, { state: 'ready' });
  TPL = await makeTemplate(pg, { state: 'ready', hostId: null });
  const cell = (host: string, worker: string, st = 'running') => makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: host }, { runtime: 'cell', state: st })
    .then(async (id) => { await pg!`UPDATE sandboxes SET worker = ${worker} WHERE id = ${id}`; return id; });
  S1 = await cell(A, 'shop'); S2 = await cell(A, 'shop'); BLOG = await cell(A, 'blog'); S3 = await cell(B, 'shop');
  IDLE = await cell(A, 'idle', 'stopped');
  VM = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: A });
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_events WHERE host_id IN (${A}, ${B})`.catch(() => {});
  await pg`DELETE FROM cell_states WHERE host_id IN (${A}, ${B})`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id IN (${A}, ${B})`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

dbTest("a host's report keeps only its own cells: not another host's, not a microVM", async () => {
  await ingestCellStates(A, [
    { id: S1, ok: true, state: state(150) }, { id: S2, ok: true, state: state(10) },
    { id: BLOG, ok: false, error: 'connect: connection refused' },
    { id: S3, ok: true, state: state(1) }, { id: VM, ok: true, state: state(1) },
  ]);
  expect(await rowsOf(A)).toEqual([S1, S2, BLOG].sort());
  expect(await rowsOf(B)).toEqual([]);
});

dbTest('each Worker is summed, and flagged for what an operator must look at', async () => {
  const { byName } = await mine();
  expect(byName.shop).toMatchObject({ cells: 3, running: 3, states: { running: 3 }, owned: 160, ownedMin: 10, ownedMax: 150, versions: ['v1'] });
  expect(byName.shop.hosts.sort()).toEqual([A, B].sort());
  // B's cell never reported; 150 against 10 is lopsided.
  expect(byName.shop.flags).toEqual(['split across hosts', 'stale report', 'unbalanced']);
  expect(byName.blog.flags).toEqual(['celld unreachable']);
  // A Worker whose only cell is stopped is still listed, and flags nothing.
  expect(byName.idle).toMatchObject({ cells: 1, running: 0, states: { stopped: 1 }, flags: [] });
});

dbTest('the list searches, filters by flag, pages, and totals the whole fleet', async () => {
  expect((await mine({ flag: 'flagged' })).rows.map((w) => w.worker).sort()).toEqual(['blog', 'shop']);
  expect((await mine({ flag: 'celld unreachable' })).rows.map((w) => w.worker)).toEqual(['blog']);
  expect((await listWorkers({ q: 'no-such-worker-anywhere' })).rows).toEqual([]);
  // Worst first: shop has three flags.
  const first = await mine({ limit: 1 });
  expect(first).toMatchObject({ total: 3, has_more: true });
  expect(first.rows.map((w) => w.worker)).toEqual(['shop']);
  const { totals } = await listWorkers();
  expect(totals.workers).toBeGreaterThanOrEqual(3);
  expect(totals.cells.running).toBeGreaterThanOrEqual(4);
});

dbTest("one Worker's detail lists its cells whatever their state, and their host events", async () => {
  await pg!`UPDATE sandboxes SET state = 'failed-start' WHERE id = ${S3}`;
  await pg!`INSERT INTO host_events (id, host_id, sandbox_id, kind, severity, message)
            VALUES (${'hev_' + S3}, ${B}, ${S3}, 'start_failed', 'error', 'cloud-hypervisor exited 1')`;
  const d = (await workerDetail(ORG, 'shop'))!;
  expect(d.cells.map((c) => c.id).sort()).toEqual([S1, S2, S3].sort());
  expect(d.worker).toMatchObject({ cells: 3, running: 2, states: { running: 2, 'failed-start': 1 }, flags: ['unbalanced', 'cells failed to start'] });
  expect((d.events as any[]).map((e) => e.message)).toEqual(['cloud-hypervisor exited 1']);
  expect(await workerDetail(ORG, 'no-such-worker')).toBeNull();
});

dbTest('a cell the host stops reporting loses its row', async () => {
  await ingestCellStates(A, [{ id: S1, ok: true, state: state(80, { handoffFailed: 2 }) }]);
  expect(await rowsOf(A)).toEqual([S1]);
  const d = (await workerDetail(ORG, 'shop'))!;
  expect(d.worker.flags).toEqual(['stale report', 'failed handoffs', 'cells failed to start']);
});
