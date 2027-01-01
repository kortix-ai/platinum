// A build auto-retry must be re-queued under a FRESH command id.
//
// The host-agent dedupes deliveries by command id (inflightCmds) and keeps each
// id for 30s AFTER completion, and its receipt-ack covers swallowed duplicates
// too. A retry re-queued under the SAME id was therefore redelivered inside
// that grace window, silently dropped, and acked — leaving the row stranded
// with nobody executing it until the 10-minute build-stall reaper failed the
// template. Observed on prod 2026-08-21 (cmd_01M0J1TMN76478RMMCCQ1ZG6NH):
// "auto-retry attempt=1/3" was the last line the build ever logged; the host
// never ran attempt 2, and the template died 20 minutes later as "stalled".
//
// Runs the real route against real Postgres so the asserted thing is the actual
// UPDATE — the id rotation, and what stays put when the budget is exhausted or
// the failure is terminal.

import { expect, beforeAll, afterAll, beforeEach, describe } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeHostCommand, cleanupOrg } from '../test/factories';
import { hostsRoute } from './hosts';
import { BUILD_MAX_ATTEMPTS } from '../buildRetry';
import { DEFAULT_HOST_BUILD_SLOTS } from '../buildOps';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let hostId = '';
let tplId = '';

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', hostsRoute);

