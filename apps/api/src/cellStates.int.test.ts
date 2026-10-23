// THE ADMIN WORKERS VIEW: a host reports its cells' celld /state, and only its own.
//
// Host A runs two cells of Worker "shop" and one of "blog"; host B runs a third
// "shop" cell. A's report names all of them plus a plain microVM: only A's own
// cells are kept. "shop" then reads as split across hosts, with B's cell stale.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { ingestCellStates, listWorkers } from './cellStates';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', A = '', B = '', TPL = '', S1 = '', S2 = '', S3 = '', BLOG = '', VM = '';
const state = (owned: number, extra: Record<string, unknown> = {}) =>
  ({ version: 'v1', draining: 0, owned, residents: owned, rssBytes: 100 * 2 ** 20, handoffFailed: 0, rebalanceFailed: 0, waiting: 0, ...extra });
const rowsOf = async (host: string) =>
  (await pg!`SELECT sandbox_id FROM cell_states WHERE host_id = ${host} ORDER BY sandbox_id`).map((r) => r.sandbox_id);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  A = await makeHost(pg, { state: 'ready' });
  B = await makeHost(pg, { state: 'ready' });
  TPL = await makeTemplate(pg, { state: 'ready', hostId: null });
  const cell = (host: string, worker: string) => makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: host }, { runtime: 'cell' })
    .then(async (id) => { await pg!`UPDATE sandboxes SET worker = ${worker} WHERE id = ${id}`; return id; });
  S1 = await cell(A, 'shop'); S2 = await cell(A, 'shop'); BLOG = await cell(A, 'blog'); S3 = await cell(B, 'shop');
  VM = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: A });
});
afterAll(async () => {
  if (!pg) return;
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
  const { workers } = await listWorkers();
  const mine = workers.filter((w) => w.orgId === ORG);
  const shop = mine.find((w) => w.worker === 'shop')!, blog = mine.find((w) => w.worker === 'blog')!;
  expect(shop).toMatchObject({ cells: 3, running: 3, owned: 160, ownedMin: 10, ownedMax: 150, versions: ['v1'] });
  expect(shop.hosts.sort()).toEqual([A, B].sort());
  // B's cell never reported; 150 against 10 is lopsided.
  expect(shop.flags).toEqual(['split across hosts', 'stale report', 'unbalanced']);
  expect(blog.flags).toEqual(['celld unreachable']);
});

dbTest("one Worker's detail lists its cells, whatever their state", async () => {
  await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${S3}`;
  const { workers, cells } = await listWorkers({ orgId: ORG, worker: 'shop' });
  expect(cells!.map((c) => c.id).sort()).toEqual([S1, S2, S3].sort());
  expect(workers[0]).toMatchObject({ cells: 3, running: 2, flags: ['unbalanced'] });
});

dbTest('a cell the host stops reporting loses its row', async () => {
  await ingestCellStates(A, [{ id: S1, ok: true, state: state(80, { handoffFailed: 2 }) }]);
  expect(await rowsOf(A)).toEqual([S1]);
  const { workers } = await listWorkers({ orgId: ORG, worker: 'shop' });
  expect(workers[0].flags).toEqual(['stale report', 'failed handoffs']);
});
