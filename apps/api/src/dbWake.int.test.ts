// Cross-process wakes (dbWake.ts) against real Postgres: a notification from
// another process reaches its handlers and one of this process's own does
// not; a publish goes out through the ordinary pool; the listener proves
// itself with its own ping; a host's held poll here is woken by another
// process's enqueue; and with no listener nothing is sent, so every wait
// keeps its poll.

import { expect, afterAll, afterEach } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { dbTest, DB_READY } from './test/integration';
import { url } from './db/client';
import {
  HOST_WAKE_CHANNEL, SANDBOX_EVENT_CHANNEL, dbWakeHealthy, dbWakeOn, dbWakeStats, installHostDbWake, installSandboxEventsDbWake,
  dbWakeSnapshot, listenUrl, onDbWake, publishDbWake, resetDbWakeForTests, selfForTests, startDbWake,
} from './dbWake';
import { armWork, setCrossProcessWakeHook, wakeHost } from './commandWake';
import { reapZombieBackends } from './db/zombieBackends';
import {
  SANDBOX_STATE_BACKSTOP_MS, notifyCommand, notifySandbox, resetSandboxEventsForTests, waitForCommandEvent, waitForSandboxState,
} from './sandboxEvents';

const raw = DB_READY ? postgres(url, { max: 2, idle_timeout: 1 }) : null;
const notifyAs = (from: string, channel: string, d: unknown) => raw!`SELECT pg_notify(${channel}::text, ${JSON.stringify({ from, d })}::text)`;
/** Sent now, unawaited (a postgres.js query runs only once something waits on it). */
const fire = (from: string, channel: string, d: unknown) => { notifyAs(from, channel, d).catch(() => {}); };
const until = async (ok: () => boolean, ms = 3_000) => { const t0 = Date.now(); while (!ok() && Date.now() - t0 < ms) await Bun.sleep(10); return ok(); };

afterEach(async () => { setCrossProcessWakeHook(null); resetSandboxEventsForTests(); await resetDbWakeForTests(null); });
afterAll(async () => { await raw?.end({ timeout: 2 }); });

dbTest('the zombie reaper leaves the long-lived LISTEN session alone and it keeps receiving', async () => {
  await resetDbWakeForTests(url);
  startDbWake();
  expect(await until(() => dbWakeHealthy(), 4_000)).toBe(true);
  const [listener] = await raw!<{ pid: number }[]>`
    SELECT pid FROM pg_stat_activity
     WHERE backend_type = 'client backend' AND application_name LIKE 'platinum%listen%'
  `;
  expect(listener).toBeDefined();
  // Past the 1 s idle threshold used here. The listener sits idle between
  // NOTIFYs for the life of the process, so the reaper's own default threshold
  // (300 s) would eventually treat it as a wedged pool connection.
  await Bun.sleep(1_200);
  const reaped = await reapZombieBackends(drizzle(raw!), { idleS: 1, reapIdleInTx: false });
  expect(reaped.map((r) => r.pid)).not.toContain(listener!.pid);
  const got: unknown[] = [];
  const off = onDbWake('pt_test_reaper', (d) => got.push(d));
  expect(await until(() => { if (!got.length) fire('another-process', 'pt_test_reaper', { alive: true }); return got.length > 0; })).toBe(true);
  expect(got).toEqual([{ alive: true }]);
  off();
});

dbTest('where the listener connects: PT_DB_LISTEN_URL, else Postgres itself, never a transaction pooler', () => {
  expect(listenUrl({}, 'postgres://u@db:5432/x')).toBe('postgres://u@db:5432/x');
  expect(listenUrl({}, 'postgres://u@pooler:6432/x')).toBeNull();
  expect(listenUrl({ PT_DB_LISTEN_URL: 'postgres://u@db:5432/x' }, 'postgres://u@pooler:6432/x')).toBe('postgres://u@db:5432/x');
  expect(listenUrl({ PT_DB_LISTEN_URL: 'off' }, 'postgres://u@db:5432/x')).toBeNull();
});

