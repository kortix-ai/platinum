// The heartbeat's orphan-template reaper must never name a directory that a
// LIVE template row points at through rootfs_path — even when the row's name
// no longer matches the directory. Prod 2026-09-15: 25 ready `kortix-ci-v14-*`
// templates still lived in `…__kortix-ci-v12-*-base/`; keyed on `org__name`
// alone, every heartbeat told every host to delete them, so each spawn
// re-fetched 7 GB and a freshly added host lost creates mid-materialize.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeTemplate, makeHost, makeOrg, cleanupOrg } from './test/factories';

const { hostsRoute } = await import('./api/hosts');

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', hostId = '', renamedTpl = '', freshTpl = '';
const RENAMED_DIR_SUFFIX = 'kortix-ci-v12-635fd42a58688323-base';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'host', hostId: c.req.header('x-test-host-id') ?? '', apiKeyId: 'key_test', orgId: 'org_admin' });
  await next();
});
app.route('/h', hostsRoute);
app.onError((e, c) => c.json({ error: String(e) }, 400));

/** One heartbeat carrying templatePresence exactly as the agent shapes it. */
async function beat(asHost: string, names: string[]) {
  const res = await app.request(`/h/${asHost}/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-host-id': asHost },
    body: JSON.stringify({
      templatePresence: {
        templates: names.map((name) => ({ name, hasRootfs: true, sizeBytes: 2 * 1024 ** 3 })),
        casChunksCount: 0, casChunksBytes: 0, kernelPresent: true,
      },
    }),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) as any };
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  // A renamed template: the row says v14, the directory on disk is still the v12 base.
  renamedTpl = await makeTemplate(pg);
  await pg`UPDATE templates
              SET name = 'kortix-ci-v14-635fd42a58688323', org_id = ${orgId},
                  rootfs_path = ${'/var/platinum/data/templates/' + orgId.toLowerCase() + '__' + RENAMED_DIR_SUFFIX + '/rootfs.ext4'},
                  manifest_s3_key = 'prod/templates/renamed/manifest.json'
            WHERE id = ${renamedTpl}`;
  // A fresh build, named the ordinary way.
  freshTpl = await makeTemplate(pg);
  await pg`UPDATE templates
              SET name = 'fresh-build', org_id = ${orgId},
                  rootfs_path = ${'/var/platinum/data/templates/' + orgId.toLowerCase() + '__fresh-build/rootfs.ext4'}
            WHERE id = ${freshTpl}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM templates WHERE id IN (${renamedTpl}, ${freshTpl})`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('a directory named by a live row\'s rootfs_path is kept, even when the row was renamed', async () => {
  const org = orgId.toLowerCase();
  const renamedDir = `${org}__${RENAMED_DIR_SUFFIX}`;
  const freshDir = `${org}__fresh-build`;
  const orphanDir = `${org}__mock-nothing-points-here`;
  const { status, body } = await beat(hostId, [renamedDir, freshDir, orphanDir]);
  expect(status, JSON.stringify(body)).toBe(200);
  expect(body.reapTemplates, 'the reap list must be present').toBeDefined();
  expect(body.reapTemplates).toContain(orphanDir);
  expect(body.reapTemplates).not.toContain(renamedDir);
  expect(body.reapTemplates).not.toContain(freshDir);
  // The manifest feed reaches the renamed template under the directory the
  // host actually holds, so its rootfs stays evictable.
  const names = (body.templateManifests ?? []).map((m: any) => m.name);
  expect(names).toContain(renamedDir);
});
