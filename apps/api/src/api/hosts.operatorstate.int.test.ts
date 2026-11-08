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

const setState = async (p: any, state: string) => {
  await p`UPDATE hosts SET state = ${state} WHERE id = ${HOST}`;
};
const readState = async (p: any): Promise<string> => {
  const [r] = await p`SELECT state FROM hosts WHERE id = ${HOST}`;
  return r?.state as string;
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
                              disk_total_gb, last_heartbeat, created_at, metadata)
           VALUES (${HOST}, 'test-dc', 'tz', '203.0.113.61', 'ready', 8, 16384, 500, now(), now(), '{"volChunkV":3}'::jsonb)`;
});

afterAll(async () => {
  if (pg) { await pg`DELETE FROM hosts WHERE id = ${HOST}`; await pg.end(); }
});

afterEach(async () => { if (pg) await setState(pg, 'ready'); });

dbTest('a host cannot promote itself out of quarantined', async () => {
  await setState(pg, 'quarantined');
  const res = await postState(AS_HOST, 'ready');
  expect(res.status).toBe(200);
  expect(await readState(pg)).toBe('quarantined');
  expect((await res.json() as any).state).toBe('quarantined');
});

dbTest('a host cannot promote itself out of draining', async () => {
  await setState(pg, 'draining');
  await postState(AS_HOST, 'ready');
  expect(await readState(pg)).toBe('draining');
});

dbTest('a host CAN still recover itself from lost', async () => {
  // The automatic state must stay automatically revertable, or a host that
  // merely lost its network never comes back without a human.
  await setState(pg, 'lost');
  await postState(AS_HOST, 'ready');
  expect(await readState(pg)).toBe('ready');
});

dbTest('a host can still DEGRADE itself while quarantined or ready', async () => {
  // The capability probe self-quarantines; gating that would hide a sick host.
  await setState(pg, 'ready');
  await postState(AS_HOST, 'quarantined');
  expect(await readState(pg)).toBe('quarantined');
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
                               disk_total_gb, last_heartbeat, created_at, metadata)
            VALUES (${HOST}, 'test-dc', 'tz', '203.0.113.61', 'ready', 8, 16384, 500, now(), now(), '{"volChunkV":3}'::jsonb)`;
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
  expect(await readState(pg)).toBe('ready');

  const dr = await adminApp.request(`/hosts/${HOST}/state`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ state: 'draining' }),
  });
  expect(dr.status).toBe(200);
  expect(await readState(pg)).toBe('draining');
});

dbTest('promotion is idempotent on an already-ready host', async () => {
  await setState(pg, 'ready');
  const res = await postState(AS_HOST, 'ready');
  expect(res.status).toBe(200);
  expect(await readState(pg)).toBe('ready');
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
    await setState(pg, 'ready');
    await Promise.all([
      postState(AS_HOST, 'ready'),
      pg!`UPDATE hosts SET state = 'quarantined' WHERE id = ${HOST}`,
    ]);
    if ((await readState(pg)) !== 'quarantined') violations.push(i);
  }
  expect(violations).toEqual([]);
});

// The capability probe quarantines a host on a runtime failure (a full data
// disk fails its write test) and posts ready once the probe passes again. That
// quarantine is the host's own, so the host may lift it; before, it stuck until
// a human noticed, which turned a transient ENOSPC into a lost host.
const readMeta = async (p: any) => {
  const [r] = await p`SELECT metadata FROM hosts WHERE id = ${HOST}`;
  return (r?.metadata ?? {}) as Record<string, unknown>;
};

dbTest('a host lifts its own quarantine once it recovers', async () => {
  await setState(pg, 'ready');
  await postState(AS_HOST, 'quarantined');
  expect(await readState(pg)).toBe('quarantined');
  const res = await postState(AS_HOST, 'ready');
  expect((await res.json() as any).state).toBe('ready');
  expect(await readState(pg)).toBe('ready');
  expect((await readMeta(pg)).selfQuarantined).toBeUndefined();
});

dbTest('an operator quarantine over a self-quarantine stays sticky', async () => {
  await setState(pg, 'ready');
  await postState(AS_HOST, 'quarantined');
  currentAuth = AS_ADMIN;
  await adminApp.request(`/hosts/${HOST}/state`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ state: 'quarantined' }),
  });
  await postState(AS_HOST, 'ready');
  expect(await readState(pg)).toBe('quarantined');
});

dbTest('a self-quarantine is never a way out of an operator state', async () => {
  // A drain is not converted into a quarantine either: it stays the operator's
  // drain (hostState.ts HOST_REPORTED_TRANSITIONS.quarantined).
  for (const held of ['draining', 'quarantined']) {
    await setState(pg, held);
    await postState(AS_HOST, 'quarantined');
    await postState(AS_HOST, 'ready');
    expect({ held, state: await readState(pg) }).toEqual({ held, state: held });
  }
});
