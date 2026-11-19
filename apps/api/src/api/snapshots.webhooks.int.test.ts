// snapshot.created and snapshot.removed fire, once per snapshot.
//
// THE BUG (2026-11-17, found by running docs/webhooks.md against prod). Both
// names were in WEBHOOK_EVENTS, so POST /v1/webhooks accepted a subscription
// to them and the dashboard offered them, but nothing in the API ever called
// fireWebhook with either: a subscriber never heard about a snapshot.
//
// What these tests pin (snapshotWebhooks.ts has the rules):
//   - snapshot.created fires once per new row, from whichever of its writers
//     (the host's completion, POST /:id/snapshot, POST /:id/fork) got the row
//     back from its INSERT; a replayed completion fires nothing;
//   - snapshot.removed fires once per snapshot: reason 'deleted' from
//     DELETE /:id/snapshots/:snapId, reason 'sandbox_deleted' from
//     DELETE /v1/sandboxes/:id (and for a capture that finishes after it);
//   - the sandbox delete reads the snapshots only for an org that listens.
//
// Real Postgres, the real routes and completion handler. fireWebhook is
// captured the way templates.delete-building.test.ts captures it; everything
// else in the emitter is real, including the subscription read the sandbox
// delete gates on.
import { afterAll, beforeAll, beforeEach, describe, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ulid } from 'ulid';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, makeHostCommand, makeCreditAccount, cleanupOrg } from '../test/factories';

type Fired = { orgId: string; event: string; payload: any };
const fired: Fired[] = [];
const realEmitter = await import('../webhookEmitter');
mock.module('../webhookEmitter', () => ({
  ...realEmitter,
  fireWebhook: (orgId: string, event: string, payload: any) => { fired.push({ orgId, event, payload }); },
}));
// Loaded after the mock, so every fire site (static or lazy import) gets it.
const { hostsRoute } = await import('./hosts');
const { sandboxesRoute } = await import('./sandboxes');
const { init: initSnapshotSig } = await import('../snapshotSig');
const { flushAudit } = await import('../audit');

let pg: ReturnType<typeof postgres> | null = null;
// ORG listens for every event. QUIET has a webhook, for sandbox.deleted only.
let ORG = '', QUIET = '', TPL = '', HOST = '';
let actingOrg = '';
let cid = 0;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', c.req.path.startsWith('/hosts/')
    ? { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: HOST, scopes: ['host:*'] }
    : { role: 'user', orgId: actingOrg, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/hosts', hostsRoute);
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));

// Every test waits out a settle window or two (fire-and-forget has no handle
// to await), so bun's 5 s default is too tight on a slow runner.
const T = 30_000;
const json = { 'content-type': 'application/json' };
const complete = (body: any) =>
  app.request(`/hosts/${HOST}/commands/complete`, { method: 'POST', headers: json, body: JSON.stringify(body) });
const post = (path: string) => app.request(path, { method: 'POST', headers: json, body: '{}' });
const del = (path: string) => app.request(path, { method: 'DELETE' });

const created = (snapId: string) => fired.filter((f) => f.event === 'snapshot.created' && f.payload?.snapshot_id === snapId);
const removed = (snapId: string) => fired.filter((f) => f.event === 'snapshot.removed' && f.payload?.snapshot_id === snapId);
const removedOf = (sandboxId: string) => fired.filter((f) => f.event === 'snapshot.removed' && f.payload?.sandbox_id === sandboxId);
const sandboxDeleted = (sandboxId: string) => fired.filter((f) => f.event === 'sandbox.deleted' && f.payload?.sandbox_id === sandboxId);

/** Wait for `pred`, then a little longer: a second (duplicate) fire must have had time to land. */
async function settled(pred: () => boolean = () => true, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred() && Date.now() < end) await Bun.sleep(20);
  await Bun.sleep(750);
}

