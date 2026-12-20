// A REGION'S COPY OF `templates` MAY LAG: IT NEVER DECIDES A DELETE ALONE.
//
// Prod 2026-12-20, us-east: the home database had lost the replication slot, so
// the region's copy of `templates` was 27 h old. Every template built since had
// no row there, the heartbeat called its directory an orphan, and the host
// deleted it while the build was writing into it: `df: …: No such file or
// directory` (exit 1) or `truncate: cannot open …/rootfs.ext4`, on every retry.
//
// The heartbeat runs in a child process whose own `templates` is a frozen copy
// (a schema ahead of public on its search_path) and whose PT_DATABASE_URL_GLOBAL
// is the real database, as on a regional control plane.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { url } from './db/client';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeTemplate, makeHost, makeOrg, cleanupOrg } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
const copy = `it_stale_copy_${process.pid}`;
let orgId = '', hostId = '', oldTpl = '', newTpl = '';
const dir = (name: string) => `${orgId.toLowerCase()}__${name}`;

async function template(name: string, state: string) {
  const id = await makeTemplate(pg!, { state });
  await pg!`UPDATE templates
               SET name = ${name}, org_id = ${orgId},
                   rootfs_path = ${`/var/platinum/data/templates/${dir(name)}/rootfs.ext4`}
             WHERE id = ${id}`;
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  oldTpl = await template('before-the-freeze', 'ready');
  await pg.unsafe(`CREATE SCHEMA ${copy}`);
  await pg.unsafe(`CREATE TABLE ${copy}.templates AS SELECT * FROM public.templates`);
  newTpl = await template('building-now', 'building'); // never reaches the copy
});

afterAll(async () => {
  if (!pg) return;
  await pg.unsafe(`DROP SCHEMA IF EXISTS ${copy} CASCADE`);
  await pg`DELETE FROM templates WHERE id IN (${oldTpl}, ${newTpl})`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function regionalBeat(names: string[], globalUrl: string) {
  const own = new URL(url);
  own.searchParams.set('search_path', `${copy},public`);
  const child = Bun.spawn([process.execPath, '--eval', `
    import { Hono } from 'hono';
    import { sql } from ${JSON.stringify(new URL('./db/client.ts', import.meta.url).href)};
    import { GLOBAL_DB_IS_SEPARATE } from ${JSON.stringify(new URL('./db/global.ts', import.meta.url).href)};
    import { hostsRoute } from ${JSON.stringify(new URL('./api/hosts.ts', import.meta.url).href)};
    const hostId = ${JSON.stringify(hostId)};
    const app = new Hono();
    app.use('*', async (c, next) => { c.set('auth', { role: 'host', hostId, apiKeyId: 'key_test', orgId: 'org_admin' }); await next(); });
    app.route('/h', hostsRoute);
    const [{ t }] = await sql\`SELECT to_regclass('templates')::oid = to_regclass(\${${JSON.stringify(`${copy}.templates`)}})::oid AS t\`;
    const res = await app.request('/h/' + hostId + '/heartbeat', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ templatePresence: {
        templates: ${JSON.stringify(names)}.map((name) => ({ name, hasRootfs: false, sizeBytes: 1 })),
        casChunksCount: 0, casChunksBytes: 0, kernelPresent: true,
      } }),
    });
    const body = await res.json().catch(() => ({}));
    console.log('RESULT ' + JSON.stringify({ separate: GLOBAL_DB_IS_SEPARATE, readsCopy: t, status: res.status, reap: body.reapTemplates }));
    process.exit(0);
  `], {
    env: { ...process.env, DATABASE_URL: own.toString(), PT_DATABASE_URL_GLOBAL: globalUrl, PT_REGION: 'us-east', PT_HOME_REGION: 'eu-west' },
    stdout: 'pipe', stderr: 'pipe',
  });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const line = stdout.split('\n').find((l) => l.startsWith('RESULT '));
  if (!line) throw new Error(`regional child gave no result\n${stdout}\n${stderr}`);
  const r = JSON.parse(line.slice('RESULT '.length));
  expect(r, stderr).toMatchObject({ separate: true, readsCopy: true, status: 200 });
  return r.reap as string[];
}

dbTest('a template the region has not heard of yet is kept; one the home database does not know is reaped', async () => {
  const names = [dir('before-the-freeze'), dir('building-now'), dir('no-row-anywhere')];
  expect(await regionalBeat(names, url)).toEqual([dir('no-row-anywhere')]);
}, 30_000);

dbTest('when the home database cannot answer, nothing is reaped', async () => {
  const down = new URL(url);
  down.port = '1';
  expect(await regionalBeat([dir('building-now'), dir('no-row-anywhere')], down.toString())).toEqual([]);
}, 60_000);
