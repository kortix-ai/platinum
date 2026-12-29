// Reading the telemetry store: one org per query, held twice.
//
//   here    query() takes the org from its caller, who took it from a row the caller was allowed to load, and binds it
//           into a named text (queries.ts) that must filter by it;
//   there   the read login sees only rows of the org its request names, by a row policy of the store. The request is
//           read-only, so no SQL can name another.
//
// The second wall is not assumed. No query runs before this process has proven it (selfTest.ts), nor once that proof is
// 20 minutes old; it is asked again every 10. A store that fails it is read by nobody until it passes. And no answer is
// given out before the store, asked once more as the same org, has shown that the wall was still there.
//
// Off unless PT_TELEMETRY_READ_URL is set: then nothing here runs, logs or connects.
import { capabilityLost } from '../capabilityLoss';
import { PT_REGION } from '../cpRegion';
import { type ClientStatus, processStatus } from './client';
import { type Param, RESULT_TOO_LARGE, StoreError, statement } from './http';
import { MARK_KEPT_MS } from './limits';
import { QUERIES, type Query, type QueryName } from './queries';
import type { Kind } from './rows';
import { MY_POLICIES, ONE_ORG, STORED_TABLE, STORE_ORG, TEST_DAY, VERSION_TABLE, selfTest } from './selfTest';

/** No answer to be had now: no store, a store that is down or slow, or one that failed its self-test. */
export class TelemetryUnavailable extends Error {
  readonly status = 503; readonly code = 'telemetry_unavailable';
  constructor(message = 'telemetry is not available right now') { super(message); this.name = 'TelemetryUnavailable'; }
}
/** The question reads or answers too much. Asking the same again gives the same. `answer`: only the answer was too
 *  large, so the same question for fewer rows can pass (a page of long lines). */
export class TooBroad extends Error {
  readonly status = 400; readonly code = 'too_broad';
  constructor(readonly answer = false) { super('this asks for too much at once; choose a shorter time range'); this.name = 'TooBroad'; }
}
/** The org, or this process, already has as many queries running as it may. */
export class TooMany extends Error {
  readonly status = 429; readonly code = 'rate_limited';
  constructor() { super('too many telemetry queries at once; try again in a moment'); this.name = 'TooMany'; }
}

const PER_ORG = 2;
const PER_PROCESS = 8;
/** Of those, the last ones are only for an org that has none running: a few busy ones do not keep the others out. */
const FOR_OTHERS = 2;
/** A thousand lines, and one more that says there is a next page. */
export const MAX_ROWS = 1_001;
/** Of the answer as it arrives (http.ts); the store stops at the same number of its own bytes, which are fewer. */
const MAX_ANSWER_BYTES = 2 * 1024 * 1024;
const MAX_MEMORY_BYTES = 256 * 1024 * 1024;
const STORE_SECONDS = 5;
const WAIT_MS = 6_000;

const PROOF_VALID_MS = 20 * 60_000;
const PROOF_EVERY_MS = 10 * 60_000;
/** After a store that failed or did not answer, how long callers get that same answer before it is asked again. */
const RETRY_MS = 5_000;

/** Is there a store on this installation? Its health is another matter: query() says that. */
export function telemetryOn(): boolean { return !!process.env.PT_TELEMETRY_READ_URL; }

/** The store's own codes for: timed out (159, 209), no room for another query or no memory (202, 241, 745), and a network
 *  fault behind it (203, 210, 279). Like no answer at all, they say nothing about what it would have answered. */
const AWAY = new Set<number | null>([null, 159, 202, 203, 209, 210, 241, 279, 745]);

type Proof = { url: string; at: number; ok: boolean; schema: number; region: string; tables: string[]; reason: string | null };
let proof: Proof | null = null;
let proving: Promise<Proof> | null = null;
/** What was last said to the operator, so a lasting fault is reported once. */
let reported: string | null = null;

const running = new Map<string, number>();
let runningAll = 0;

/** Asks the store to prove itself again. Never throws. */
export function proveStore(): Promise<Proof> {
  return proving ??= prove().finally(() => { proving = null; });
}

async function prove(): Promise<Proof> {
  const url = process.env.PT_TELEMETRY_READ_URL ?? '';
  const last = proof?.url === url ? proof : null;
  let next: Proof;
  try {
    const version = await statement(url, `SELECT max(version), argMaxIf(region, version, version = 0) FROM ${VERSION_TABLE} FINAL FORMAT TSVRaw`, { settings: { readonly: 1 }, timeoutMs: WAIT_MS });
    const [schema = '0', region = ''] = version.replace(/\n$/, '').split('\t');
    const t = await selfTest(url);
    const wrongRegion = region !== '' && region !== PT_REGION;
    const reason = !t.ok ? t.reason : wrongRegion ? `the store belongs to region ${region}` : null;
    next = { url, at: Date.now(), ok: reason === null, schema: Number(schema), region, tables: t.tables, reason };
    if (reason !== null) say('telemetry.isolation', `${reason}. Saved logs and charts of apps are switched off until the store passes its self-test (telemetry/selfTest.ts); apps are not affected.`, 'error');
    else reported = null;
  } catch (e: any) {
    // A store that is away says nothing about isolation: an earlier proof stands until it is too old. Any other error is
    // a self-test that was not passed.
    const reason = e instanceof StoreError ? e.message : `the self-test could not run (${e?.name ?? 'error'})`;
    const away = e instanceof StoreError && AWAY.has(e.code);
    if (away && last?.ok && Date.now() - last.at < PROOF_VALID_MS) return last;
    next = { url, at: Date.now(), ok: false, schema: 0, region: '', tables: [], reason };
    say('telemetry.store', `${reason}. Saved logs and charts of apps answer 503 until the store passes its self-test; apps are not affected.`, away ? 'warning' : 'error');
  }
  return proof = next;
}

