// hosts.complete_pipelined_stop (api/hosts.ts completeStopInTwoTrips): the host's report that a /stop or
// /pause stopped its sandbox commits in TWO database round trips instead of ten, and ends in exactly the state
// the ordinary completion leaves: the command, the stopped row (its stop record, CPU, capture token), the host's
// capacity, the billing settlement (watermark, segments, outbox, rows), the audit row, the webhook, and what the
// stop's waiters are handed. Only the completion of a stop a route noted (stopCompletionHint.ts) tries it, once;
// every guard that does not hold hands it to the ordinary path with nothing kept.
//
// Each case runs on twin fixtures: once with the setting off (today's path) and once on, with the stop noted as
// /stop notes it. The two outcomes must be equal, with this twin's ids and instants taken out.
//
// Prod 2026-09-15 18:20-18:50 UTC, node-4 (hosts.late-stop-completion.int.test.ts): a stop the reconciler had
// timed out and marked failed was reported stopped 18 minutes later. The ordinary path applies such a LATE
// stop to a row still `stopping` (its lateStop rule). With this setting on and the stop noted, the report must
// still reach that rule: the cases below reproduce the race with the command finalized before the report and
// WHILE the report's batch waits on the command row.
//
// Run:
//   bash -c 'cd apps/api && DATABASE_URL=... NODE_ENV=test bun test ./src/api/hosts.complete-stop-two-trips.int.test.ts'

import { expect, beforeAll, afterAll, afterEach, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, cleanupOrg } from '../test/factories';
import { roundTrips } from '../test/roundTrips';
import { __resetPolicyForTest, __setConfigValueForTest, __setPolicyForTest, K, loadConfig } from '../config';
import { waitForCommandRow, waitForSandboxState } from '../sandboxEvents';
import * as webhookEmitter from '../webhookEmitter';
import { hostsRoute, stopTwoTripCounts, stopTwoTripEligible, stopTwoTripTestSeams } from './hosts';
import * as billingFinalize from '../billingFinalize';
import * as billingGuard from '../billingGuard';
import { noteStopCommand, takeStopCommand, __resetStopHints, __stopHintCount, STOP_HINT_MAX, STOP_HINT_TTL_MS } from '../stopCompletionHint';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let tplId = '';
const RUN = `${process.pid.toString(36)}${Date.now().toString(36)}`;
const HOSTS: string[] = [];
const SBX: string[] = [];
let seq = 0;
let currentAuth: any;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', hostsRoute);

const setFlag = (on: boolean | undefined) => __setConfigValueForTest(K.COMPLETE_PIPELINED_STOP, on);
const complete = (host: string, body: unknown) => {
  currentAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: host, scopes: ['host:*'] };
  return Promise.resolve(app.request(`/${host}/commands/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }));
};

let webhooks: any[] = [];
let hook: ReturnType<typeof spyOn> | null = null;
const BILLING_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_ENFORCED, K.BILL_STORAGE, K.BILLING_RESUME_AT, K.COMPACT_READ_FROM];
let savedConfig: any[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  tplId = await makeTemplate(pg);
  hook = spyOn(webhookEmitter, 'fireWebhook').mockImplementation(((org: string, event: string, payload: any) => {
    webhooks.push({ org, event, payload });
  }) as any);
  // Prod's billing: accumulators only (the settlement's writes go in one flight), storage billed, no debit.
  savedConfig = await pg`SELECT * FROM app_config WHERE key = ANY(${BILLING_KEYS})`;
  await pg`INSERT INTO app_config(key, value, updated_by) VALUES (${K.COMPACT_READ_FROM}, ${pg.json(new Date(0).toISOString())}, 'stop-two-trips-test')
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`;
  // Written to app_config directly (as billingDeletePreparation.int.test.ts): setConfig's readiness gate refuses
  // the mode on a database another file left settlement candidates in.
  for (const [key, value] of [[K.BILLING_WRITE_MODE, 'accumulators'], [K.BILLING_ENFORCED, false], [K.BILL_STORAGE, true]] as const) await putConfig(key, value);
  await loadConfig();
});

async function putConfig(key: string, value: unknown) {
  await pg!`INSERT INTO app_config(key, value, updated_by) VALUES (${key}, ${pg!.json(value as any)}, 'stop-two-trips-test')
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`;
}

async function setMode(mode: 'accumulators' | 'dual') {
  await putConfig(K.BILLING_WRITE_MODE, mode);
  await loadConfig();
}

afterEach(() => {
  Object.assign(stopTwoTripTestSeams, { skipRowChecks: false, skipRefusal: false, neverApply: false });
  setFlag(undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  __resetStopHints();
});

afterAll(async () => {
  hook?.mockRestore();
  if (!pg) return;
  await pg`DELETE FROM app_config WHERE key = ANY(${BILLING_KEYS})`.catch(() => {});
  for (const r of savedConfig) {
    await pg`INSERT INTO app_config(key, value, updated_by, updated_at) VALUES (${r.key}, ${pg.json(r.value)}, ${r.updated_by}, ${r.updated_at})`.catch(() => {});
  }
  await loadConfig().catch(() => {});
  await pg`DELETE FROM audit_events WHERE resource_id = ANY(${SBX})`.catch(() => {});
  await pg`DELETE FROM host_events WHERE host_id = ANY(${HOSTS})`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ANY(${HOSTS}) OR sandbox_id = ANY(${SBX})`.catch(() => {});
  for (const table of ['billing_settlement_outbox', 'billing_usage_segments', 'billing_events', 'sandbox_billing_watermark']) {
    await pg.unsafe(`DELETE FROM ${table} WHERE sandbox_id = ANY($1)`, [SBX]).catch(() => {});
  }
  await pg`DELETE FROM sandboxes WHERE id = ANY(${SBX})`.catch(() => {});
  await pg`DELETE FROM host_recent_reservations WHERE host_id = ANY(${HOSTS})`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ANY(${HOSTS})`.catch(() => {});
  await cleanupOrg(pg, orgId).catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${tplId}`.catch(() => {});
  await pg.end();
});