/** A RUNNING sandbox with what snapshot and fork read. */
async function runningBox(orgId = ORG): Promise<string> {
  const id = await makeSandbox(pg!, { orgId, templateId: TPL, hostId: HOST }, { state: 'running' });
  await pg!`UPDATE sandboxes SET internal_ip = ${'10.42.11.' + (10 + cid)}, vsock_cid = ${950_000 + cid++},
              region = 'test-dc', started_at = now() - interval '1 hour'
            WHERE id = ${id}`;
  return id;
}

/** A snapshots row as an earlier capture left it (kind NULL: never billed, no settle). */
async function existingSnapshot(sandboxId: string): Promise<string> {
  const snapId = `snap_${ulid()}`;
  await pg!`INSERT INTO snapshots (id, sandbox_id, manifest_key, manifest_signature, size_bytes, unique_bytes, created_at)
            VALUES (${snapId}, ${sandboxId}, ${`local://${sandboxId}/${snapId}`}, 'unsigned-v1', 4096, 4096, now())`;
  return snapId;
}

/** A sandbox.snapshot in flight on the host, as POST /:id/snapshot (user) or /fork (no kind) enqueues it. */
async function snapshotCommand(sandboxId: string, kind: 'user' | 'fork') {
  const snapId = `snap_${ulid()}`;
  const cmdId = await makeHostCommand(pg!, { hostId: HOST, sandboxId }, { op: 'sandbox.snapshot', status: 'in_progress' });
  const payload = kind === 'user' ? { sandboxId, snapshotId: snapId, snapshotKind: 'user' } : { sandboxId, snapshotId: snapId };
  await pg!`UPDATE host_commands SET payload = ${pg!.json(payload)}, picked_at = now(), acked_at = now() WHERE id = ${cmdId}`;
  return { snapId, cmdId };
}

/** Play the host: claim the sandbox.snapshot a route just queued for `sandboxId`. */
async function claimSnapshot(sandboxId: string): Promise<{ cmdId: string; snapId: string }> {
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    const [cmd] = await pg!`SELECT id, payload FROM host_commands
      WHERE sandbox_id = ${sandboxId} AND op = 'sandbox.snapshot' AND status = 'pending' LIMIT 1` as any[];
    if (cmd) {
      await pg!`UPDATE host_commands SET status = 'in_progress', picked_at = now(), acked_at = now() WHERE id = ${cmd.id}`;
      return { cmdId: cmd.id, snapId: cmd.payload.snapshotId };
    }
    await Bun.sleep(20);
  }
  throw new Error(`no sandbox.snapshot was queued for ${sandboxId}`);
}

/** What a current host agent reports for a finished snapshot. */
const doneResult = (sandboxId: string, snapId: string) => ({
  path: `local://${sandboxId}/${snapId}`, manifestHash: 'sha256:' + 'cd'.repeat(32),
  sizeBytes: 512 * 1024 * 1024, allocatedBytes: 64 * 1024 * 1024, tookMs: 640,
});

