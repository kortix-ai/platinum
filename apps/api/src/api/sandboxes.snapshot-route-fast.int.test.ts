// flags.snapshot_route_fast (api/sandboxes.ts POST /:id/snapshot): the route's reads before the capture go out
// together, the capture's count rides with its row lock, the snapshots row the host's completion already
// committed with the done is not inserted again (snapshotRecorded.ts), and the sandbox.snapshot audit row is not
// waited for. Nothing a caller sees may change: the same answer, the same row, one snapshot.created, the audit row
// written, and every refusal with its status, body and precedence. Runs the real route and the real completion
// against real Postgres; each case runs on twin sandboxes, flag off then on, and the outcomes must be equal.
//
// Run:
//   bash -c 'cd apps/api && DATABASE_URL=... NODE_ENV=test bun test ./src/api/sandboxes.snapshot-route-fast.int.test.ts'

import { expect, beforeAll, afterAll, afterEach, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { roundTrips } from '../test/roundTrips';
import { __setConfigValueForTest, K } from '../config';
import { notifyFromPeer } from '../sandboxEvents';
import * as webhookEmitter from '../webhookEmitter';
import { init as initSnapshotSig } from '../snapshotSig';
import { flushAudit } from '../audit';
import { hostsRoute } from './hosts';
import { sandboxesRoute } from './sandboxes';
import { __resetSnapshotRecords, __snapshotRecordCount } from '../snapshotRecorded';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let tplId = '';
const HOSTS: string[] = [];
const SBX: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
let hostAuthFor = '';
app.use('*', async (c, next) => {
  c.set('auth', c.req.path.startsWith('/hosts/')
    ? { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: hostAuthFor, scopes: ['host:*'] }
    : { role: 'org', orgId, apiKeyId: 'key_snaproute', userId: null, scopes: undefined });
  await next();
});
app.route('/hosts', hostsRoute);
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));

const setFlag = (on: boolean | undefined) => __setConfigValueForTest(K.SNAPSHOT_ROUTE_FAST, on);

let webhooks: any[] = [];
let hook: ReturnType<typeof spyOn> | null = null;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  initSnapshotSig();   // a server-boot concern; an ephemeral key in tests
  orgId = await makeOrg(pg as any);
  tplId = await makeTemplate(pg as any);
  hook = spyOn(webhookEmitter, 'fireWebhook').mockImplementation(((org: string, event: string, payload: any) => {
    webhooks.push({ org, event, payload });
  }) as any);
});

