// KRTX-6012: a killed Cloud Hypervisor that has not exited is reported on the
// heartbeat as a host event. It must stay a non-paging warn: vold's orphan
// reaper usually frees the held I/O within a minute, and alert-cron owns the
// page once a stuck exit stays past CH_STUCK_EXIT_CRIT_MIN. Real route and
// migrated Postgres; no live hypervisor or error-tracker write.
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { makeHost } from '../test/factories';
import { hostsRoute } from './hosts';
import { shouldCapture } from '../hostEvents';

let pg: ReturnType<typeof intPg>;
let host = '';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { orgId: 'org_admin', role: 'host', hostId: host, scopes: ['host:*'] });
  await next();
});
app.route('/', hostsRoute);

const entry = {
  sandboxId: 'sbx_01M64RYV0QDVE3BRDBB8D05EBA',
  pid: 1860678,
  since: '2026-10-30T17:37:18Z',
  wchan: 'submit_bio_wait',
  threadsInD: 4,
};
const beat = () => app.request(`/${host}/heartbeat`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ cpuUsedPct: 1, chStuckExits: [entry], wedgedSandboxes: [entry.sandboxId] }),
});
async function events() {
  for (let i = 0; i < 50; i++) {
    const rows = await pg`SELECT sandbox_id, kind, severity, message, context FROM host_events WHERE host_id = ${host} AND kind = 'ch_stuck_exit'`;
    if (rows.length) return rows;
    await Bun.sleep(20);
  }
  return [];
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(); host = await makeHost(pg);
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_events WHERE host_id = ${host}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await pg.end();
});

describe('ch_stuck_exit heartbeat event', () => {
  dbTest('a stuck CH exit is a non-paging warn and does not page Better Stack', async () => {
    const res = await beat();
    expect(res.status, await res.clone().text()).toBe(200);
    const rows = await events();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      sandbox_id: entry.sandboxId,
      kind: 'ch_stuck_exit',
      severity: 'warn',
      message: `cloud-hypervisor pid ${entry.pid} has not exited since ${entry.since} (${entry.threadsInD} threads in D, wchan ${entry.wchan}); its box starts elsewhere`,
    });
    expect(rows[0].context).toMatchObject(entry);
    expect(shouldCapture('ch_stuck_exit', rows[0].severity, Date.now(), entry.sandboxId).send).toBe(false);
    const [h] = await pg`SELECT metadata->'chStuckExits' AS exits FROM hosts WHERE id = ${host}`;
    expect(h.exits).toEqual([entry]);
  });
});
