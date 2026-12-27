// How a control plane hands telemetry over to the process beside it (process.ts): offer() for rows, handOver() for bytes
// that process reads itself. Neither ever makes a request, a deploy or an app wait for telemetry.
//
// Rows wait here, 8 MiB at most, until the process has them on its disk. When it cannot take them they wait on, and new
// rows are refused once their kind's share is full. Whatever is lost on this side is told to the process, which marks
// the signal in the store (store.ts storedUntil), so nobody takes a gap for a quiet hour. A file beside the spool says so
// when this control plane ends and cannot. Nothing here runs or connects without PT_TELEMETRY_WRITE_URL.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { capabilityLost } from '../capabilityLoss';
import { KiB, MiB, OFFER } from './limits';
import type { ProcessStatus } from './process';
import type { Kind, RowOf } from './rows';

export const SOCKET = '/run/platinum-telemetry/socket', DIR = '/var/lib/platinum/telemetry';
const socket = () => process.env.PT_TELEMETRY_SOCKET || SOCKET;
const on = () => !!process.env.PT_TELEMETRY_WRITE_URL;

const KINDS = Object.keys(OFFER) as Kind[];
/** Rows are gathered this long before they go. */
const GATHER_MS = 1_000;
const MESSAGE_ROWS = 5_000, MESSAGE_BYTES = MiB;
const ANSWER_MS = 15_000, RETRY_MAX_MS = 15_000;
const BEAT_MS = 15_000, PAGE_AFTER_MS = 5 * 60_000;

/** Rows as they are sent, one JSON a line. Once `sent` it stays as it is and goes again until there is an answer, under its
 *  number `n`: the process takes it once. `at`: since when it holds something, or the earliest minute it tells of (ms). */
type Message = { n: number; lines: string[]; bytes: number; at: number; sent: boolean };
const me = crypto.randomUUID().slice(0, 13);
const waiting = new Map<Kind, Message[]>(KINDS.map((k) => [k, []]));
const held = new Map<Kind, number>(KINDS.map((k) => [k, 0]));
/** Not told to the process yet; the number tells a loss from the next one of the same kind. */
const lostKinds = new Map<Kind, number>();
let losses = 0;
const lose = (kind: Kind, rows = 0) => { refusedRows += rows; lostKinds.set(kind, ++losses); };
let flushes = 0, messages = 0, timer: Timer | null = null, sending: Promise<void> | null = null, failures = 0, refusedRows = 0;
/** `leaving`: goodbye() sends what waits, and nobody else. `end`: aborted once that is over. */
let leaving = false, end = new AbortController();

/** Its name says that this control plane may hold rows; what is in it, of which kinds some are lost (process.ts rollCall). */
const file = () => join(process.env.PT_TELEMETRY_DIR || DIR, 'state', 'clients', me);
function writeFile(kinds: Iterable<Kind>): void {
  try { mkdirSync(join(file(), '..'), { recursive: true, mode: 0o700 }); writeFileSync(file(), [...kinds].join(','), { mode: 0o600 }); }
  catch (e: any) { console.warn(`[telemetry] ${file()} cannot be written (${e?.code ?? e}): if this control plane crashes, the counts it held are not marked as lost`); }
}

/**
 * Hands rows over to be stored. Returns at once and never throws or waits: the number of rows accepted, the first
 * ones of `rows`. The rest were refused, because no store is configured or too much is waiting; then the signal is marked
 * as not whole, and which apps it was only the caller can say (a `usage` row). Accepted means waiting here, not stored.
 *
 * They are written out here, about 1 µs a row, so that what waits is counted as it is sent. Rows of `requests` and
 * `usage` are added up when they are read, so each is stamped with an identity that every retry keeps: a row stored
 * twice counts once.
 */