afterEach(() => {
  setFlag(undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  delete process.env.PT_SNAPSHOTS_PER_SANDBOX_MAX;
  __resetSnapshotRecords();
});

afterAll(async () => {
  hook?.mockRestore();
  if (!pg) return;
  await flushAudit();
  await pg`DELETE FROM audit_events WHERE resource_id = ANY(${SBX})`.catch(() => {});
  await pg`DELETE FROM snapshots WHERE sandbox_id = ANY(${SBX})`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ANY(${HOSTS}) OR sandbox_id = ANY(${SBX})`.catch(() => {});
  await pg`DELETE FROM volume_mounts WHERE sandbox_id = ANY(${SBX})`.catch(() => {});
  await pg`DELETE FROM volumes WHERE org_id = ${orgId}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${SBX})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE id = ANY(${SBX})`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ANY(${HOSTS})`.catch(() => {});
  await cleanupOrg(pg as any, orgId).catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${tplId}`.catch(() => {});
  await pg.end();
});

type Box = { hostId: string; sbxId: string; ids: string[] };

/** A sandbox on its own ready host, in `state`. */
async function box(state = 'running'): Promise<Box> {
  const hostId = await makeHost(pg as any, { state: 'ready' });
  HOSTS.push(hostId);
  const sbxId = await makeSandbox(pg as any, { orgId, templateId: tplId, hostId }, { state });
  SBX.push(sbxId);
  return { hostId, sbxId, ids: [hostId, sbxId] };
}

const result = (sbxId: string, snapId: string) => ({ path: `/var/platinum/data/snapshots/${sbxId}/${snapId}`, manifestHash: 'ab'.repeat(32),
  sizeBytes: 512 * 1024 * 1024, allocatedBytes: 64 * 1024 * 1024, tookMs: 812 });

/** The host agent: wait for the box's pending sandbox.snapshot, then report it done through the real completion. */
async function hostCompletes(b: Box, how: 'here' | 'elsewhere' | 'elsewhere-no-row' = 'here'): Promise<string | null> {
  let cmd: any;
  for (let i = 0; i < 500 && !cmd; i++) {
    [cmd] = await pg!`SELECT id, payload FROM host_commands WHERE sandbox_id = ${b.sbxId} AND op = 'sandbox.snapshot' AND status = 'in_progress'`;
    if (!cmd) {
      await pg!`UPDATE host_commands SET status = 'in_progress', picked_at = now(), acked_at = now() WHERE sandbox_id = ${b.sbxId} AND op = 'sandbox.snapshot' AND status = 'pending'`;
      await Bun.sleep(5);
    }
  }
  if (!cmd) return null;
  const snapId = cmd.payload.snapshotId as string;
  b.ids.push(cmd.id, snapId);
  if (how === 'here') {
    hostAuthFor = b.hostId;
    const res = await app.request(`/hosts/${b.hostId}/commands/complete`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commandId: cmd.id, status: 'done', result: result(b.sbxId, snapId) }),
    });
    expect(res.status).toBe(200);
  } else {
    // Another control plane took the report: the command done (and, for any current one, the row with it) in one
    // commit there, and only a payload-less wake arrives here (sandboxEvents.notifyFromPeer).
    await pg!.begin(async (tx) => {
      await tx`UPDATE host_commands SET status = 'done', result = ${tx.json(result(b.sbxId, snapId) as any)}, finished_at = now(), attempts = 1 WHERE id = ${cmd.id}`;
      if (how === 'elsewhere') {
        await tx`INSERT INTO snapshots (id, sandbox_id, manifest_key, manifest_signature, size_bytes, unique_bytes, kind, durable, host_id)
                 VALUES (${snapId}, ${b.sbxId}, ${result(b.sbxId, snapId).path}, 'unsigned-v1', 536870912, 67108864, 'user', false, ${b.hostId})`;
      }
    });
    notifyFromPeer(`cmd:${cmd.id}`);
  }
  return cmd.id;
}

const post = (sbxId: string, body: unknown = {}) => Promise.resolve(app.request(`/v1/sandboxes/${sbxId}/snapshot`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
}));

/** Read until two reads 100 ms apart agree: rows written after the answer land late. */
async function settled<T>(read: () => Promise<T>): Promise<T> {
  let last = await read();
  for (let i = 0; i < 12; i++) {
    await Bun.sleep(100);
    const again = await read();
    if (JSON.stringify(again) === JSON.stringify(last)) return again;
    last = again;
  }
  return last;
}

/** One POST /:id/snapshot with its host, and what it left; this box's ids and instants taken out. */
async function snapshotOf(b: Box, how: 'here' | 'elsewhere' | 'elsewhere-no-row' = 'here', body: unknown = {}): Promise<any> {
  webhooks = [];
  const res = post(b.sbxId, body);
  const reported = hostCompletes(b, how);
  const r = await res;
  await reported;
  const answer = { status: r.status, body: await r.json() };
  await flushAudit();
  const audits = await settled(() => pg!`SELECT org_id, api_key_id, action, resource_type, resource_id, status
                                          FROM audit_events WHERE resource_id = ${b.sbxId} AND action = 'sandbox.snapshot' ORDER BY created_at`);
  const snaps = await settled(() => pg!`SELECT id, sandbox_id, size_bytes, unique_bytes, kind, durable, host_id,
                                               manifest_signature = 'unsigned-v1' AS unsigned
                                          FROM snapshots WHERE sandbox_id = ${b.sbxId} ORDER BY id`);
  const cmds = await pg!`SELECT op, status, payload FROM host_commands WHERE sandbox_id = ${b.sbxId} ORDER BY id`;
  await settled(async () => webhooks.length);
  const out = { answer, audits, snaps, cmds, webhooks: webhooks.map((w) => ({ event: w.event, payload: w.payload })) };
  let text = JSON.stringify(out, (_k, v) => (v instanceof Date ? 'T' : v));
  for (const id of [...b.ids].sort((x, y) => y.length - x.length)) text = text.split(id).join(`<${b.ids.indexOf(id)}>`);
  return JSON.parse(text);
}

/** Flag off on one box, on on its twin; equal outcomes. */
async function twin(make: () => Promise<Box>, act: (b: Box) => Promise<any> = (b) => snapshotOf(b)): Promise<{ off: any; on: any }> {
  const a = await make(), b = await make();
  setFlag(false);
  const off = await act(a);
  setFlag(true);
  const on = await act(b);
  expect(on).toEqual(off);
  return { off, on };
}

dbTest('a snapshot whose report this process took: the same answer, one signed row, one audit row, one snapshot.created', async () => {
  const r = await twin(() => box());
  expect(r.on.answer).toEqual({ status: 200, body: { id: '<3>', sandbox_id: '<1>', size_bytes: 536870912, took_ms: 812, signed: true } });
  expect(r.on.snaps).toEqual([{ id: '<3>', sandbox_id: '<1>', size_bytes: '536870912', unique_bytes: '67108864', kind: 'user',
    durable: false, host_id: '<0>', unsigned: false }]);
  expect(r.on.audits).toEqual([{ org_id: orgId, api_key_id: 'key_snaproute', action: 'sandbox.snapshot', resource_type: 'sandbox',
    resource_id: '<1>', status: 'ok' }]);
  expect(r.on.webhooks).toEqual([{ event: 'snapshot.created', payload: { snapshot_id: '<3>', sandbox_id: '<1>', size_bytes: 536870912, via: 'api' } }]);
  expect(__snapshotRecordCount()).toBe(0); // nothing kept after the answer
}, 30_000);

dbTest('a report another control plane took (only a wake arrives here): the route still inserts as before, and the answer is the same', async () => {
  // A current control plane wrote the row with the done: the route's insert finds it.
  const r = await twin(() => box(), (b) => snapshotOf(b, 'elsewhere'));
  expect(r.on.answer.status).toBe(200);
  expect(r.on.snaps.length).toBe(1);
  expect(r.on.audits.length).toBe(1);
  // One that did not (an older one): the route's insert writes it and fires snapshot.created.
  const r2 = await twin(() => box(), (b) => snapshotOf(b, 'elsewhere-no-row'));
  expect(r2.on.answer.status).toBe(200);
  expect(r2.on.snaps).toEqual([expect.objectContaining({ id: '<3>', kind: 'user', unsigned: false })]);
  expect(r2.on.webhooks).toEqual([{ event: 'snapshot.created', payload: { snapshot_id: '<3>', sandbox_id: '<1>', size_bytes: 536870912, via: 'api' } }]);
}, 60_000);

// ── refusals: the same status, body and precedence ───────────────────────────

const refused = async (b: Box) => {
  const res = await post(b.sbxId);
  let text = JSON.stringify({ status: res.status, body: await res.json() });
  for (const id of b.ids) text = text.split(id).join(`<${b.ids.indexOf(id)}>`);
  const cmds = await pg!`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${b.sbxId}`;
  return { ...JSON.parse(text), commands: cmds[0].n };
};

async function rootMount(b: Box, opts: { exclusive?: boolean; root?: boolean } = {}) {
  const vol = `vol_snaproute_${b.sbxId}`;
  await pg!`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb) VALUES (${vol}, ${orgId}, ${vol.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1)`;
  await pg!`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, state, generation, updated_at, exclusive)
            VALUES (${`vm_${b.sbxId}`}, ${vol}, ${orgId}, ${b.sbxId}, ${b.hostId}, ${opts.root ? '/' : '/data'}, 'mounted', 1, now(), ${!!opts.exclusive})`;
  b.ids.push(vol, `vm_${b.sbxId}`);
}

dbTest('refusals: unknown sandbox, not running, a root volume, an exclusive mount, the snapshot cap; and their order', async () => {
  const cases: Array<[string, () => Promise<Box>, number]> = [
    ['unknown', async () => ({ hostId: 'h', sbxId: `sbx_snaproute_missing_${Math.random().toString(36).slice(2)}`, ids: [] }), 404],
    ['stopped', () => box('stopped'), 409],
    ['root_volume', async () => { const b = await box(); await rootMount(b, { root: true }); return b; }, 409],
    ['exclusive', async () => { const b = await box(); await rootMount(b, { exclusive: true }); return b; }, 409],
    // A stopped box on a root volume: the root-volume refusal comes first, as it always has.
    ['root_before_state', async () => { const b = await box('stopped'); await rootMount(b, { root: true }); return b; }, 409],
  ];
  for (const [name, make, status] of cases) {
    const { off, on } = await twin(make, refused);
    expect({ name, status: on.status, commands: on.commands }).toEqual({ name, status, commands: 0 });
    if (name === 'root_volume' || name === 'root_before_state') expect(on.body.code).toBe('root_volume');
    if (name === 'stopped') expect(on.body.code).toBe('sandbox_not_running');
    expect(off).toEqual(on);
  }
  // The cap, judged under the capture's row lock.
  process.env.PT_SNAPSHOTS_PER_SANDBOX_MAX = '1';
  const capped = await twin(async () => {
    const b = await box();
    await pg!`INSERT INTO snapshots (id, sandbox_id, manifest_key, manifest_signature, size_bytes, unique_bytes, kind)
              VALUES (${`snap_held_${b.sbxId}`}, ${b.sbxId}, 'k', 'unsigned-v1', 1, 1, 'user')`;
    return b;
  }, refused);
  expect(capped.on).toMatchObject({ status: 409, body: { code: 'snapshot_limit', scope: 'sandbox', limit: 1, used: 1 }, commands: 0 });
}, 60_000);

// ── the cap under a capture another request has not committed yet ───────────

dbTest('the cap counts a capture another request queued and committed while this one waited for the row lock', async () => {
  // The count must run behind the lock (inOrder), not beside it: run ahead of the lock it reads the table as it
  // was before the other capture committed, and a second capture passes a cap of 1.
  process.env.PT_SNAPSHOTS_PER_SANDBOX_MAX = '1';
  const outcome = async (on: boolean) => {
    const b = await box();
    setFlag(on);
    const other = pg!.begin(async (tx) => {
      // Another POST /:id/snapshot mid-capture: the row locked, its capture queued, its COMMIT 400 ms away.
      await tx`SELECT id FROM sandboxes WHERE id = ${b.sbxId} FOR UPDATE`;
      await tx`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, attempts, max_attempts)
               VALUES (${`cmd_other_${b.sbxId}`}, ${b.hostId}, ${b.sbxId}, 'sandbox.snapshot',
                       ${tx.json({ sandboxId: b.sbxId, snapshotId: `snap_other_${b.sbxId}`, snapshotKind: 'user' } as any)}, 'pending', now(), 0, 1)`;
      await Bun.sleep(400);
    });
    await Bun.sleep(50);
    const res = post(b.sbxId);
    await other;
    const answered = await Promise.race([res, Bun.sleep(2_000).then(() => null)]);
    const [{ n }] = await pg!`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${b.sbxId} AND op = 'sandbox.snapshot'`;
    // A capture that got through waits for a host that never answers: end it.
    await pg!`UPDATE host_commands SET status = 'failed', finished_at = now(), error_message = 'test'
              WHERE sandbox_id = ${b.sbxId} AND id <> ${`cmd_other_${b.sbxId}`}`;
    const r = answered ?? await res;
    const body = await r.json() as any;
    return { status: r.status, code: body?.code, scope: body?.scope, captures: n };
  };
  const off = await outcome(false);
  const on = await outcome(true);
  expect(off).toEqual({ status: 409, code: 'snapshot_limit', scope: 'sandbox', captures: 1 });
  expect(on).toEqual(off);
}, 60_000);

// ── round trips ───────────────────────────────────────────────────────────────

dbTest('round trips the route waits for: the reads go out together, and nothing after the host is waited for, with the flag on', async () => {
  const counts: Record<string, Array<{ enqueuedAt: number; afterHost: number; snapshotInserts: number }>> = { off: [], on: [] };
  for (const on of [false, true, false, true]) {
    const b = await box();
    setFlag(on);
    // The host is outside the counted request; it reports once the request is waiting.
    const reported = hostCompletes(b);
    const { result: res, rt, stmts } = await roundTrips(async () => { const r = await post(b.sbxId); await r.json(); return r; });
    await reported;
    expect(res.status).toBe(200);
    const enqueue = stmts.findIndex((s) => /^insert into "host_commands"/i.test(s.sql));
    const commit = stmts.find((s, i) => i > enqueue && /^commit\b/i.test(s.sql))!;
    // The command's reads while it waits are 1 or 2 by timing (a read made before the host reports, and the one
    // its wake makes); what the answer waits for after them is the count that matters.
    const lastWaitRead = Math.max(...stmts.filter((s) => /^select "id", "host_id", "sandbox_id", "op"/i.test(s.sql)).map((s) => s.depth));
    counts[on ? 'on' : 'off'].push({ enqueuedAt: commit.depth, afterHost: rt - lastWaitRead,
      snapshotInserts: stmts.filter((s) => /^insert into "snapshots"/i.test(s.sql)).length });
  }
  // Off: the sealed-route row read, the row, the credit gate, the root-volume check, the exclusive-mount check,
  // BEGIN + the lock, the count, the enqueue, COMMIT: 9; then the row's insert and the audit insert after the host.
  // On: the sealed-route row read, the four reads together, BEGIN + the lock with the count, the enqueue, COMMIT:
  // 5; and nothing after the host (no insert, the audit row not waited for).
  expect(counts.off).toEqual([{ enqueuedAt: 9, afterHost: 2, snapshotInserts: 1 }, { enqueuedAt: 9, afterHost: 2, snapshotInserts: 1 }]);
  expect(counts.on).toEqual([{ enqueuedAt: 5, afterHost: 0, snapshotInserts: 0 }, { enqueuedAt: 5, afterHost: 0, snapshotInserts: 0 }]);
}, 60_000);
