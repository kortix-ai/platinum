// hosts.complete_pipelined_snapshot (api/hosts.ts completeSnapshotInOneTrip): the done report of a user snapshot
// that POST /v1/sandboxes/:id/snapshot enqueued commits in ONE database round trip instead of four, and ends in
// exactly the state the ordinary completion leaves: the command row, the signed snapshots row (its meter and
// placement fields), the host.sandbox.snapshot.done audit row, snapshot.created, and the waiters' events. Only the
// completion of a command the route noted (snapshotCaptureHint.ts) tries it, once; a command row that says
// anything else, a duplicate or a late report rolls back and runs the ordinary path.
//
// Each twin case runs on two fixtures, flag off (today's path) then on; the outcomes, with each twin's ids and
// instants taken out, must be equal.
//
// Run:
//   bash -c 'cd apps/api && DATABASE_URL=... NODE_ENV=test bun test ./src/api/hosts.snapshot-one-trip.int.test.ts'

import { expect, beforeAll, afterAll, afterEach, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ulid } from 'ulid';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, makeHostCommand, cleanupOrg } from '../test/factories';
import { roundTrips } from '../test/roundTrips';
import { __setConfigValueForTest, K } from '../config';
import { waitForCommandRow, waitForSandboxState } from '../sandboxEvents';
import * as webhookEmitter from '../webhookEmitter';
import { init as initSnapshotSig, verify as verifySnapshotSig } from '../snapshotSig';
import { hostsRoute, snapshotOneTripCounts } from './hosts';
import { sandboxesRoute } from './sandboxes';
import { noteSnapshotCapture, __resetSnapshotHints, __snapshotHintCount, takeSnapshotCapture } from '../snapshotCaptureHint';
import { expectSnapshotRecord, takeSnapshotRecorded, __resetSnapshotRecords } from '../snapshotRecorded';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let tplId = '';
const HOSTS: string[] = [];
const SBX: string[] = [];
let currentAuth: any;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/hosts', hostsRoute);
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));

