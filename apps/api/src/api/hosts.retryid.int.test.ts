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
    await pg!`UPDATE hosts SET metadata = jsonb_build_object('volChunkV', 3, 'cordoned', true) WHERE id = ${other}`;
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
