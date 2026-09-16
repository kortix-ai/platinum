// The control plane names which of a host's stopped sandboxes may drop their
// local memory image: stopped long enough, and the push for THIS stop landed
// with complete refs. Anything else stays local.

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { hostsRoute } from './hosts';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', hostId = '', otherHostId = '', tplId = '';
const sbxIds: string[] = [];
let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', hostsRoute);

const ask = async (host: string, body: any = {}) => {
  currentAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: host, scopes: ['host:*'] };
  const res = await app.request(`/${host}/evictable-stop-snaps`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() as { ids: string[] } };
};

const gen = '1786663000123-0123456789abcdef0123456789abcdef';
async function stoppedBox(opts: { host?: string; stoppedAgoMin: number; pushed: 'fresh' | 'stale' | 'none' | 'partial'; state?: string }) {
  const id = await makeSandbox(pg!, { orgId, templateId: tplId, hostId: opts.host ?? hostId }, { state: opts.state ?? 'stopped' });
  sbxIds.push(id);
  const stoppedAt = new Date(Date.now() - opts.stoppedAgoMin * 60_000);
  await pg!`UPDATE sandboxes SET stopped_at = ${stoppedAt} WHERE id = ${id}`;
  if (opts.pushed !== 'none') {
    const uploadedAt = opts.pushed === 'stale' ? new Date(stoppedAt.getTime() - 60_000) : new Date(stoppedAt.getTime() + 30_000);
    const p = `snapshots/vms/${id}/generations/${gen}`;
    await pg!`UPDATE sandboxes SET
      snap_refs_uploaded_at = ${uploadedAt},
      snap_refs_rootfs_key = ${p + '/rootfs.manifest'}, snap_refs_rootfs_size = ${8 * 1024 ** 3},
      snap_refs_mem_key = ${p + '/memory.manifest'}, snap_refs_mem_size = ${opts.pushed === 'partial' ? 0 : 4 * 1024 ** 3},
      snap_refs_sidecar_key = ${opts.pushed === 'partial' ? null : p + '/sidecar.tar'}, snap_refs_sidecar_size = 4096,
      snap_refs_bucket = 'platinum-test',
      snap_refs_descriptor_key = ${p + '/resume-v2.json'}, snap_refs_descriptor_etag = 'etag', snap_refs_generation = ${gen}
      WHERE id = ${id}`;
  }
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg as any);
  tplId = await makeTemplate(pg as any);
  hostId = await makeHost(pg as any, { state: 'ready' });
  otherHostId = await makeHost(pg as any, { state: 'ready' });
});

afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${tplId}`;
  await pg`DELETE FROM hosts WHERE id IN ${pg([hostId, otherHostId])}`;
  await cleanupOrg(pg as any, orgId);
  await pg.end();
});

dbTest('offers only stopped-long-enough boxes whose push for THIS stop landed complete, oldest first, on this host', async () => {
  const old = await stoppedBox({ stoppedAgoMin: 600, pushed: 'fresh' });
  const older = await stoppedBox({ stoppedAgoMin: 900, pushed: 'fresh' });
  const recent = await stoppedBox({ stoppedAgoMin: 20, pushed: 'fresh' });
  const stale = await stoppedBox({ stoppedAgoMin: 600, pushed: 'stale' });
  const none = await stoppedBox({ stoppedAgoMin: 600, pushed: 'none' });
  const partial = await stoppedBox({ stoppedAgoMin: 600, pushed: 'partial' });
  const running = await stoppedBox({ stoppedAgoMin: 600, pushed: 'fresh', state: 'running' });
  const elsewhere = await stoppedBox({ stoppedAgoMin: 600, pushed: 'fresh', host: otherHostId });

  const { status, json } = await ask(hostId, { olderThanMin: 180, limit: 500 });
  expect(status).toBe(200);
  expect(json.ids).toEqual([older, old]);
  for (const id of [recent, stale, none, partial, running, elsewhere]) expect(json.ids).not.toContain(id);
});

dbTest('the age is the caller\'s, and the response is bounded', async () => {
  const { json } = await ask(hostId, { olderThanMin: 5, limit: 1 });
  expect(json.ids.length).toBe(1);
});

dbTest('a host cannot ask about another host', async () => {
  currentAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId, scopes: ['host:*'] };
  const res = await app.request(`/${otherHostId}/evictable-stop-snaps`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  expect(res.status).toBeGreaterThanOrEqual(400);
});

dbTest('refs bound to the current stop epoch are offered even after a stopped_at restamp; a consumed epoch is not', async () => {
  const token = 'cmd_01KZQFF8GS0000000000EVICT1';
  const restamped = await stoppedBox({ stoppedAgoMin: 600, pushed: 'stale' });
  const ran = await stoppedBox({ stoppedAgoMin: 600, pushed: 'stale' });
  const otherEpoch = await stoppedBox({ stoppedAgoMin: 600, pushed: 'stale' });
  await pg!`UPDATE sandboxes SET snap_capture_token = ${token}, snap_refs_capture_token = ${token} WHERE id = ${restamped}`;
  await pg!`UPDATE sandboxes SET snap_capture_token = ${token}, snap_refs_capture_token = ${'ran:' + token} WHERE id = ${ran}`;
  await pg!`UPDATE sandboxes SET snap_capture_token = ${token}, snap_refs_capture_token = 'cmd_01KZQFF8GS0000000000EVICT0' WHERE id = ${otherEpoch}`;

  const { status, json } = await ask(hostId, { olderThanMin: 180, limit: 500 });
  expect(status).toBe(200);
  expect(json.ids).toContain(restamped);
  expect(json.ids).not.toContain(ran);
  expect(json.ids).not.toContain(otherEpoch);
});
