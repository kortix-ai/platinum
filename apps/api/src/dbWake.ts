// Cross-process wakes over Postgres LISTEN/NOTIFY.
//
// commandWake.ts, sandboxEvents.ts and runners/wake.ts are in-process buses:
// a write in one control-plane process wakes the waiters of that process
// only. A second process (the other blue-green colour, a second CP of the
// region) learns of the write on its own poll: the runner controller's
// receipt scan (FOLLOWER_WAKE_MS), a host's long-poll window. This module
// carries the same "look again" hint between processes, through the database
// every process already shares.
//
// THE CONNECTION. LISTEN is session state, so it needs a session: a
// transaction pooler (port 6432, db/client.ts isTransactionPooler) cannot
// carry it. The listener is one dedicated connection (max 1, never idled out)
// to PT_DB_LISTEN_URL when set, else to DATABASE_URL when that is Postgres
// itself. Behind a pooler with no PT_DB_LISTEN_URL there is no listener and
// nothing is published: every wait keeps its poll, exactly as before.
// PT_DB_LISTEN_URL=off turns it off anywhere. NOTIFY itself is one statement
// and goes through the ordinary pool.
//
// A HINT, NEVER THE TRUTH. A notification carries only "look again": the
// receiver re-reads its rows, so a duplicate or early one costs a query, and
// a lost one (the listener reconnecting, a full notify queue, a process
// started after the write) costs the receiver's own poll, which stays as the
// backstop. dbWakeHealthy() says whether this process's listener has heard its own
// ping lately, so a caller can keep its poll fast while notifications are not
// arriving, and slow it down while they are.

import { randomBytes } from 'crypto';
import postgres from 'postgres';
import { isTransactionPooler, url as dbUrl, sql as pool } from './db/client';
import { setCrossProcessWakeHook, wakeLocal } from './commandWake';
import { notifyFromPeer, setCrossProcessEventHook } from './sandboxEvents';
import { forgetPeerBootHintByCommand, notePeerBootHint, setBootHintPeerHook, type PeerBootHint } from './bootOrgHint';

/** This process, so it can skip what it sent itself. */
const SELF = `${process.pid}-${randomBytes(4).toString('hex')}`;
/** How often the listener checks that its own notifications come back. */
export const PING_MS = 10_000;
const PING_CHANNEL = 'pt_wake_ping';
/** NOTIFY payloads are capped at 8000 bytes by Postgres. */
const PAYLOAD_MAX = 7_500;

/** Where the listener connects, or null for no cross-process wakes. */
export function listenUrl(env: Record<string, string | undefined> = process.env, main = dbUrl): string | null {
  const v = env.PT_DB_LISTEN_URL?.trim();
  if (v === 'off' || v === '0' || v === 'false') return null;
  if (v) return v;
  return isTransactionPooler(main) ? null : main;
}

type Handler = (payload: unknown) => void;
const handlers = new Map<string, Set<Handler>>();
let target: string | null | undefined;
let client: ReturnType<typeof postgres> | null = null;
const listened = new Set<string>();
let lastPingHeard = 0;
let pingTimer: ReturnType<typeof setInterval> | null = null;
let send: (channel: string, text: string) => Promise<unknown> = (channel, text) => pool`SELECT pg_notify(${channel}::text, ${text}::text)`;

/** Counters for /metrics and tests. */
export const dbWakeStats = { sent: 0, sendFailed: 0, received: 0, ownSkipped: 0, badPayload: 0 };
/** The sandbox and command events (installSandboxEventsDbWake): keys handed to NOTIFYs, the NOTIFYs, keys heard from other processes, keys dropped past SANDBOX_EVENT_PENDING_MAX. */
export const sandboxEventStats = { keysSent: 0, notifies: 0, keysHeard: 0, keysDropped: 0 };

/** The boot hints (installBootHintDbWake): handed to NOTIFYs, the NOTIFYs, heard from other processes, noted here,
 *  dropped past BOOT_HINT_PENDING_MAX; and the events told to the other processes inside a completion's own
 *  transaction (peerEventNotifyText). */
export const bootHintStats = { sent: 0, notifies: 0, heard: 0, noted: 0, dropped: 0, forgotten: 0, eventsInCommit: 0 };

/** For GET /internal/admin/db-wake: whether this process takes part, whether its own pings come back, and the counters. */
export function dbWakeSnapshot(): { on: boolean; healthy: boolean; stats: typeof dbWakeStats; sandboxEvents: typeof sandboxEventStats; bootHints: typeof bootHintStats } {
  return { on: dbWakeOn(), healthy: dbWakeHealthy(), stats: { ...dbWakeStats }, sandboxEvents: { ...sandboxEventStats }, bootHints: { ...bootHintStats } };
}

