// A host must never promote itself out of a state an operator set — and the
// check must be ATOMIC, not a read followed by a write.
//
// host-agent posts {"state":"ready"} at the end of runSelfTestAndMarkReady,
// which runs on every process start. So a reboot, a crash-loop recovery, or a
// routine fleet host-roll all try to promote the host. Measured on the dev
// fleet: quarantine a host, `systemctl restart platinum-host-agent`, and the row
// was 'ready' twelve seconds later with no operator action.
//
// Guarding it with SELECT-then-UPDATE is not enough. An operator quarantine that
// commits between those two statements is still clobbered by the UPDATE, which
// is the same bug wearing a smaller window. The predicate has to travel in the
// WHERE clause so the database decides.
//
// The concurrency case at the bottom is the one that discriminates: it asserts
// an invariant that a two-statement implementation cannot hold. Quarantine is an
// unconditional write, so whichever order the two land in, the row MUST end up
// 'quarantined' — if the promote lands second it is filtered by its own WHERE,
// and if it lands first the quarantine overwrites it. A SELECT-then-UPDATE
// version instead reads 'ready', waits, and writes 'ready' over the committed
// quarantine. Running it repeatedly makes that interleaving show up.
//
// These run against real Postgres through the real route, so the conditional
// UPDATE itself is exercised rather than a paraphrase of it.

import { expect, beforeAll, afterAll, afterEach } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { hostsRoute } from './hosts';
import { clusterRoute } from './cluster';

let pg: ReturnType<typeof postgres> | null = null;
const HOST = 'host_opstate_int_test';

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((err: any, c: any) => c.json({ error: String(err?.message ?? err) }, 500));
app.route('/', hostsRoute);

// The operator's own route, mounted separately: /internal/hosts/:id/state is
// pinned to the host itself by hostSelfGuard, so a human never reaches it.
const adminApp = new Hono<{ Variables: { auth: any } }>();
adminApp.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
adminApp.route('/', clusterRoute);

const AS_HOST = { orgId: 'org_admin', apiKeyId: 'key_h', role: 'host', hostId: HOST, scopes: ['host:*'] };
const AS_ADMIN = { orgId: 'org_admin', apiKeyId: null, role: 'admin' };