export function offer<K extends Kind>(kind: K, rows: readonly RowOf[K][]): number {
  if (!on()) return 0;
  try {
    const queue = waiting.get(kind)!, stamp = kind === 'requests' || kind === 'usage', flush = ++flushes;
    let room = end.signal.aborted ? 0 : OFFER[kind] - held.get(kind)!, n = 0;
    for (; n < rows.length && room > 0; n++) {
      let line: string;
      try { line = JSON.stringify(stamp ? { ...rows[n], writer: me, flush, row: n } : rows[n]); } catch { lose(kind, 1); continue; }
      const bytes = Buffer.byteLength(line) + 1;
      if (bytes > room) break;
      room -= bytes;
      let m = queue.at(-1);
      if (!m || m.sent || m.lines.length >= MESSAGE_ROWS || m.bytes >= MESSAGE_BYTES) queue.push(m = { n: ++messages, lines: [], bytes: 0, at: Date.now(), sent: false });
      // What was left out of a minute is not known there before this arrives.
      if (kind === 'usage') m.at = Math.min(m.at, Date.parse((rows[n] as RowOf['usage']).minute) || m.at);
      m.lines.push(line); m.bytes += bytes; held.set(kind, held.get(kind)! + bytes);
    }
    if (queue.length) soon(GATHER_MS);
    if (n < rows.length) { refusedRows += rows.length - n; markLost(kind); }
    return n;
  } catch { return 0; }
}

/**
 * Says that rows of a kind are missing since a minute and nobody can say which, for example because the list of what was
 * left out is full itself. Counts of any time up to now are then known to be possibly too low, so the minute changes
 * nothing. Say it when it happens, and again as long as it goes on. true: taken, or there is no store to tell.
 */
export function markLost(kind: Kind, _since?: string): boolean {
  if (!on()) return true;
  lose(kind);
  // Too late for the socket: the process reads the file.
  if (end.signal.aborted) writeFile(lostKinds.keys());
  return true;
}

function soon(ms: number): void {
  if (timer || sending || leaving) return;
  timer = setTimeout(() => { timer = null; sending = send().catch(() => { failures++; }).finally(() => { sending = null; if (KINDS.some(left)) soon(failures ? Math.min(RETRY_MAX_MS, GATHER_MS * 2 ** Math.min(failures, 4)) : 0); }); }, ms);
  timer.unref?.();
}
const left = (k: Kind) => waiting.get(k)!.length > 0;

/** A round: the oldest message of each kind, one after the other. So a kind that never runs dry, that the process has no
 *  room for or that gets no answer in time does not keep the others waiting. */
async function send(): Promise<void> {
  const { signal } = end, before = failures;
  for (const kind of KINDS) {
    const queue = waiting.get(kind)!, m = queue[0];
    if (!m) continue;
    m.sent = true;
    const res = await call(`/v1/rows/${kind}`, m.lines.join('\n'), { 'x-message': String(m.n) }, ANSWER_MS, signal);
    if (signal.aborted) return;
    if (!res || res.status >= 500) { failures = before + 1; await res?.body?.cancel(); continue; }
    if (!res.ok) { lose(kind, m.lines.length); console.warn(`[telemetry] ${m.lines.length} ${kind} rows were not understood (HTTP ${res.status}) and are lost`); }
    void res.body?.cancel();
    failures = 0;
    queue.shift(); held.set(kind, held.get(kind)! - m.bytes);
  }
}

/** One call to the process. null: it could not be reached, or did not answer in time. */
async function call(path: string, body: Bun.BodyInit | undefined, headers: Record<string, string>, timeoutMs: number, signal?: AbortSignal): Promise<Response | null> {
  const oldest = Math.min(Date.now(), ...[...waiting.values()].flat().map((m) => m.at));
  const lost = [...lostKinds];
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    const res = await fetch(`http://telemetry${path}`, {
      unix: socket(), method: body === undefined ? 'GET' : 'POST', body, redirect: 'error',
      headers: { ...headers, 'x-client': me, 'x-holds-since': String(oldest), ...(lost.length ? { 'x-lost': lost.map(([k]) => k).join(',') } : {}) },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    } as RequestInit);
    // What was lost since it was sent is for the next call.
    for (const [k, n] of lost) if (lostKinds.get(k) === n) lostKinds.delete(k);
    return res;
  } catch { return null; }
}