function configured(): string | null {
  if (target === undefined) target = listenUrl();
  return target;
}

/** Whether this process takes part (it listens and publishes). */
export function dbWakeOn(): boolean { return configured() !== null && client !== null; }

/**
 * Whether notifications are arriving: this process heard its own ping within
 * two ping intervals. False before the first ping, and whenever the listener
 * is down, so a caller's poll stays at its fast rate until the path is proven.
 */
export function dbWakeHealthy(now = Date.now()): boolean {
  return dbWakeOn() && now - lastPingHeard < 2 * PING_MS + 2_000;
}

function deliver(channel: string, raw: string): void {
  let msg: { from?: string; d?: unknown };
  try { msg = JSON.parse(raw); } catch { dbWakeStats.badPayload++; return; }
  if (channel === PING_CHANNEL) { if (msg.from === SELF) lastPingHeard = Date.now(); return; }
  if (msg.from === SELF) { dbWakeStats.ownSkipped++; return; }
  dbWakeStats.received++;
  for (const fn of [...(handlers.get(channel) ?? [])]) {
    try { fn(msg.d); } catch { /* a handler's failure is its own */ }
  }
}

function listenOn(channel: string): void {
  const c = client;
  if (!c || listened.has(channel)) return;
  listened.add(channel);
  // postgres.js re-issues the LISTEN itself after a reconnect.
  c.listen(channel, (raw) => deliver(channel, raw)).catch((e: any) => {
    if (client !== c) return;                // stopped meanwhile
    listened.delete(channel);
    console.warn(`[db-wake] LISTEN ${channel} failed: ${e?.message ?? e}`);
  });
}

/**
 * Hear `channel`'s notifications from OTHER processes. Returns the
 * unsubscribe. Registering before startDbWake() is fine: the LISTEN is
 * issued once the listener exists.
 */
export function onDbWake(channel: string, fn: Handler): () => void {
  const set = handlers.get(channel) ?? new Set<Handler>();
  handlers.set(channel, set);
  set.add(fn);
  listenOn(channel);
  return () => { set.delete(fn); };
}

/**
 * Tell other processes to look again. Fire-and-forget, never throws, never
 * blocks the caller; a no-op when this process does not take part.
 */
export function publishDbWake(channel: string, payload: unknown): void {
  void sendDbWake(channel, payload);
}

/** publishDbWake, answering once the NOTIFY went out (true) or did not (false). Never rejects. */
function sendDbWake(channel: string, payload: unknown): Promise<boolean> {
  if (!dbWakeOn()) return Promise.resolve(false);
  const text = JSON.stringify({ from: SELF, d: payload });
  if (text.length > PAYLOAD_MAX) { dbWakeStats.sendFailed++; return Promise.resolve(false); }
  return send(channel, text).then(() => { dbWakeStats.sent++; return true; }, (e: any) => {
    dbWakeStats.sendFailed++;
    warn(`NOTIFY ${channel} failed: ${e?.message ?? e}`);
    return false;
  });
}

let lastWarn = 0;
function warn(msg: string): void {
  if (Date.now() - lastWarn < 30_000) return;
  lastWarn = Date.now();
  console.warn(`[db-wake] ${msg}`);
}

/**
 * The listener's application_name. Deliberately NOT under `platinum-cp-*`:
 * that prefix is reserved for the pool connections in db/client.ts, which
 * close after 30 s idle and are watched by the zombie reaper (db/zombieBackends.ts).
 * This connection is one dedicated session that stays idle between NOTIFYs for
 * the life of the process by design; the reaper must not see it as wedged.
 * `platinum-` keeps it counted among the control plane's own connections.
 */
export const LISTEN_APP_NAME = 'platinum-listen';

/**
 * Open the listener and LISTEN on every channel registered so far. Once per
 * process, at startup; a no-op when listenUrl() says none.
 */
export function startDbWake(): void {
  const u = configured();
  if (!u || client) return;
  client = postgres(u, {
    max: 1, connect_timeout: 5, prepare: false,
    connection: { application_name: LISTEN_APP_NAME } as any,
  });
  listenOn(PING_CHANNEL);
  for (const ch of handlers.keys()) listenOn(ch);
  const ping = () => publishDbWake(PING_CHANNEL, null);
  pingTimer = setInterval(ping, PING_MS);
  pingTimer.unref?.();
  // The first ping as soon as the LISTEN has gone out.
  setTimeout(ping, 500).unref?.();
  console.log(`[db-wake] listening for cross-process wakes${u === dbUrl ? '' : ' (PT_DB_LISTEN_URL)'}`);
}