dbTest("another process's notification reaches the handlers; this process's own and a malformed one do not", async () => {
  await resetDbWakeForTests(url);
  const got: unknown[] = [];
  onDbWake('pt_test_wake', (d) => got.push(d));
  startDbWake();
  expect(dbWakeOn()).toBe(true);
  // The LISTEN goes out asynchronously: notify until it is up.
  expect(await until(() => { if (!got.length) fire('another-process', 'pt_test_wake', { n: 1 }); return got.length > 0; })).toBe(true);
  await Bun.sleep(100);
  got.length = 0;
  const skipped = dbWakeStats.ownSkipped;
  await notifyAs(selfForTests, 'pt_test_wake', { n: 2 });
  await raw!`SELECT pg_notify('pt_test_wake', 'not json')`;
  await notifyAs('another-process', 'pt_test_wake', { n: 3 });
  expect(await until(() => got.length >= 1)).toBe(true);
  await Bun.sleep(100);
  expect(got).toEqual([{ n: 3 }]);
  expect(dbWakeStats.ownSkipped).toBe(skipped + 1);
  expect(dbWakeStats.badPayload).toBe(1);
});

dbTest('a publish goes out through the pool, and the listener hears its own ping', async () => {
  const heard: string[] = [];
  const l = await raw!.listen('pt_test_pub', (x) => heard.push(x));
  await resetDbWakeForTests(url);
  startDbWake();
  publishDbWake('pt_test_pub', { hello: 'there' });
  expect(await until(() => heard.length > 0)).toBe(true);
  expect(JSON.parse(heard[0]!)).toEqual({ from: selfForTests, d: { hello: 'there' } });
  // The first ping goes 500 ms after the start.
  expect(await until(() => dbWakeHealthy(), 4_000)).toBe(true);
  await l.unlisten();
});

dbTest("a host's held poll here is woken by another process's enqueue; an enqueue with no poll here is handed on", async () => {
  await resetDbWakeForTests(url);
  installHostDbWake();
  startDbWake();
  const hostId = `host_dbwake_${Date.now()}`;
  // Held here; the command was enqueued by another process, whose wakeHost found no waiter of its own.
  const armed = armWork(hostId);
  const woken = armed.wait(8_000);
  const t0 = Date.now();
  let done = false;
  void woken.then(() => { done = true; });
  expect(await until(() => { if (!done) fire('another-process', HOST_WAKE_CHANNEL, hostId); return done; })).toBe(true);
  expect(await woken).toBe(true);
  expect(Date.now() - t0).toBeLessThan(3_000);
  // No poll held here: this process's enqueue goes to the others.
  const heard: string[] = [];
  const l = await raw!.listen(HOST_WAKE_CHANNEL, (x) => heard.push(x));
  wakeHost(`${hostId}-elsewhere`);
  expect(await until(() => heard.length > 0)).toBe(true);
  expect(JSON.parse(heard[0]!).d).toBe(`${hostId}-elsewhere`);
  // A poll held here: the enqueue wakes it in process and sends nothing.
  heard.length = 0;
  const armed2 = armWork(hostId);
  wakeHost(hostId);
  expect(await armed2.wait(1_000)).toBe(true);
  await Bun.sleep(200);
  expect(heard).toEqual([]);
  await l.unlisten();
});

dbTest('with no listener nothing is sent and nothing is healthy: every wait keeps its poll', async () => {
  await resetDbWakeForTests(null);
  installHostDbWake();
  startDbWake();
  expect(dbWakeOn()).toBe(false);
  publishDbWake('pt_test_pub', { x: 1 });
  wakeHost('host_nobody');
  await Bun.sleep(50);
  expect(dbWakeStats.sent).toBe(0);
  expect(dbWakeHealthy()).toBe(false);
});