/** The command done with NO snapshots row: the route's own fallback insert is then the writer. */
async function doneWithoutRow(cmdId: string, sandboxId: string, snapId: string): Promise<void> {
  await pg!`UPDATE host_commands SET status = 'done', finished_at = now(),
              result = ${pg!.json({ path: `local://${sandboxId}/${snapId}`, sizeBytes: 1024 })}
            WHERE id = ${cmdId}`;
}

const rowExists = async (snapId: string) =>
  ((await pg!`SELECT count(*)::int AS n FROM snapshots WHERE id = ${snapId}`)[0] as any).n === 1;

async function addWebhook(orgId: string, events: string[]): Promise<void> {
  await pg!`INSERT INTO webhooks (id, org_id, url, secret, events, enabled)
            VALUES (${`wh_${ulid()}`}, ${orgId}, 'https://receiver.invalid/hook', ${'s'.repeat(32)}, ${pg!.json(events)}, true)`;
  realEmitter.invalidateWebhookSubs(orgId);
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(6);
  initSnapshotSig();   // a server-boot concern; an ephemeral key in tests
  ORG = await makeOrg(pg);
  QUIET = await makeOrg(pg);
  for (const o of [ORG, QUIET]) await makeCreditAccount(pg, o, 500_000_000);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  // cpu_used_pct is load-bearing: reserveCapacity treats a missing one as 100
  // and refuses a fork's clone as "host saturated".
  await pg`UPDATE hosts SET
      state = 'ready', cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
      cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${`snapshot-webhooks-${process.pid}`}, region = 'test-dc', secret_policy_v = 0,
      proxy_reachable = true, last_heartbeat = now(),
      metadata = jsonb_build_object('cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true,
        'diskUsage', jsonb_build_object('fsTotalBytes', 10000000000000, 'fsAvailBytes', 9000000000000))
    WHERE id = ${HOST}`;
  await addWebhook(ORG, ['*']);
  await addWebhook(QUIET, ['sandbox.deleted']);
});

afterAll(async () => {
  if (!pg) return;
  try {
    await flushAudit();
    for (const o of [ORG, QUIET]) {
      const ids = ((await pg`SELECT id FROM sandboxes WHERE org_id = ${o}`) as any[]).map((r) => r.id);
      if (ids.length) {
        await pg`DELETE FROM host_commands WHERE sandbox_id = ANY(${ids}::text[])`;
        await pg`DELETE FROM snapshots WHERE sandbox_id = ANY(${ids}::text[])`;
        await pg`DELETE FROM billing_usage_segments WHERE sandbox_id = ANY(${ids}::text[])`;
        await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${ids}::text[])`;
      }
      await pg`DELETE FROM sandboxes WHERE org_id = ${o} AND parent_id IS NOT NULL`;
      await pg`DELETE FROM sandboxes WHERE org_id = ${o}`;
      await pg`DELETE FROM webhook_deliveries WHERE webhook_id IN (SELECT id FROM webhooks WHERE org_id = ${o})`;
      await pg`DELETE FROM webhooks WHERE org_id = ${o}`;
    }
    await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
    await pg`DELETE FROM host_events WHERE host_id = ${HOST}`;
    await pg`DELETE FROM hosts WHERE id = ${HOST}`;
    await pg`DELETE FROM templates WHERE id = ${TPL}`;
    await cleanupOrg(pg, ORG);
    await cleanupOrg(pg, QUIET);
  } finally {
    await pg.end();
  }
});

beforeEach(() => { actingOrg = ORG; });

