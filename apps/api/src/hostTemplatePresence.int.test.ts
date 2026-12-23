// flags.host_template_presence_column: a heartbeat's templatePresence in its own column
// (hostTemplatePresence.ts), through the real heartbeat route and the real readers.
//
// What must hold, whatever releases the control-plane nodes run while it rolls out:
//   - flag on, a presence beat writes hosts.template_presence and removes the key from
//     metadata in the same UPDATE; flag off, metadata as before and the column cleared;
//   - a beat with no presence leaves both alone, and keys other writers set survive;
//   - a reader takes metadata's presence when it is there (an older release's beat, the
//     fresher one), else the column;
//   - the readers answer the same with the presence in either place: the warm list,
//     placement's template locality, the admin views.
import { expect, beforeAll, afterAll, afterEach, describe, test } from 'bun:test';
import type postgres from 'postgres';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeTemplate, makeHost, makeOrg, makeSandbox, cleanupOrg } from './test/factories';
import { __setConfigValueForTest, cfgBool, K } from './config';
import { metadataWithPresence, templatePresenceOf, templatePresenceSql } from './hostTemplatePresence';
import { adminRoute, topologyHostMetadata } from './api/admin';
import { clusterRoute } from './api/cluster';

process.env.PT_S3_BUCKET ||= 'host-presence-it';
const { hostsRoute } = await import('./api/hosts');
const { reserveHost } = await import('./scheduler');
const { db } = await import('./db/client');

const FLAG = 'flags.host_template_presence_column';
const POOL = `tpcol-${process.pid}`;
let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', hostId = '', other = '';
const tpls: string[] = [];
const sbxs: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'host', hostId: c.req.header('x-test-host-id') ?? '', apiKeyId: 'key_test', orgId: 'org_admin' });
  await next();
});
app.route('/h', hostsRoute);
app.onError((e, c) => c.json({ error: String(e) }, 400));