function say(what: string, detail: string, level: 'error' | 'warning'): void {
  if (reported === `${what}: ${detail}`) return;
  reported = `${what}: ${detail}`;
  capabilityLost(what, detail, {}, level);
}

async function proven(): Promise<Proof> {
  const age = proof?.url === process.env.PT_TELEMETRY_READ_URL ? Date.now() - proof!.at : Infinity;
  const p = proof && age < (proof.ok ? PROOF_VALID_MS : RETRY_MS) ? proof : await proveStore();
  if (!p.ok) throw new TelemetryUnavailable();
  return p;
}

/** Keeps the proof fresh. Does nothing without a store. */
export function startTelemetrySelfTest(): void {
  if (!telemetryOn()) return;
  void proveStore();
  setInterval(() => void proveStore(), PROOF_EVERY_MS).unref();
}

/** For the operator's page. Asks nothing. */
export function telemetryStatus(): { on: boolean; ready?: boolean; schema?: number; region?: string; tested_at?: string | null; reason?: string | null; process?: ClientStatus | null } {
  if (!telemetryOn()) return { on: false };
  return {
    on: true, ready: !!proof?.ok && Date.now() - proof.at < PROOF_VALID_MS, schema: proof?.schema ?? 0, region: proof?.region ?? '',
    tested_at: proof ? new Date(proof.at).toISOString() : null, reason: proof ? proof.reason : 'not tested yet',
    process: processStatus(),
  };
}

const TIMEOUT_EXCEEDED = 159, TOO_SLOW = 160, TOO_MANY_ROWS = 158, TOO_MANY_BYTES = 307, MEMORY_LIMIT_EXCEEDED = 241;
/** What a query may cost the store, and nothing kept: answers are kept by the login, which every org shares. */
const LIMITS = {
  readonly: 1, max_execution_time: STORE_SECONDS, max_memory_usage: MAX_MEMORY_BYTES, max_threads: 4,
  cancel_http_readonly_queries_on_client_close: 1, use_query_cache: 0, use_query_condition_cache: 0,
};

/**
 * Whether the store still keeps other orgs' rows from `orgId`, in every table `sql` names: its one policy says so word for
 * word, and the self-test's rows, two other orgs', are not seen. Asked after the answer has come, and not in the same
 * statement: the store reads its policies when a statement starts, so only a later one can tell that they had not changed
 * by then.
 */
async function keptApart(orgId: string, sql: string, tables: readonly string[], signal?: AbortSignal): Promise<boolean> {
  const read = tables.filter((t) => new RegExp(`\\b${t}\\b`).test(sql));
  if (!read.length) return false;
  const right = `(SELECT countIf(table != '' AND NOT is_restrictive AND replaceRegexpAll(select_filter, '[\\\\s()]', '') = {filter:String}) = ${read.length} AND count() = ${read.length} FROM ${MY_POLICIES} AND table IN ('', '${read.join("', '")}'))`;
  const seen = read.map((t) => `(SELECT countIf(org_id != {org:String}) FROM ${t} WHERE _partition_id = '${TEST_DAY.replaceAll('-', '')}')`).join(' + ');
  try { return (await statement(process.env.PT_TELEMETRY_READ_URL!, `SELECT ${right}, ${seen} FORMAT TSVRaw`, { params: { org: orgId, filter: ONE_ORG }, settings: { SQL_org_id: orgId, ...LIMITS }, signal, timeoutMs: WAIT_MS })).trim() === '1\t0'; }
  catch (e) { if (e instanceof StoreError) throw new TelemetryUnavailable(); throw e; }
}

const BROAD = new Set([TIMEOUT_EXCEEDED, TOO_SLOW, TOO_MANY_ROWS, TOO_MANY_BYTES, MEMORY_LIMIT_EXCEEDED, RESULT_TOO_LARGE]);

/**
 * Asks one named question about one org. `orgId` comes from a row the caller was allowed to load, never from the request.
 * Rows come back as objects: times as ISO strings in UTC, whole numbers as numbers.
 *
 * Throws TelemetryUnavailable, TooBroad or TooMany, or `signal`'s reason once it aborts (the store stops the query too).
 */
