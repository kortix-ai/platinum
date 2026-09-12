// DELETING A DERIVED TEMPLATE MUST NOT EVICT ITS PARENT'S ROOTFS.
//
// A derived template (/derive, warm seeds) shares its parent's rootfs dir on
// every host. DELETE /v1/templates/:id enqueues template.evict for the dir of
// the row it deletes — so deleting the CHILD used to remove the PARENT's rootfs
// while the parent was still ready. Measured on dev 2026-09-05 19:36Z: the
// derived warm template kortix-ci-v14-… was deleted, the host evicted
// org_…__kortix-ci-v11-…-base ("chunks kept"), the chunks had never reached S3,
// and the next create on the ready parent failed with "rootfs missing on this
// host". Driven at the route against real Postgres: the eviction command is
// read back from host_commands, the thing the host actually executes.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from '../test/factories';
import { templatesRoute } from './templates';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', PARENT = '', CHILD = '', PARENT2 = '', CHILD2 = '';
const DIR = `org_shared_dir_int__kortix-base-${process.pid}`;
const ROOTFS = `/var/platinum/data/templates/${DIR}/rootfs.ext4`;
const DIR2 = `${DIR}-2`;
const ROOTFS2 = `/var/platinum/data/templates/${DIR2}/rootfs.ext4`;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/templates', templatesRoute);
const del = (id: string) => app.request(`/v1/templates/${id}`, { method: 'DELETE' });
const evictsFor = async (dir = DIR): Promise<number> => {
  const rows = await pg!`SELECT count(*)::int AS n FROM host_commands
                         WHERE host_id = ${HOST} AND op = 'template.evict' AND payload->>'name' = ${dir}`;
  return Number(rows[0]?.n ?? 0);
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  PARENT = await makeTemplate(pg, { state: 'ready' });
  CHILD = await makeTemplate(pg, { state: 'ready' });
  await pg`UPDATE templates SET org_id = ${ORG}, rootfs_path = ${ROOTFS} WHERE id = ${PARENT}`;
  await pg`UPDATE templates SET org_id = ${ORG}, rootfs_path = ${ROOTFS},
                                build_spec = ${pg.json({ derived_from: PARENT })} WHERE id = ${CHILD}`;
  PARENT2 = await makeTemplate(pg, { state: 'ready' });
  CHILD2 = await makeTemplate(pg, { state: 'ready' });
  await pg`UPDATE templates SET org_id = ${ORG}, rootfs_path = ${ROOTFS2} WHERE id = ${PARENT2}`;
  await pg`UPDATE templates SET org_id = ${ORG}, rootfs_path = ${ROOTFS2},
                                build_spec = ${pg.json({ derived_from: PARENT2 })} WHERE id = ${CHILD2}`;
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id IN (${PARENT}, ${CHILD}, ${PARENT2}, ${CHILD2})`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

dbTest('deleting the DERIVED child deprecates it but leaves the shared rootfs dir alone — the parent is still ready', async () => {
  const res = await del(CHILD);
  expect(res.status).toBe(200);
  const [child] = await pg!`SELECT state FROM templates WHERE id = ${CHILD}`;
  expect(child.state).toBe('deprecated');
  const [parent] = await pg!`SELECT state FROM templates WHERE id = ${PARENT}`;
  expect(parent.state).toBe('ready');
  expect(await evictsFor()).toBe(0);
});

dbTest('deleting the PARENT afterwards, when nothing live shares the dir, evicts it on the ready host', async () => {
  const res = await del(PARENT);
  expect(res.status).toBe(200);
  expect(await evictsFor()).toBe(1);
});

dbTest('deleting a PARENT deprecates its still-ready derived child with it, and evicts the dir exactly once', async () => {
  // The other direction of the same relationship (pinned 2026-06-11 by hand,
  // never by a test): a child left ready after its parent is gone is an
  // unbakeable zombie whose builders fail-start forever.
  const res = await del(PARENT2);
  expect(res.status).toBe(200);
  expect((await res.json() as any).derived_deprecated).toBe(1);
  const [child] = await pg!`SELECT state, name FROM templates WHERE id = ${CHILD2}`;
  expect(child.state).toBe('deprecated');
  expect(child.name).toContain('__parent_deleted_');
  expect(await evictsFor(DIR2)).toBe(1);
});
