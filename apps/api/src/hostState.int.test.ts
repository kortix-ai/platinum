// An operator's state survives the host going silent, and the host's own
// credential can only make the moves hostState.ts allows.
//
// Before: a quarantined or draining host that went silent for 5 minutes was
// demoted to 'lost' (correct), and its next heartbeat wrote
// CASE WHEN state = 'lost' THEN 'ready' (wrong): a box quarantined for an RMA
// rejoined scheduling the moment it was powered back on, with no operator
// action. Separately, POST /internal/hosts/:id/state let the host credential set
// its own row to 'draining' or 'gone', and a self-quarantine overwrote 'gone'.
//
// Runs the real demoteSilentHosts() and the real heartbeat and /state routes
// against real Postgres.

import { expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { demoteSilentHosts } from './reconciler';
import { hostsRoute } from './api/hosts';

let pg: ReturnType<typeof postgres> | null = null;
const PREFIX = 'host_hoststate_';
const H = `${PREFIX}a`;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { orgId: 'org_admin', apiKeyId: 'key_h', role: 'host', hostId: H, scopes: ['host:*'] });
  await next();
});
app.onError((err: any, c: any) => c.json({ error: String(err?.message ?? err) }, 500));
app.route('/', hostsRoute);

async function seed(state: string, opts: { silent?: boolean; metadata?: Record<string, unknown> } = {}) {
  await pg!`DELETE FROM hosts WHERE id = ${H}`;
  await pg!`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb,
                               disk_total_gb, last_heartbeat, created_at, metadata)
            VALUES (${H}, 'test-dc', 'tz', '203.0.113.91', ${state}, 8, 16384, 500,
                    NOW() - (${opts.silent ? 30 : 0} * INTERVAL '1 minute'), NOW() - INTERVAL '1 day',
                    ${pg!.json((opts.metadata ?? {}) as any)})`;
}
const row = async () => {
  const [r] = await pg!`SELECT state, metadata FROM hosts WHERE id = ${H}`;
  return r as { state: string; metadata: any };
};
const beat = () => app.request(`/${H}/heartbeat`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
});
const post = (state: string) => app.request(`/${H}/state`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ state }),
});
const goSilent = async () => {
  await pg!`UPDATE hosts SET last_heartbeat = NOW() - INTERVAL '30 minutes' WHERE id = ${H}`;
};

const clean = async () => {
  await pg!`DELETE FROM host_events WHERE host_id LIKE ${PREFIX + '%'}`;
  await pg!`DELETE FROM hosts WHERE id LIKE ${PREFIX + '%'}`;
};

beforeAll(async () => { if (DB_READY) pg = intPg(); });
afterAll(async () => { if (pg) { await clean(); await pg.end(); } });
beforeEach(async () => {
  if (!pg) return;
  await clean();
  // Same parking as reconciler.installstate.int: keep the fleet-blackout guard
  // from seeing other suites' rows. 'lost' counts for neither side of it.
  await pg`UPDATE hosts SET state = 'lost' WHERE id NOT LIKE ${PREFIX + '%'} AND state != 'lost'`;
});

for (const held of ['quarantined', 'draining']) {
  dbTest(`a ${held} host that goes silent comes back ${held}, not ready`, async () => {
    await seed(held, { silent: true });
    await demoteSilentHosts();
    // 'lost' is still what the fleet sees while it is away: alerting, failover
    // and status counting key on it.
    expect((await row()).state).toBe('lost');
    expect((await beat()).status).toBe(200);
    expect((await row()).state).toBe(held);
  });
}

dbTest('a ready host that goes silent still comes back ready', async () => {
  await seed('ready', { silent: true });
  await demoteSilentHosts();
  expect((await row()).state).toBe('lost');
  await beat();
  expect((await row()).state).toBe('ready');
});

dbTest('a released quarantine is not resurrected by a later spell in lost', async () => {
  await seed('quarantined', { silent: true });
  await demoteSilentHosts();
  await beat();
  expect((await row()).state).toBe('quarantined');
  // The operator releases it; later it goes silent from 'ready'.
  await pg!`UPDATE hosts SET state = 'ready' WHERE id = ${H}`;
  await goSilent();
  await demoteSilentHosts();
  expect((await row()).state).toBe('lost');
  await beat();
  expect((await row()).state).toBe('ready');
});

dbTest('a self-test after power-on cannot promote a host lost from quarantine', async () => {
  // The RMA path: the box is powered back on, the agent restarts, and its
  // self-test posts ready before (or racing) its first heartbeat.
  await seed('quarantined', { silent: true });
  await demoteSilentHosts();
  const res = await post('ready');
  expect(res.status).toBe(200);
  expect((await row()).state).toBe('lost');
  await beat();
  expect((await row()).state).toBe('quarantined');
});

dbTest("a host's OWN quarantine survives lost and it may still lift it", async () => {
  await seed('quarantined', { silent: true, metadata: { selfQuarantined: true } });
  await demoteSilentHosts();
  await beat();
  expect((await row()).state).toBe('quarantined');
  await post('ready');
  expect((await row()).state).toBe('ready');
});

dbTest('a host can recover itself from a plain lost via its self-test', async () => {
  await seed('ready', { silent: true });
  await demoteSilentHosts();
  await post('ready');
  expect((await row()).state).toBe('ready');
});

for (const target of ['gone', 'draining']) {
  dbTest(`a host credential cannot set its own row to ${target}`, async () => {
    await seed('ready');
    const res = await post(target);
    expect(res.status).toBe(403);
    expect((await row()).state).toBe('ready');
  });
}

dbTest('a self-quarantine does not resurrect a retired host', async () => {
  await seed('gone');
  const res = await post('quarantined');
  expect(res.status).toBe(409);
  expect((await row()).state).toBe('gone');
});

dbTest("a self-quarantine does not override an operator's drain", async () => {
  await seed('draining');
  const res = await post('quarantined');
  expect(res.status).toBe(409);
  const r = await row();
  expect(r.state).toBe('draining');
  expect(r.metadata?.selfQuarantined).toBeUndefined();
});

dbTest('a self-test does not resurrect a retired host', async () => {
  await seed('gone');
  await post('ready');
  expect((await row()).state).toBe('gone');
});

dbTest('a ready host may still quarantine itself, and lift it', async () => {
  await seed('ready');
  expect((await post('quarantined')).status).toBe(200);
  const r = await row();
  expect(r.state).toBe('quarantined');
  expect(r.metadata?.selfQuarantined).toBe(true);
  await post('ready');
  expect((await row()).state).toBe('ready');
});

dbTest("re-posting quarantined over an operator's quarantine keeps it the operator's", async () => {
  await seed('quarantined');
  expect((await post('quarantined')).status).toBe(200);
  await post('ready');
  expect((await row()).state).toBe('quarantined');
});