dbTest("a create held here is woken by another process's sandbox event at once, not at its 500 ms backstop", async () => {
  await resetDbWakeForTests(url);
  installSandboxEventsDbWake(() => true);
  startDbWake();
  const sid = `sbx_dbwake_${Date.now()}`;
  // Held here (maybeWait behind ?wait_for_state=); the host reported the state to another process.
  let done = false;
  const held = waitForSandboxState(sid, 8_000).then((o) => { done = true; return o; });
  // The LISTEN goes out asynchronously: send until it is up.
  expect(await until(() => { if (!done) fire('another-process', SANDBOX_EVENT_CHANNEL, [`sbx:${sid}`]); return done; })).toBe(true);
  expect((await held).woken).toBe(true);
  // Up: one more wait, woken in about a database round trip.
  const again = waitForSandboxState(sid, 5_000);
  const cmd = waitForCommandEvent(`cmd_${sid}`, 5_000);
  const t0 = Date.now();
  fire('another-process', SANDBOX_EVENT_CHANNEL, [`sbx:${sid}`, `cmd:cmd_${sid}`]);
  expect((await again).woken).toBe(true);
  expect(await cmd).toBe(true);
  expect(Date.now() - t0).toBeLessThan(SANDBOX_STATE_BACKSTOP_MS);
});

dbTest("this process's events go out gathered, one NOTIFY for a burst; with the flag off none do", async () => {
  const heard: string[] = [];
  const l = await raw!.listen(SANDBOX_EVENT_CHANNEL, (x) => heard.push(x));
  let on = true;
  await resetDbWakeForTests(url);
  installSandboxEventsDbWake(() => on);
  startDbWake();
  for (let i = 0; i < 300; i++) { notifySandbox(`sbx_burst_${i}`, { state: 'running' }); notifyCommand(`cmd_burst_${i}`); }
  notifySandbox('sbx_burst_0', { state: 'running' }); // twice in one gather: sent once
  expect(await until(() => heard.reduce((n, x) => n + (JSON.parse(x).d as string[]).length, 0) >= 600)).toBe(true);
  await Bun.sleep(100);
  const keys = heard.flatMap((x) => JSON.parse(x).d as string[]);
  expect(keys.length).toBe(600);
  expect(new Set(keys).size).toBe(600);
  expect(heard.length).toBeLessThanOrEqual(3); // 600 keys of ~30 bytes under the 7.5 KB payload cap
  expect(heard.every((x) => JSON.parse(x).from === selfForTests)).toBe(true);
  const snap = dbWakeSnapshot();
  expect(snap.sandboxEvents.keysSent).toBe(600);
  expect(snap.sandboxEvents.notifies).toBe(heard.length);
  heard.length = 0;
  on = false;
  notifySandbox('sbx_off', { state: 'running' });
  notifyCommand('cmd_off');
  await Bun.sleep(300);
  expect(heard).toEqual([]);
  await l.unlisten();
});

dbTest('a burst whose events arrive a few ms apart: one NOTIFY in flight at a time, the rest ride the next', async () => {
  const batches: string[][] = [];
  let inFlight = 0, maxInFlight = 0;
  // A 10 ms round trip, as from a CP node to its database. Only the events channel counts: the listener's own
  // ping (500 ms after the start, then every 10 s) goes out beside it, as it does in production.
  await resetDbWakeForTests(url, async (channel, text) => {
    const events = channel === SANDBOX_EVENT_CHANNEL;
    if (events) { inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); }
    await Bun.sleep(10);
    if (events) { batches.push(JSON.parse(text).d as string[]); inFlight--; }
  });
  installSandboxEventsDbWake(() => true);
  startDbWake();
  // Each host report is its own request: 200 events, 2.5 ms apart (~0.5 s).
  for (let i = 0; i < 200; i++) { notifySandbox(`sbx_spaced_${i}`, { state: 'running' }); await Bun.sleep(2.5); }
  expect(await until(() => batches.flat().length >= 200)).toBe(true);
  await Bun.sleep(50);
  const keys = batches.flat();
  expect(keys.length).toBe(200);
  expect(new Set(keys).size).toBe(200);
  expect(maxInFlight).toBe(1);
  expect(batches.length).toBeLessThan(80); // one per event would be 200
  expect(dbWakeSnapshot().sandboxEvents.notifies).toBe(batches.length);
});