/** The channel a host's "you have work" goes to other processes on. */
export const HOST_WAKE_CHANNEL = 'pt_host_wake';

/**
 * Hosts: a command enqueued here for a host whose long-poll is held by
 * another process wakes that poll at once, instead of at the end of its
 * window (MAX_POLL_WAIT_MS). The receiver resolves its own waiters only
 * (wakeLocal), so a hand-off never travels on.
 */
export function installHostDbWake(): void {
  if (!configured()) return;
  setCrossProcessWakeHook((hostId) => publishDbWake(HOST_WAKE_CHANNEL, hostId));
  onDbWake(HOST_WAKE_CHANNEL, (hostId) => { if (typeof hostId === 'string' && hostId) wakeLocal(hostId); });
}

/** The channel sandbox and command events go to other processes on (sandboxEvents.ts). */
export const SANDBOX_EVENT_CHANNEL = 'pt_sbx_event';
/** How long the first key of a quiet spell waits for others before it goes out. */
export const SANDBOX_EVENT_GATHER_MS = 2;
/** Keys held while sends cannot keep up (a stalled database): past it a key is dropped, and its waits keep their backstop. */
export const SANDBOX_EVENT_PENDING_MAX = 20_000;

let eventKeys = new Set<string>();
let eventTimer: ReturnType<typeof setTimeout> | null = null;
let eventSending = false;

/**
 * At most one NOTIFY of events in flight per process. A burst's events arrive a
 * few ms apart (each host report is its own request), so a fixed gather alone
 * would send one NOTIFY per event, each a pool connection and a transaction:
 * the keys that arrive while one is out go together in the next, and a batch
 * grows with the round trip instead of the pool's share. One payload (under
 * PAYLOAD_MAX) per send; the rest follow at once.
 */
async function flushEventKeys(): Promise<void> {
  eventTimer = null;
  if (eventSending) return;
  eventSending = true;
  try {
    while (eventKeys.size > 0) {
      const batch: string[] = [];
      let size = 0;
      for (const k of eventKeys) {
        if (batch.length && size + k.length + 3 > PAYLOAD_MAX - 100) break;
        batch.push(k);
        size += k.length + 3;
      }
      for (const k of batch) eventKeys.delete(k);
      sandboxEventStats.notifies++;
      sandboxEventStats.keysSent += batch.length;
      await sendDbWake(SANDBOX_EVENT_CHANNEL, batch);
    }
  } finally {
    eventSending = false;
  }
}

function queueEventKey(key: string): void {
  if (key.length > 200) return; // no key of ours is this long
  if (eventKeys.size >= SANDBOX_EVENT_PENDING_MAX && !eventKeys.has(key)) { sandboxEventStats.keysDropped++; return; }
  eventKeys.add(key);
  if (eventSending || eventTimer) return; // the send in flight takes it with the next batch
  eventTimer = setTimeout(() => { void flushEventKeys(); }, SANDBOX_EVENT_GATHER_MS);
  eventTimer.unref?.();
}

/**
 * Sandbox and command events: a completion a host reported to another process
 * of this region wakes the creates, starts, stops and command waits held here
 * at once, instead of at their backstop (sandboxEvents.ts SANDBOX_STATE_BACKSTOP_MS,
 * COMMAND_BACKSTOP_MS). Every process listens; one publishes only while
 * `publishing()` says so (flags.sandbox_events_db_wake, read per event), so the
 * flag turns the sending on and off within a config refresh. One NOTIFY of
 * keys at a time (flushEventKeys).
 */
export function installSandboxEventsDbWake(publishing: () => boolean): void {
  if (!configured()) return;
  setCrossProcessEventHook((key) => {
    let on = false;
    try { on = publishing() && dbWakeOn(); } catch { on = false; }
    if (!on) return;
    queueEventKey(key);
  });
  onDbWake(SANDBOX_EVENT_CHANNEL, (keys) => {
    if (!Array.isArray(keys)) return;
    for (const k of keys) if (typeof k === 'string') { sandboxEventStats.keysHeard++; notifyFromPeer(k); }
  });
}

/**
 * The NOTIFY text of sandbox and command events, for a statement INSIDE the transaction that commits them
 * (api/hosts.ts completeRunningInOneTrip, flags.complete_cross_process): Postgres delivers it at that COMMIT, so the
 * other processes hear the event without the round trip of a NOTIFY of its own behind it (flushEventKeys, on the
 * request pool, one at a time). Null when this process does not take part (no listener, a pooler): the caller then
 * notifies as before. The channel is SANDBOX_EVENT_CHANNEL; the receivers cannot tell it from a flushed one.
 */