async function beat(body: Record<string, unknown>, host = hostId) {
  const res = await app.request(`/h/${host}/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-host-id': host },
    body: JSON.stringify(body),
  });
  const out = { status: res.status, body: await res.json().catch(() => ({})) as any };
  expect(out.status, JSON.stringify(out.body)).toBe(200);
  return out.body;
}

const presence = (...dirs: string[]) => ({
  templates: dirs.map((name) => ({ name, hasRootfs: true, sizeBytes: 1 })), casChunksCount: 0, casChunksBytes: 0, kernelPresent: true,
});
const stored = async (id = hostId) => (await pg!`SELECT metadata, template_presence FROM hosts WHERE id = ${id}`)[0] as { metadata: any; template_presence: any };
const readPresence = async (id = hostId) => (await db.execute(sql`
  SELECT ${templatePresenceSql(sql`h.metadata`, sql`h.template_presence`)} AS p FROM hosts h WHERE h.id = ${id}`) as any[])[0]?.p ?? null;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready', region: `tpcol-${crypto.randomUUID().slice(0, 8)}` });
  other = await makeHost(pg, { state: 'ready', region: 'fr-par' });
});
afterEach(() => { __setConfigValueForTest(FLAG, undefined); });
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_recent_reservations WHERE host_id = ANY(${[hostId, other]})`;
  await pg`DELETE FROM hosts WHERE id = ANY(${[hostId, other]})`;
  await pg`DELETE FROM sandboxes WHERE id = ANY(${sbxs})`;
  await pg`DELETE FROM templates WHERE id = ANY(${tpls})`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

describe('where a beat puts the template presence', () => {
  test('the flag is off by default', () => { expect(cfgBool(K.HOST_TEMPLATE_PRESENCE_COLUMN)).toBe(false); });

  dbTest('off: into metadata, as before, and the column stays empty', async () => {
    await beat({ templatePresence: presence('off-a'), cpuUsedPct: 3 });
    const r = await stored();
    expect(r.metadata.templatePresence).toEqual(presence('off-a'));
    expect(r.template_presence).toBeNull();
    expect(await readPresence()).toEqual(presence('off-a'));
  });

  dbTest('on: into the column and out of metadata in one UPDATE; other writers\' keys survive; a beat without presence leaves both', async () => {
    await pg!`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"cordonReason":"it"}'::jsonb WHERE id = ${hostId}`;
    __setConfigValueForTest(FLAG, true);
    await beat({ templatePresence: presence('on-a', 'on-b'), cpuUsedPct: 4 });
    let r = await stored();
    expect(r.template_presence).toEqual(presence('on-a', 'on-b'));
    expect(r.metadata).not.toHaveProperty('templatePresence');
    expect(typeof r.metadata.templatePresenceAt).toBe('string');
    expect(r.metadata.cordonReason).toBe('it');
    expect(r.metadata.cpu_used_pct).toBe(4);
    expect(await readPresence()).toEqual(presence('on-a', 'on-b'));

    await beat({ cpuUsedPct: 5 });
    r = await stored();
    expect(r.template_presence).toEqual(presence('on-a', 'on-b'));
    expect(r.metadata).not.toHaveProperty('templatePresence');
    expect(r.metadata.cpu_used_pct).toBe(5);
  });

  // Control planes on different releases (a rolling deploy; us-east's two nodes).
  dbTest('an older release\'s beat writes metadata over a column a flag-on beat left: readers take metadata, the fresher one', async () => {
    __setConfigValueForTest(FLAG, true);
    await beat({ templatePresence: presence('col-old') });
    // What an older release's heartbeat does: merge the beat's keys into metadata, column untouched.
    await pg!`UPDATE hosts SET metadata = metadata || ${pg!.json({ templatePresence: presence('meta-new') } as any)}::jsonb WHERE id = ${hostId}`;
    expect((await stored()).template_presence).toEqual(presence('col-old'));
    expect(await readPresence()).toEqual(presence('meta-new'));
    // The next beat through this release moves the newest one back to the column.
    await beat({ templatePresence: presence('col-newest') });
    const r = await stored();
    expect(r.template_presence).toEqual(presence('col-newest'));
    expect(r.metadata).not.toHaveProperty('templatePresence');
    expect(await readPresence()).toEqual(presence('col-newest'));
  });

  dbTest('turned off again: the next presence beat moves it back into metadata and clears the column', async () => {
    __setConfigValueForTest(FLAG, true);
    await beat({ templatePresence: presence('was-col') });
    __setConfigValueForTest(FLAG, false);
    await beat({ templatePresence: presence('back-in-md') });
    const r = await stored();
    expect(r.metadata.templatePresence).toEqual(presence('back-in-md'));
    expect(r.template_presence).toBeNull();
  });
});

describe('the readers answer the same with the presence in either place', () => {
  /** A ready, chunked, recently used template whose rootfs sits in `dir` (warm candidate). */
  async function hotTemplate(tag: string): Promise<{ id: string; dir: string }> {
    const id = await makeTemplate(pg!);
    const dir = `${orgId.toLowerCase()}__tpcol-${tag}`;
    await pg!`UPDATE templates
                 SET org_id = ${orgId}, region = NULL, manifest_s3_key = ${`it/templates/${id}/manifest.json`},
                     total_size_bytes = 1048576, rootfs_path = ${`/var/platinum/data/templates/${dir}/rootfs.ext4`}
               WHERE id = ${id}`;
    sbxs.push(await makeSandbox(pg!, { orgId, templateId: id }, { state: 'stopped' }));
    tpls.push(id);
    return { id, dir };
  }

  dbTest('the warm list skips a template the host holds on disk, flag off and on', async () => {
    const onDisk = await hotTemplate('ondisk');
    const absent = await hotTemplate('absent');
    // A host in a region of its own: the warm candidates are cached per region for 60 s.
    const warmHost = await makeHost(pg!, { state: 'ready', region: `tpcol-warm-${crypto.randomUUID().slice(0, 8)}` });
    try {
      for (const on of [false, true]) {
        __setConfigValueForTest(FLAG, on);
        const body = await beat({ templatePresence: presence(onDisk.dir), cpuUsedPct: 2 }, warmHost);
        const offered = new Set((body.warm ?? []).map((w: any) => w.templateId));
        expect(offered.has(onDisk.id), `flag ${on}`).toBe(false);
        expect(offered.has(absent.id), `flag ${on}`).toBe(true);
        expect((await stored(warmHost)).template_presence !== null).toBe(on);
      }
    } finally { await pg!`DELETE FROM hosts WHERE id = ${warmHost}`; }
  });

  dbTest('placement ranks the host holding the template first, with its presence in the column', async () => {
    const dir = `${orgId.toLowerCase()}__tpcol-local`;
    const md = { cpu_used_pct: 5, load1: 1, s3Configured: true, diskUsage: { fsTotalBytes: 6e12, fsAvailBytes: 5e12 } };
    for (const h of [hostId, other]) {
      await pg!`UPDATE hosts SET state = 'ready', pool = ${POOL}, cpu_total = 64, cpu_allocated = 0, ram_total_mb = 262144, ram_allocated_mb = 0,
                  disk_total_gb = 4000, disk_allocated_gb = 0, gpu_total = 0, proxy_reachable = true, family = '',
                  last_heartbeat = now(), metadata = ${pg!.json(md as any)}::jsonb, template_presence = NULL WHERE id = ${h}`;
    }
    // Only `hostId` holds the template, in the column (a flag-on beat's form); metadata has no presence at all.
    await pg!`UPDATE hosts SET template_presence = ${pg!.json(presence(dir) as any)}::jsonb WHERE id = ${hostId}`;
    const placed: string[] = [];
    for (let i = 0; i < 8; i++) {
      const r = await reserveHost({ cpu: 1, ramMb: 512, diskGb: 1, pool: POOL, poolFallback: 'none', preferTemplateDir: dir } as any);
      placed.push(r?.id ?? 'none');
    }
    expect(placed).toEqual(Array(8).fill(hostId));
    // The same with the presence in metadata (today's form) instead.
    await pg!`UPDATE hosts SET template_presence = NULL, metadata = metadata || ${pg!.json({ templatePresence: presence(dir) } as any)}::jsonb WHERE id = ${hostId}`;
    const again: string[] = [];
    for (let i = 0; i < 8; i++) {
      const r = await reserveHost({ cpu: 1, ramMb: 512, diskGb: 1, pool: POOL, poolFallback: 'none', preferTemplateDir: dir } as any);
      again.push(r?.id ?? 'none');
    }
    expect(again).toEqual(Array(8).fill(hostId));
  });

  // The admin views read whole host rows and show metadata.templatePresence (the web panel reads it there).
  dbTest('/hosts.json, overview.json and /v1/admin/hosts show the presence inside metadata, from the column too, and no raw column', async () => {
    await pg!`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) - 'templatePresence',
                template_presence = ${pg!.json(presence('admin-col') as any)}::jsonb WHERE id = ${hostId}`;
    const admin = new Hono<{ Variables: { auth: any } }>();
    admin.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId: 'org_admin', apiKeyId: null }); await next(); });
    admin.route('/a', adminRoute);
    admin.route('/c', clusterRoute);
    const read = async (path: string) => {
      const res = await admin.request(path);
      expect(res.status, path).toBe(200);
      return await res.json() as any;
    };
    const rowsOf = (b: any) => (Array.isArray(b) ? b : b.hosts ?? b.rows ?? []) as any[];
    for (const path of ['/a/hosts.json', '/a/overview.json?include_lost=true', '/c/hosts?regions=all']) {
      const row = rowsOf(await read(path)).find((h) => h.id === hostId);
      expect(row, path).toBeTruthy();
      expect(row.metadata.templatePresence, path).toEqual(presence('admin-col'));
      expect(row, path).not.toHaveProperty('templatePresence');
      expect(row, path).not.toHaveProperty('template_presence');
    }
  });
});

describe('templatePresenceOf / metadataWithPresence (admin views)', () => {
  const p = presence('x');
  test('metadata first, else the column, else none', () => {
    expect(templatePresenceOf({ templatePresence: p }, presence('y'))).toEqual(p);
    expect(templatePresenceOf({ cordoned: 'true' }, p)).toEqual(p);
    expect(templatePresenceOf({}, null)).toBeUndefined();
    expect(templatePresenceOf(null, undefined)).toBeUndefined();
  });
  test('the topology view sees the same host metadata either way', () => {
    const inMd = topologyHostMetadata(metadataWithPresence({ templatePresence: p, warmedTemplates: ['t'] }, null));
    const inCol = topologyHostMetadata(metadataWithPresence({ warmedTemplates: ['t'] }, p));
    expect(inCol).toEqual(inMd);
    expect(inMd.templatePresence?.templates).toEqual([{ name: 'x', hasRootfs: true }]);
  });
  test('metadataWithPresence leaves metadata without a presence as it is', () => {
    expect(metadataWithPresence({ a: 1 }, null)).toEqual({ a: 1 });
    expect(metadataWithPresence(null, null)).toEqual({});
  });
});