const complete = (host: string, body: any) => {
  currentAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: host, scopes: ['host:*'] };
  return app.request(`/${host}/commands/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
};

const cmdRows = async () => pg!`
  SELECT id, status, attempts, picked_at, acked_at, finished_at, op
    FROM host_commands WHERE host_id = ${hostId} ORDER BY created_at`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg as any);
  hostId = await makeHost(pg as any, { state: 'ready' });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM templates WHERE org_id = ${orgId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg as any, orgId);
  await pg.end();
});

beforeEach(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  tplId = await makeTemplate(pg as any, { state: 'building' });
  await pg`UPDATE templates SET org_id = ${orgId} WHERE id = ${tplId}`;
});

dbTest('transient build failure rotates the command id and re-queues unpicked', async () => {
  const cmdId = await makeHostCommand(pg as any, { hostId, templateId: tplId }, {
    op: 'template.build_from_context', status: 'in_progress',
  });
  // The host had picked and acked the original delivery — the exact state a
  // same-id retry gets stuck in.
  await pg!`UPDATE host_commands SET picked_at = now(), acked_at = now() WHERE id = ${cmdId}`;

  const res = await complete(hostId, {
    commandId: cmdId, status: 'failed', errorMessage: 'podman build: exit status 1',
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ ok: true, retry: true, attempts: 1 });

  const rows = await cmdRows();
  expect(rows.length).toBe(1);
  const retry = rows[0] as any;
  // The rotation is the fix: a reused id is a delivery the host has already
  // seen, swallows, and acks — a fresh id is a new delivery by construction.
  expect(retry.id).not.toBe(cmdId);
  expect(retry.id.startsWith('cmd_')).toBe(true);
  expect(retry.op).toBe('template.build_from_context');
  expect(retry.status).toBe('pending');
  expect(retry.attempts).toBe(1);
  expect(retry.picked_at).toBeNull();
  expect(retry.acked_at).toBeNull();
  expect(retry.finished_at).toBeNull();
});

dbTest('every retry in the budget gets its own id; exhaustion finalizes in place', async () => {
  let currentId = await makeHostCommand(pg as any, { hostId, templateId: tplId }, {
    op: 'template.build_from_context', status: 'in_progress',
  });
  const seen = new Set<string>([currentId]);

  for (let attempt = 1; attempt < BUILD_MAX_ATTEMPTS; attempt++) {
    const res = await complete(hostId, {
      commandId: currentId, status: 'failed', errorMessage: 'podman build: exit status 1',
    });
    expect(await res.json()).toMatchObject({ retry: true, attempts: attempt });
    const [row] = (await cmdRows()) as any[];
    expect(seen.has(row.id)).toBe(false);
    seen.add(row.id);
    currentId = row.id;
  }

  // Budget spent: the final failure finalizes under the id it ran as.
  const res = await complete(hostId, {
    commandId: currentId, status: 'failed', errorMessage: 'podman build: exit status 1',
  });
  const body = (await res.json()) as any;
  expect(body.retry).toBeUndefined();
  const [row] = (await cmdRows()) as any[];
  expect(row.id).toBe(currentId);
  expect(row.status).toBe('failed');
  expect(row.finished_at).not.toBeNull();
});

dbTest('terminal failure does not rotate — it finalizes under the original id', async () => {
  const cmdId = await makeHostCommand(pg as any, { hostId, templateId: tplId }, {
    op: 'template.build_from_context', status: 'in_progress',
  });
  const res = await complete(hostId, {
    commandId: cmdId, status: 'failed', errorMessage: 'no space left on device',
  });
  const body = (await res.json()) as any;
  expect(body.retry).toBeUndefined();
  const [row] = (await cmdRows()) as any[];
  expect(row.id).toBe(cmdId);
  expect(row.status).toBe('failed');
});

dbTest('a benign failure (subject already gone) finalizes without burning retries', async () => {
  // The box stopped between enqueue and execution; the host correctly answers
  // "not running". Retrying sends the host another no-op — three of them in
  // ~2s once retries actually execute (2026-08-21). Benign = done, first try.
  const cmdId = await makeHostCommand(pg as any, { hostId, templateId: null }, {
    op: 'sandbox.backup', status: 'in_progress', maxAttempts: 3,
  });
  const res = await complete(hostId, {
    commandId: cmdId, status: 'failed',
    errorMessage: 'sandbox sbx_x not running on this host',
  });
  const body = (await res.json()) as any;
  expect(body.retry).toBeUndefined();
  const [row] = (await cmdRows()) as any[];
  expect(row.id).toBe(cmdId);
  expect(row.status).toBe('failed');
  expect(row.finished_at).not.toBeNull();
});

dbTest('an unfrozen-capture refusal records benign severity but STILL retries', async () => {
  // Severity-only benign: the torn capture's retry IS the heal, so unlike the
  // subject-gone races it must keep its retry budget — and it must not page.
  const cmdId = await makeHostCommand(pg as any, { hostId, templateId: null }, {
    op: 'sandbox.backup', status: 'in_progress', maxAttempts: 3,
  });
  const res = await complete(hostId, {
    commandId: cmdId, status: 'failed',
    errorMessage: 'backup rootfs integrity gate (unfrozen capture, retrying): refusing to upload /x: e2fsck corrected structural damage: Multiply-claimed block(s) in inode 7',
  });
  expect((await res.json() as any).retry).toBe(true);
  const [row] = (await cmdRows()) as any[];
  expect(row.id).not.toBe(cmdId);       // retried under a fresh id
  expect(row.status).toBe('pending');
  // The retry path records its OWN event for every op now (kind 'cmd_retry',
  // severity 'warn'), so that is the row this completion produces — the
  // post-transaction cmd_failed_benign writer is never reached on a retry,
  // which returns early. This assertion used to read `ORDER BY ts DESC LIMIT 1`
  // across the host and, because a non-build retry recorded nothing at all, was
  // silently matching the PREVIOUS test's cmd_failed_benign row. The load-
  // bearing half is unchanged and is what the test is named for: warn, so it
  // never pages (hostEvents.shouldCapture gates capture on 'error').
  // recordHostEvent is fire-and-forget by design, so poll for the row.
  let ev: any;
  for (let i = 0; i < 40 && !ev; i++) {
    [ev] = await pg!`SELECT kind, severity FROM host_events
                      WHERE host_id = ${hostId} AND kind = 'cmd_retry'
                      ORDER BY ts DESC LIMIT 1` as any[];
    if (!ev) await new Promise((r) => setTimeout(r, 25));
  }
  expect((ev as any).kind).toBe('cmd_retry');
  expect((ev as any).severity).toBe('warn');
});

dbTest('a stale duplicate complete for the ROTATED-AWAY id is a harmless no-op', async () => {
  const cmdId = await makeHostCommand(pg as any, { hostId, templateId: tplId }, {
    op: 'template.build_from_context', status: 'in_progress',
  });
  await complete(hostId, { commandId: cmdId, status: 'failed', errorMessage: 'podman build: exit status 1' });
  const [retry] = (await cmdRows()) as any[];

  // A duplicate completion for the old id (e.g. a second in-flight report from
  // the host) must not touch the re-queued retry row.
  const res = await complete(hostId, { commandId: cmdId, status: 'failed', errorMessage: 'podman build: exit status 1' });
  expect(res.status).toBe(200);
  const [after] = (await cmdRows()) as any[];
  expect(after.id).toBe(retry.id);
  expect(after.status).toBe('pending');
  expect(after.attempts).toBe(retry.attempts);
});

// The LAST attempt runs on another host. A retry re-queues on the host that
// just failed it, and that host then has a free slot, so the queue rebalance
// never moved it: a failure the host causes ran every attempt there.
describe('the final build retry', () => {
  const REGION = 'fr-par';
  const mine: string[] = [];
  const parked: string[] = [];
  const readyHost = async () => {
    const id = await makeHost(pg as any, { state: 'ready', region: REGION, lastHeartbeat: new Date() });
    mine.push(id);
    return id;
  };
  // Placement breaks ties at random: only this suite's hosts (or just `keep`)
  // are ready here.
  const isolate = async (...keep: string[]) => {
    const rows = await pg!`UPDATE hosts SET state = 'draining'
                            WHERE region = ${REGION} AND state = 'ready' AND NOT (id = ANY(${keep.length ? keep : mine})) RETURNING id`;
    for (const r of rows as any[]) parked.push(r.id);
  };
  const buildOn = async (src: string, attempts: number, name?: string) => {
    const tpl = await makeTemplate(pg as any, { state: 'building', hostId: src, region: REGION });
    await pg!`UPDATE templates SET org_id = ${orgId}, name = ${name ?? 'retry-move-' + tpl.slice(-8)} WHERE id = ${tpl}`;
    const cmd = await makeHostCommand(pg as any, { hostId: src, templateId: tpl }, {
      op: 'template.build_from_context', status: 'in_progress', attempts,
    });
    return { tpl, cmd };
  };
  const rowOf = async (tpl: string) => (await pg!`
    SELECT hc.id, hc.host_id, hc.status, hc.attempts, hc.picked_at, t.host_id AS tpl_host
      FROM host_commands hc JOIN templates t ON t.id = hc.payload->>'templateId'
     WHERE t.id = ${tpl}`)[0] as any;

  afterAll(async () => {
    if (!pg) return;
    if (parked.length) await pg`UPDATE hosts SET state = 'ready' WHERE id = ANY(${parked})`;
    await pg`DELETE FROM host_commands WHERE host_id = ANY(${mine})`;
    await pg`DELETE FROM host_events WHERE host_id = ANY(${mine})`;
    await pg`UPDATE templates SET host_id = NULL WHERE host_id = ANY(${mine})`;
    await pg`DELETE FROM hosts WHERE id = ANY(${mine})`;
  });

  dbTest('moves to another healthy host with a free slot; earlier ones stay', async () => {
    const src = await readyHost();
    const other = await readyHost();
    await isolate();

    // Attempt 2 keeps the source host's layer cache.
    const first = await buildOn(src, 0);
    expect(await (await complete(src, { commandId: first.cmd, status: 'failed', errorMessage: 'podman build: exit status 1' })).json())
      .toMatchObject({ retry: true, attempts: 1 });
    expect((await rowOf(first.tpl)).host_id).toBe(src);

    const last = await buildOn(src, BUILD_MAX_ATTEMPTS - 2);
    const res = await complete(src, { commandId: last.cmd, status: 'failed', errorMessage: 'podman build: exit status 1' });
    expect(await res.json()).toMatchObject({ retry: true, attempts: BUILD_MAX_ATTEMPTS - 1 });
    const moved = await rowOf(last.tpl);
    expect(moved.id).not.toBe(last.cmd);
    expect(moved.host_id).toBe(other);
    expect(moved.tpl_host).toBe(other);
    expect(moved.status).toBe('pending');
    expect(moved.picked_at).toBeNull();

    // A duplicate report of the old id from the source changes nothing.
    const dup = await complete(src, { commandId: last.cmd, status: 'failed', errorMessage: 'podman build: exit status 1' });
    expect(await dup.json()).toMatchObject({ ok: true });
    expect(await rowOf(last.tpl)).toEqual(moved);
  });

  // jsonb refuses half an emoji: the move was undone, at every resend, and the
  // build stayed where it was until it was given up as stalled.
  dbTest('moves also when what is kept of the error ends inside an emoji', async () => {
    const src = await readyHost();
    const other = await readyHost();
    await isolate(src, other);
    const last = await buildOn(src, BUILD_MAX_ATTEMPTS - 2);
    const said = `podman build: exit status 1: ${'x'.repeat(270)}`;
    const res = await complete(src, { commandId: last.cmd, status: 'failed', errorMessage: `${said}😀 and more` });
    expect(await res.json()).toMatchObject({ retry: true, attempts: BUILD_MAX_ATTEMPTS - 1 });
    const moved = await rowOf(last.tpl);
    expect(moved.host_id).toBe(other);
    const [row] = await pg!`SELECT payload->'retryMovedFrom' AS moved, error_message FROM host_commands WHERE id = ${moved.id}`;
    expect(row).toEqual({ moved: { hostId: src, err: `${said}\ufffd` }, error_message: `${said}😀 and more` });
    // The retry's own line in the timeline keeps the same cut.
    let told: any;
    for (let i = 0; !told && i < 100; i++, await Bun.sleep(20)) [told] = await pg!`SELECT context->>'reason' AS reason FROM host_events WHERE host_id = ${src} AND kind = 'build_retry'`;
    expect(told?.reason).toBe(`${said}\ufffd`);
  });

  dbTest('stays on the source when no other host has a free slot', async () => {
    const src = await readyHost();
    await isolate();
    // The other hosts this suite made are full.
    for (const h of mine.filter((h) => h !== src)) {
      for (let i = 0; i < DEFAULT_HOST_BUILD_SLOTS; i++) await buildOn(h, 0).then(({ cmd }) => cmd);
    }
    const last = await buildOn(src, BUILD_MAX_ATTEMPTS - 2);
    const res = await complete(src, { commandId: last.cmd, status: 'failed', errorMessage: 'podman build: exit status 1' });
    expect(await res.json()).toMatchObject({ retry: true, attempts: BUILD_MAX_ATTEMPTS - 1 });
    const kept = await rowOf(last.tpl);
    expect(kept.host_id).toBe(src);
    expect(kept.tpl_host).toBe(src);
  });

  // The source is live and just freed a slot. A cordoned host, or one that has
  // missed beats, is a worse place for the last attempt than where it is.
  const lastFailsOn = async (src: string) => {
    const last = await buildOn(src, BUILD_MAX_ATTEMPTS - 2);
    const res = await complete(src, { commandId: last.cmd, status: 'failed', errorMessage: 'podman build: exit status 1' });
    expect(await res.json()).toMatchObject({ retry: true, attempts: BUILD_MAX_ATTEMPTS - 1 });
    return rowOf(last.tpl);
  };

  dbTest('stays on the source when the only other host is cordoned', async () => {
    const src = await readyHost();
    const other = await readyHost();
    await pg!`UPDATE hosts SET metadata = jsonb_build_object('cordoned', true) WHERE id = ${other}`;
    await isolate(src, other);
    expect((await lastFailsOn(src)).host_id).toBe(src);
  });

  dbTest('stays on the source when the only other host has missed beats', async () => {
    const src = await readyHost();
    const other = await readyHost();
    await pg!`UPDATE hosts SET last_heartbeat = now() - interval '150 seconds' WHERE id = ${other}`;
    await isolate(src, other);
    expect((await lastFailsOn(src)).host_id).toBe(src);
  });

  // A host that was not rolled, or was rolled back, refuses an app that has no
  // Dockerfile. Not the app's fault: a host with Railpack builds it, busy or not.
  dbTest('a build refused for want of Railpack goes to a host that has it, or ends saying so', async () => {
    const { RAILPACK_FENCE } = await import('./templates');
    const { NO_RAILPACK_HOST } = await import('../buildRetry');
    const src = await readyHost(), plain = await readyHost(), rolled = await readyHost();
    await isolate(src, plain, rolled);
    const roll = (id: string, v: number | null) => pg!`UPDATE hosts SET metadata = ${pg!.json(v ? { railpackV: v } : {})} WHERE id = ${id}`;
    const refused = async (op: string, payload: Record<string, unknown>, said: string, attempts = 0) => {
      const { tpl, cmd } = await buildOn(src, attempts);
      await pg!`UPDATE host_commands SET op = ${op}, payload = payload || ${pg!.json(payload as any)} WHERE id = ${cmd}`;
      const res = await (await complete(src, { commandId: cmd, status: 'failed', errorMessage: said, result: { templateId: tpl, buildLogs: `cloned\n${said}` } })).json() as any;
      const [r] = await pg!`SELECT hc.host_id, hc.status, hc.payload, hc.error_message, t.state, t.build_logs, t.host_id AS tpl_host
        FROM host_commands hc JOIN templates t ON t.id = hc.payload->>'templateId' WHERE t.id = ${tpl}`;
      return { retry: res.retry === true, ...r } as any;
    };
    const none = 'Containerfile refused: there is no "web/Dockerfile" in the repository';
    const fence = `dockerfile "${RAILPACK_FENCE}" escapes the build context`;
    const wants = { noDockerfile: true, dockerfile: 'Dockerfile' };

    await roll(rolled, 1);
    for (let i = 0; i < DEFAULT_HOST_BUILD_SLOTS; i++) await buildOn(rolled, 0);
    const git = await refused('template.build_from_git', wants, none);
    expect(git).toMatchObject({ retry: true, host_id: rolled, tpl_host: rolled, status: 'pending', state: 'building', error_message: NO_RAILPACK_HOST, payload: { builder: 'railpack', dockerfile: RAILPACK_FENCE } });
    const folder = await refused('template.build_from_context', wants, none.replace('web/Dockerfile" in the repository', 'Dockerfile" in the uploaded context'));
    expect(folder).toMatchObject({ retry: true, host_id: rolled, payload: { builder: 'railpack', dockerfile: 'Dockerfile' } });
    // Queued for Railpack, then its host was rolled back.
    const back = await refused('template.build_from_git', { ...wants, builder: 'railpack', dockerfile: RAILPACK_FENCE }, fence);
    expect(back).toMatchObject({ retry: true, host_id: rolled, error_message: NO_RAILPACK_HOST });
    // The host itself was rolled since.
    await roll(src, 1); await roll(rolled, null);
    expect(await refused('template.build_from_git', wants, none)).toMatchObject({ retry: true, host_id: src, tpl_host: src, payload: { builder: 'railpack' } });
    await roll(src, null);

    // Nobody can: no attempt is spent on a host that will refuse it too.
    for (const said of [none, fence]) {
      const over = await refused('template.build_from_git', wants, said);
      expect(over).toMatchObject({ retry: false, status: 'failed', state: 'failed', error_message: NO_RAILPACK_HOST });
      expect(over.build_logs).toBe(`cloned\n${NO_RAILPACK_HOST}\n\n[build failed] ${NO_RAILPACK_HOST}`);
    }
    // The app names a Dockerfile that is not there: its mistake, on every host.
    await roll(rolled, 1);
    expect(await refused('template.build_from_git', { dockerfile: 'web/Dockerfile' }, none)).toMatchObject({ retry: false, status: 'failed', error_message: none });
  });

  // Only a host with such stores can run it, and one of those can be short of disk or
  // rolled back since. Neither is the app's fault.
  dbTest('a build that must have a store of its own stays on the hosts that can, and is asked of each until one has room', async () => {
    const { OWN_STORE_FENCE, RAILPACK_FENCE } = await import('./templates');
    const { NO_OWN_STORE_HOST, NO_RAILPACK_HOST, NO_ROOM_HOST } = await import('../buildRetry');
    const a = await readyHost(), b = await readyHost(), c = await readyHost(), plain = await readyHost();
    await isolate(a, b, c, plain);
    const has = (meta: Record<string, number>, ...ids: string[]) => pg!`UPDATE hosts SET metadata = ${pg!.json(meta)} WHERE id = ANY(${ids})`;
    const start = async (payload: Record<string, unknown>, attempts = 0, op = 'template.build_from_git') => {
      const { tpl, cmd } = await buildOn(a, attempts);
      await pg!`UPDATE host_commands SET op = ${op}, payload = payload || ${pg!.json({ store: 'own', ...payload } as any)} WHERE id = ${cmd}`;
      return tpl;
    };
    // The host that has the build now fails it with these words.
    const failsWith = async (tpl: string, said: string) => {
      const { id, host_id } = await rowOf(tpl);
      const res = await (await complete(host_id, { commandId: id, status: 'failed', errorMessage: said, result: { templateId: tpl, buildLogs: `cloned\n${said}` } })).json() as any;
      const [r] = await pg!`SELECT hc.host_id, hc.status, hc.attempts, hc.payload, hc.error_message, t.state, t.build_logs, t.host_id AS tpl_host
        FROM host_commands hc JOIN templates t ON t.id = hc.payload->>'templateId' WHERE t.id = ${tpl}`;
      return { retry: res.retry === true, ...r } as any;
    };
    const named = { dockerfile: `${OWN_STORE_FENCE}Dockerfile` };
    const NO_ROOM = 'no room on this host for a build with a store of its own: it and its template take up to 79 GiB, and of the 90 GiB free, 40 GiB are kept';

    // The last attempt moves, never to the idle host that has none.
    await has({ ownStoreV: 1 }, a, b, c);
    for (const h of [b, c]) await buildOn(h, 0);
    const last = await failsWith(await start(named, BUILD_MAX_ATTEMPTS - 2), 'podman build: exit status 1');
    expect(last).toMatchObject({ retry: true, attempts: BUILD_MAX_ATTEMPTS - 1, payload: { store: 'own', ...named } });
    expect([b, c]).toContain(last.host_id);

    // No room: at once to another that can, busy or not, and no attempt is spent.
    for (const h of [b, c]) await buildOn(h, 0);
    const tpl = await start(named);
    const first = await failsWith(tpl, NO_ROOM);
    expect(first).toMatchObject({ retry: true, status: 'pending', attempts: 0, state: 'building', error_message: NO_ROOM_HOST, payload: { store: 'own', ...named, noRoomOn: [a] } });
    expect([b, c]).toContain(first.host_id);
    expect(first.tpl_host).toBe(first.host_id);
    // It ran there and failed: one attempt. By the next that host is full too, and the third is left.
    expect(await failsWith(tpl, 'podman build: exit status 1')).toMatchObject({ retry: true, attempts: 1, host_id: first.host_id });
    expect(await failsWith(tpl, NO_ROOM)).toMatchObject({ retry: true, attempts: 1, host_id: first.host_id === b ? c : b, payload: { noRoomOn: [a, first.host_id] } });
    // Nobody has room: over, without a word of how much disk a host has.
    const over = await failsWith(tpl, NO_ROOM);
    expect(over).toMatchObject({ retry: false, status: 'failed', state: 'failed', error_message: NO_ROOM_HOST });
    expect(over.build_logs).toBe(`cloned\n${NO_ROOM_HOST}\n\n[build failed] ${NO_ROOM_HOST}`);

    // `a` refuses what it says it can take: another gets it, though none is as idle as `a`. An app without a
    // Dockerfile needs one that has both.
    await has({ ownStoreV: 1, railpackV: 1 }, a, b); await has({ ownStoreV: 1 }, c); await has({ railpackV: 1 }, plain);
    const escapes = (path: string) => `dockerfile "${path}" escapes the build context`;
    const back = await failsWith(await start(named), escapes(named.dockerfile));
    expect(back).toMatchObject({ retry: true, attempts: 1, error_message: NO_OWN_STORE_HOST, payload: { store: 'own', ...named } });
    expect([b, c]).toContain(back.host_id);
    const both = { builder: 'railpack', dockerfile: OWN_STORE_FENCE + RAILPACK_FENCE };
    expect(await failsWith(await start({ noDockerfile: true, ...both }), escapes(RAILPACK_FENCE))).toMatchObject({ retry: true, host_id: b, error_message: NO_OWN_STORE_HOST, payload: { store: 'own', ...both } });
    // Refused for want of Railpack alone, it goes on with a store of its own.
    const none = 'Containerfile refused: there is no "Dockerfile" in the ';
    expect(await failsWith(await start({ noDockerfile: true, ...named }), `${none}repository`)).toMatchObject({ retry: true, host_id: b, error_message: NO_RAILPACK_HOST, payload: { store: 'own', ...both } });
    expect(await failsWith(await start({ noDockerfile: true, ...named }, 0, 'template.build_from_context'), `${none}uploaded context`)).toMatchObject({ retry: true, host_id: b, payload: { store: 'own', builder: 'railpack', ...named } });
    // The last one that can is asked again, as it may have been rolled since. Then nobody can.
    await has({}, b, c);
    const stuck = await start(named);
    expect(await failsWith(stuck, escapes(named.dockerfile))).toMatchObject({ retry: true, attempts: 1, host_id: a });
    await has({}, a);
    expect(await failsWith(stuck, escapes(named.dockerfile))).toMatchObject({ retry: false, status: 'failed', state: 'failed', error_message: NO_OWN_STORE_HOST });
  });

  // The moved row ends on the target, so it alone would say the lineage builds
  // fine everywhere it ran. The host it left failed two attempts.
  dbTest('the host it left still counts against the lineage', async () => {
    const src = await readyHost();
    const other = await readyHost();
    await isolate(src, other);
    const name = `retry-moved-lineage-${Date.now().toString(16).padStart(12, '0')}`;
    const last = await buildOn(src, BUILD_MAX_ATTEMPTS - 2, name);
    await complete(src, { commandId: last.cmd, status: 'failed', errorMessage: 'podman build: exit status 1' });
    const moved = await rowOf(last.tpl);
    expect(moved.host_id).toBe(other);
    await pg!`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${moved.id}`;

    const { lineageAvoidHosts } = await import('../buildScheduler');
    expect(await lineageAvoidHosts(orgId, name)).toEqual([src]);
  });
});