describe('snapshot.created', () => {
  dbTest('POST /:id/snapshot: the completion writes the row and fires once; the route finds the row and adds nothing', async () => {
    const sbx = await runningBox();
    const answer = post(`/v1/sandboxes/${sbx}/snapshot`);
    const { cmdId, snapId } = await claimSnapshot(sbx);
    const result = doneResult(sbx, snapId);
    expect((await complete({ commandId: cmdId, status: 'done', result })).status).toBe(200);
    const res = await answer;
    expect(res.status, await res.clone().text()).toBe(200);
    expect(((await res.json()) as any).id).toBe(snapId);

    await settled(() => created(snapId).length > 0);
    expect(created(snapId)).toEqual([{
      orgId: ORG, event: 'snapshot.created',
      payload: { snapshot_id: snapId, sandbox_id: sbx, size_bytes: result.sizeBytes, via: 'api' },
    }]);
    expect(removed(snapId)).toEqual([]);
  }, T);

  dbTest("POST /:id/snapshot: a done command with no row, and the route's own insert writes it and fires once", async () => {
    // A completion that committed done without the row (a control plane from
    // before the in-transaction insert, during a deploy) leaves the insert to
    // the route. Its fire is the only one.
    const sbx = await runningBox();
    const answer = post(`/v1/sandboxes/${sbx}/snapshot`);
    const { cmdId, snapId } = await claimSnapshot(sbx);
    await doneWithoutRow(cmdId, sbx, snapId);
    const res = await answer;
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await rowExists(snapId)).toBe(true);

    await settled(() => created(snapId).length > 0);
    expect(created(snapId)).toEqual([{
      orgId: ORG, event: 'snapshot.created',
      payload: { snapshot_id: snapId, sandbox_id: sbx, size_bytes: 1024, via: 'api' },
    }]);
  }, T);

  dbTest('the host completion fires once, and a replayed completion fires nothing', async () => {
    const sbx = await runningBox();
    const { snapId, cmdId } = await snapshotCommand(sbx, 'user');
    const result = doneResult(sbx, snapId);
    expect((await complete({ commandId: cmdId, status: 'done', result })).status).toBe(200);
    await settled(() => created(snapId).length > 0);
    expect(created(snapId).map((f) => f.payload)).toEqual([
      { snapshot_id: snapId, sandbox_id: sbx, size_bytes: result.sizeBytes, via: 'api' },
    ]);

    // The host agent resends a completion it did not hear answered.
    const again = await complete({ commandId: cmdId, status: 'done', result });
    expect(await again.json()).toMatchObject({ ok: true, duplicate: true });
    await settled();
    expect(created(snapId)).toHaveLength(1);
  }, T);

  dbTest("a fork's snapshot completed by the host fires with via fork", async () => {
    const sbx = await runningBox();
    const { snapId, cmdId } = await snapshotCommand(sbx, 'fork');
    expect((await complete({ commandId: cmdId, status: 'done', result: { sizeBytes: 4096, allocatedBytes: 4096 } })).status).toBe(200);
    await settled(() => created(snapId).length > 0);
    expect(created(snapId).map((f) => f.payload)).toEqual([
      { snapshot_id: snapId, sandbox_id: sbx, size_bytes: 4096, via: 'fork' },
    ]);
  }, T);

  dbTest('POST /:id/fork: its own insert writes the source snapshot and fires once, via fork', async () => {
    const sbx = await runningBox();
    const answer = post(`/v1/sandboxes/${sbx}/fork`);
    const { cmdId, snapId } = await claimSnapshot(sbx);
    await doneWithoutRow(cmdId, sbx, snapId);
    const res = await answer;
    const body = await res.json() as any;
    expect(res.status, JSON.stringify(body)).toBe(201);
    expect(body.snapshot_id).toBe(snapId);

    await settled(() => created(snapId).length > 0);
    expect(created(snapId)).toEqual([{
      orgId: ORG, event: 'snapshot.created',
      payload: { snapshot_id: snapId, sandbox_id: sbx, size_bytes: 1024, via: 'fork' },
    }]);
  }, T);

  dbTest('a failed snapshot fires nothing', async () => {
    const sbx = await runningBox();
    const { snapId, cmdId } = await snapshotCommand(sbx, 'user');
    expect((await complete({ commandId: cmdId, status: 'failed', errorMessage: 'snapshot: pause VM: timeout' })).status).toBe(200);
    await settled();
    expect(created(snapId)).toEqual([]);
    expect(removed(snapId)).toEqual([]);
  }, T);
});

