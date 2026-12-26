// Every visit to an app, counted where it passes: the proxy (sandboxProxy.ts).
//
// A visit adds to one counter in memory, and that is all the proxy does: every
// FLUSH_MS a timer makes rows of the counters, hands them to offer(), and they
// start again at zero. Rows add up, so an app has as many a minute as it needs.
// A process that crashes loses at most what it counted since its last flush.
//
// No path, address or user agent is kept: they are without bound, and may hold
// secrets.
import { offer } from './client';
import type { RequestRow, UsageRow } from './rows';

export const FLUSH_MS = 15_000;
/** Counters held between two flushes. An app picks the statuses it answers, so it can make as many as it likes. */
export const COUNTERS_MAX = { app: 500, org: 2_500, process: 20_000 };
/**
 * Bytes of rows, as JSON, that this process hands over in a UTC day. An app with
 * 10 VMs and 3 statuses, busy all day, makes about 60 MiB.
 */
export const DAY_MAX_BYTES = { app: 256 * 2 ** 20, org: 2 ** 30, process: 4 * 2 ** 30 };
// Past any limit a visit is still served, and left out of the counts: a row in
// app_usage says of which app and minute, so that nobody reads those as whole.

/**
 * Latency goes into buckets, four to a doubling: 0 is under 1 ms, i is from
 * 2^((i-1)/4) up to 2^(i/4) ms, and the last is past the longest wait for an
 * answer (PROXY_RESPONSE_HEAD_TIMEOUT_S). Those of any VMs and processes add up.
 */
export const LATENCY_BUCKETS = 70;
export const latencyBucket = (ms: number): number => (ms < 1 ? 0 : Math.min(LATENCY_BUCKETS - 1, 1 + Math.floor(4 * Math.log2(ms))));
/** What a latency in this bucket is taken for: never more than 9.1 % off, from 1 ms on. */
export const bucketMs = (bucket: number): number => (bucket === 0 ? 0.5 : 2 ** ((bucket - 0.5) / 4));

type Series = Pick<RequestRow, 'org_id' | 'app_id' | 'release' | 'sandbox_id' | 'kind' | 'answered_by' | 'status'>;
type Counter = Series & { minute: string; requests: number; bytesIn: number; bytesOut: number; latencyMs: number; buckets: Uint32Array | null };
/** Why visits are missing from a minute. behind: the store's writer took no more (client.ts). */
type LeftOut = 'series' | 'app_day' | 'org_day' | 'process_day' | 'behind';

/** By app. */
let counters = new Map<string, Map<string, Counter>>();
let ofOrg = new Map<string, number>();
let held = 0;
/** Visits whose bytes are still moving. As many as the proxy admits (proxyAdmission.ts). */
const open = new Set<Visit>();
let timer: ReturnType<typeof setTimeout> | undefined;
/** What is still to be said of visits left out, by app, minute and reason: kept until it is taken. */
const leftOut = new Map<string, UsageRow>();
const LEFT_OUT_MAX = 20_000;
let leftOutFull = false;
const today = { day: 0, process: 0, org: new Map<string, number>(), app: new Map<string, number>() };

let minuteAt = 0, minuteText = '';
/** The current minute as the store takes it. Made once a minute, not once a visit. */
function thisMinute(): string {
  const at = Math.floor(Date.now() / 60_000);
  if (at !== minuteAt) { minuteAt = at; minuteText = `${new Date(at * 60_000).toISOString().slice(0, 16).replace('T', ' ')}:00`; }
  return minuteText;
}

/** `visits` of a minute are missing from its counts. None: bytes of visits that are counted. */
function leaveOut({ org_id, app_id }: Pick<Series, 'org_id' | 'app_id'>, minute: string, reason: LeftOut, visits: number): void {
  const key = `${app_id} ${minute} ${reason}`;
  const have = leftOut.get(key);
  if (have) have.rows += visits;
  else if (leftOut.size < LEFT_OUT_MAX) leftOut.set(key, { org_id, app_id, minute, signal: 'requests', reason, rows: visits, bytes: 0 });
  else if (!leftOutFull) {
    leftOutFull = true;
    console.warn(`[requests] ${LEFT_OUT_MAX} app minutes wait to be marked as not whole: more than that are not marked`);
  }
}

function arm(): void {
  if (timer) return;
  timer = setTimeout(flushRequestCounts, FLUSH_MS);
  timer.unref?.();
}

/** The counter of this series for the current minute; null when there is no room for it, and `visits` are left out. */
function counterOf(s: Series, visits: number): Counter | null {
  arm();
  const minute = thisMinute();
  let app = counters.get(s.app_id);
  if (!app) counters.set(s.app_id, app = new Map());
  const key = `${minute} ${s.sandbox_id} ${s.release} ${s.kind} ${s.answered_by} ${s.status}`;
  const have = app.get(key);
  if (have) return have;
  const org = ofOrg.get(s.org_id) ?? 0;
  if (app.size >= COUNTERS_MAX.app || org >= COUNTERS_MAX.org || held >= COUNTERS_MAX.process) {
    leaveOut(s, minute, 'series', visits);
    return null;
  }
  const c: Counter = { ...s, minute, requests: 0, bytesIn: 0, bytesOut: 0, latencyMs: 0, buckets: null };
  app.set(key, c);
  ofOrg.set(s.org_id, org + 1);
  held++;
  return c;
}