const setFlag = (on: boolean | undefined) => __setConfigValueForTest(K.COMPLETE_PIPELINED_SNAPSHOT, on);
const complete = (host: string, body: unknown) => {
  currentAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: host, scopes: ['host:*'] };
  return Promise.resolve(app.request(`/hosts/${host}/commands/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }));
};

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
  __resetSnapshotHints();
  __resetSnapshotRecords();
});

afterAll(async () => {
  hook?.mockRestore();
  if (!pg) return;
  await pg`DELETE FROM audit_events WHERE resource_id = ANY(${SBX})`.catch(() => {});
  await pg`DELETE FROM snapshots WHERE sandbox_id = ANY(${SBX})`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ANY(${HOSTS}) OR sandbox_id = ANY(${SBX})`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${SBX})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE id = ANY(${SBX})`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ANY(${HOSTS})`.catch(() => {});
  await cleanupOrg(pg as any, orgId).catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${tplId}`.catch(() => {});
  await pg.end();
});

type Fixture = { tag: string; hostId: string; sbxId: string; cmdId: string; snapId: string; durable: boolean; body: any; ids: string[] };

/** A running sandbox on its own host with a sandbox.snapshot in flight, as POST /:id/snapshot enqueues it. */
async function fixture(tag: string, o: { durable?: boolean; finished?: boolean; kind?: 'user' | null } = {}): Promise<Fixture> {
  const hostId = await makeHost(pg as any, { state: 'ready' });
  HOSTS.push(hostId);
  const sbxId = await makeSandbox(pg as any, { orgId, templateId: tplId, hostId }, { state: 'running' });
  SBX.push(sbxId);
  const snapId = `snap_${ulid()}`;
  const cmdId = await makeHostCommand(pg as any, { hostId, sandboxId: sbxId }, {
    op: 'sandbox.snapshot', status: o.finished ? 'failed' : 'in_progress',
    finishedAt: o.finished ? new Date(Date.now() - 60_000) : null,
    errorMessage: o.finished ? ' [reconcile: in_progress past visibility_timeout, host-agent crash?]' : null,
  });
  const kind = o.kind === undefined ? 'user' : o.kind;
  const payload: Record<string, unknown> = { sandboxId: sbxId, snapshotId: snapId, ...(kind ? { snapshotKind: kind } : {}), ...(o.durable ? { durable: true } : {}) };
  await pg!`UPDATE host_commands SET payload = ${pg!.json(payload as any)} WHERE id = ${cmdId}`;
  const body = {
    commandId: cmdId, status: 'done',
    // What a current host agent reports for a finished snapshot (host-agent snapshot.go snapshotVM).
    result: { path: `/var/platinum/data/snapshots/${sbxId}/${snapId}`, manifestHash: 'ab'.repeat(32),
              sizeBytes: 512 * 1024 * 1024, allocatedBytes: 64 * 1024 * 1024, tookMs: 812 },
  };
  return { tag, hostId, sbxId, cmdId, snapId, durable: !!o.durable, body, ids: [hostId, sbxId, cmdId, snapId] };
}

/** The route's note of `f`, as POST /:id/snapshot makes it for an org with the setting. */
const noted = (f: Fixture, over: Partial<Parameters<typeof noteSnapshotCapture>[1]> = {}) => {
  setFlag(true);
  noteSnapshotCapture(f.cmdId, { sandboxId: f.sbxId, snapshotId: f.snapId, hostId: f.hostId, orgId, kind: 'user', durable: f.durable, ...over });
};

/** Read until two reads 100 ms apart agree: the rows a completion writes after its response land late. */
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

type Act = (f: Fixture) => Promise<Response[]>;
const once: Act = async (f) => [await complete(f.hostId, f.body)];

/** What the completion(s) left: answers, rows, events and emissions, with this twin's ids and instants taken out. */
async function run(f: Fixture, act: Act = once): Promise<any> {
  webhooks = [];
  // The waiters, armed before the report, as the route's waitForCommand and a sandbox waiter are.
  const cmdEvent = waitForCommandRow<any>(f.cmdId, 1_500);
  const sbxEvent = waitForSandboxState(f.sbxId, 1_500);
  expectSnapshotRecord(f.cmdId);
  const responses = await act(f);
  const answers = (await Promise.all(responses.map(async (r) => ({ status: r.status, body: await r.json() }))))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const events = { command: await cmdEvent, sandbox: await sbxEvent };
  // Only the one-trip path notes it in this change (the route's reader and the ordinary path's note are not here).
  lastRecorded = takeSnapshotRecorded(f.cmdId);
  const audits = await settled(() => pg!`SELECT org_id, api_key_id, action, resource_type, resource_id, metadata, ip, actor_type, status
                                           FROM audit_events WHERE resource_id = ${f.sbxId} ORDER BY created_at`);
  const cmds = await settled(() => pg!`SELECT id, op, status, result, error_message, attempts, finished_at IS NOT NULL AS finished
                                         FROM host_commands WHERE host_id = ${f.hostId} ORDER BY id`);
  const snaps = await pg!`SELECT id, sandbox_id, manifest_key, manifest_signature, size_bytes, unique_bytes, kind, durable, host_id,
                                 billed_through, volume_attachment_manifest
                            FROM snapshots WHERE sandbox_id = ${f.sbxId} ORDER BY id`;
  // Every row's signature verifies against its own sandbox, snapshot, hash and size (as POST /:id/restore checks it).
  const signatures = snaps.map((s: any) => {
    if (s.manifest_signature === 'unsigned-v1') return 'unsigned';
    const env = JSON.parse(s.manifest_signature);
    return verifySnapshotSig({ v: 1, sandbox_id: s.sandbox_id, snapshot_id: s.id, manifest_hash: env.manifest_hash,
      size_bytes: Number(s.size_bytes), ts: env.ts }, env).ok ? 'verified' : 'invalid';
  });
  await settled(async () => webhooks.length);
  const out = { answers, cmds, snaps: snaps.map((s: any) => ({ ...s, manifest_signature: 'SIG' })), signatures, audits,
    webhooks: webhooks.map((w) => ({ event: w.event, payload: w.payload })), events };
  let text = JSON.stringify(out, (_k, v) => (v instanceof Date ? 'T' : v));
  for (const id of [...f.ids].sort((a, b) => b.length - a.length)) text = text.split(id).join(`<${f.ids.indexOf(id)}>`);
  text = text.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'T');
  return JSON.parse(text);
}

type Path = 'one-trip' | 'fell-back' | 'not-tried';
let lastRecorded = false;

/** Run a case on twins, flag off then on (as `enable` sets it); the outcomes must be equal. */
async function twin(name: string, make: (tag: string) => Promise<Fixture>, enable: (f: Fixture) => void = noted, act: Act = once): Promise<{ off: any; on: any; path: Path }> {
  const a = await make(`${name}_off`), b = await make(`${name}_on`);
  setFlag(false);
  const before0 = { ...snapshotOneTripCounts };
  const off = await run(a, act);
  expect(snapshotOneTripCounts).toEqual(before0); // flag off: never tried
  enable(b);
  const before = { ...snapshotOneTripCounts };
  const on = await run(b, act);
  const path: Path = snapshotOneTripCounts.committed > before.committed ? 'one-trip'
    : snapshotOneTripCounts.fellBack > before.fellBack ? 'fell-back' : 'not-tried';
  expect(on).toEqual(off);
  return { off, on, path };
}

dbTest('a user snapshot reported done: one trip, the same command, signed row, audit, webhook and waiter events', async () => {
  const r = await twin('user', (t) => fixture(t));
  expect(r.path).toBe('one-trip');
  expect(r.on.answers).toEqual([{ status: 200, body: { ok: true } }]);
  expect(r.on.cmds).toEqual([expect.objectContaining({ op: 'sandbox.snapshot', status: 'done', attempts: 1, finished: true, error_message: null })]);
  expect(r.on.snaps).toEqual([{ id: '<3>', sandbox_id: '<1>', manifest_key: '/var/platinum/data/snapshots/<1>/<3>', manifest_signature: 'SIG',
    size_bytes: '536870912', unique_bytes: '67108864', kind: 'user', durable: false, host_id: '<0>', billed_through: null,
    volume_attachment_manifest: [] }]);
  expect(r.on.signatures).toEqual(['verified']);
  expect(r.on.audits).toEqual([expect.objectContaining({ org_id: orgId, action: 'host.sandbox.snapshot.done', resource_type: 'sandbox',
    resource_id: '<1>', status: 'ok', actor_type: 'system', metadata: { hostId: '<0>', commandId: '<2>', op: 'sandbox.snapshot', errorMessage: null } })]);
  expect(r.on.webhooks).toEqual([{ event: 'snapshot.created', payload: { snapshot_id: '<3>', sandbox_id: '<1>', size_bytes: 536870912, via: 'api' } }]);
  expect(r.on.events.command).toMatchObject({ woken: true, payload: { id: '<2>', status: 'done', op: 'sandbox.snapshot', attempts: 1 } });
  expect(r.on.events.command.payload.__finalized).toBeUndefined();
  expect(r.on.events.sandbox).toEqual({ woken: true });
  // The route waiting on this command in this process may skip its own insert (snapshotRecorded.ts).
  expect(lastRecorded).toBe(true);
}, 30_000);

dbTest('a durable snapshot: one trip, the row durable on the host that took it', async () => {
  const r = await twin('durable', (t) => fixture(t, { durable: true }));
  expect(r.path).toBe('one-trip');
  expect(r.on.snaps[0]).toMatchObject({ durable: true, kind: 'user', host_id: '<0>' });
}, 30_000);

dbTest('a hint the command row does not bear out (another snapshot id, kind or durability): rolled back, the ordinary path writes the row', async () => {
  for (const [name, over] of [
    ['snapid', { snapshotId: `snap_${ulid()}` }],
    ['kind', { kind: null }],
    ['durability', { durable: true }],
    ['sandbox', { sandboxId: 'sbx_not_this_one' }],
  ] as const) {
    const r = await twin(`mismatch_${name}`, (t) => fixture(t), (f) => noted(f, over as any));
    expect({ name, path: r.path, snaps: r.on.snaps.length }).toEqual({ name, path: 'fell-back', snaps: 1 });
    expect(r.on.snaps[0]).toMatchObject({ id: '<3>', durable: false, kind: 'user' });
  }
}, 60_000);

dbTest("a fork's own snapshot (no snapshotKind) completed against a user hint: rolled back, the ordinary path writes its unmetered row", async () => {
  const r = await twin('forkcmd', (t) => fixture(t, { kind: null }), (f) => noted(f, { kind: 'user' }));
  expect(r.path).toBe('fell-back');
  expect(r.on.snaps).toEqual([expect.objectContaining({ id: '<3>', kind: null, durable: false })]);
  expect(r.on.webhooks).toEqual([{ event: 'snapshot.created', payload: { snapshot_id: '<3>', sandbox_id: '<1>', size_bytes: 536870912, via: 'fork' } }]);
}, 30_000);

dbTest('a hint naming another host: not tried, the ordinary path answers', async () => {
  const r = await twin('otherhost', (t) => fixture(t), (f) => noted(f, { hostId: 'host_not_this_one' }));
  expect(r.path).toBe('not-tried');
  expect(r.on.snaps.length).toBe(1);
}, 30_000);

dbTest('an org without the setting: not tried even with a hint; its override turns it on with the flag off', async () => {
  const r = await twin('orgoff', (t) => fixture(t), (f) => {
    noted(f);
    __setConfigValueForTest(K.ORG_OVERRIDES, { [orgId]: { completePipelinedSnapshot: false } });
  });
  expect(r.path).toBe('not-tried');
  const r2 = await twin('orgon', (t) => fixture(t), (f) => {
    noted(f);
    setFlag(false);
    __setConfigValueForTest(K.ORG_OVERRIDES, { [orgId]: { completePipelinedSnapshot: true } });
  });
  expect(r2.path).toBe('one-trip');
}, 60_000);

dbTest('a duplicate report: the first commits in one trip, the copy is a duplicate; one row, one audit row, one snapshot.created', async () => {
  const twice: Act = async (f) => [await complete(f.hostId, f.body), await complete(f.hostId, f.body)];
  const r = await twin('dup', (t) => fixture(t), noted, twice);
  expect(r.path).toBe('one-trip');
  expect(r.on.answers).toEqual([{ status: 200, body: { duplicate: true, ok: true } }, { status: 200, body: { ok: true } }]);
  expect(r.on.snaps.length).toBe(1);
  expect(r.on.audits.length).toBe(1);
  expect(r.on.webhooks.length).toBe(1);
}, 30_000);

dbTest('two copies at once: exactly one finalizes and writes the row', async () => {
  const together: Act = async (f) => Promise.all([complete(f.hostId, f.body), complete(f.hostId, f.body)]);
  const r = await twin('race', (t) => fixture(t), noted, together);
  expect(r.on.answers).toEqual([{ status: 200, body: { duplicate: true, ok: true } }, { status: 200, body: { ok: true } }]);
  expect(r.on.snaps.length).toBe(1);
  expect(r.on.audits.length).toBe(1);
  expect(r.on.webhooks.length).toBe(1);
}, 30_000);

dbTest('a late report of a command the reconciler already failed: rolled back, then the same duplicate answer and no row', async () => {
  const r = await twin('late', (t) => fixture(t, { finished: true }));
  expect(r.path).toBe('fell-back');
  expect(r.on.answers).toEqual([{ status: 200, body: { duplicate: true, ok: true } }]);
  expect(r.on.snaps).toEqual([]);
  expect(r.on.cmds).toEqual([expect.objectContaining({ status: 'failed' })]);
}, 30_000);

dbTest('the hint is taken by the first report of its command, whatever it says: a failed report then a done copy is not tried', async () => {
  const f = await fixture('takenonce');
  noted(f);
  expect(__snapshotHintCount()).toBe(1);
  const failed = await complete(f.hostId, { commandId: f.cmdId, status: 'failed', errorMessage: 'snapshot: disk full' });
  expect(failed.status).toBe(200);
  expect(__snapshotHintCount()).toBe(0);
  expect(takeSnapshotCapture(f.cmdId)).toBeUndefined();
}, 30_000);

// ── round trips ───────────────────────────────────────────────────────────────

dbTest('round trips: the ordinary report commits after 4 (read the command, BEGIN + finalize, insert, COMMIT); the one-trip report after 1', async () => {
  // Warm the modules both paths load lazily (a first import outlasts a held reply).
  for (const on of [false, true]) {
    const w = await fixture(`rt_warm_${on}`);
    setFlag(on);
    if (on) noted(w);
    expect((await complete(w.hostId, w.body)).status).toBe(200);
  }
  const counts: Record<string, { commitDepth: number; rt: number }> = {};
  for (const on of [false, true]) {
    const f = await fixture(`rt_${on}`);
    setFlag(on);
    if (on) noted(f);
    const { result, rt, stmts } = await roundTrips(async () => { const res = await complete(f.hostId, f.body); await res.json(); return res; });
    expect(result.status).toBe(200);
    const commit = stmts.find((s) => /^commit\b/i.test(s.sql));
    counts[on ? 'on' : 'off'] = { commitDepth: commit?.depth ?? -1, rt };
    expect((await pg!`SELECT count(*)::int AS n FROM snapshots WHERE id = ${f.snapId}`)[0].n).toBe(1);
  }
  expect(counts.off.commitDepth).toBe(4);
  expect(counts.on.commitDepth).toBe(1);
  expect(counts.on.rt).toBe(1);
  expect(counts.off.rt).toBeGreaterThanOrEqual(5);
}, 60_000);

// ── the route notes it ───────────────────────────────────────────────────────

dbTest('POST /:id/snapshot notes its command for an org with the setting, and its report then commits in one trip', async () => {
  for (const on of [false, true]) {
    setFlag(on);
    const hostId = await makeHost(pg as any, { state: 'ready' });
    HOSTS.push(hostId);
    const sbxId = await makeSandbox(pg as any, { orgId, templateId: tplId, hostId }, { state: 'running' });
    SBX.push(sbxId);
    currentAuth = { role: 'org', orgId, apiKeyId: null, userId: null, scopes: undefined };
    const before = { ...snapshotOneTripCounts };
    const post = Promise.resolve(app.request(`/v1/sandboxes/${sbxId}/snapshot`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }));
    let cmd: any;
    for (let i = 0; i < 200 && !cmd; i++) {
      [cmd] = await pg!`SELECT id, payload FROM host_commands WHERE sandbox_id = ${sbxId} AND op = 'sandbox.snapshot'`;
      if (!cmd) await Bun.sleep(10);
    }
    expect(cmd).toBeTruthy();
    // The route notes it as its capture's COMMIT answers, which may land just after this read saw the row.
    for (let i = 0; i < 100 && on && __snapshotHintCount() === 0; i++) await Bun.sleep(5);
    expect(__snapshotHintCount()).toBe(on ? 1 : 0);
    const done = await complete(hostId, { commandId: cmd.id, status: 'done',
      result: { path: `local://${sbxId}/${cmd.payload.snapshotId}`, manifestHash: 'cd'.repeat(32), sizeBytes: 4096, allocatedBytes: 4096, tookMs: 5 } });
    expect(done.status).toBe(200);
    const res = await post;
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: cmd.payload.snapshotId, sandbox_id: sbxId, size_bytes: 4096, took_ms: 5, signed: true });
    expect(snapshotOneTripCounts.committed - before.committed).toBe(on ? 1 : 0);
    expect((await pg!`SELECT count(*)::int AS n FROM snapshots WHERE id = ${cmd.payload.snapshotId}`)[0].n).toBe(1);
  }
}, 60_000);
