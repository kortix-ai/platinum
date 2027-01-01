// The heartbeat reads hosts.metadata narrowly. A prod host's metadata is
// ~110 KB of JSON (templatePresence: ~1,100 entries) and the handler used to
// read all of it twice per beat, for a merge and for the warm list: ~165 KB/s
// of PlanetScale egress across the fleet (2026-11-05). What it decides must
// not move:
//   - warm: a hot, chunked template is offered unless the host already warmed
//     it or reports its rootfs on disk (hasRootfs true, by dir name);
//   - merge: keys other writers set survive a beat, templatePresence is stored
//     when the beat carries it and left alone when it does not.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeTemplate, makeHost, makeOrg, makeSandbox, cleanupOrg } from './test/factories';

process.env.PT_S3_BUCKET ||= 'heartbeat-narrow-it';
const { hostsRoute } = await import('./api/hosts');

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', hostId = '';
const tpls: string[] = [];
const sbxs: string[] = [];
const dirOf: Record<string, string> = {};

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'host', hostId: c.req.header('x-test-host-id') ?? '', apiKeyId: 'key_test', orgId: 'org_admin' });
  await next();
});
app.route('/h', hostsRoute);
app.onError((e, c) => c.json({ error: String(e) }, 400));

async function beat(body: Record<string, unknown>) {
  const res = await app.request(`/h/${hostId}/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-host-id': hostId },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) as any };
}

/** A ready, chunked, recently used template whose rootfs sits in `dir`. */
async function hotTemplate(tag: string): Promise<string> {
  const id = await makeTemplate(pg!);
  const dir = `${orgId.toLowerCase()}__warm-${tag}`;
  await pg!`UPDATE templates
               SET org_id = ${orgId}, region = NULL, manifest_s3_key = ${`it/templates/${id}/manifest.json`},
                   total_size_bytes = 1048576, rootfs_path = ${`/var/platinum/data/templates/${dir}/rootfs.ext4`}
             WHERE id = ${id}`;
  sbxs.push(await makeSandbox(pg!, { orgId, templateId: id }, { state: 'stopped' }));
  tpls.push(id);
  dirOf[id] = dir;
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  // A region of its own, so warmCandidates' per-region cache starts empty here.
  hostId = await makeHost(pg, { state: 'ready', region: `hbnarrow-${crypto.randomUUID().slice(0, 8)}` });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg`DELETE FROM sandboxes WHERE id = ANY(${sbxs})`;
  await pg`DELETE FROM templates WHERE id = ANY(${tpls})`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('warm skips templates the host warmed or holds on disk, and offers the rest', async () => {
  const onDisk = await hotTemplate('ondisk');
  const notOnDisk = await hotTemplate('absent');
  const warmed = await hotTemplate('warmed');
  const presentNoRootfs = await hotTemplate('norootfs');

  const { status, body } = await beat({
    templatePresence: {
      templates: [
        { name: dirOf[onDisk], hasRootfs: true, sizeBytes: 1 },
        { name: dirOf[presentNoRootfs], hasRootfs: false, sizeBytes: 1 },
        // Noise the old code also had to walk past.
        ...Array.from({ length: 200 }, (_, i) => ({ name: `noise-${i}`, hasRootfs: true, sizeBytes: 1 })),
      ],
      casChunksCount: 0, casChunksBytes: 0, kernelPresent: true,
    },
    warmedTemplates: [warmed],
  });
  expect(status, JSON.stringify(body)).toBe(200);
  const offered = new Set((body.warm ?? []).map((w: any) => w.templateId));
  expect(offered.has(onDisk)).toBe(false);
  expect(offered.has(warmed)).toBe(false);
  expect(offered.has(notOnDisk)).toBe(true);
  expect(offered.has(presentNoRootfs)).toBe(true);
  const w = (body.warm as any[]).find((x) => x.templateId === notOnDisk);
  expect(w.manifestS3Key).toBe(`it/templates/${notOnDisk}/manifest.json`);
  expect(w.totalSizeBytes).toBe(1048576);
});

dbTest('a beat keeps keys other writers set, and stores templatePresence only when it carries one', async () => {
  // Another writer's key (cordons, probation, edgeOk… all merge with ||).
  await pg!`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"cordoned":"true","cordonReason":"it"}'::jsonb WHERE id = ${hostId}`;

  const presence = {
    templates: [{ name: 'kept-dir', hasRootfs: true, sizeBytes: 7 }],
    casChunksCount: 1, casChunksBytes: 2, kernelPresent: true,
  };
  expect((await beat({ templatePresence: presence, cpuUsedPct: 12.5 })).status).toBe(200);
  let [row] = await pg!`SELECT metadata FROM hosts WHERE id = ${hostId}`;
  expect(row.metadata.cordoned).toBe('true');
  expect(row.metadata.cordonReason).toBe('it');
  expect(row.metadata.templatePresence.templates).toEqual(presence.templates);
  expect(typeof row.metadata.templatePresenceAt).toBe('string');

  // A beat without templatePresence leaves the stored one alone.
  expect((await beat({ cpuUsedPct: 30 })).status).toBe(200);
  [row] = await pg!`SELECT metadata FROM hosts WHERE id = ${hostId}`;
  expect(row.metadata.templatePresence.templates).toEqual(presence.templates);
  expect(row.metadata.cordoned).toBe('true');

  // A changed presence replaces it.
  const next = { ...presence, templates: [{ name: 'other-dir', hasRootfs: false, sizeBytes: 9 }] };
  expect((await beat({ templatePresence: next })).status).toBe(200);
  [row] = await pg!`SELECT metadata FROM hosts WHERE id = ${hostId}`;
  expect(row.metadata.templatePresence.templates).toEqual(next.templates);
  expect(row.metadata.cordonReason).toBe('it');
});

dbTest('forkKeepMemoryV is stored from the beat, and an agent rolled back past it retracts it', async () => {
  expect((await beat({ cpuUsedPct: 5, volV: 1, forkKeepMemoryV: 1 })).status).toBe(200);
  let [row] = await pg!`SELECT metadata FROM hosts WHERE id = ${hostId}`;
  expect(row.metadata.forkKeepMemoryV).toBe(1);
  // An agent that sends volV but not forkKeepMemoryV predates keepForkMemory.
  expect((await beat({ cpuUsedPct: 5, volV: 1 })).status).toBe(200);
  [row] = await pg!`SELECT metadata FROM hosts WHERE id = ${hostId}`;
  expect(row.metadata).not.toHaveProperty('forkKeepMemoryV');
});

dbTest('durableSnapshotsV is stored from the beat, and an agent rolled back past it retracts it', async () => {
  // The CP marks a snapshot durable only on a host that says it keeps such dirs (snapshotsDurable.ts).
  expect((await beat({ cpuUsedPct: 5, volV: 1, durableSnapshotsV: 1 })).status).toBe(200);
  let [row] = await pg!`SELECT metadata FROM hosts WHERE id = ${hostId}`;
  expect(row.metadata.durableSnapshotsV).toBe(1);
  expect((await beat({ cpuUsedPct: 5, volV: 1 })).status).toBe(200);
  [row] = await pg!`SELECT metadata FROM hosts WHERE id = ${hostId}`;
  expect(row.metadata).not.toHaveProperty('durableSnapshotsV');
});
