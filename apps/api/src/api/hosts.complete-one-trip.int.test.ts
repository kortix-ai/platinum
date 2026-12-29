// hosts.complete_pipelined (api/hosts.ts completeRunningInOneTrip): a host's running report of a
// sandbox.create, sandbox.restore_clone or sandbox.start (and, with hosts.complete_pipelined_clone, of the
// sandbox.clone of a clone or a create from a snapshot) commits in ONE database round trip, and ends in
// exactly the state the ordinary completion leaves. Only the completion of a boot this control plane
// noted (bootOrgHint.ts) tries it, once; every guard that does not hold hands it to the ordinary path.
//
// Each case runs twice on twin fixtures: once with the flag off (today's path) and once with it on. The
// two outcomes must be equal: the host's answers, the command row, the sandbox row, the audit rows, the
// webhooks, the host events, the billing events, the waiters' events and the exec-route prime, each with
// this twin's ids and instants taken out. With the flag on, the case also says which way it went: one
// trip, handed to the ordinary path after trying, or never tried.
//
// Run:
//   bash -c 'cd apps/api && DATABASE_URL=... NODE_ENV=test bun test ./src/api/hosts.complete-one-trip.int.test.ts'

import { expect, beforeAll, afterAll, afterEach, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeCreditAccount, cleanupOrg } from '../test/factories';
import { roundTrips } from '../test/roundTrips';
import { __setConfigValueForTest, K } from '../config';
import { waitForCommandRow, waitForSandboxState } from '../sandboxEvents';
import * as webhookEmitter from '../webhookEmitter';
import { hostsRoute, oneTripCompletionCounts, oneTripCompletionEligible } from './hosts';
import { sandboxesRoute, __sbxCachedForTests } from './sandboxes';
import { noteBoot, notePeerBootHint, __peekBoot, __resetBootOrgHints } from '../bootOrgHint';
import { bootHintStats, installSandboxEventsDbWake, resetDbWakeForTests, sandboxEventStats, selfForTests, startDbWake, dbWakeHealthy, SANDBOX_EVENT_CHANNEL } from '../dbWake';
import { url as dbUrl } from '../db/client';
import { AsyncLocalStorage } from 'node:async_hooks';
import { dirname, join } from 'node:path';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let tplId = '';
const RUN = `${process.pid.toString(36)}${Date.now().toString(36)}`;
const HOSTS: string[] = [];
const SBX: string[] = [];
const TPLS: string[] = [];
const ORGS: string[] = [];
let seq = 0;
let currentAuth: any;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', hostsRoute);

const setFlag = (on: boolean | undefined) => __setConfigValueForTest(K.COMPLETE_PIPELINED, on);
const complete = (host: string, body: unknown) => {
  currentAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: host, scopes: ['host:*'] };
  return Promise.resolve(app.request(`/${host}/commands/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }));
};

let webhooks: any[] = [];
let hook: ReturnType<typeof spyOn> | null = null;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  tplId = await makeTemplate(pg);
  hook = spyOn(webhookEmitter, 'fireWebhook').mockImplementation(((org: string, event: string, payload: any) => {
    webhooks.push({ org, event, payload });
  }) as any);
});

afterEach(() => {
  setFlag(undefined); __setConfigValueForTest(K.COMPLETE_PIPELINED_CLONE, undefined); __setConfigValueForTest(K.COMPLETE_CROSS_PROCESS, undefined);
  __setConfigValueForTest(K.SANDBOX_EVENTS_DB_WAKE, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined); __resetBootOrgHints();
});

afterAll(async () => {
  hook?.mockRestore();
  if (!pg) return;
  await pg`DELETE FROM audit_events WHERE resource_id = ANY(${SBX})`.catch(() => {});
  await pg`DELETE FROM host_events WHERE host_id = ANY(${HOSTS})`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ANY(${HOSTS}) OR sandbox_id = ANY(${SBX})`.catch(() => {});
  await pg`DELETE FROM volume_mounts WHERE sandbox_id = ANY(${SBX})`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${SBX})`.catch(() => {});
  await pg`DELETE FROM sandbox_idempotency_keys WHERE sandbox_id = ANY(${SBX})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE id = ANY(${SBX})`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ANY(${HOSTS})`.catch(() => {});
  for (const o of [orgId, ...ORGS]) await cleanupOrg(pg, o).catch(() => {});
  await pg`DELETE FROM templates WHERE id = ANY(${[tplId, ...TPLS]})`.catch(() => {});
  await pg.end();
});

async function host(tag: string): Promise<string> {
  const id = `host_c1t_${RUN}_${tag}`;
  await pg!`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at, unarchive_refs_v,
             cpu_allocated, ram_allocated_mb, disk_allocated_gb, metadata)
           VALUES (${id}, 'test-dc-c1t', 'tz', '203.0.113.71', 'ready', 64, 262144, 2000, now(), now(), 0, 4, 2048, 8,
                   ${pg!.json({ cpu_used_pct: 1, netPolicyV: 3 })})`;
  HOSTS.push(id);
  return id;
}

type Fixture = { tag: string; hostId: string; sbxId: string; cmdId: string; body: any; ids: string[] };
type SbxOpts = {
  state: string; hostId?: string; deleted?: boolean; metadata?: Record<string, unknown>; snapCaptureToken?: string | null;
  relocationOrigin?: string | null; stoppedAt?: Date | null;
};
type CmdOpts = { op: string; sandboxId?: string | null; hostId?: string; payload?: Record<string, unknown>; finished?: boolean; createdAt?: Date; id?: string };

async function sandbox(tag: string, o: SbxOpts): Promise<string> {
  const id = `sbx_c1t_${RUN}_${tag}`;
  // stop_cpu_features and stop_kernel_release set: a running report must clear both.
  await pg!`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at, runtime, internal_ip,
             metadata, snap_capture_token, relocation_origin_host_id, stopped_at, deleted_at, error_message, stop_cpu_features, stop_kernel_release)
           VALUES (${id}, ${orgId}, ${tplId}, ${o.hostId ?? null}, ${o.state}, 1, 512, 2, now() - interval '1 minute', 'microvm', '10.9.0.2',
                   ${pg!.json((o.metadata ?? { keep: 1 }) as any)}, ${o.snapCaptureToken ?? null}, ${o.relocationOrigin ?? null},
                   ${o.stoppedAt ?? null}, ${o.deleted ? new Date() : null}, 'an earlier refusal', ${pg!.json({ flags: ['avx'] })}, '6.1.0-c1t')`;
  await pg!`INSERT INTO sandbox_billing_watermark (sandbox_id, billed_through, storage_billed_through, updated_at) VALUES (${id}, now(), now(), now())`;
  SBX.push(id);
  return id;
}