const setState = async (p: any, state: string, owner = 'operator') => {
  await p`UPDATE hosts SET state = ${state}, state_owner = ${owner} WHERE id = ${HOST}`;
};
const readState = async (p: any): Promise<{ state: string; owner: string }> => {
  const [r] = await p`SELECT state, state_owner FROM hosts WHERE id = ${HOST}`;
  return { state: r?.state as string, owner: r?.state_owner as string };
};
const postState = (auth: any, state: string, id = HOST) => {
  currentAuth = auth;
  return app.request(`/${id}/state`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ state }),
  });
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb,
                              disk_total_gb, last_heartbeat, created_at)
           VALUES (${HOST}, 'test-dc', 'tz', '203.0.113.61', 'ready', 8, 16384, 500, now(), now())`;
});

afterAll(async () => {
  if (pg) { await pg`DELETE FROM hosts WHERE id = ${HOST}`; await pg.end(); }
});

afterEach(async () => { if (pg) await setState(pg, 'ready', 'system'); });

dbTest('a host cannot promote itself out of quarantined', async () => {
  await setState(pg, 'quarantined');
  const res = await postState(AS_HOST, 'ready');
  expect(res.status).toBe(200);
  expect(await readState(pg)).toEqual({ state: 'quarantined', owner: 'operator' });
  expect((await res.json() as any).state).toBe('quarantined');
});

dbTest('a host cannot promote itself out of draining', async () => {
  await setState(pg, 'draining');
  await postState(AS_HOST, 'ready');
  expect(await readState(pg)).toEqual({ state: 'draining', owner: 'operator' });
});

dbTest('a host CAN still recover itself from lost', async () => {
  // The automatic state must stay automatically revertable, or a host that
  // merely lost its network never comes back without a human.
  await setState(pg, 'lost', 'system');
  await postState(AS_HOST, 'ready');
  expect(await readState(pg)).toEqual({ state: 'ready', owner: 'system' });
});

dbTest('an agent capability quarantine owns and can heal itself', async () => {
  await setState(pg, 'ready', 'system');
  await postState(AS_HOST, 'quarantined');
  expect(await readState(pg)).toEqual({ state: 'quarantined', owner: 'agent' });
  await postState(AS_HOST, 'ready');
  expect(await readState(pg)).toEqual({ state: 'ready', owner: 'system' });
});

dbTest('an agent quarantine cannot steal an operator cordon', async () => {
  await setState(pg, 'quarantined', 'operator');
  const res = await postState(AS_HOST, 'quarantined');
  expect(res.status).toBe(200);
  expect(await readState(pg)).toEqual({ state: 'quarantined', owner: 'operator' });
  expect((await res.json() as any).ignored).toBe('operator-set state preserved');
});

dbTest('a host credential cannot aim the promotion at another host', async () => {
  // hostSelfGuard pins every call on this route to the caller's own id, so the
  // guard above is the second line of defence, not the first.
  const res = await postState(AS_HOST, 'ready', 'host_opstate_some_other_box');
  expect(res.status).toBe(403);
});

dbTest('a promotion from a host whose row was deleted is a 404', async () => {
  // The reachable no-row case: an operator decommissions the box while its agent
  // is still running, and the agent's next self-test posts ready.
  await pg!`DELETE FROM hosts WHERE id = ${HOST}`;
  const res = await postState(AS_HOST, 'ready');
  expect(res.status).toBe(404);
  await pg!`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb,
                               disk_total_gb, last_heartbeat, created_at)
            VALUES (${HOST}, 'test-dc', 'tz', '203.0.113.61', 'ready', 8, 16384, 500, now(), now())`;
});

dbTest('the operator route still un-quarantines and drains unconditionally', async () => {
  // The human's path is clusterRoute, and it must stay unconditional — it is the
  // only way back out of quarantine.
  await setState(pg, 'quarantined');
  currentAuth = AS_ADMIN;
  const up = await adminApp.request(`/hosts/${HOST}/state`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ state: 'ready' }),
  });
  expect(up.status).toBe(200);
  expect(await readState(pg)).toEqual({ state: 'ready', owner: 'operator' });

  const dr = await adminApp.request(`/hosts/${HOST}/state`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ state: 'draining' }),
  });
  expect(dr.status).toBe(200);
  expect(await readState(pg)).toEqual({ state: 'draining', owner: 'operator' });
});

dbTest('promotion is idempotent on an already-ready host', async () => {
  await setState(pg, 'ready', 'system');
  const res = await postState(AS_HOST, 'ready');
  expect(res.status).toBe(200);
  expect(await readState(pg)).toEqual({ state: 'ready', owner: 'system' });
});

dbTest('a quarantine racing a self-promotion is never lost', async () => {
  // The discriminating case. Quarantine is an unconditional write and the
  // promotion is conditional, so no interleaving can end on 'ready':
  //   quarantine first -> promotion's WHERE excludes it
  //   quarantine second -> it overwrites whatever the promotion wrote
  // A SELECT-then-UPDATE guard breaks exactly here, reading 'ready' before the
  // quarantine commits and writing 'ready' after it. One round is not enough to
  // hit that window reliably, so this runs many.
  const ROUNDS = 60;
  const violations: number[] = [];
  for (let i = 0; i < ROUNDS; i++) {
    await setState(pg, 'ready', 'system');
    await Promise.all([
      postState(AS_HOST, 'ready'),
      pg!`UPDATE hosts SET state = 'quarantined', state_owner = 'operator' WHERE id = ${HOST}`,
    ]);
    if ((await readState(pg)).state !== 'quarantined') violations.push(i);
  }
  expect(violations).toEqual([]);
});

dbTest('an operator cordon racing an agent quarantine always owns the result', async () => {
  // The agent demotion is conditional for the same reason promotion is: if a
  // human cordon commits first it must not be relabelled as agent-owned and
  // subsequently auto-cleared. If the agent commits first, the unconditional
  // operator write lands last and takes ownership.
  const ROUNDS = 60;
  const violations: number[] = [];
  for (let i = 0; i < ROUNDS; i++) {
    await setState(pg, 'ready', 'system');
    await Promise.all([
      postState(AS_HOST, 'quarantined'),
      pg!`UPDATE hosts SET state = 'quarantined', state_owner = 'operator' WHERE id = ${HOST}`,
    ]);
    const current = await readState(pg);
    if (current.state !== 'quarantined' || current.owner !== 'operator') violations.push(i);
  }
  expect(violations).toEqual([]);
});
