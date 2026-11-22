// DELETE /v1/templates/:id sends template.evict (and cas.gc, and for a
// stateful template drop_snapshot) to every ready host. For a build no host
// ever worked on (cancelled or failed before pickup: never ready, no CAS
// manifest, no /build-logs post) there is nothing on any host, so nothing is
// sent and the rootfs-sharer scan is not run. The DB is a stub.
import { test, expect, mock } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';

const dialect = new PgDialect();
const text = (q: any): string => { try { return dialect.sqlToQuery(q).sql; } catch { return ''; } };

let tplRow: any = null;
const executed: string[] = [];
const dbMock: any = {
  execute: async (q: any) => {
    const t = text(q);
    executed.push(t);
    if (/FROM "hosts" WHERE state = 'ready'/.test(t)) return [{ id: 'host_1' }, { id: 'host_2' }, { id: 'host_3' }];
    if (t.includes('count(*)')) return [{ count: 0 }];
    return [];
  },
  select: () => {
    const b: any = { from() { return b; }, where() { return b; }, limit() { return Promise.resolve(tplRow ? [tplRow] : []); } };
    return b;
  },
  update: () => ({ set: () => ({ where: () => ({ returning: async () => [], then: (r: any, j: any) => Promise.resolve(undefined).then(r, j) }) }) }),
  insert: () => ({ values: () => ({ onConflictDoNothing: async () => undefined, catch: () => undefined, then: (r: any) => Promise.resolve(undefined).then(r) }) }),
  transaction: async (fn: any) => fn(dbMock),
};
mock.module('../db/client', () => ({ db: dbMock, sql: {}, url: '' }));
const enqueued: Array<{ hostId: string; op: string }> = [];
// Each enqueue takes a tick, like the round trips it stands for; `inFlight`
// records how many were waiting at once.
let inFlight = 0, maxInFlight = 0;
mock.module('../hostCommandPolicy', () => ({
  enqueueHostCommand: async (a: any) => {
    enqueued.push({ hostId: a.hostId, op: a.op });
    maxInFlight = Math.max(maxInFlight, ++inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    return 'cmd_test';
  },
  policyFor: () => ({}),
}));

const { Hono } = await import('hono');
const { templatesRoute } = await import('./templates');
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: 'org_a', apiKeyId: 'key_a' }); await next(); });
app.route('/', templatesRoute);

const base = {
  id: 'tpl_01HXYZABCDEF', orgId: 'org_a', name: 'img', region: null, capture: 'stateful',
  rootfsPath: '/var/platinum/data/templates/org_a__img/rootfs.ext4',
  manifestS3Key: null, buildLastHeartbeatAt: null, buildLastOutputAt: null,
};
const del = async (row: any) => {
  tplRow = row; enqueued.length = 0; executed.length = 0; maxInFlight = 0;
  const r = await app.request(`/${row.id}`, { method: 'DELETE' });
  expect(r.status).toBe(200);
  expect(((await r.json()) as any).state).toBe('deprecated');
};

test('a build cancelled or failed before any host picked it up: nothing is sent to the fleet', async () => {
  for (const state of ['failed', 'building']) {
    await del({ ...base, state });
    expect(enqueued).toEqual([]);
    expect(executed.some((t) => t.includes('rootfs_path LIKE'))).toBe(false);
    expect(executed.some((t) => /FROM "hosts"/.test(t))).toBe(false);
  }
});

test('a build a host worked on, or one with a CAS manifest, is still evicted everywhere', async () => {
  const worked = [
    { ...base, state: 'failed', buildLastHeartbeatAt: new Date() },
    { ...base, state: 'failed', buildLastOutputAt: new Date() },
    { ...base, state: 'failed', manifestS3Key: 'templates/x/manifest.json' },
  ];
  for (const row of worked) {
    await del(row);
    const evicts = enqueued.filter((e) => e.op === 'template.evict').map((e) => e.hostId).sort();
    expect(evicts).toEqual(['host_1', 'host_2', 'host_3']);
    expect(enqueued.filter((e) => e.op === 'cas.gc').length).toBe(3);
  }
});

test('a ready template: evict, cas.gc and drop_snapshot reach every host as before', async () => {
  await del({ ...base, state: 'ready', manifestS3Key: 'templates/x/manifest.json', buildLastOutputAt: new Date() });
  const ops = (op: string) => enqueued.filter((e) => e.op === op).length;
  expect(ops('template.evict')).toBe(3);
  expect(ops('cas.gc')).toBe(3);
  expect(ops('template.drop_snapshot')).toBe(3);
  expect(executed.some((t) => t.includes('rootfs_path LIKE'))).toBe(true);
});

test('the hosts are sent their commands together, not one host after another', async () => {
  // Prod 2026-11-19: queued host by host, two round trips an enqueue, a delete
  // took up to 10.6 s. Three hosts: their evicts (and drop_snapshots) are in
  // flight at once, and on each host the evict still precedes its cas.gc.
  await del({ ...base, state: 'ready', manifestS3Key: 'templates/x/manifest.json', buildLastOutputAt: new Date() });
  expect(maxInFlight).toBeGreaterThanOrEqual(3);
  for (const h of ['host_1', 'host_2', 'host_3']) {
    const mine = enqueued.filter((e) => e.hostId === h && e.op !== 'template.drop_snapshot').map((e) => e.op);
    expect(mine).toEqual(['template.evict', 'cas.gc']);
  }
});