async function host(tag: string): Promise<string> {
  const id = `host_cst_${RUN}_${tag}`;
  await pg!`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at, unarchive_refs_v,
             cpu_allocated, ram_allocated_mb, disk_allocated_gb, metadata)
           VALUES (${id}, 'test-dc-cst', 'tz', '203.0.113.72', 'ready', 64, 262144, 2000, now(), now(), 0, 4, 2048, 8,
                   ${pg!.json({ cpu_used_pct: 1, cpuFeatures: { flags: ['avx2'] }, kernelRelease: '6.8.0-cst' })})`;
  HOSTS.push(id);
  return id;
}

type Fixture = { tag: string; hostId: string; sbxId: string; cmdId: string; body: any; ids: string[] };

async function sandbox(tag: string, o: { state: string; hostId: string; deleted?: boolean; metadata?: Record<string, unknown>; runtime?: string; hotPausedUntil?: Date }): Promise<string> {
  const id = `sbx_cst_${RUN}_${tag}`;
  await pg!`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at, started_at, runtime, internal_ip,
             metadata, snap_capture_token, deleted_at, hot_paused_until)
           VALUES (${id}, ${orgId}, ${tplId}, ${o.hostId}, ${o.state}, 1, 512, 2, now() - interval '10 minutes', now() - interval '5 minutes',
                   ${o.runtime ?? 'microvm'}, '10.9.1.2', ${pg!.json((o.metadata ?? { keep: 1 }) as any)}, 'cap_before', ${o.deleted ? new Date() : null},
                   ${o.hotPausedUntil ?? null})`;
  await pg!`INSERT INTO sandbox_billing_watermark (sandbox_id, billed_through, storage_billed_through, updated_at) VALUES (${id}, now(), now(), now())`;
  SBX.push(id);
  return id;
}