// hosts.complete_cross_process: a boot hint noted here for an org with the setting goes to the other processes, in
// batches; one heard from another process is noted here; its command's event from another process drops it.
dbTest('boot hints: only an opted-in org\'s go out, batched; another process\'s are noted, and dropped when their command completes', async () => {
  const { BOOT_HINT_CHANNEL, bootHintStats, installBootHintDbWake } = await import('./dbWake');
  const { noteBoot, noteBootCommand, __peekBoot, __resetBootOrgHints } = await import('./bootOrgHint');
  __resetBootOrgHints();
  await resetDbWakeForTests(url);
  installBootHintDbWake((org) => org === 'org_xproc_on');
  startDbWake();
  expect(await until(() => dbWakeHealthy(), 4_000)).toBe(true);
  const ear = postgres(url, { max: 1 });
  const heard: Array<{ from: string; d: any[] }> = [];
  try {
    await ear.listen(BOOT_HINT_CHANNEL, (raw) => heard.push(JSON.parse(raw)));
    // 30 boots of the opted-in org and 5 of another, noted at once.
    for (let i = 0; i < 30; i++) { noteBoot(`sbx_xproc_on_${i}`, 'org_xproc_on'); noteBootCommand(`sbx_xproc_on_${i}`, 'sandbox.create', `cmd_xproc_on_${i}`); }
    for (let i = 0; i < 5; i++) { noteBoot(`sbx_xproc_off_${i}`, 'org_xproc_off'); noteBootCommand(`sbx_xproc_off_${i}`, 'sandbox.create', `cmd_xproc_off_${i}`); }
    expect(await until(() => heard.flatMap((m) => m.d).length >= 30)).toBe(true);
    await Bun.sleep(100);
    const sent = heard.filter((m) => m.from === selfForTests).flatMap((m) => m.d);
    expect(sent.map((h) => h.sandboxId).sort()).toEqual(Array.from({ length: 30 }, (_, i) => `sbx_xproc_on_${i}`).sort());
    expect(sent[0]).toEqual({ sandboxId: expect.any(String), orgId: 'org_xproc_on', commandId: expect.stringMatching(/^cmd_xproc_on_/), op: 'sandbox.create' });
    expect(heard.length).toBeLessThan(30);                     // batched: fewer NOTIFYs than hints
    expect(bootHintStats.sent).toBe(30);
    // Another process's hint is noted here; its own echo is not (sent from this process).
    expect(__peekBoot('sbx_xproc_peer_1')).toBeUndefined();
    fire('another-process', BOOT_HINT_CHANNEL, [{ sandboxId: 'sbx_xproc_peer_1', orgId: 'org_xproc_on', commandId: 'cmd_xproc_peer_1', op: 'sandbox.create' }, { junk: true }]);
    expect(await until(() => __peekBoot('sbx_xproc_peer_1') !== undefined)).toBe(true);
    expect(__peekBoot('sbx_xproc_peer_1')).toMatchObject({ orgId: 'org_xproc_on', commandId: 'cmd_xproc_peer_1', peer: true });
    expect(bootHintStats.noted).toBe(1);
    // Its command completed at another process: the entry goes.
    fire('another-process', SANDBOX_EVENT_CHANNEL, ['cmd:cmd_xproc_peer_1', 'sbx:sbx_xproc_peer_1']);
    expect(await until(() => __peekBoot('sbx_xproc_peer_1') === undefined)).toBe(true);
    expect(bootHintStats.forgotten).toBe(1);
  } finally {
    await ear.end({ timeout: 2 });
    __resetBootOrgHints();
  }
});
