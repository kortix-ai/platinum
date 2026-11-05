// The heartbeat's template-directory answers (reapTemplates, templateManifests)
// are computed for the names the host reported, inside the query, instead of
// reading every template row to Paris and filtering here. Prod 2026-11-05 that
// was ~440 KB + ~270 KB per presence beat (~115 KB/s of PlanetScale egress).
//
// What must not move: for any reported list, both answers equal what the
// whole-table reads gave (checked here against those exact statements, run on
// the same rows), and an empty keep-set still reaps nothing.
import { expect, beforeAll, afterAll } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeTemplate, makeHost, makeOrg, cleanupOrg } from './test/factories';
import { db, url } from './db/client';
import { orphanTemplateDirs, templateManifestsFor } from './hostTemplateDirs';

const { hostsRoute } = await import('./api/hosts');

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', hostId = '', org = '';
const tpls: string[] = [];
const NOISE = 30;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'host', hostId: c.req.header('x-test-host-id') ?? '', apiKeyId: 'key_test', orgId: 'org_admin' });
  await next();
});
app.route('/h', hostsRoute);
app.onError((e, c) => c.json({ error: String(e) }, 400));

type Presence = { name: string; hasRootfs: boolean };
async function beat(templates: Presence[]) {
  const res = await app.request(`/h/${hostId}/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-host-id': hostId },
    body: JSON.stringify({
      templatePresence: {
        templates: templates.map((t) => ({ ...t, sizeBytes: 1 })),
        casChunksCount: 0, casChunksBytes: 0, kernelPresent: true,
      },
    }),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) as any };
}

async function tpl(name: string, dir: string, opts: { state?: string; manifest?: string | null; orgLess?: boolean } = {}) {
  const id = await makeTemplate(pg!, { state: opts.state ?? 'ready' });
  tpls.push(id);
  await pg!`UPDATE templates
               SET name = ${name}, org_id = ${opts.orgLess ? null : orgId},
                   rootfs_path = ${`/var/platinum/data/templates/${dir}/rootfs.ext4`},
                   manifest_s3_key = ${opts.manifest === undefined ? `it/templates/${id}/manifest.json` : opts.manifest}
             WHERE id = ${id}`;
  return id;
}

// The pre-change statements and JS, verbatim: the oracle every answer is held to.
async function oracleReap(present: string[]): Promise<string[]> {
  const known = await pg!.unsafe(`
    SELECT DISTINCT CASE WHEN org_id IS NULL THEN name
                         ELSE lower(org_id) || '__' || name END AS dir
      FROM templates
    UNION
    SELECT DISTINCT split_part(split_part(rootfs_path, '/templates/', 2), '/', 1) AS dir
      FROM templates
     WHERE split_part(split_part(rootfs_path, '/templates/', 2), '/', 1) <> ''`);
  const keep = new Set(known.map((r: any) => r.dir));
  return keep.size > 0 ? present.filter((n) => !keep.has(n)) : [];
}
async function oracleManifests(present: string[]) {
  const rows = await pg!.unsafe(`
    SELECT manifest_s3_key AS key,
           CASE WHEN org_id IS NULL THEN name
                ELSE lower(org_id) || '__' || name END AS dir,
           split_part(split_part(rootfs_path, '/templates/', 2), '/', 1) AS path_dir
      FROM templates
     WHERE state = 'ready' AND manifest_s3_key IS NOT NULL`);
  const byDir = new Map<string, string>();
  for (const r of rows as any[]) {
    if (!r.key) continue;
    if (r.dir) byDir.set(r.dir, r.key);
    if (r.path_dir) byDir.set(r.path_dir, r.key);
  }
  const out: Array<{ name: string; manifestS3Key: string }> = [];
  for (const n of present) { const k = byDir.get(n); if (k) out.push({ name: n, manifestS3Key: k }); }
  return out;
}

let renamedDir = '', freshDir = '', buildingDir = '', globalDir = '', noManifestDir = '';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  org = orgId.toLowerCase();
  hostId = await makeHost(pg, { state: 'ready' });
  // Renamed: the row says v14, the directory on disk is still the v12 base.
  renamedDir = `${org}__kortix-ci-v12-base`;
  await tpl('kortix-ci-v14', renamedDir);
  freshDir = `${org}__fresh-build`;
  await tpl('fresh-build', freshDir);
  // Not ready: kept from reaping, but has no manifest to offer.
  buildingDir = `${org}__still-building`;
  await tpl('still-building', buildingDir, { state: 'building' });
  // Ready but not chunked: kept, no manifest.
  noManifestDir = `${org}__inline`;
  await tpl('inline', noManifestDir, { manifest: null });
  // Global: named by its bare name.
  const gname = `it-global-${crypto.randomUUID().slice(0, 8)}`;
  globalDir = gname;
  await tpl(gname, gname, { orgLess: true });
  // Rows the host does not hold. The whole-table reads shipped every one of them.
  for (let i = 0; i < NOISE; i++) await tpl(`noise-${i}`, `${org}__noise-${i}`);
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM templates WHERE id = ANY(${tpls})`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

function presence(): Presence[] {
  return [
    { name: renamedDir, hasRootfs: true },
    { name: `${org}__orphan-a`, hasRootfs: true },
    { name: freshDir, hasRootfs: true },
    { name: buildingDir, hasRootfs: false },
    { name: noManifestDir, hasRootfs: true },
    { name: globalDir, hasRootfs: true },
    { name: `${org}__orphan-b`, hasRootfs: false },
    { name: freshDir, hasRootfs: true },            // reported twice
    { name: `${org}__orphan-a`, hasRootfs: true },  // reported twice
    { name: '_kernel', hasRootfs: true },           // never a template
    { name: '..', hasRootfs: true },                // never reaped
    { name: 'not a dir!', hasRootfs: true },        // filtered before any query
  ];
}

dbTest('reapTemplates and templateManifests equal what the whole-table reads decided', async () => {
  const p = presence();
  const { status, body } = await beat(p);
  expect(status, JSON.stringify(body)).toBe(200);

  const reapNames = p.map((t) => t.name).filter((n) => n && n !== '_kernel' && n !== '..' && /^[a-zA-Z0-9._-]+$/.test(n));
  const manNames = p.filter((t) => t.hasRootfs).map((t) => t.name).filter((n) => n && n !== '_kernel' && /^[a-zA-Z0-9._-]+$/.test(n));
  expect(body.reapTemplates).toEqual(await oracleReap(reapNames));
  expect(body.templateManifests).toEqual(await oracleManifests(manNames));

  // And concretely, so the oracle cannot be vacuous:
  expect(body.reapTemplates).toEqual([`${org}__orphan-a`, `${org}__orphan-b`, `${org}__orphan-a`]);
  const man = new Map((body.templateManifests as any[]).map((m) => [m.name, m.manifestS3Key]));
  expect([...man.keys()].sort()).toEqual([renamedDir, freshDir, globalDir].sort());
  expect(body.templateManifests).toHaveLength(4); // freshDir reported twice, answered twice
});

dbTest('a presence beat reads only the rows that can change its answer', async () => {
  // Count what every templates statement of this beat returns. The two
  // template-directory reads are the ones naming the `/templates/` path split.
  const dialect = (db as any).dialect;
  const orig = (db as any).execute;
  const seen: Array<{ rows: number; bytes: number }> = [];
  (db as any).execute = async (q: any) => {
    const res = await orig.call(db, q);
    const text = dialect.sqlToQuery(typeof q?.getSQL === 'function' ? q.getSQL() : q).sql as string;
    if (text.includes(`'/templates/'`)) {
      seen.push({ rows: (res as any[]).length, bytes: Buffer.byteLength(JSON.stringify(res)) });
    }
    return res;
  };
  let body: any;
  try {
    ({ body } = await beat(presence()));
  } finally {
    (db as any).execute = orig;
  }
  expect(body.ok).toBe(true);
  expect(seen.length, 'both template-directory reads ran').toBe(2);
  const rows = seen.reduce((a, s) => a + s.rows, 0);
  const bytes = seen.reduce((a, s) => a + s.bytes, 0);
  // 2 orphans + 3 manifest rows. The whole-table reads returned every
  // template's directory and every ready manifest in the database: at least
  // the NOISE rows this suite created, twice over.
  expect(rows, `rows returned: ${JSON.stringify(seen)}`).toBeLessThanOrEqual(5);
  expect(bytes, `bytes returned: ${JSON.stringify(seen)}`).toBeLessThan(1024);
});

dbTest('an empty keep-set reaps nothing (fail-closed), evaluated in the same statement', async () => {
  // A session of its own whose `templates` is an empty temp table: pg_temp is
  // searched first, so the helpers' unqualified `templates` resolves to it and
  // the shared database's rows are untouched and unseen.
  const own = postgres(url, { max: 1, onnotice: () => {} });
  try {
    const tdb = drizzle(own);
    await own.unsafe('CREATE TEMP TABLE templates (LIKE public.templates INCLUDING DEFAULTS)');
    expect(await orphanTemplateDirs(['a', 'b'], tdb as any)).toEqual([]);
    expect(await templateManifestsFor(['a', 'b'], tdb as any)).toEqual([]);

    await own.unsafe(`INSERT INTO templates (id, name, version, kernel_path, rootfs_path, default_cpu, default_ram_mb, default_disk_gb, state, manifest_s3_key, created_at)
                      VALUES ('tpl_tmp', 'a', 'v1', '/x/vmlinux', '/var/platinum/data/templates/c/rootfs.ext4', 1, 512, 2, 'ready', 'k/a', now())`);
    expect(await orphanTemplateDirs(['b', 'a', 'c', 'b'], tdb as any)).toEqual(['b', 'b']);
    expect(await templateManifestsFor(['c', 'b', 'a'], tdb as any)).toEqual([
      { name: 'c', manifestS3Key: 'k/a' },
      { name: 'a', manifestS3Key: 'k/a' },
    ]);
    expect(await orphanTemplateDirs([], tdb as any)).toEqual([]);
  } finally {
    await own.end();
  }
});