export async function query<T>(orgId: string, name: QueryName, params: Record<string, Param> = {}, o: { signal?: AbortSignal } = {}): Promise<T[]> {
  if (!telemetryOn()) throw new TelemetryUnavailable();
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(orgId)) throw new Error('telemetry query without a valid org');
  if ('org' in params) throw new Error('telemetry query: the org is not a parameter');
  o.signal?.throwIfAborted();
  const q: Query = QUERIES[name];
  const mine = running.get(orgId) ?? 0;
  if (mine >= PER_ORG || runningAll >= PER_PROCESS - (mine && FOR_OTHERS)) throw new TooMany();
  running.set(orgId, mine + 1); runningAll++;
  try {
    const { schema, tables } = await proven();
    if (schema < (q.schema ?? 1)) throw new TelemetryUnavailable();
    const text = await statement(process.env.PT_TELEMETRY_READ_URL!, `${q.sql}\nFORMAT JSONEachRow`, {
      params: { ...params, org: orgId }, signal: o.signal, timeoutMs: WAIT_MS, maxBytes: MAX_ANSWER_BYTES,
      settings: {
        SQL_org_id: orgId, ...LIMITS,
        max_result_rows: q.rows ?? MAX_ROWS, max_result_bytes: MAX_ANSWER_BYTES, result_overflow_mode: 'throw',
        do_not_merge_across_partitions_select_final: 1,
        date_time_output_format: 'iso', output_format_json_quote_64bit_integers: 0,
      },
    });
    if (!await keptApart(orgId, q.sql, tables, o.signal)) {
      // The proof is worth nothing now: nobody asks anything before the store has passed again.
      proof = null;
      void proveStore();
      throw new TelemetryUnavailable();
    }
    return text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as T);
  } catch (e) {
    if (!(e instanceof StoreError)) throw e;
    if (e.code !== null && BROAD.has(e.code) && !e.whole) throw new TooBroad(e.code === RESULT_TOO_LARGE);
    if (e.code !== null) console.warn(`[telemetry] query ${name}: ${e.message}`);
    throw new TelemetryUnavailable();
  } finally {
    runningAll--;
    const left = running.get(orgId)! - 1;
    if (left) running.set(orgId, left); else running.delete(orgId);
  }
}

/** A box says every 15 s how far it is. One that was not heard holds the region back this long, and is then gone. */
const BOX_GONE_MS = 60 * 60_000;
let marks: { at: number; url: string; by: Promise<Map<string, StoredUntil>> } | null = null;

export type StoredUntil = {
  /** Every row of the signal that was handed over anywhere in the region before this is in the store. */
  until: Date;
  /** Rows of the signal from before this can be missing, without a word in app_usage of which: a count of a time that
   *  begins before it can be too low. null: none were lost. */
  lost_at: Date | null;
};

/**
 * Up to when a signal of the whole region is stored: the box furthest behind decides. An hour without rows before `until`,
 * that began after `lost_at`, had no traffic; of any other, nobody knows. What was left out over a limit is in app_usage by
 * app and minute, so that must be stored and whole too: it is counted in here. null: not known at all, because there is no
 * store, it does not answer, or no box said how far it is. Counters are handed over every 15 s, so give the newest minute
 * that long. Never throws.
 */
export async function storedUntil(kind: Kind): Promise<StoredUntil | null> {
  if (!telemetryOn()) return null;
  const url = process.env.PT_TELEMETRY_READ_URL!;
  if (!marks || marks.url !== url || Date.now() - marks.at > MARK_KEPT_MS) marks = { at: Date.now(), url, by: askMarks(url) };
  try {
    const all = await marks.by, of = all.get(kind), usage = all.get('usage');
    if (!of || !usage) return null;
    const lost = Math.max(of.lost_at?.getTime() ?? 0, usage.lost_at?.getTime() ?? 0);
    return { until: new Date(Math.min(of.until.getTime(), usage.until.getTime())), lost_at: lost ? new Date(lost) : null };
  } catch { return null; }
}

async function askMarks(url: string): Promise<Map<string, StoredUntil>> {
  const ms = (c: string) => `toUnixTimestamp64Milli(${c})`;
  const text = await statement(url, `SELECT signal, ${ms('until')}, ${ms('lost_at')}, ${ms('at')}, ${ms('now64(3)')} FROM ${STORED_TABLE} FINAL FORMAT TSVRaw`, { settings: { SQL_org_id: STORE_ORG, readonly: 1, max_execution_time: STORE_SECONDS }, timeoutMs: WAIT_MS });
  const all = new Map<string, { until: number; lost: number }>();
  for (const l of text.split('\n').filter(Boolean)) {
    const [signal, ...rest] = l.split('\t'), [until, lost, at, now] = rest.map(Number) as [number, number, number, number];
    const gone = now - at > BOX_GONE_MS, was = all.get(signal!) ?? { until: Infinity, lost: 0 };
    // What a box held that nobody hears any more was not stored.
    all.set(signal!, { until: gone ? was.until : Math.min(was.until, until), lost: Math.max(was.lost, lost, gone ? at + BOX_GONE_MS : 0) });
  }
  return new Map([...all].filter(([, s]) => s.until !== Infinity).map(([k, s]) => [k, { until: new Date(s.until), lost_at: s.lost ? new Date(s.lost) : null }]));
}