describe('snapshot.removed', () => {
  dbTest("DELETE /:id/snapshots/:snapId fires once with reason 'deleted'; deleting it again fires nothing", async () => {
    const sbx = await runningBox();
    const snapId = await existingSnapshot(sbx);
    const res = await del(`/v1/sandboxes/${sbx}/snapshots/${snapId}`);
    expect(res.status, await res.clone().text()).toBe(200);
    await settled(() => removed(snapId).length > 0);
    expect(removed(snapId)).toEqual([{
      orgId: ORG, event: 'snapshot.removed',
      payload: { snapshot_id: snapId, sandbox_id: sbx, reason: 'deleted' },
    }]);

    expect((await del(`/v1/sandboxes/${sbx}/snapshots/${snapId}`)).status).toBe(404);
    await settled();
    expect(removed(snapId)).toHaveLength(1);
  }, T);

  dbTest('two concurrent deletes of one snapshot: only the one whose DELETE removed the row fires', async () => {
    const sbx = await runningBox();
    const snapId = await existingSnapshot(sbx);
    // Hold the row so both requests pass their lookup and queue on the DELETE;
    // released, the first removes the row and the second removes nothing.
    let answers: Array<Response | Promise<Response>> = [];
    await pg!.begin(async (tx) => {
      await tx`SELECT id FROM snapshots WHERE id = ${snapId} FOR UPDATE`;
      answers = [del(`/v1/sandboxes/${sbx}/snapshots/${snapId}`), del(`/v1/sandboxes/${sbx}/snapshots/${snapId}`)];
      const end = Date.now() + 8000;
      for (;;) {
        const [w] = await pg!`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND query ILIKE 'delete from "snapshots"%'` as any[];
        if (w.n >= 2) break;
        if (Date.now() > end) throw new Error(`only ${w.n} delete(s) queued on the row`);
        await Bun.sleep(20);
      }
    });
    const statuses = (await Promise.all(answers)).map((r) => r.status);
    expect(statuses).toEqual([200, 200]);   // the route answers deleted to both, as it always has
    expect(await rowExists(snapId)).toBe(false);
    await settled(() => removed(snapId).length > 0);
    expect(removed(snapId)).toHaveLength(1);
    expect(removed(snapId)[0].payload.reason).toBe('deleted');
  }, T);

  dbTest("DELETE /v1/sandboxes/:id fires once per snapshot with reason 'sandbox_deleted', and the tombstone's snapshots fire nothing more", async () => {
    const sbx = await runningBox();
    const a = await existingSnapshot(sbx);
    const b = await existingSnapshot(sbx);
    const res = await del(`/v1/sandboxes/${sbx}`);
    expect(res.status, await res.clone().text()).toBe(200);
    await settled(() => removedOf(sbx).length >= 2);
    expect(sandboxDeleted(sbx)).toHaveLength(1);
    expect(removedOf(sbx).map((f) => f.payload).sort((x, y) => x.snapshot_id.localeCompare(y.snapshot_id))).toEqual(
      [a, b].sort().map((id) => ({ snapshot_id: id, sandbox_id: sbx, reason: 'sandbox_deleted' })));
    expect(removedOf(sbx).every((f) => f.orgId === ORG)).toBe(true);
    // The rows stay with the tombstone until the purge; nothing about them changed.
    expect(await rowExists(a)).toBe(true);

    // Deleting one of them now removes the row and announces nothing new: the
    // sandbox delete already did.
    expect((await del(`/v1/sandboxes/${sbx}/snapshots/${a}`)).status).toBe(200);
    expect(await rowExists(a)).toBe(false);
    await settled();
    expect(removed(a)).toHaveLength(1);
    expect(removedOf(sbx)).toHaveLength(2);
  }, T);

  dbTest('a capture that finishes after its sandbox was deleted: snapshot.created, then snapshot.removed sandbox_deleted', async () => {
    const sbx = await runningBox();
    const { snapId, cmdId } = await snapshotCommand(sbx, 'user');
    // The delete does not wait for the capture in flight; it reads the
    // sandbox's snapshots before this one has a row.
    expect((await del(`/v1/sandboxes/${sbx}`)).status).toBe(200);
    await settled(() => sandboxDeleted(sbx).length > 0);
    expect(removedOf(sbx)).toEqual([]);

    expect((await complete({ commandId: cmdId, status: 'done', result: doneResult(sbx, snapId) })).status).toBe(200);
    await settled(() => removed(snapId).length > 0);
    expect(created(snapId)).toHaveLength(1);
    expect(removed(snapId).map((f) => f.payload)).toEqual([{ snapshot_id: snapId, sandbox_id: sbx, reason: 'sandbox_deleted' }]);
  }, T);

  dbTest('an org with no webhook for snapshot.removed: the sandbox delete fires none and reads no snapshots', async () => {
    actingOrg = QUIET;
    const sbx = await runningBox(QUIET);
    await existingSnapshot(sbx);
    expect((await del(`/v1/sandboxes/${sbx}`)).status).toBe(200);
    await settled(() => sandboxDeleted(sbx).length > 0);
    expect(sandboxDeleted(sbx)).toHaveLength(1);
    expect(removedOf(sbx)).toEqual([]);
  }, T);
});