/**
 * Gives bytes to a route of the process (process.ts route()), which reads them there and not here. null: there is no
 * store, it cannot be reached, or it did not answer in time; in the last case it may have taken them. A 5xx was not taken.
 * Never throws.
 */
export async function handOver(route: string, bytes: Uint8Array, o: { headers?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<Response | null> {
  return on() ? call(`/v1/call/${route}`, bytes as Uint8Array<ArrayBuffer>, o.headers ?? {}, o.timeoutMs ?? ANSWER_MS, o.signal) : null;
}

// ── is it there ────────────────────────────────────────────────────────────────────────────────────────────────────
let last: ProcessStatus | null = null, lastAt = 0, since = 0, paged = false;

async function beat(): Promise<void> {
  const res = await call('/v1/status', undefined, {}, 5_000);
  const s = res?.ok ? await res.json().catch(() => null) as ProcessStatus | null : null;
  if (s) { last = s; lastAt = Date.now(); if (paged) console.log('[telemetry] the telemetry process answers again'); paged = false; return; }
  if (!paged && Date.now() - Math.max(lastAt, since) >= PAGE_AFTER_MS) {
    paged = true;
    capabilityLost('telemetry.process', `the telemetry process (platinum-telemetry.service) has not answered for 5 minutes. Counters of apps wait in this process, 8 MiB at most, and are lost past that; apps are not affected.`);
  }
}

let beats: Timer | null = null;

/** Says every 15 s that this control plane is there and how far it is. Does nothing without a store. */
export function startTelemetryClient(): void {
  if (!on() || beats) return;
  leaving = false; end = new AbortController();
  since = Date.now();
  writeFile([]);
  void beat();
  beats = setInterval(() => void beat(), BEAT_MS);
  beats.unref();
}

/**
 * For a control plane that stops, once nothing offers rows any more: hands over what waits, says goodbye and returns, all
 * within `ms`. What could not be handed over is lost, and marked as lost: by the process if it still answers, else in the
 * file it reads when it is back. Never throws.
 */
export async function stopTelemetryClient(ms: number): Promise<void> {
  if (!on()) return;
  try { await goodbye(ms); } catch (e: any) { console.warn(`[telemetry] the goodbye to the telemetry process failed: ${e?.code ?? e}`); }
}

async function goodbye(ms: number): Promise<void> {
  const until = Date.now() + ms, bye = Math.min(500, ms / 4), { signal } = end;
  leaving = true;
  if (timer) { clearTimeout(timer); timer = null; }
  if (beats) { clearInterval(beats); beats = null; }
  // A process that is being restarted is away for a few seconds: ask again until the time is over.
  await Promise.race([(async () => { await sending; while (!signal.aborted && KINDS.some(left)) { await send().catch(() => { failures++; }); if (failures) await Bun.sleep(100); } })(), Bun.sleep(until - bye - Date.now())]);
  const over = KINDS.filter(left);
  end.abort();
  if (over.length) {
    console.warn(`[telemetry] this control plane stops with rows it could not hand over: ${over.map((k) => `${Math.ceil(held.get(k)! / KiB)} KiB of ${k}`).join(', ')}. They are lost, and the time is marked as not whole`);
    for (const k of over) { lose(k); waiting.set(k, []); held.set(k, 0); }
  }
  // Before the goodbye, which may not arrive. The process removes the file when it does.
  if (lostKinds.size) writeFile(lostKinds.keys()); else try { rmSync(file(), { force: true }); } catch { /* it is removed there */ }
  await call('/v1/status', undefined, { 'x-leaving': '1' }, Math.max(50, until - Date.now()));
}

export type ClientStatus = { reachable: boolean; as_of: string | null; waiting_bytes: number; refused_rows: number } & Partial<ProcessStatus>;
/** For the operator's page: the process as it last answered. Asks nothing. null without a store to write to. */
export function processStatus(): ClientStatus | null {
  if (!on()) return null;
  return { ...last, reachable: Date.now() - lastAt < 3 * BEAT_MS, as_of: lastAt ? new Date(lastAt).toISOString() : null, waiting_bytes: [...held.values()].reduce((a, b) => a + b, 0), refused_rows: refusedRows };
}