async function stopCommand(tag: string, o: { hostId: string; sandboxId: string; payload?: Record<string, unknown>; timedOut?: boolean; op?: string }): Promise<string> {
  const id = `cmd_cst_${RUN}_${tag}_${++seq}`;
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, picked_at, acked_at, attempts, max_attempts,
             finished_at, error_message)
           VALUES (${id}, ${o.hostId}, ${o.sandboxId}, ${o.op ?? 'sandbox.stop'}, ${pg!.json((o.payload ?? { sandboxId: o.sandboxId, runtime: 'microvm' }) as any)},
                   ${o.timedOut ? 'failed' : 'in_progress'}, now() - interval '30 seconds', now(), now(), ${o.timedOut ? 1 : 0}, 1,
                   ${o.timedOut ? new Date(Date.now() - 18 * 60_000) : null},
                   ${o.timedOut ? ' [reconcile: in_progress past visibility_timeout, host-agent crash?]' : null})`;
  return id;
}

const stopped = (cmdId: string, sbxId: string, result: unknown = { memorySaved: true, stopPath: 'normal', saved: 'saved' }, extra: Record<string, unknown> = {}) =>
  ({ commandId: cmdId, status: 'done', result, sandboxStateUpdate: { sandboxId: sbxId, state: 'stopped', snapCaptureToken: cmdId, ...extra } });

/** A stop of a sandbox in `state` on its own host, reported stopped by that host. */
function stop(state: string, opts: { sbx?: { deleted?: boolean; metadata?: Record<string, unknown>; runtime?: string; otherHost?: boolean; hotPausedUntil?: Date };
  payload?: Record<string, unknown>; timedOut?: boolean; result?: unknown; body?: (f: Fixture) => any;
  /** The command was enqueued to another host / for another sandbox / as another op than the reported stop. */
  cmdOnOtherHost?: boolean; cmdForOtherSandbox?: boolean; op?: string } = {}) {
  return async (tag: string): Promise<Fixture> => {
    const h = await host(tag);
    const placed = opts.sbx?.otherHost ? await host(`${tag}x`) : h;
    const s = await sandbox(tag, { state, hostId: placed, ...opts.sbx });
    const cmdHost = opts.cmdOnOtherHost ? await host(`${tag}c`) : h;
    const cmdSbx = opts.cmdForOtherSandbox ? await sandbox(`${tag}o`, { state, hostId: placed }) : s;
    const cmdId = await stopCommand(tag, { hostId: cmdHost, sandboxId: cmdSbx, payload: opts.payload ?? (opts.op ? { sandboxId: cmdSbx } : undefined),
      timedOut: opts.timedOut, op: opts.op });
    const f: Fixture = { tag, hostId: h, sbxId: s, cmdId, body: stopped(cmdId, s, opts.result),
      ids: [h, s, cmdId, ...(placed !== h ? [placed] : []), ...(cmdHost !== h ? [cmdHost] : []), ...(cmdSbx !== s ? [cmdSbx] : [])] };
    if (opts.body) f.body = opts.body(f);
    return f;
  };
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

/** What the completion(s) left: the answers, the rows they touched, what they emitted. Ids and instants out. */
async function run(f: Fixture, act: Act = once): Promise<any> {
  webhooks = [];
  // 90.1 s of compute and storage since the last settlement, at the moment of the report: both twins bill 90 s.
  const [{ at: reportedFrom }] = await pg!`UPDATE sandbox_billing_watermark SET billed_through = now() - interval '90.1 seconds',
              storage_billed_through = now() - interval '90.1 seconds' WHERE sandbox_id = ${f.sbxId} RETURNING billed_through::text AS at`;
  // The waiters, armed before the report, as a waited /stop (waitForSandboxTarget) is.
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
  const [sbx] = await pg!`SELECT state, host_id, internal_ip, error_message, metadata, snap_capture_token, stop_cpu_features,
                                stop_kernel_release, deleted_at IS NOT NULL AS deleted, stopped_at IS NOT NULL AS stopped,
                                hot_paused_until IS NOT NULL AS hot_paused
                           FROM sandboxes WHERE id = ${f.sbxId}`;
  const holds = await pg!`SELECT count(*)::int AS n FROM host_recent_reservations WHERE sandbox_id = ${f.sbxId}`;
  const capacity = await pg!`SELECT id, cpu_allocated, ram_allocated_mb, disk_allocated_gb, gpu_allocated FROM hosts WHERE id = ANY(${hostIds}) ORDER BY id`;
  // The watermark's instants as seconds after this twin's last settlement, and against the stop's own stopped_at
  // (the settlement's end): a wrong end instant reads differently in the twins.
  const [wm] = await pg!`SELECT w.finalized_at, w.open_ver, w.life_cpu_secs, w.life_ram_gib_secs, w.life_storage_gib_secs, w.life_sample_count,
                               floor(extract(epoch from w.billed_through - ${reportedFrom}::timestamptz))::int AS billed_after_s,
                               floor(extract(epoch from w.storage_billed_through - ${reportedFrom}::timestamptz))::int AS storage_billed_after_s,
                               w.billed_through = s.stopped_at AS billed_to_stop,
                               w.storage_billed_through = s.stopped_at AS storage_billed_to_stop
                          FROM sandbox_billing_watermark w JOIN sandboxes s ON s.id = w.sandbox_id WHERE w.sandbox_id = ${f.sbxId}`;
  const segments = await pg!`SELECT bill_state, cpu, ram_mb, disk_gb, cpu_price_micros, ram_price_micros, storage_price_micros, gpus,
                                    ended_at IS NOT NULL AS ended, close_reason
                               FROM billing_usage_segments WHERE sandbox_id = ${f.sbxId} ORDER BY bill_state, ended_at NULLS LAST`;
  const outbox = await pg!`SELECT kind, target, org_id, user_id, sandbox_id, micros, settles, bump_debited
                             FROM billing_settlement_outbox WHERE sandbox_id = ${f.sbxId} ORDER BY target`;
  const [events_] = await pg!`SELECT count(*)::int AS n, coalesce(sum(quantity * unit_price_micros), 0)::text AS micros FROM billing_events WHERE sandbox_id = ${f.sbxId}`;
  // The two-trip path's audit mark (STOP_TWO_TRIP_AUDIT) is read apart: it is the one difference the twins may show.
  const auditPaths = (audits as any[]).map((a) => { const p = a.metadata?.completedIn ?? null; if (a.metadata) delete a.metadata.completedIn; return p; });
  const out = { answers, sbx, cmds, audits, webhooks, hostEvents, events, capacity, wm, segments, outbox, billingEvents: events_, holds: holds[0].n, auditPaths };
  let text = JSON.stringify(out, (_k, v) => (v instanceof Date ? 'T' : v));
  for (const id of [...f.ids].sort((a, b) => b.length - a.length)) text = text.split(id).join(`<${f.ids.indexOf(id)}>`);
  text = text.replace(/"at":"[^"]+"/g, '"at":"T"').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'T');
  return JSON.parse(text);
}

type Path = 'two-trip' | 'fell-back' | 'not-tried';
/** The setting on, and this stop noted as /stop and /pause note it. */
const noted = (f: Fixture) => { setFlag(true); noteStopCommand(f.cmdId, f.sbxId, orgId); };

/** Run a case on twins, setting off then on; the outcomes must be equal. Returns which way the second went. */
async function twin(name: string, make: (tag: string) => Promise<Fixture>, enable: (f: Fixture) => void = noted, act: Act = once): Promise<{ off: any; on: any; path: Path }> {
  const a = await make(`${name}_off`), b = await make(`${name}_on`);
  setFlag(false);
  const before0 = { ...stopTwoTripCounts };
  const off = await run(a, act);
  expect(stopTwoTripCounts).toEqual(before0); // setting off: the two-trip path is never tried
  enable(b);
  const before = { ...stopTwoTripCounts };
  const on = await run(b, act);
  const path: Path = stopTwoTripCounts.committed > before.committed ? 'two-trip'
    : stopTwoTripCounts.fellBack > before.fellBack ? 'fell-back' : 'not-tried';
  expect({ ...on, auditPaths: null }).toEqual({ ...off, auditPaths: null });
  expect(off.auditPaths.every((p: unknown) => p === null)).toBe(true);
  expect(on.auditPaths.includes('two-trip')).toBe(path === 'two-trip');
  return { off, on, path };
}

// ── the stops the two-trip path commits ──────────────────────────────────────

dbTest('a /stop that saved memory: two trips, the same row, capacity, settlement, audit, webhook and waiter events', async () => {
  const r = await twin('saved', stop('stopping'));
  expect(r.path).toBe('two-trip');
  expect(r.on.answers).toEqual([{ status: 200, body: { ok: true } }]);
  expect(r.on.sbx).toMatchObject({ state: 'stopped', snap_capture_token: '<2>', stop_cpu_features: { flags: ['avx2'] },
    stop_kernel_release: '6.8.0-cst', stopped: true, metadata: { keep: 1, last_stop: { memory_saved: true, command_id: '<2>', at: 'T' } } });
  expect(r.on.capacity).toEqual([{ id: '<0>', cpu_allocated: 3, ram_allocated_mb: 1536, disk_allocated_gb: 6, gpu_allocated: 0 }]);
  expect(r.on.cmds).toEqual([expect.objectContaining({ status: 'done', attempts: 1, finished: true })]);
  expect(r.on.audits).toEqual([expect.objectContaining({ action: 'host.sandbox.stop.done', status: 'ok', actor_type: 'system' })]);
  // The operator-visible mark the giga check asserts (per command, whichever control plane answers the read).
  expect(r.on.auditPaths).toEqual(['two-trip']);
  expect(r.on.webhooks).toEqual([expect.objectContaining({ event: 'sandbox.state_updated', payload: expect.objectContaining({ state: 'stopped', memory_saved: true }) })]);
  expect(r.on.events.sandbox).toEqual({ woken: true, payload: { id: '<1>', orgId: expect.any(String), state: 'stopped', pendingPolicy: false,
    pooled: false, lastStop: { memory_saved: true, command_id: '<2>', at: 'T' } } });
  expect(r.on.events.command).toMatchObject({ woken: true, payload: { id: '<2>', status: 'done', op: 'sandbox.stop', attempts: 1 } });
  // The settlement really ran: 90 s of compute and storage, both watermarks moved to the stop's own stopped_at,
  // the compute segment closed by the stop.
  expect(Number(r.on.wm.life_cpu_secs)).toBe(90);
  expect(r.on.wm).toMatchObject({ billed_after_s: 90, storage_billed_after_s: 90, billed_to_stop: true, storage_billed_to_stop: true });
  expect(r.on.segments.some((s: any) => s.bill_state === 'compute' && s.ended && s.close_reason === 'stop')).toBe(true);
  expect(r.on.outbox.length).toBeGreaterThan(0);
}, 30_000);

dbTest('GPU time that crosses a price change takes two settlements: handed to the ordinary path, nothing kept', async () => {
  const segments = (id: string) => pg!`SELECT billed_secs::int AS secs, gpu_price_micros::int AS price, close_reason AS why
    FROM billing_usage_segments WHERE sandbox_id = ${id} AND bill_state = 'compute' ORDER BY started_at`;
  const got: unknown[] = [];
  const r = await twin('gpuprice', async (tag) => {
    const f = await stop('stopping')(tag);
    await pg!`UPDATE sandboxes SET gpus = 1 WHERE id = ${f.sbxId}`;
    return f;
  }, noted, async (f) => {
    // 90.1 s are owed; the price changes 50 s after the last settlement.
    const [{ from }] = await pg!`SELECT billed_through AS from FROM sandbox_billing_watermark WHERE sandbox_id = ${f.sbxId}`;
    __setPolicyForTest(K.GPU_HOUR_PRICES, [{ from: new Date(0).toISOString(), default: 0 }, { from: new Date(from.getTime() + 50_000).toISOString(), default: 3_600_000 }]);
    const answers = await once(f);
    got.push([...await segments(f.sbxId)]);
    return answers;
  }).finally(__resetPolicyForTest);
  expect(r.path).toBe('fell-back');
  expect(r.on.answers).toEqual([{ status: 200, body: { ok: true } }]);
  for (const g of got) expect(g).toEqual([{ secs: 50, price: null, why: 'price' }, { secs: 40, price: 3_600_000, why: 'stop' }]);
  expect(r.on.wm).toMatchObject({ billed_after_s: 90, billed_to_stop: true });
}, 30_000);

dbTest('a stop that saved only the disk, and one whose host did not say: the same records as the ordinary path', async () => {
  const disk = await twin('diskonly', stop('stopping', { result: { memorySaved: false, stopPath: 'normal', saved: 'saved' } }));
  expect(disk.path).toBe('two-trip');
  expect(disk.on.sbx).toMatchObject({ stop_cpu_features: null, stop_kernel_release: null,
    metadata: { keep: 1, last_stop: { memory_saved: false, command_id: '<2>', at: 'T' } } });
  const unknown = await twin('unsaid', stop('stopping', { result: null, sbx: { metadata: { keep: 1, last_stop: { memory_saved: true } } } }));
  expect(unknown.path).toBe('two-trip');
  expect(unknown.on.sbx.metadata).toEqual({ keep: 1 });
  expect(unknown.on.events.sandbox.payload.lastStop).toBe(null);
}, 30_000);

dbTest('a migration\'s source stop (row migrating), a cell, an error and address in the report: two trips, identical', async () => {
  const r = await twin('migrating', stop('migrating', { sbx: { runtime: 'cell' }, body: (f) => stopped(f.cmdId, f.sbxId, { memorySaved: true }, { errorMessage: 'note', internalIp: '10.9.1.9' }) }));
  expect(r.path).toBe('two-trip');
  expect(r.on.sbx).toMatchObject({ state: 'stopped', error_message: 'note', internal_ip: '10.9.1.9' });
}, 30_000);

dbTest('billing in dual mode (rows and accumulators): the settlement\'s sequential writes, still identical', async () => {
  try {
    for (const mode of ['dual'] as const) {
      await setMode(mode);
      const r = await twin(`mode_${mode}`, stop('stopping'));
      expect({ mode, path: r.path }).toEqual({ mode, path: 'two-trip' });
      expect(r.on.billingEvents.n).toBeGreaterThan(0);
    }
  } finally { await setMode('accumulators'); }
}, 60_000);

// ── the reports it hands to the ordinary path, unchanged ─────────────────────

dbTest('a row the user started again, a deleted row, a row on another host: tried, nothing kept, the ordinary outcome', async () => {
  for (const [name, make] of [
    ['running', stop('running')],
    ['deleted', stop('stopping', { sbx: { deleted: true } })],
    ['moved', stop('stopping', { sbx: { otherHost: true } })],
  ] as const) {
    const r = await twin(`fb_${name}`, make);
    expect({ name, path: r.path }).toEqual({ name, path: 'fell-back' });
    expect(r.on.cmds[0]).toMatchObject({ status: 'done', finished: true });
  }
}, 60_000);

dbTest('a stop payload or result this path does not know: the ordinary path (a newer kind of stop is never guessed at)', async () => {
  const payload = await twin('newpayload', stop('stopping', { payload: { sandboxId: 'x', hotPauseSec: 30 } }));
  expect(payload.path).toBe('fell-back');
  const result = await twin('newresult', stop('stopping', { result: { memorySaved: true, hotPause: { windowS: 30 } } }));
  expect(result.path).toBe('not-tried');
}, 30_000);

dbTest('a hot pause (#4846: payload hotPauseSec, result hotPause): never tried; the ordinary path marks the row and keeps its room booked', async () => {
  const r = await twin('hotpause', stop('stopping', {
    payload: { sandboxId: 'x', runtime: 'microvm', hotPauseSec: 30 },
    result: { hotPause: { windowS: 30 } },
  }));
  expect(r.path).toBe('not-tried');
  expect(r.on.sbx).toMatchObject({ state: 'stopped', hot_paused: true });
  // Booked, not given back: the host keeps the paused VM's room, held by a reservation.
  expect(r.on.capacity).toEqual([{ id: '<0>', cpu_allocated: 4, ram_allocated_mb: 2048, disk_allocated_gb: 8, gpu_allocated: 0 }]);
  expect(r.on.holds).toBe(1);
}, 30_000);

dbTest('a stop of a row still carrying a hot pause mark and hold: falls back, and the ordinary path ends both', async () => {
  const r = await twin('hotmark', async (tag) => {
    const f = await stop('stopping', { sbx: { hotPausedUntil: new Date(Date.now() + 60_000) } })(tag);
    // The pause's capacity hold (hotPause.ts holdHotPauseCapacity) on its host.
    await pg!`INSERT INTO host_recent_reservations (host_id, sandbox_id, cpu, ram_mb, disk_gb, gpus, at)
              VALUES (${f.hostId}, ${f.sbxId}, 1, 512, 2, 0, clock_timestamp() + interval '10 minutes')`;
    return f;
  });
  expect(r.path).toBe('fell-back');
  expect(r.on.sbx).toMatchObject({ state: 'stopped', hot_paused: false });
  expect(r.on.holds).toBe(0);
}, 30_000);

dbTest('a capture token that is not the stop\'s own still answers 400, and is never tried', async () => {
  const r = await twin('badtoken', stop('stopping', { body: (f) => stopped(f.cmdId, f.sbxId, { memorySaved: true }, { snapCaptureToken: 'cmd_someone_else' }) }));
  expect(r.path).toBe('not-tried');
  expect(r.on.answers).toEqual([{ status: 400, body: { error: 'snapshot capture token must match its sandbox.stop command' } }]);
  expect(r.on.sbx.state).toBe('stopping');
}, 30_000);

dbTest('a stop no route noted, or noted for an org without the setting: never tried', async () => {
  const plain = await twin('unnoted', stop('stopping'), () => setFlag(true));
  expect(plain.path).toBe('not-tried');
  const off = await twin('orgoff', stop('stopping'), (f) => {
    setFlag(true);
    __setConfigValueForTest(K.ORG_OVERRIDES, { [orgId]: { completePipelinedStop: false } });
    noteStopCommand(f.cmdId, f.sbxId, orgId);
  });
  expect(off.path).toBe('not-tried');
}, 30_000);

// ── each guard, caught when it is removed ────────────────────────────────────

dbTest('a report from a host the command was not sent to: the finalize matches nothing (host_id), the ordinary path answers duplicate', async () => {
  const r = await twin('cmdhost', stop('stopping', { cmdOnOtherHost: true }));
  expect(r.path).toBe('fell-back');
  expect(r.on.answers).toEqual([{ status: 200, body: { ok: true, duplicate: true } }]);
  expect(r.on.sbx.state).toBe('stopping');
}, 30_000);

dbTest('a stop-shaped report of a command that is not a stop: the finalize matches nothing (op), the ordinary path drops its state', async () => {
  const r = await twin('cmdop', stop('stopping', { op: 'sandbox.start' }));
  expect(r.path).toBe('fell-back');
  expect(r.on.sbx.state).toBe('stopping');
  expect(r.on.cmds.find((c: any) => c.op === 'sandbox.start')).toMatchObject({ status: 'done', finished: true });
}, 30_000);

dbTest('a report naming another sandbox than its command\'s: the finalize matches nothing (sandbox_id), the ordinary path answers 400', async () => {
  const r = await twin('cmdsbx', stop('stopping', { cmdForOtherSandbox: true }));
  expect(r.path).toBe('fell-back');
  expect(r.on.answers).toEqual([{ status: 400, body: { error: 'snapshot capture token must match its sandbox.stop command' } }]);
  expect(r.on.sbx.state).toBe('stopping');
}, 30_000);

dbTest('a debit owed while the ledger\'s replay guard is not enforcing: the ordinary path takes the report (it defers the settlement)', async () => {
  const debit = spyOn(billingFinalize, 'debitEnabledFor').mockImplementation((async () => true) as any);
  const guard = spyOn(billingGuard, 'ledgerDedupReady').mockImplementation((async () => false) as any);
  try {
    setFlag(true);
    const f = await stop('stopping')('ledger');
    noteStopCommand(f.cmdId, f.sbxId, orgId);
    const before = { ...stopTwoTripCounts };
    const out = await run(f);
    expect({ fellBack: stopTwoTripCounts.fellBack - before.fellBack, committed: stopTwoTripCounts.committed - before.committed })
      .toEqual({ fellBack: 1, committed: 0 });
    expect(out.sbx.state).toBe('stopped');
    expect(guard).toHaveBeenCalled();
  } finally { debit.mockRestore(); guard.mockRestore(); }
}, 30_000);

dbTest('the stopped row\'s own WHERE: with the checks on the locked row bypassed, a running row is still not stopped (the refusal rolls back)', async () => {
  const r = await twin('where', stop('running'), (f) => { noted(f); stopTwoTripTestSeams.skipRowChecks = true; });
  expect(r.path).toBe('fell-back');
  expect(r.on.sbx.state).toBe('running');
  expect(r.on.capacity).toEqual([{ id: '<0>', cpu_allocated: 4, ram_allocated_mb: 2048, disk_allocated_gb: 8, gpu_allocated: 0 }]);
}, 30_000);

dbTest('committed without its stopped row (the refusal removed, a row that does not apply): failed closed, never completed twice', async () => {
  // Unreachable while the refusal stands; with it removed, the settlement and the capacity release commit and the
  // row stays as it was. The report must be answered and paged, not handed to the ordinary path (a second
  // settlement and release).
  setFlag(true);
  const f = await stop('stopping')('unapplied');
  noteStopCommand(f.cmdId, f.sbxId, orgId);
  Object.assign(stopTwoTripTestSeams, { skipRefusal: true, neverApply: true });
  const before = { ...stopTwoTripCounts };
  const out = await run(f);
  expect({ unapplied: stopTwoTripCounts.unapplied - before.unapplied, fellBack: stopTwoTripCounts.fellBack - before.fellBack,
    committed: stopTwoTripCounts.committed - before.committed }).toEqual({ unapplied: 1, fellBack: 0, committed: 0 });
  expect(out.answers).toEqual([{ status: 200, body: { ok: true, applied: false } }]);
  expect(out.cmds).toEqual([expect.objectContaining({ status: 'done', attempts: 1 })]);   // finalized once
  expect(out.sbx.state).toBe('stopping');
  // One capacity release and one settlement (a second completion would release and settle again).
  expect(out.capacity).toEqual([{ id: '<0>', cpu_allocated: 3, ram_allocated_mb: 1536, disk_allocated_gb: 6, gpu_allocated: 0 }]);
  expect(Number(out.wm.life_cpu_secs)).toBe(90);
  expect(out.segments.filter((s: any) => s.bill_state === 'compute' && s.ended).length).toBe(1);
  expect(out.hostEvents).toEqual([expect.objectContaining({ kind: 'stop_two_trip_unapplied', severity: 'error' })]);
  expect(out.audits).toEqual([]);
}, 30_000);

// ── 2026-09-15: a late stop, with the setting on and the stop noted ──────────

dbTest('2026-09-15: the reconciler timed the noted stop out before its report; the report still flips stopping to stopped', async () => {
  const r = await twin('late', stop('stopping', { timedOut: true }));
  expect(r.path).toBe('fell-back');
  expect(r.on.answers).toEqual([{ status: 200, body: { ok: true } }]);
  expect(r.on.sbx).toMatchObject({ state: 'stopped', snap_capture_token: '<2>', metadata: { keep: 1, last_stop: { memory_saved: true, command_id: '<2>', at: 'T' } } });
  expect(r.on.events.sandbox.woken).toBe(true);
  expect(r.on.capacity).toEqual([{ id: '<0>', cpu_allocated: 3, ram_allocated_mb: 1536, disk_allocated_gb: 6, gpu_allocated: 0 }]);
}, 30_000);

dbTest('2026-09-15: a late report leaves a row the user started again alone, and a host that no longer places it cannot flip it', async () => {
  const running = await twin('late_running', stop('running', { timedOut: true }));
  expect(running.path).toBe('fell-back');
  expect(running.on.sbx.state).toBe('running');
  const moved = await twin('late_moved', stop('stopping', { timedOut: true, sbx: { otherHost: true } }));
  expect(moved.path).toBe('fell-back');
  expect(moved.on.sbx.state).toBe('stopping');
}, 30_000);

dbTest('2026-09-15 race: the reconciler finalizes the noted stop WHILE its report waits on the command row; the report still applies it', async () => {
  // The reconciler's visibility-timeout reaper holds the command row and marks it failed, committing after the
  // report's batch has been sent: the report's finalize then matches nothing (finished_at is set), and the late
  // stop must reach the ordinary path's lateStop rule instead of being dropped as a duplicate.
  const reaped: Act = async (f) => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const lockTaken = new Promise<void>((r) => { locked = r; });
    const reconciler = pg!.begin(async (t: any) => {
      await t`SELECT 1 FROM host_commands WHERE id = ${f.cmdId} FOR UPDATE`;
      locked();
      await held;
      await t`UPDATE host_commands SET status = 'failed', finished_at = now(), attempts = attempts + 1,
                error_message = ' [reconcile: in_progress past visibility_timeout, host-agent crash?]' WHERE id = ${f.cmdId}`;
    });
    await lockTaken;
    const report = complete(f.hostId, f.body);
    await Bun.sleep(200); // the report's batch now waits for the command row
    release();
    await reconciler;
    return [await report];
  };
  setFlag(true);
  const f = await stop('stopping')('race_on');
  noteStopCommand(f.cmdId, f.sbxId, orgId);
  const before = { ...stopTwoTripCounts };
  const out = await run(f, reaped);
  expect({ fellBack: stopTwoTripCounts.fellBack - before.fellBack, committed: stopTwoTripCounts.committed - before.committed })
    .toEqual({ fellBack: 1, committed: 0 });
  expect(out.answers).toEqual([{ status: 200, body: { ok: true } }]);
  expect(out.sbx).toMatchObject({ state: 'stopped', snap_capture_token: '<2>' });
  expect(out.cmds[0]).toMatchObject({ status: 'failed', finished: true });
  expect(out.capacity).toEqual([{ id: '<0>', cpu_allocated: 3, ram_allocated_mb: 1536, disk_allocated_gb: 6, gpu_allocated: 0 }]);
  expect(Number(out.wm.life_cpu_secs)).toBe(90);
}, 30_000);

// ── duplicates ────────────────────────────────────────────────────────────────

dbTest('two concurrent copies of one noted report: one applies, the other answers duplicate; one audit row, one webhook, one settlement', async () => {
  const both: Act = async (f) => Promise.all([complete(f.hostId, f.body), complete(f.hostId, f.body)]);
  const r = await twin('concurrent', stop('stopping'), noted, both);
  expect(r.path).toBe('two-trip');
  expect(r.on.answers).toEqual([{ status: 200, body: { ok: true, duplicate: true } }, { status: 200, body: { ok: true } }]);
  expect(r.on.audits.length).toBe(1);
  expect(r.on.webhooks.length).toBe(1);
  expect(Number(r.on.wm.life_cpu_secs)).toBe(90);
}, 30_000);

// ── round trips ───────────────────────────────────────────────────────────────

dbTest('round trips before the answer: 10 with the setting off, 2 with it on (accumulators billing)', async () => {
  // Warm the modules both paths load lazily (a first import outlasts a held reply).
  for (const on of [false, true]) {
    setFlag(on);
    const w = await stop('stopping')(`rt_warm_${on}`);
    if (on) noted(w);
    expect((await complete(w.hostId, w.body)).status).toBe(200);
  }
  const counts: Record<string, number> = {};
  for (const on of [false, true]) {
    setFlag(on);
    const f = await stop('stopping')(`rt_${on}`);
    await pg!`UPDATE sandbox_billing_watermark SET billed_through = now() - interval '90 seconds', storage_billed_through = now() - interval '90 seconds' WHERE sandbox_id = ${f.sbxId}`;
    if (on) noted(f);
    const { rt, result } = await roundTrips(async () => complete(f.hostId, f.body));
    expect(result.status).toBe(200);
    counts[String(on)] = rt;
  }
  expect({ off: counts.false, on: counts.true }).toEqual({ off: 10, on: 2 });
}, 30_000);

// ── the body gate and the hint ───────────────────────────────────────────────

dbTest('eligibility from the body alone: a done stop to stopped under its own token, with a result this path knows', async () => {
  const b = (o: any = {}, u: any = {}) => ({ commandId: 'cmd_1', status: 'done', result: { memorySaved: true }, ...o,
    sandboxStateUpdate: { sandboxId: 'sbx_1', state: 'stopped', snapCaptureToken: 'cmd_1', ...u } });
  expect(stopTwoTripEligible(b() as any)).toBe(true);
  expect(stopTwoTripEligible(b({ result: undefined }) as any)).toBe(true);
  expect(stopTwoTripEligible(b({ status: 'failed' }) as any)).toBe(false);
  expect(stopTwoTripEligible(b({}, { state: 'running' }) as any)).toBe(false);
  expect(stopTwoTripEligible(b({}, { snapCaptureToken: undefined }) as any)).toBe(false);
  expect(stopTwoTripEligible(b({}, { snapCaptureToken: 'cmd_2' }) as any)).toBe(false);
  expect(stopTwoTripEligible(b({ result: { memorySaved: true, volUnflushed: [] } }) as any)).toBe(false);
  const death = 'synthetic-death-sbx_1'; // a synthetic report names its own sandbox as its command
  expect(stopTwoTripEligible(b({ commandId: death }, { snapCaptureToken: death }) as any)).toBe(false);
});

dbTest('the hint: taken once, only for its own sandbox, gone after its lifetime, oldest first past the cap', async () => {
  noteStopCommand('cmd_a', 'sbx_a', 'org_a', 1_000);
  expect(takeStopCommand('cmd_a', 'sbx_b', 1_000)).toBeUndefined();
  expect(takeStopCommand('cmd_a', 'sbx_a', 1_000)).toBe('org_a');
  expect(takeStopCommand('cmd_a', 'sbx_a', 1_000)).toBeUndefined();
  noteStopCommand('cmd_b', 'sbx_b', 'org_a', 1_000);
  expect(takeStopCommand('cmd_b', 'sbx_b', 1_000 + STOP_HINT_TTL_MS + 1)).toBeUndefined();
  expect(__stopHintCount()).toBe(0);
  for (let i = 0; i <= STOP_HINT_MAX; i++) noteStopCommand(`cmd_${i}`, 'sbx_x', 'org_a', 2_000);
  expect(__stopHintCount()).toBe(STOP_HINT_MAX);
  expect(takeStopCommand('cmd_0', 'sbx_x', 2_000)).toBeUndefined();
  expect(takeStopCommand(`cmd_${STOP_HINT_MAX}`, 'sbx_x', 2_000)).toBe('org_a');
});

dbTest('the hint: notes whose stop never reported leave as soon as they expire, not at the cap', async () => {
  __resetStopHints();
  for (let i = 0; i < 50; i++) noteStopCommand(`cmd_old_${i}`, 'sbx_y', 'org_a', 1_000);
  noteStopCommand('cmd_new', 'sbx_y', 'org_a', 1_000 + STOP_HINT_TTL_MS + 1);
  expect(__stopHintCount()).toBe(1);
  expect(takeStopCommand('cmd_new', 'sbx_y', 1_000 + STOP_HINT_TTL_MS + 2)).toBe('org_a');
});