async function command(tag: string, o: CmdOpts): Promise<string> {
  const id = o.id ?? `cmd_c1t_${RUN}_${tag}_${++seq}`;
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, picked_at, acked_at, attempts, max_attempts, finished_at)
           VALUES (${id}, ${o.hostId!}, ${o.sandboxId ?? null}, ${o.op}, ${pg!.json((o.payload ?? {}) as any)},
                   ${o.finished ? 'done' : 'in_progress'}, ${o.createdAt ?? new Date(Date.now() - 30_000)}, now(), now(), 0, 1,
                   ${o.finished ? new Date(Date.now() - 1000) : null})`;
  return id;
}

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

/** What the completion(s) left: the answers, the rows they touched, what they emitted. Ids are taken out. */
async function run(f: Fixture, act: Act = once): Promise<any> {
  webhooks = [];
  // The waiters, armed before the report, as a waited create (waitForSandboxTarget) and a /start are.
  const sbxEvent = waitForSandboxState(f.sbxId, 1_500);
  const cmdEvent = waitForCommandRow<any>(f.cmdId, 1_500);
  const responses = await act(f);
  const answers = (await Promise.all(responses.map(async (r) => ({ status: r.status, body: await r.json() }))))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const events = { sandbox: await sbxEvent, command: await cmdEvent };
  const hostIds = f.ids.filter((x) => x.startsWith('host_'));
  const audits = await settled(() => pg!`SELECT org_id, api_key_id, action, resource_type, resource_id, metadata, ip, actor_type, status, actor_user_id, source
                                           FROM audit_events WHERE resource_id = ${f.sbxId} ORDER BY created_at`);
  const hostEvents = await settled(() => pg!`SELECT kind, severity, message FROM host_events WHERE host_id = ANY(${hostIds}) ORDER BY kind`);
  const cmds = await settled(() => pg!`SELECT id, op, status, result, error_message, attempts, finished_at IS NOT NULL AS finished
                                         FROM host_commands WHERE host_id = ANY(${hostIds}) ORDER BY op, id`);
  const [sbx] = await pg!`SELECT state, host_id, internal_ip, error_message, metadata, snap_refs_capture_token, stop_cpu_features,
                                stop_kernel_release, relocation_origin_host_id, deleted_at IS NOT NULL AS deleted,
                                started_at IS NOT NULL AS started, stopped_at, billable_since IS NOT NULL AS billable
                           FROM sandboxes WHERE id = ${f.sbxId}`;
  const billing = await pg!`SELECT count(*)::int AS n FROM billing_events WHERE sandbox_id = ${f.sbxId}`;
  const out = { answers, sbx, cmds, audits, webhooks, hostEvents, events, primed: __sbxCachedForTests(f.sbxId), billing: billing[0].n };
  // Take this twin's ids and instants out.
  let text = JSON.stringify(out, (_k, v) => (v instanceof Date ? 'T' : v));
  for (const id of [...f.ids].sort((a, b) => b.length - a.length)) text = text.split(id).join(`<${f.ids.indexOf(id)}>`);
  // Ids minted by the completion itself (a command it enqueues elsewhere) differ per twin.
  text = text.replace(/"at":"[^"]+"/g, '"at":"T"').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'T').replace(/cmd_[0-9A-Z]{26}/g, 'cmd_<new>');
  return JSON.parse(text);
}

type Path = 'one-trip' | 'fell-back' | 'not-tried';
/** The flag on, and this boot noted as the create or start route notes it. */
const noted = (f: Fixture) => { setFlag(true); noteBoot(f.sbxId, orgId, f.cmdId); };

/** Run a case on twins, flag off then on (as `enable` sets it); the outcomes must be equal. Returns the
 *  second twin's path. */
async function twin(name: string, make: (tag: string) => Promise<Fixture>, enable: (f: Fixture) => void = noted, act: Act = once): Promise<{ off: any; on: any; path: Path }> {
  const a = await make(`${name}_off`), b = await make(`${name}_on`);
  setFlag(false);
  const overrides = name.startsWith('prime') ? { [orgId]: { execRoutePrime: true } } : undefined;
  __setConfigValueForTest(K.ORG_OVERRIDES, overrides);
  const before0 = { ...oneTripCompletionCounts };
  const off = await run(a, act);
  expect(oneTripCompletionCounts).toEqual(before0); // flag off: the one-trip path is never tried
  enable(b);
  const before = { ...oneTripCompletionCounts };
  const on = await run(b, act);
  const path: Path = oneTripCompletionCounts.committed > before.committed ? 'one-trip'
    : oneTripCompletionCounts.fellBack > before.fellBack ? 'fell-back' : 'not-tried';
  expect(on).toEqual(off);
  return { off, on, path };
}

const running = (cmdId: string, sbxId: string, extra: Record<string, unknown> = {}, result: unknown = { ok: true }) =>
  ({ commandId: cmdId, status: 'done', result, sandboxStateUpdate: { sandboxId: sbxId, state: 'running', internalIp: '10.9.0.7' }, ...extra });

/** A boot of `op` on its own host, for a sandbox in `state`, reported running. */
function boot(op: string, state: string, opts: { sbx?: Partial<SbxOpts>; cmd?: Partial<CmdOpts>; result?: unknown; body?: (f: Fixture) => any } = {}) {
  return async (tag: string): Promise<Fixture> => {
    const h = await host(tag);
    const s = await sandbox(tag, { state, hostId: h, ...opts.sbx });
    const cmdId = await command(tag, { op, sandboxId: s, hostId: h, ...opts.cmd });
    const f: Fixture = { tag, hostId: h, sbxId: s, cmdId, body: running(cmdId, s, {}, opts.result ?? { ok: true }), ids: [h, s, cmdId] };
    if (opts.body) f.body = opts.body(f);
    return f;
  };
}

// ── the cases the one-trip path commits ──────────────────────────────────────

dbTest('create reported running: one trip, the same rows, audit, webhook and waiter events as the ordinary path', async () => {
  const r = await twin('create', boot('sandbox.create', 'provisioning'));
  expect(r.path).toBe('one-trip');
  expect(r.on.answers).toEqual([{ status: 200, body: { ok: true } }]);
  expect(r.on.sbx).toMatchObject({ state: 'running', internal_ip: '10.9.0.7', error_message: null, stop_cpu_features: null,
    stop_kernel_release: null, started: true, metadata: { keep: 1 } });
  expect(r.on.cmds).toEqual([expect.objectContaining({ status: 'done', attempts: 1, finished: true, result: { ok: true } })]);
  expect(r.on.audits).toEqual([expect.objectContaining({ action: 'host.sandbox.create.done', status: 'ok', actor_type: 'system' })]);
  expect(r.on.webhooks).toEqual([expect.objectContaining({ event: 'sandbox.state_updated' })]);
  expect(r.on.events.sandbox).toEqual({ woken: true, payload: { id: '<1>', orgId: expect.any(String), state: 'running', pendingPolicy: false, pooled: false } });
  expect(r.on.events.command).toMatchObject({ woken: true, payload: { id: '<2>', status: 'done', op: 'sandbox.create', attempts: 1 } });
  expect(r.on.events.command.payload.__finalized).toBeUndefined();
  expect(r.on.billing).toBe(0);
}, 30_000);

dbTest('restore_clone reported running: one trip, identical outcome', async () => {
  const r = await twin('restore', boot('sandbox.restore_clone', 'provisioning'));
  expect(r.path).toBe('one-trip');
  expect(r.on.sbx.state).toBe('running');
}, 30_000);

dbTest('clone (a clone or a create from a snapshot, born resuming) reported running: one trip, identical outcome', async () => {
  const r = await twin('clone', boot('sandbox.clone', 'resuming'));
  expect(r.path).toBe('one-trip');
  expect(r.on.sbx).toMatchObject({ state: 'running', internal_ip: '10.9.0.7', error_message: null, stop_cpu_features: null,
    stop_kernel_release: null, started: true, metadata: { keep: 1 } });
  expect(r.on.audits).toEqual([expect.objectContaining({ action: 'host.sandbox.clone.done', status: 'ok', actor_type: 'system' })]);
  expect(r.on.webhooks).toEqual([expect.objectContaining({ event: 'sandbox.state_updated' })]);
  expect(r.on.events.command).toMatchObject({ woken: true, payload: { id: '<2>', status: 'done', op: 'sandbox.clone', attempts: 1 } });
}, 30_000);

dbTest('a create and a restore whose row carries a stop record: dropped, as the ordinary path drops it', async () => {
  for (const op of ['sandbox.create', 'sandbox.restore_clone']) {
    const r = await twin(`laststop_${op.split('.')[1]}`, boot(op, 'provisioning', { sbx: { metadata: { keep: 1, last_stop: { memory_saved: true } } } }));
    expect({ op, path: r.path, metadata: r.on.sbx.metadata }).toEqual({ op, path: 'one-trip', metadata: { keep: 1 } });
  }
}, 30_000);

dbTest('start reported running: one trip; last_start written, last_stop dropped, the stop epoch consumed', async () => {
  const r = await twin('start', boot('sandbox.start', 'starting', {
    sbx: { metadata: { keep: 1, last_stop: { memory_saved: true } }, snapCaptureToken: 'cap1' },
    result: { ok: true, restore: 'memory', ramRestored: true },
  }));
  expect(r.path).toBe('one-trip');
  expect(r.on.sbx.metadata).toEqual({ keep: 1, last_start: { restore: 'memory', ram_restored: true, command_id: '<2>', at: 'T' } });
  expect(r.on.sbx.snap_refs_capture_token).toBe('ran:cap1');
  expect(r.on.events.sandbox.payload.lastStart).toEqual({ restore: 'memory', ram_restored: true, command_id: '<2>', at: 'T' });
}, 30_000);

dbTest('start of a box restored disk-only, with a resumed capture that is not the stop epoch: the same host events', async () => {
  const r = await twin('startevents', boot('sandbox.start', 'starting', {
    sbx: { snapCaptureToken: 'cap-now' },
    result: { ok: true, restore: 'disk_only', ramRestored: false, resumedCaptureToken: 'cap-old' },
  }));
  expect(r.path).toBe('one-trip');
  expect(r.on.hostEvents.map((e: any) => e.kind)).toEqual(['snapshot_epoch_mismatch', 'start_ram_not_restored']);
}, 30_000);

dbTest('a start the reconciler marked failed-start after it was issued: the running report disproves it, in one trip', async () => {
  const r = await twin('disproved', boot('sandbox.start', 'failed-start', { sbx: { stoppedAt: new Date() } }));
  expect(r.path).toBe('one-trip');
  expect(r.on.sbx.state).toBe('running');
}, 30_000);

dbTest('a running report that ends a relocation: the origin cleared and released, as the ordinary path does', async () => {
  const r = await twin('reloc', async (tag) => {
    const origin = await host(`${tag}o`);
    const f = await boot('sandbox.start', 'starting', { sbx: { relocationOrigin: origin, snapCaptureToken: 'cap1' } })(tag);
    f.ids.push(origin);
    return f;
  });
  expect(r.path).toBe('one-trip');
  expect(r.on.sbx.relocation_origin_host_id).toBe(null);
}, 30_000);

dbTest('a pending network policy is settled the same way: the stored policy pushed to the host after the commit', async () => {
  const pending = { v: 2, allow: [], deny: [], domains: [], allowDns: [], rules: [], proxy: false, applied_at: null };
  const r = await twin('pendingpolicy', boot('sandbox.create', 'provisioning', { sbx: { metadata: { keep: 1, network: pending } } }));
  expect(r.path).toBe('one-trip');
  expect(r.on.events.sandbox.payload.pendingPolicy).toBe(true);
  expect(r.on.cmds.map((c: any) => c.op)).toEqual(['sandbox.create', 'sandbox.egress_policy']);
}, 30_000);

dbTest('exec_route_prime on for the org: the same outcome in one trip, and the row is primed for the first exec', async () => {
  const r = await twin('prime', boot('sandbox.create', 'provisioning'));
  expect(r.path).toBe('one-trip');
  expect(r.on.primed).toBe(true);
}, 30_000);

dbTest('a sandbox with live mounts still gets its drive sync after a one-trip completion; one without does not read for it', async () => {
  const plain = await boot('sandbox.start', 'starting')('mountsno');
  noted(plain);
  const { stmts } = await roundTrips(async () => { const r = await complete(plain.hostId, plain.body); await r.json(); await Bun.sleep(100); return r; });
  expect(stmts.some((s) => /FROM volume_mounts m JOIN volumes v/.test(s.sql))).toBe(false);
  const mounted = await boot('sandbox.start', 'starting')('mountsyes');
  await pg!`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb) VALUES (${`vol_c1t_${RUN}`}, ${orgId}, ${`c1t-${RUN}`}, 'vol', 'vold', 'volume', 'available', 1)`;
  await pg!`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, state, generation, updated_at)
            VALUES (${`vm_c1t_${RUN}`}, ${`vol_c1t_${RUN}`}, ${orgId}, ${mounted.sbxId}, ${mounted.hostId}, '/data', 'mounted', 1, now())`;
  noted(mounted);
  const second = await roundTrips(async () => { const r = await complete(mounted.hostId, mounted.body); await r.json(); await Bun.sleep(100); return r; });
  expect(second.stmts.some((s) => /FROM volume_mounts m JOIN volumes v/.test(s.sql))).toBe(true);
  await pg!`DELETE FROM volume_mounts WHERE id = ${`vm_c1t_${RUN}`}`;
  await pg!`DELETE FROM volumes WHERE id = ${`vol_c1t_${RUN}`}`;
}, 30_000);

// ── a boot another process noted (hosts.complete_cross_process) ──────────────

/** The flag on, the org with createGateBatch and the setting, and the boot noted by ANOTHER process (a peer hint). */
const peerNoted = (overrides: Record<string, unknown> = { createGateBatch: true, completeCrossProcess: true }) => (f: Fixture) => {
  setFlag(true);
  __setConfigValueForTest(K.ORG_OVERRIDES, { [orgId]: overrides });
  expect(notePeerBootHint({ sandboxId: f.sbxId, orgId, commandId: f.cmdId, op: f.body.__op ?? 'sandbox.create' })).toBe(true);
};

dbTest('a create reported to a process that only heard of its boot from another: one trip, the same outcome as the ordinary path', async () => {
  for (const op of ['sandbox.create', 'sandbox.restore_clone']) {
    const r = await twin(`peer_${op.split('.')[1]}`, async (tag) => {
      const f = await boot(op, 'provisioning')(tag);
      f.body.__op = op;
      return f;
    }, peerNoted());
    expect({ op, path: r.path, state: r.on.sbx.state }).toEqual({ op, path: 'one-trip', state: 'running' });
  }
}, 30_000);

dbTest('a peer hint for a clone while the clone setting is off: not tried, as for this process\'s own', async () => {
  const r = await twin('peer_clone_off', async (tag) => { const f = await boot('sandbox.clone', 'resuming')(tag); f.body.__op = 'sandbox.clone'; return f; },
    peerNoted());
  expect(r.path).toBe('not-tried');
}, 30_000);

dbTest('a peer hint naming another org than the row\'s: the batch refuses, the ordinary path takes it with the same outcome', async () => {
  const r = await twin('peer_wrongorg', async (tag) => { const f = await boot('sandbox.create', 'provisioning')(tag); f.body.__op = 'sandbox.create'; return f; },
    (f) => {
      setFlag(true);
      const other = 'org_c1t_someone_else';
      __setConfigValueForTest(K.ORG_OVERRIDES, { [orgId]: { createGateBatch: true, completeCrossProcess: true }, [other]: { createGateBatch: true, completeCrossProcess: true } });
      expect(notePeerBootHint({ sandboxId: f.sbxId, orgId: other, commandId: f.cmdId, op: 'sandbox.create' })).toBe(true);
    });
  expect(r.path).toBe('fell-back');
}, 30_000);

dbTest('a peer hint for an org without the setting, or without createGateBatch: not tried, the ordinary path', async () => {
  for (const [name, overrides] of [['peer_off', { createGateBatch: true, completeCrossProcess: false }], ['peer_nogb', { completeCrossProcess: true }]] as const) {
    const r = await twin(name, async (tag) => { const f = await boot('sandbox.create', 'provisioning')(tag); f.body.__op = 'sandbox.create'; return f; },
      peerNoted(overrides as Record<string, unknown>));
    expect({ name, path: r.path }).toEqual({ name, path: 'not-tried' });
  }
}, 30_000);

dbTest('the events of a one-trip completion of an org with the setting reach the other processes AT its commit; with a fallback, as before', async () => {
  // This process listens and sends as a control plane does; another connection hears every NOTIFY, as another process.
  await resetDbWakeForTests(dbUrl);
  installSandboxEventsDbWake(() => true);
  startDbWake();
  const ear = (await import('postgres')).default(dbUrl, { max: 1 });
  const heard: Array<{ from: string; d: string[] }> = [];
  try {
    await ear.listen(SANDBOX_EVENT_CHANNEL, (raw) => heard.push(JSON.parse(raw)));
    const t0 = Date.now(); while (!dbWakeHealthy() && Date.now() - t0 < 4_000) await Bun.sleep(20);
    __setConfigValueForTest(K.SANDBOX_EVENTS_DB_WAKE, true);
    const keysOf = (f: Fixture) => [`cmd:${f.cmdId}`, `sbx:${f.sbxId}`];
    const settle = () => Bun.sleep(150);

    // 1. Opted in, one trip: one NOTIFY, from this process, carrying both keys, and nothing flushed after it.
    const a = await boot('sandbox.create', 'provisioning')('commit_on');
    peerNoted()({ ...a, body: { ...a.body, __op: 'sandbox.create' } });
    const flushed0 = sandboxEventStats.keysSent, inCommit0 = bootHintStats.eventsInCommit;
    expect((await complete(a.hostId, a.body)).status).toBe(200);
    await settle();
    expect(heard.filter((m) => m.d.some((k) => keysOf(a).includes(k)))).toEqual([{ from: selfForTests, d: keysOf(a) }]);
    expect(sandboxEventStats.keysSent - flushed0).toBe(0);
    expect(bootHintStats.eventsInCommit - inCommit0).toBe(1);

    // 2. Opted in, but the boot noted by THIS process (its waiter is here): one trip from its own hint, and the keys go
    // out after the commit, as before; no transaction of it carries a NOTIFY.
    const b = await boot('sandbox.create', 'provisioning')('commit_own');
    setFlag(true);
    __setConfigValueForTest(K.ORG_OVERRIDES, { [orgId]: { createGateBatch: true, completeCrossProcess: true } });
    noteBoot(b.sbxId, orgId, b.cmdId);
    const inCommitOwn = bootHintStats.eventsInCommit;
    const flushed1 = sandboxEventStats.keysSent;
    expect((await complete(b.hostId, b.body)).status).toBe(200);
    await settle();
    expect(sandboxEventStats.keysSent - flushed1).toBe(2);
    expect(bootHintStats.eventsInCommit - inCommitOwn).toBe(0);
    expect(heard.filter((m) => m.d.some((k) => keysOf(b).includes(k))).flatMap((m) => m.d).sort()).toEqual(keysOf(b).sort());

    // 3. Opted in, but the one-trip batch finds a guard that does not hold (the row already deleted): it rolls back with
    // its NOTIFY, and the ordinary path's events go out after its own commit, as before.
    const c = await boot('sandbox.create', 'provisioning', { sbx: { deleted: true } })('commit_back');
    peerNoted()({ ...c, body: { ...c.body, __op: 'sandbox.create' } });
    const flushed2 = sandboxEventStats.keysSent, inCommit2 = bootHintStats.eventsInCommit;
    expect((await complete(c.hostId, c.body)).status).toBe(200);
    await settle();
    expect(bootHintStats.eventsInCommit - inCommit2).toBe(0);
    expect(sandboxEventStats.keysSent - flushed2).toBeGreaterThan(0);
    // Each key heard exactly once: the ordinary path's, after its commit; the rolled-back batch told nobody.
    for (const k of keysOf(c)) expect([k, heard.filter((m) => m.d.includes(k)).length]).toEqual([k, 1]);

    // 4. A peer's hint for a command with no row at all: the batch writes nothing, and its NOTIFY goes nowhere.
    const d = await boot('sandbox.create', 'provisioning')('commit_norow');
    const ghost = `cmd_c1t_${RUN}_ghost`;
    setFlag(true);
    __setConfigValueForTest(K.ORG_OVERRIDES, { [orgId]: { createGateBatch: true, completeCrossProcess: true } });
    expect(notePeerBootHint({ sandboxId: d.sbxId, orgId, commandId: ghost, op: 'sandbox.create' })).toBe(true);
    const inCommit3 = bootHintStats.eventsInCommit;
    await complete(d.hostId, { ...d.body, commandId: ghost });
    await settle();
    expect(bootHintStats.eventsInCommit - inCommit3).toBe(0);
    expect(heard.filter((m) => m.d.includes(`cmd:${ghost}`))).toEqual([]);
  } finally {
    await ear.end({ timeout: 2 });
    await resetDbWakeForTests(null);
  }
}, 30_000);

// ── round trips ───────────────────────────────────────────────────────────────

dbTest('round trips before the answer: 4 (create, restore_clone, clone) or 5 (start: its newest-start read) with the flag off, 1 with it on', async () => {
  // Warm the modules both paths load lazily after their COMMIT (a first import outlasts a held reply).
  for (const on of [false, true]) {
    setFlag(on);
    const w = await boot('sandbox.create', 'provisioning')(`rt_warm_${on}`);
    if (on) noted(w);
    expect((await complete(w.hostId, w.body)).status).toBe(200);
  }
  for (const op of ['sandbox.create', 'sandbox.restore_clone', 'sandbox.start', 'sandbox.clone']) {
    const counts: Record<string, number> = {};
    for (const on of [false, true]) {
      setFlag(on);
      const born = op === 'sandbox.start' ? 'starting' : op === 'sandbox.clone' ? 'resuming' : 'provisioning';
      const f = await boot(op, born)(`rt_${op.split('.')[1]}_${on}`);
      if (on) noted(f);
      const { rt, result } = await roundTrips(async () => complete(f.hostId, f.body));
      expect(result.status).toBe(200);
      counts[String(on)] = rt;
    }
    expect({ op, off: counts.false, on: counts.true }).toEqual({ op, off: op === 'sandbox.start' ? 5 : 4, on: 1 });
  }
}, 30_000);

// ── duplicates and races ─────────────────────────────────────────────────────

dbTest('a duplicate completion is never tried: answers duplicate lock-free, one audit row, one webhook, attempts 1', async () => {
  const r = await twin('dup', async (tag) => {
    const f = await boot('sandbox.create', 'provisioning')(tag);
    if (tag.endsWith('_on')) noted(f); else setFlag(false);
    const first = await complete(f.hostId, f.body);
    expect(first.status).toBe(200);
    await Bun.sleep(150);
    return f;
  }, () => setFlag(true));
  expect(r.path).toBe('not-tried');
  expect(r.on.answers).toEqual([{ status: 200, body: { ok: true, duplicate: true } }]);
  expect(r.on.audits.length).toBe(1);
  expect(r.on.webhooks).toEqual([]);
  expect(r.on.cmds[0].attempts).toBe(1);
}, 30_000);

/** Two reports at the same time, both past the check for a finished command and waiting for its row, which they get in the order they came. */
function both(between: (f: Fixture) => void = () => {}): Act {
  return async (f) => {
    const waiter = async (pid: number): Promise<number> => {
      for (let i = 0; i < 500; i++) {
        const [w] = await pg!`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND ${pid}::int = ANY(pg_blocking_pids(pid))`;
        if (w) return w.pid;
        await Bun.sleep(10);
      }
      throw new Error(`nothing waits for backend ${pid}`);
    };
    let reports: Promise<Response>[] = [];
    await pg!.begin(async (t: any) => {
      const [{ pid }] = await t`SELECT pg_backend_pid() AS pid FROM host_commands WHERE id = ${f.cmdId} FOR UPDATE`;
      reports = [complete(f.hostId, f.body)];
      const first = await waiter(pid);
      between(f);
      reports.push(complete(f.hostId, f.body));
      await waiter(first);
    });
    return Promise.all(reports);
  };
}
const oneApplied = (r: { on: any }) => {
  expect(r.on.answers).toEqual([{ status: 200, body: { ok: true, duplicate: true } }, { status: 200, body: { ok: true } }]);
  expect(r.on.sbx.state).toBe('running');
  expect(r.on.cmds).toEqual([expect.objectContaining({ status: 'done', attempts: 1, finished: true })]);
  expect(r.on.audits.length).toBe(1);
  expect(r.on.webhooks.length).toBe(1);
};

dbTest('two concurrent completions of one boot, the one-trip one first: it applies, the other answers duplicate, as the ordinary path', async () => {
  const r = await twin('concurrent', boot('sandbox.create', 'provisioning'), noted, both());
  expect(r.path).toBe('one-trip');
  oneApplied(r);
}, 30_000);

dbTest('two concurrent completions of one boot, the ordinary one first: it applies, the one-trip one keeps nothing and answers duplicate', async () => {
  // Noted only once the first report is under way, so that the second takes the note.
  const r = await twin('concurrent2', boot('sandbox.create', 'provisioning'), () => setFlag(true), both((f) => noteBoot(f.sbxId, orgId, f.cmdId)));
  expect(r.path).toBe('fell-back');
  oneApplied(r);
}, 30_000);

dbTest('two completions of one boot in the same millisecond, both tried: the second finds the first\'s finalize and hands back, never overwriting a stop', async () => {
  setFlag(true);
  const f = await boot('sandbox.create', 'provisioning')('sameinstant');
  const RealDate = Date;
  const frozen = RealDate.now();
  // Only no-argument construction is frozen: the instant each completion mints for its finalize.
  (globalThis as any).Date = class extends RealDate {
    constructor(...a: any[]) { if (a.length) super(...(a as [any])); else super(frozen); }
    static now() { return RealDate.now(); }
  };
  const before = { ...oneTripCompletionCounts };
  let first: any, second: any;
  try {
    noteBoot(f.sbxId, orgId, f.cmdId);
    first = await (await complete(f.hostId, f.body)).json();
    // A /stop claims the row between the two copies.
    await pg!`UPDATE sandboxes SET state = 'stopping' WHERE id = ${f.sbxId}`;
    // As if the boot were noted again (another copy of the report that also tries the batch).
    noteBoot(f.sbxId, orgId, f.cmdId);
    second = await (await complete(f.hostId, f.body)).json();
  } finally { (globalThis as any).Date = RealDate; }
  const audits = await settled(() => pg!`SELECT id FROM audit_events WHERE resource_id = ${f.sbxId}`);
  const [row] = await pg!`SELECT state FROM sandboxes WHERE id = ${f.sbxId}`;
  const [cmd] = await pg!`SELECT attempts FROM host_commands WHERE id = ${f.cmdId}`;
  expect({ first, second, state: row.state, audits: audits.length, attempts: cmd.attempts,
    committed: oneTripCompletionCounts.committed - before.committed, fellBack: oneTripCompletionCounts.fellBack - before.fellBack })
    .toEqual({ first: { ok: true }, second: { ok: true, duplicate: true }, state: 'stopping', audits: 1, attempts: 1, committed: 1, fellBack: 1 });
}, 30_000);

/** The report sent while another transaction holds the sandbox row, which deletes or stops it and commits. */
function racing(change: (id: string) => any): Act {
  return async (f) => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const lockTaken = new Promise<void>((r) => { locked = r; });
    const other = pg!.begin(async (t: any) => {
      await t`SELECT 1 FROM sandboxes WHERE id = ${f.sbxId} FOR UPDATE`;
      locked();
      await held;
      await change(f.sbxId)(t);
    });
    await lockTaken;
    const report = complete(f.hostId, f.body);
    await Bun.sleep(200); // the report is now waiting for the row
    release();
    await other;
    return [await report];
  };
}

dbTest('a delete racing a create\'s report: it lands first, the report finalizes the command and leaves the tombstone', async () => {
  const del = racing((id) => (t: any) => t`UPDATE sandboxes SET deleted_at = now(), state = 'stopping' WHERE id = ${id}`);
  const r = await twin('racedelete', boot('sandbox.create', 'provisioning'), noted, del);
  expect(r.path).toBe('fell-back');
  expect(r.on.sbx).toMatchObject({ state: 'stopping', deleted: true });
  expect(r.on.cmds[0].status).toBe('done');
}, 30_000);

dbTest('a stop racing a start\'s report: it lands first, the start is not written over it', async () => {
  const stop = racing((id) => (t: any) => t`UPDATE sandboxes SET state = 'stopping' WHERE id = ${id}`);
  const r = await twin('racestop', boot('sandbox.start', 'starting'), noted, stop);
  expect(r.path).toBe('fell-back');
  expect(r.on.sbx.state).toBe('stopping');
}, 30_000);

// ── tried, and handed to the ordinary path ──────────────────────────────────

dbTest('fell back: a start whose sandbox was stopped meanwhile (not resurrected)', async () => {
  const r = await twin('stopped', boot('sandbox.start', 'stopped'));
  expect(r.path).toBe('fell-back');
  expect(r.on.sbx.state).toBe('stopped');
  expect(r.on.webhooks).toEqual([]);
  expect(r.on.cmds[0].status).toBe('done');
}, 30_000);

dbTest('a create or restore whose row reads stopping or stopped: written running, as the ordinary path does (both are from-states of running)', async () => {
  for (const [op, state] of [['sandbox.create', 'stopping'], ['sandbox.restore_clone', 'stopped']]) {
    const r = await twin(`fromstate_${state}`, boot(op, state));
    expect({ op, state, path: r.path, now: r.on.sbx.state }).toEqual({ op, state, path: 'one-trip', now: 'running' });
  }
}, 30_000);

dbTest('fell back: the sandbox deleted meanwhile (not resurrected)', async () => {
  const r = await twin('deleted', boot('sandbox.create', 'stopping', { sbx: { deleted: true } }));
  expect(r.path).toBe('fell-back');
  expect(r.on.sbx).toMatchObject({ state: 'stopping', deleted: true });
}, 30_000);

dbTest('fell back: the sandbox moved to another host meanwhile', async () => {
  const r = await twin('moved', async (tag) => {
    const other = await host(`${tag}x`);
    const f = await boot('sandbox.create', 'provisioning', { sbx: { hostId: other } })(tag);
    f.ids.push(other);
    return f;
  });
  expect(r.path).toBe('fell-back');
  expect(r.on.sbx.state).toBe('provisioning');
}, 30_000);

dbTest('fell back: a start that is no longer the sandbox\'s newest', async () => {
  const r = await twin('notnewest', async (tag) => {
    const f = await boot('sandbox.start', 'starting', { cmd: { createdAt: new Date(Date.now() - 60_000) } })(tag);
    const newer = await command(`${tag}n`, { op: 'sandbox.start', sandboxId: f.sbxId, hostId: f.hostId, createdAt: new Date(Date.now() - 1000) });
    f.ids.push(newer);
    return f;
  });
  expect(r.path).toBe('fell-back');
  expect(r.on.sbx.state).toBe('starting');
}, 30_000);

dbTest('fell back: a start whose sandbox is already running (another start won)', async () => {
  const r = await twin('alreadyrunning', boot('sandbox.start', 'running'));
  expect(r.path).toBe('fell-back');
}, 30_000);

dbTest('fell back: a noted command that belongs to another host', async () => {
  const r = await twin('otherhost', async (tag) => {
    const other = await host(`${tag}z`);
    const f = await boot('sandbox.create', 'provisioning', { cmd: { hostId: other } })(tag);
    f.ids.push(other);
    return f;
  });
  expect(r.path).toBe('fell-back');
}, 30_000);

dbTest('fell back, if ever noted: an op not in the list, and a mounted create (the statement refuses both)', async () => {
  for (const op of ['sandbox.resize_boot', 'sandbox.resume']) {
    const r = await twin(`notedop_${op.split('.')[1]}`, boot(op, 'provisioning'));
    expect({ op, path: r.path }).toEqual({ op, path: 'fell-back' });
  }
  const m = await twin('notedmounted', boot('sandbox.create', 'provisioning', { cmd: { payload: { volMounts: [{ mountId: 'vm_x' }] } } }));
  expect(m.path).toBe('fell-back');
}, 30_000);

// ── never tried ──────────────────────────────────────────────────────────────

const flagOnly = () => setFlag(true);

dbTest('not tried: reports of commands no route noted (clone, resume, restore from backup, resize boot, a mounted create)', async () => {
  for (const [op, payload] of [['sandbox.clone', {}], ['sandbox.resume', {}], ['sandbox.restore_from_backup', {}], ['sandbox.resize_boot', {}],
    ['sandbox.create', { volMounts: [{ mountId: 'vm_x' }] }]] as Array<[string, Record<string, unknown>]>) {
    const r = await twin(`unnoted_${op.split('.')[1]}_${Object.keys(payload).length}`, boot(op, 'provisioning', { cmd: { payload } }), flagOnly);
    expect({ op, path: r.path }).toEqual({ op, path: 'not-tried' });
  }
}, 60_000);

dbTest('not tried: a late completion of a command already terminal, an unknown command id, a report naming another sandbox', async () => {
  const late = await twin('terminal', boot('sandbox.create', 'provisioning', { cmd: { finished: true } }), flagOnly);
  expect(late.path).toBe('not-tried');
  expect(late.on.answers).toEqual([{ status: 200, body: { ok: true, duplicate: true } }]);
  const unknown = await twin('unknown', async (tag) => {
    const f = await boot('sandbox.create', 'provisioning')(tag);
    f.body = running(`cmd_c1t_${RUN}_${tag}_missing`, f.sbxId);
    f.ids.push(`cmd_c1t_${RUN}_${tag}_missing`);
    return f;
  });
  expect(unknown.path).toBe('not-tried');
  const subject = await twin('subject', async (tag) => {
    const f = await boot('sandbox.create', 'provisioning')(tag);
    const other = await sandbox(`${tag}y`, { state: 'provisioning', hostId: f.hostId });
    f.body = running(f.cmdId, other);
    f.ids.push(other);
    return f;
  });
  expect(subject.path).toBe('not-tried');
  expect(subject.on.hostEvents.map((e: any) => e.kind)).toEqual(['state_update_refused']);
}, 30_000);

dbTest('not tried: failures, other states, carried mount reports, guest caps, volume refusals, synthetic deaths', async () => {
  const cases: Array<[string, (f: Fixture) => any]> = [
    ['failed', (f) => ({ commandId: f.cmdId, status: 'failed', errorMessage: 'boom', sandboxStateUpdate: { sandboxId: f.sbxId, state: 'failed-start', errorMessage: 'boom' } })],
    ['nostate', (f) => ({ commandId: f.cmdId, status: 'done', result: { ok: true } })],
    ['carried', (f) => running(f.cmdId, f.sbxId, {}, { ok: true, volMounted: [{ mountId: 'vm_missing', state: 'mounted' }] })],
    ['caps', (f) => running(f.cmdId, f.sbxId, {}, { ok: true, guestCaps: ['vol1'] })],
    ['lacksvol', (f) => running(f.cmdId, f.sbxId, {}, { ok: true, code: 'template_lacks_volume_support' })],
    ['unflushed', (f) => running(f.cmdId, f.sbxId, {}, { ok: true, volUnflushed: [] })],
  ];
  for (const [name, body] of cases) {
    const r = await twin(`nt_${name}`, boot('sandbox.create', 'provisioning', { body }));
    expect({ name, path: r.path }).toEqual({ name, path: 'not-tried' });
  }
  expect(oneTripCompletionEligible({ commandId: 'synthetic-death-sbx_x', status: 'done', sandboxStateUpdate: { sandboxId: 'sbx_x', state: 'running' } })).toBe(false);
}, 60_000);

// ── per org ──────────────────────────────────────────────────────────────────

dbTest('per org: the flag off, the org\'s override on and its boot noted here: one trip', async () => {
  const r = await twin('orgon', boot('sandbox.create', 'provisioning'), (f) => {
    setFlag(false);
    __setConfigValueForTest(K.ORG_OVERRIDES, { [orgId]: { completePipelined: true } });
    noteBoot(f.sbxId, orgId, f.cmdId);
  });
  expect(r.path).toBe('one-trip');
}, 30_000);

dbTest('per org: the org\'s override on but its boot not noted here: not tried', async () => {
  const r = await twin('orgunknown', boot('sandbox.create', 'provisioning'), () => {
    setFlag(false);
    __setConfigValueForTest(K.ORG_OVERRIDES, { [orgId]: { completePipelined: true } });
  });
  expect(r.path).toBe('not-tried');
}, 30_000);

dbTest('per org: the flag on, the org\'s override switched off after its boot was noted: not tried', async () => {
  const r = await twin('orgoff', boot('sandbox.create', 'provisioning'), (f) => {
    setFlag(true);
    noteBoot(f.sbxId, orgId, f.cmdId);
    __setConfigValueForTest(K.ORG_OVERRIDES, { [orgId]: { completePipelined: false } });
  });
  expect(r.path).toBe('not-tried');
}, 30_000);

// ── from the host's completion to a waited create's answer ──────────────────

// Every statement issued inside `trace.run` gets a depth: 1 + the deepest already answered when it was
// sent, each answer held LAT ms (as src/test/roundTrips.ts). The host's own polling runs outside it.
const LAT = 20;
type Trace = { clock: number; sqls: Array<{ sql: string; depth: number }> };
const trace = new AsyncLocalStorage<Trace>();
let hooked = false;
async function hookDriver() {
  if (hooked) return;
  hooked = true;
  const { Query } = await import(join(dirname(Bun.resolveSync('postgres', import.meta.dir)), 'query.js'));
  const original = Query.prototype.handle;
  Query.prototype.handle = function (this: any) {
    const t = !this.executed ? trace.getStore() : undefined;
    if (t) {
      const depth = t.clock + 1;
      t.sqls.push({ sql: String(this.strings?.[0] ?? '').replace(/\s+/g, ' ').slice(0, 80), depth });
      const resolve = this.resolve, reject = this.reject;
      const later = (fn: (x: unknown) => void) => (x: unknown) => setTimeout(() => { if (depth > t.clock) t.clock = depth; fn(x); }, LAT);
      this.resolve = later(resolve);
      this.reject = later(reject);
    }
    return original.call(this);
  };
}

dbTest('round trips from the host\'s completion to the waited create\'s answer: 4 -> 1 (5 -> 2 with the create\'s region read after its wait)', async () => {
  await hookDriver();
  const h = await host('waited');
  const pinned = await makeTemplate(pg!, { hostId: h });
  TPLS.push(pinned);
  // Its own org: the fixtures above leave the shared one at its in-flight cap.
  const waitOrg = await makeOrg(pg!);
  ORGS.push(waitOrg);
  await makeCreditAccount(pg!, waitOrg, 1_000_000_000);
  const api = new Hono<{ Variables: { auth: any } }>();
  api.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: waitOrg, apiKeyId: 'key_c1t', scopes: undefined }); await next(); });
  api.route('/v1/sandboxes', sandboxesRoute);
  api.onError((e, c) => c.json({ error: String(e) }, 500));
  const counts: Record<string, number> = {};
  try {
    // Without and with the org's spawnFewerRoundTrips, which drops the create's region read after its wait.
    for (const variant of ['plain', 'fewerRT'] as const) {
      for (const on of [false, true]) {
        setFlag(on);
        __setConfigValueForTest(K.ORG_OVERRIDES, variant === 'fewerRT' ? { [waitOrg]: { spawnFewerRoundTrips: true } } : undefined);
        const t: Trace = { clock: 0, sqls: [] };
        let c0 = -1, c1 = -1;
        const before = { ...oneTripCompletionCounts };
        const created = await trace.run(t, async () => {
          const create = Promise.resolve(api.request('/v1/sandboxes?wait_for_state=running&wait_timeout_ms=10000', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ template: pinned, cpu: 1, ram_mb: 512, disk_gb: 2 }),
          }));
          let early: Response | null = null;
          void create.then((r) => { early = r; });
          // The host, outside the trace: its command once visible, claimed, then reported running at once.
          const cmd = await trace.exit(async () => {
            for (let i = 0; i < 2000 && !early; i++) {
              const [row] = await pg!`SELECT id, sandbox_id FROM host_commands WHERE host_id = ${h} AND op = 'sandbox.create' AND status = 'pending' LIMIT 1`;
              if (row) { await pg!`UPDATE host_commands SET status = 'in_progress', picked_at = now(), acked_at = now() WHERE id = ${row.id}`; return row; }
              await Bun.sleep(2);
            }
            return null;
          });
          if (!cmd) throw new Error(`no command: the create answered ${early ? `${(early as Response).status} ${await (early as Response).text()}` : 'nothing'}`);
          SBX.push(cmd.sandbox_id);
          // The create noted its boot (its command's id) only for an org with the setting.
          const hint = __peekBoot(cmd.sandbox_id);
          expect(hint ? { orgId: hint.orgId, commandId: hint.commandId } : null).toEqual(on ? { orgId: waitOrg, commandId: cmd.id } : null);
          // Every statement sent from here on is at least one deeper than c0.
          c0 = t.clock;
          const done = complete(h, running(cmd.id, cmd.sandbox_id));
          const res = await create;
          c1 = t.clock;
          expect((await done).status).toBe(200);
          return { status: res.status, body: await res.json() as any };
        });
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        expect(created.body.state).toBe('running');
        expect(oneTripCompletionCounts.committed - before.committed).toBe(on ? 1 : 0);
        // The completion took the entry: a duplicate of it is never tried.
        expect(__peekBoot(SBX[SBX.length - 1])).toBeUndefined();
        counts[`${variant}:${on ? 'on' : 'off'}`] = c1 - c0;
      }
    }
  } finally {
    await pg!`UPDATE hosts SET state = 'offline' WHERE id = ${h}`;
  }
  expect(counts).toEqual({ 'plain:off': 5, 'plain:on': 2, 'fewerRT:off': 4, 'fewerRT:on': 1 });
}, 60_000);

dbTest('round trips from the host\'s completion to the waited from-snapshot\'s answer: 4 -> 1, only with the clone report on for the org', async () => {
  await hookDriver();
  const h = await host('fromsnap');
  const pinned = await makeTemplate(pg!, { hostId: h });
  TPLS.push(pinned);
  // Its own org: the fixtures above leave the shared one at its in-flight cap.
  const snapOrg = await makeOrg(pg!);
  ORGS.push(snapOrg);
  await makeCreditAccount(pg!, snapOrg, 1_000_000_000);
  // The snapshot's sandbox, running on the host that holds the snapshot.
  const source = `sbx_c1t_${RUN}_fromsnap_src`;
  await pg!`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at, runtime, internal_ip, vsock_cid)
            VALUES (${source}, ${snapOrg}, ${pinned}, ${h}, 'running', 1, 512, 2, now(), 'microvm', '10.9.0.3', 777001)`;
  SBX.push(source);
  const api = new Hono<{ Variables: { auth: any } }>();
  api.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: snapOrg, apiKeyId: 'key_c1t', scopes: undefined }); await next(); });
  api.route('/v1/sandboxes', sandboxesRoute);
  api.onError((e, c) => c.json({ error: String(e) }, 500));
  const counts: Record<string, number> = {};
  const logs: string[] = [];
  const log = spyOn(console, 'log').mockImplementation(((...a: unknown[]) => { logs.push(a.map(String).join(' ')); }) as any);
  try {
    // off: neither setting. pipelined: hosts.complete_pipelined alone (prod today), which a clone does not take.
    // clone: the org's completePipelinedClone as well. clone_fewer: and spawnFewerRoundTrips (the two-flight insert,
    // copyInsertPipelined). switched_off: the clone setting switched off after the boot was noted: not tried.
    const cloneOn = (v: string) => v === 'clone' || v === 'clone_fewer' || v === 'switched_off';
    for (const variant of ['off', 'pipelined', 'clone', 'clone_fewer', 'switched_off'] as const) {
      setFlag(variant !== 'off');
      __setConfigValueForTest(K.ORG_OVERRIDES, cloneOn(variant)
        ? { [snapOrg]: { completePipelinedClone: true, ...(variant === 'clone_fewer' ? { spawnFewerRoundTrips: true } : {}) } } : undefined);
      const snapId = `snap_c1t_${RUN}_${variant}`;
      await pg!`INSERT INTO snapshots (id, sandbox_id, manifest_key, manifest_signature, size_bytes, unique_bytes, kind, host_id, created_at)
                VALUES (${snapId}, ${source}, ${`snapshots/${source}/${snapId}`}, 'c1t', 4096, 4096, 'user', ${h}, now())`;
      await pg!`UPDATE hosts SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0 WHERE id = ${h}`;
      const t: Trace = { clock: 0, sqls: [] };
      let c0 = -1, c1 = -1;
      const before = { ...oneTripCompletionCounts };
      const restored = await trace.run(t, async () => {
        const restore = Promise.resolve(api.request('/v1/sandboxes/from-snapshot?wait_for_state=running&wait_timeout_ms=10000', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ snapshot_id: snapId }),
        }));
        let early: Response | null = null;
        void restore.then((r) => { early = r; });
        // The host, outside the trace: its clone command once visible, claimed, then reported running at once.
        const cmd = await trace.exit(async () => {
          for (let i = 0; i < 2000 && !early; i++) {
            const [row] = await pg!`SELECT id, sandbox_id, payload FROM host_commands WHERE host_id = ${h} AND op = 'sandbox.clone' AND status = 'pending' LIMIT 1`;
            if (row) { await pg!`UPDATE host_commands SET status = 'in_progress', picked_at = now(), acked_at = now() WHERE id = ${row.id}`; return row; }
            await Bun.sleep(2);
          }
          return null;
        });
        if (!cmd) throw new Error(`no command: the from-snapshot answered ${early ? `${(early as Response).status} ${await (early as Response).text()}` : 'nothing'}`);
        SBX.push(cmd.sandbox_id);
        expect(cmd.payload).toMatchObject({ sourceSandboxId: source, sandboxId: cmd.sandbox_id, snapshotId: snapId });
        // The route noted its boot (its clone command's id) only for an org with the clone report on.
        const hint = __peekBoot(cmd.sandbox_id);
        expect({ variant, hint: hint ? { orgId: hint.orgId, commandId: hint.commandId, op: hint.op } : null })
          .toEqual({ variant, hint: cloneOn(variant) ? { orgId: snapOrg, commandId: cmd.id, op: 'sandbox.clone' } : null });
        if (variant === 'switched_off') __setConfigValueForTest(K.ORG_OVERRIDES, { [snapOrg]: { completePipelinedClone: false } });
        // A real host reports a cold boot hundreds of ms later: the route's own work after its insert (its audit
        // row, the wait's first read) has long finished by then. Let it finish here too (no statement sent for
        // 4 reply delays), so only the report's round trips are counted. Every statement sent from here on is at
        // least one deeper than c0.
        for (let seen = -1, i = 0; seen !== t.sqls.length && i < 100; i++) { seen = t.sqls.length; await Bun.sleep(LAT * 4); }
        c0 = t.clock;
        const done = complete(h, running(cmd.id, cmd.sandbox_id));
        const res = await restore;
        c1 = t.clock;
        expect((await done).status).toBe(200);
        return { status: res.status, body: await res.json() as any, id: cmd.sandbox_id as string };
      });
      expect(restored.status, JSON.stringify(restored.body)).toBe(201);
      expect(restored.body).toMatchObject({ id: restored.id, state: 'running', snapshot_id: snapId, snapshot_of: source });
      const [row] = await pg!`SELECT state, host_id, internal_ip FROM sandboxes WHERE id = ${restored.id}`;
      expect(row).toMatchObject({ state: 'running', host_id: h, internal_ip: '10.9.0.7' });
      const oneTrip = variant === 'clone' || variant === 'clone_fewer';
      expect({ variant, committed: oneTripCompletionCounts.committed - before.committed, fellBack: oneTripCompletionCounts.fellBack - before.fellBack })
        .toEqual({ variant, committed: oneTrip ? 1 : 0, fellBack: 0 });
      // The completion took the entry: a duplicate of it is never tried.
      expect(__peekBoot(restored.id)).toBeUndefined();
      // The route's [restore-timing] line: one per waited create from a snapshot, its phases in order.
      const line = logs.find((l) => l.startsWith(`[restore-timing] ${restored.id} `));
      expect(line).toMatch(new RegExp(`host=${h} snapshot=${snapId} state=running mw=\\d+ total=\\d+ snap=\\d+ reads=\\d+ throttle=\\d+ reserve=\\d+ insert=\\d+ audit=\\d+ wait=\\d+$`));
      counts[variant] = c1 - c0;
    }
  } finally {
    log.mockRestore();
    await pg!`UPDATE hosts SET state = 'offline' WHERE id = ${h}`;
    await pg!`DELETE FROM snapshots WHERE sandbox_id = ${source}`.catch(() => {});
  }
  expect(counts).toEqual({ off: 4, pipelined: 4, clone: 1, clone_fewer: 1, switched_off: 4 });
}, 60_000);