export function peerEventNotifyText(keys: string[]): string | null {
  if (!dbWakeOn() || !keys.length) return null;
  const text = JSON.stringify({ from: SELF, d: keys });
  return text.length <= PAYLOAD_MAX ? text : null;
}

/** The channel boot hints go to other processes on (bootOrgHint.ts setBootHintPeerHook). */
export const BOOT_HINT_CHANNEL = 'pt_boot_hint';
/** Hints held while sends cannot keep up: past it a hint is dropped, and its completion takes the ordinary path. */
export const BOOT_HINT_PENDING_MAX = 20_000;
let hintQueue: PeerBootHint[] = [];
let hintTimer: ReturnType<typeof setTimeout> | null = null;
let hintSending = false;

/** As flushEventKeys: one NOTIFY of hints in flight per process, the ones queued meanwhile go together in the next. */
async function flushHints(): Promise<void> {
  hintTimer = null;
  if (hintSending) return;
  hintSending = true;
  try {
    while (hintQueue.length > 0) {
      const batch: PeerBootHint[] = [];
      let size = 0;
      while (hintQueue.length) {
        const n = JSON.stringify(hintQueue[0]).length + 1;
        if (batch.length && size + n > PAYLOAD_MAX - 100) break;
        batch.push(hintQueue.shift()!);
        size += n;
      }
      bootHintStats.notifies++;
      bootHintStats.sent += batch.length;
      await sendDbWake(BOOT_HINT_CHANNEL, batch);
    }
  } finally {
    hintSending = false;
  }
}

function queueHint(h: PeerBootHint): void {
  if (hintQueue.length >= BOOT_HINT_PENDING_MAX) { bootHintStats.dropped++; return; }
  hintQueue.push(h);
  if (hintSending || hintTimer) return;
  hintTimer = setTimeout(() => { void flushHints(); }, SANDBOX_EVENT_GATHER_MS);
  hintTimer.unref?.();
}

/**
 * Boot hints (bootOrgHint.ts, flags.complete_cross_process): a boot this process sends for an org for which
 * `publishing(orgId)` says so is handed to the other processes of the region, so a host that reports it to one of them
 * completes it in one round trip there; every process notes what it hears from the others.
 */
export function installBootHintDbWake(publishing: (orgId: string) => boolean): void {
  if (!configured()) return;
  setBootHintPeerHook((h) => {
    let on = false;
    try { on = publishing(h.orgId) && dbWakeOn(); } catch { on = false; }
    if (on) queueHint(h);
  });
  onDbWake(BOOT_HINT_CHANNEL, (hs) => {
    if (!Array.isArray(hs)) return;
    for (const h of hs) { bootHintStats.heard++; if (notePeerBootHint(h)) bootHintStats.noted++; }
  });
  // A command another process finalized: its peer entry here goes (a late or duplicate report is never tried here).
  onDbWake(SANDBOX_EVENT_CHANNEL, (keys) => {
    if (!Array.isArray(keys)) return;
    for (const k of keys) if (typeof k === 'string' && k.startsWith('cmd:') && forgetPeerBootHintByCommand(k.slice(4))) bootHintStats.forgotten++;
  });
}

/** Drain: stop listening (SIGTERM path). */
export async function stopDbWake(): Promise<void> {
  if (eventTimer) { clearTimeout(eventTimer); eventTimer = null; }
  eventKeys = new Set();
  if (pingTimer) clearInterval(pingTimer);
  pingTimer = null;
  const c = client;
  client = null;
  listened.clear();
  lastPingHeard = 0;
  if (c) await c.end({ timeout: 2 }).catch(() => {});
}

/** Test-only: listen at `u` (null: as no listener), with an optional fake sender. */
export async function resetDbWakeForTests(u: string | null, fakeSend?: (channel: string, text: string) => Promise<unknown>): Promise<void> {
  await stopDbWake();
  handlers.clear();
  for (const k of Object.keys(dbWakeStats) as Array<keyof typeof dbWakeStats>) dbWakeStats[k] = 0;
  for (const k of Object.keys(sandboxEventStats) as Array<keyof typeof sandboxEventStats>) sandboxEventStats[k] = 0;
  for (const k of Object.keys(bootHintStats) as Array<keyof typeof bootHintStats>) bootHintStats[k] = 0;
  hintQueue = [];
  if (hintTimer) { clearTimeout(hintTimer); hintTimer = null; }
  setBootHintPeerHook(null);
  target = u;
  send = fakeSend ?? ((channel, text) => pool`SELECT pg_notify(${channel}::text, ${text}::text)`);
}

/** Test-only: deliver a raw notification as the listener would. */
export const deliverForTests = deliver;
/** Test-only: this process's sender id. */
export const selfForTests = SELF;