/** What is counted of the route a visit takes (sandboxProxy.ts RouteRow). */
export type VisitRoute = {
  orgId: string; sbxId: string; state: string | null; autoResume: boolean;
  release?: number; staticSite?: unknown; appAccess?: { appId: string };
};

/** One visit, however many VMs it was sent to: counted once, when it is answered. */
export class Visit {
  /** The app it was let in to. None: it is not counted. */
  to: VisitRoute | undefined;
  /** The app answered it, not this platform for it. */
  byApp = false;
  bytesIn = 0;
  bytesOut = 0;
  private readonly start = performance.now();
  private moving = false;
  private series: Series | undefined;

  /** It is sent to a VM. What another one took of it without answering is not counted. */
  sending(): void { this.bytesIn = this.bytesOut = 0; this.moving = true; }
  /** No byte of it moves any more. */
  sent(): void { this.moving = false; if (open.delete(this)) this.addBytes(); }

  /** A static site's answer: sent from here, as long as it says it is. */
  site(status: number, length: string | null): void { this.byApp = status < 500; this.bytesOut = Number(length ?? 0); }

  /** Its answer is on the way to the visitor. */
  answered(status: number): void {
    const { to } = this;
    if (!to?.appAccess) return;
    this.series = {
      org_id: to.orgId, app_id: to.appAccess.appId, release: to.release ?? 0, sandbox_id: to.sbxId,
      // Not running: this visit wakes it, or waits with the one that does.
      kind: to.staticSite !== undefined ? 'static' : to.autoResume && to.state !== 'running' ? 'wake' : 'http',
      answered_by: this.byApp ? 'app' : 'platform', status,
    };
    const c = counterOf(this.series, 1);
    if (!c) return;
    c.requests++;
    // A visitor who left was sent no first byte.
    if (this.byApp || status !== 499) {
      const ms = performance.now() - this.start;
      c.latencyMs += ms;
      (c.buckets ??= new Uint32Array(LATENCY_BUCKETS))[latencyBucket(ms)]!++;
    }
    this.addBytes(c);
    if (this.moving) open.add(this);
  }

  /** Add what moved since the last time: to the minute it moved in, and never as another visit. */
  addBytes(c: Counter | null = this.bytesIn || this.bytesOut ? counterOf(this.series!, 0) : null): void {
    if (c) { c.bytesIn += this.bytesIn; c.bytesOut += this.bytesOut; }
    this.bytesIn = this.bytesOut = 0;
  }
}

/** What a row is charged for: no row is longer as JSON, its buckets aside, and those are an index and a count each. */
const rowBytes = (r: RequestRow): number => 520 + (r.bucket?.length ?? 0) * 14;

/** Charge `bytes` to today, or give them back; the limit they would break, if any, and then nothing is charged. */
function charge({ org_id, app_id }: RequestRow, bytes: number): LeftOut | null {
  const app = (today.app.get(app_id) ?? 0) + bytes, org = (today.org.get(org_id) ?? 0) + bytes;
  if (bytes > 0) {
    if (app > DAY_MAX_BYTES.app) return 'app_day';
    if (org > DAY_MAX_BYTES.org) return 'org_day';
    if (today.process + bytes > DAY_MAX_BYTES.process) return 'process_day';
  }
  today.app.set(app_id, app); today.org.set(org_id, org); today.process += bytes;
  return null;
}

/** Hand what was counted to the store's writer: every FLUSH_MS, and when the process ends. */
export function flushRequestCounts(): void {
  clearTimeout(timer);
  timer = undefined;
  for (const v of open) v.addBytes();
  const was = counters, day = Math.floor(Date.now() / 86_400_000);
  counters = new Map(); ofOrg = new Map(); held = 0;
  if (today.day !== day) { today.day = day; today.process = 0; today.org.clear(); today.app.clear(); }
  const rows: RequestRow[] = [];
  for (const app of was.values()) for (const { bytesIn, bytesOut, latencyMs, buckets, ...c } of app.values()) {
    const bucket: number[] = [], bucket_count: number[] = [];
    if (buckets) for (let i = 0; i < LATENCY_BUCKETS; i++) if (buckets[i]) { bucket.push(i); bucket_count.push(buckets[i]!); }
    const row: RequestRow = { ...c, bytes_in: bytesIn, bytes_out: bytesOut, latency_ms_sum: Math.round(latencyMs), bucket, bucket_count };
    const over = charge(row, rowBytes(row));
    if (over) leaveOut(row, row.minute, over, row.requests); else rows.push(row);
  }
  for (const row of rows.slice(rows.length ? offer('requests', rows) : 0)) {
    charge(row, -rowBytes(row));
    leaveOut(row, row.minute, 'behind', row.requests);
  }
  if (leftOut.size) {
    const said = offer('usage', [...leftOut.values()]);
    for (const key of [...leftOut.keys()].slice(0, said)) leftOut.delete(key);
    if (said) leftOutFull = false;
  }
  if (open.size || leftOut.size) arm();
}

/** Tests: what is held now. */
export const requestCountsHeld = () => ({ counters: held, leftOut: leftOut.size, open: open.size, armed: timer !== undefined });
