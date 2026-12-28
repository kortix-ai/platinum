// Sends the log lines of apps to places of their owners' own ("targets"), from the telemetry process.
//
//   the log reader  →  ship()  →  take(): once the rows are taken here, a copy for each target of their org
//                                 →  its queue (exportQueue.ts)  →  a request, one at a time for a target
//
// The reader never waits for it, and no target for another: each has a queue of its own, and those that are slow share
// half of the requests. The control planes beside it say every few seconds which targets there are (feed), whole, and are
// told how each does. Where a target is they say once (told); that and its headers are kept in memory only. So nothing is
// sent before the first list, or once no control plane is heard, or to a target that is no more: its queue goes first.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzip as gunzipCb, gzip as gzipCb } from 'node:zlib';
import { BinaryReader } from '@bufbuild/protobuf/wire';
import { EgressRefused, type PinnedInit, canonicalIp, firstBytes, pinnedFetch } from '../net/publicEgress';
import { FORMATS, type Chunk, type LogFormat, encode } from './exportFormats';
import { ExportQueue, type ExportQueueOptions, type Gone, type Waiting } from './exportQueue';
import { EXPORT_AT_ONCE, EXPORT_LINGER_MS, EXPORT_LIST_BYTES, EXPORT_LIST_MS, EXPORT_OFF_MS, EXPORT_REPLY, EXPORT_REQUEST_MS, EXPORT_RETRY_MAX_MS, EXPORT_RETRY_MS, EXPORT_SLOW_AT_ONCE, EXPORT_SLOW_MS, EXPORT_TARGET, KiB, MiB } from './limits';
import type { Telemetry } from './process';
import type { LogRow } from './rows';

const gzip = promisify(gzipCb), gunzip = promisify(gunzipCb);

/** `rev` is another one after each change of it. `off`: it was switched off, and has not been changed since. */
export type Target = { id: string; org: string; app: string | null; format: LogFormat; rev: number; off: boolean };
export type To = { url: string; headers: Record<string, string> };
/** Every target there is, the names of the apps they are about, and the addresses that are our own. */
export type TargetList = { targets: Target[]; names: Record<string, string>; ours: string[] };
/** Where targets are, by id. Sent once for each that the process says it lacks. `to` null: the control plane cannot read it. */
export type TargetSecrets = Record<string, { rev: number; to: To | null }>;
/** Why a request had no answer, in a word. `address`: one of ours, or not a public one. `key`: `to` is null. */
export type Fault = 'address' | 'name' | 'timeout' | 'certificate' | 'unreachable' | 'key';
/** How one target does on this box. The receiver's own words are nowhere in it: they can repeat a token. */
export type TargetState = {
  target: string; org: string; rev: number; status: 'ok' | 'failing' | 'off'; since: string; http_status: number | null; error: Fault | null;
  /** `sent_bytes` before gzip. All of them since this box first had the target. */
  sent_at: string | null; sent_lines: number; sent_bytes: number; dropped_lines: number;
  waiting_bytes: number; oldest_at: string | null;
};
export type TargetAnswer = { box: string; states: TargetState[]; need: string[] };
export type Tried = { ok: boolean; http_status: number | null; error: Fault | null };

/** Headers an owner cannot set: those of the request itself, and those that say on whose behalf it comes. */
export const RESERVED_HEADER = /^(host|connection|keep-alive|upgrade|te|trailer|expect|via|forwarded|accept-encoding|user-agent|x-real-ip|true-client-ip|(content|transfer|proxy|x-forwarded|cf|x-pt)-.*)$/i;

type Kept = {
  id: string; org: string; app: string | null; format: LogFormat; rev: number; status: 'ok' | 'failing' | 'off'; since: number;
  http: number | null; error: Fault | null; sentAt: number; lines: number; bytes: number; dropped: number;
  /** Lines that were lost here and that the stream does not say yet, and why. */
  untold: number; why: Gone[];
};
/** A gzipped body, and the sizes of its chunks. */
type Body = { gz: Uint8Array<ArrayBuffer>; sizes: [bytes: number, lines: number][] };
type Live = Kept & {
  /** Undefined: not told yet. */
  to: To | null | undefined; failures: number; nextAt: number; lastAt: number; sending: boolean; slow: boolean;
  /** What is left of a queue's file of which a part was sent. */
  rest: { w: Waiting; todo: Body[] } | null;
  /** The file a receiver last failed on by itself (HTTP 500), and how often. */
  stuck: { id: string; times: number };
};
type Answered = { ms: number; status: number | null; error: Fault | null; retryMs: number; rejected: number };

/** A receiver that fails on one file this often, about an hour, does not get it again: it may be what is in it. */
const STUCK_TIMES = 12;
const SAVE_MS = 5_000;
const WHY: Record<Gone, string> = {
  memory: 'too many came at once', full: `more waited than the ${EXPORT_TARGET.bytes / MiB} MiB that are kept`, old: 'they waited for more than 24 hours',
  disk: 'they could not be written to the disk', damaged: 'they could not be read from the disk again',
};

export type LogExportOptions = {
  /** For the queues, and for how each target does. */
  dir: string; stateDir: string;
  box: string;
  post?: (url: string, init: PinnedInit) => Promise<Response>;
  now?: () => number;
  queue?: Partial<Pick<ExportQueueOptions, 'limits' | 'free'>>;
};

export class LogExport {
  private live = new Map<string, Live>();
  private byOrg = new Map<string, Live[]>();
  private names: Record<string, string> = {};
  private ours = new Set<string>();
  /** When a list last came. 0: not since the start. */
  private heardAt = 0;
  private queue: ExportQueue;
  private now: () => number;
  private file: string;
  private savedAt = 0;
  private ending = new AbortController();

  constructor(private o: LogExportOptions) {
    this.now = o.now ?? Date.now;
    this.file = join(o.stateDir, 'log-export.json');
    // Lines are taken for these from the first moment: the list comes only seconds after the reader begins.
    try {
      const s = JSON.parse(readFileSync(this.file, 'utf8')) as { v: number; names: Record<string, string>; targets: Kept[] };
      if (s.v === 1) { this.names = s.names; for (const k of s.targets) this.live.set(k.id, alive(k)); }
    } catch { /* there never was a target, or the file is gone: the list says which there are */ }
    this.sort();
    this.queue = new ExportQueue({ ...o.queue, dir: o.dir, now: this.now, dropped: (id, lines, why) => this.dropped(id, lines, why), ready: () => this.soon() });
  }

  private sort(): void {
    this.byOrg.clear();
    for (const l of this.live.values()) if (l.status !== 'off') this.byOrg.set(l.org, [...this.byOrg.get(l.org) ?? [], l]);
  }

  // ── lines in ─────────────────────────────────────────────────────────────────────────────────────────────────────
  /** Takes lines of one org for its targets. Never throws and never waits: a reader calls it. */
  take(rows: readonly LogRow[]): void {
    const targets = this.byOrg.get(rows[0]?.org_id ?? '');
    if (!targets) return;
    try {
      const made = new Map<string, Chunk[]>();
      for (const l of targets) {
        const of = l.app ? rows.filter((r) => r.app_id === l.app) : rows, key = `${l.format} ${of.length === rows.length ? '' : l.app}`;
        let chunks = made.get(key);
        if (!chunks) made.set(key, chunks = this.encode(l.format, of));
        this.queue.push(l.id, chunks);
      }
    } catch (e: any) { console.warn(`[telemetry] lines for the targets of ${rows[0]!.org_id} were left out: ${e?.message ?? e}`); }
  }
  private encode(format: LogFormat, rows: readonly LogRow[]): Chunk[] { return encode(format, rows, (app) => (app ? this.names[app] ?? app : 'platinum')); }

  private dropped(id: string, lines: number, why: Gone): void {
    const l = this.live.get(id);
    if (!l) return;
    l.dropped += lines; l.untold += lines;
    if (!l.why.includes(why)) l.why.push(why);
  }

  // ── the list ─────────────────────────────────────────────────────────────────────────────────────────────────────
  /** The whole list, from a control plane beside this process. Answers how each target does here. */
  async feed(list: TargetList): Promise<TargetAnswer> {
    const now = this.now(), had = this.live;
    this.names = list.names;
    this.ours = new Set(list.ours.map((ip) => canonicalIp(ip) ?? ip));
    this.live = new Map();
    for (const { off, ...t } of list.targets) {
      let l = had.get(t.id);
      // Two control planes send it, and one can have read it before a change that the other one saw.
      if (l && l.rev > t.rev) { this.live.set(t.id, l); continue; }
      if (!l || l.rev < t.rev) {
        // A change begins anew what failed, and may bring back what was switched off. What waits goes to where it is now.
        if (l?.rest) this.queue.back(l.rest.w);
        l = alive({ sentAt: 0, lines: 0, bytes: 0, dropped: 0, untold: 0, why: [], ...l, ...t, status: 'ok', since: now, http: null, error: null });
      }
      if (off && l.status !== 'off') Object.assign(l, { status: 'off', since: now });
      this.live.set(t.id, l);
    }
    this.sort();
    await this.keep();
    this.heardAt = now;
    this.pump();
    // One that could not be read is asked for each time: the key may be there by now.
    return { box: this.o.box, states: this.states(), need: [...this.live.values()].filter((l) => !l.to && l.status !== 'off').map((l) => l.id) };
  }
  told(secrets: TargetSecrets): void {
    for (const [id, { rev, to }] of Object.entries(secrets)) { const l = this.live.get(id); if (l?.rev === rev) l.to = to; }
    this.pump();
  }
  /** Deletes what waits for a target that is no more, or is off. */
  private keep(): Promise<void> { return this.queue.keep(new Set([...this.live.values()].filter((l) => l.status !== 'off').map((l) => l.id))); }

  states(): TargetState[] {
    const iso = (ms: number | null) => (ms ? new Date(ms).toISOString() : null);
    return [...this.live.values()].map((l) => {
      const q = this.queue.used(l.id);
      return { target: l.id, org: l.org, rev: l.rev, status: l.status, since: iso(l.since)!, http_status: l.http, error: l.error, sent_at: iso(l.sentAt), sent_lines: l.lines, sent_bytes: l.bytes, dropped_lines: l.dropped, waiting_bytes: q.size, oldest_at: iso(q.at) };
    });
  }

  // ── lines out ────────────────────────────────────────────────────────────────────────────────────────────────────
  private due: Timer | null = null;
  /** Once for all that is ready within a few milliseconds. */
  private soon(): void { this.due ??= setTimeout(() => { this.due = null; this.pump(); }, 5); }
  /** Begins as many requests as there may be: who waited longest goes first. */
  private pump(): void {
    const now = this.now();
    if (this.ending.signal.aborted || !this.heardAt || now - this.heardAt > EXPORT_LIST_MS) return;
    const all = [...this.live.values()], going = all.filter((l) => l.sending);
    let places = EXPORT_AT_ONCE - going.length, slow = EXPORT_SLOW_AT_ONCE - going.filter((l) => l.slow).length;
    if (places <= 0) return;
    for (const l of all.filter((x) => !x.sending && x.status !== 'off' && x.nextAt <= now).sort((a, b) => a.lastAt - b.lastAt)) {
      if (!places) return;
      if (l.slow && !slow) continue;
      if (l.to === undefined) continue;
      if (!l.to) { this.failed(l, { ms: 0, status: null, error: 'key', retryMs: EXPORT_RETRY_MAX_MS, rejected: 0 }); continue; }
      const w = l.rest?.w ?? this.queue.next(l.id);
      if (!w) continue;
      places--; if (l.slow) slow--;
      l.sending = true; l.lastAt = now;
      void this.send(l, w).catch((e) => { console.error('[telemetry] sending to a target failed:', e?.stack ?? e); this.queue.back(w); l.nextAt = this.now() + EXPORT_RETRY_MAX_MS; }).finally(() => { l.sending = false; this.soon(); });
    }
  }

  /** One file of the queue: as one body, or in parts where the receiver takes less. */
  private async send(l: Live, w: Waiting): Promise<void> {
    let todo = l.rest?.todo;
    if (!todo) { const body = await this.queue.read(w); if (!body) return; todo = [body]; }
    // A part of it waits in no queue, where it would grow too old.
    else if (this.now() - w.at > EXPORT_TARGET.ms) { this.dropped(l.id, todo.reduce((n, b) => n + linesOf(b), 0), 'old'); todo = []; }
    let whole = !l.rest;
    l.rest = null;
    while (todo.length) {
      const b = todo[0]!, a = await this.request(l, b);
      const taken = !!a.status && a.status >= 200 && a.status < 300;
      // It was changed or deleted meanwhile, or this process ends: what was not taken goes again, as a whole.
      if (this.ending.signal.aborted || this.live.get(l.id) !== l) { if (taken && todo.length === 1) this.queue.done(w); else this.queue.back(w); return; }
      l.slow = a.ms > EXPORT_SLOW_MS;
      if (taken) {
        this.accepted(l, b, a);
      } else if (a.status === 413 && b.sizes.length > 1) {
        todo.splice(0, 1, ...await halves(b));
        whole = false;
        continue;
      } else {
        this.failed(l, a);
        if (a.status === 500) l.stuck = { id: w.id, times: l.stuck.id === w.id ? l.stuck.times + 1 : 1 };
        // It will not take this one, whenever it comes. It knows of these lines, so the stream does not say that they are missing.
        const never = a.status === 400 || a.status === 413 || a.status === 422 || (a.status === 500 && l.stuck.times >= STUCK_TIMES);
        if (!never) { if (whole) this.queue.back(w); else l.rest = { w, todo }; return; }
        l.dropped += linesOf(b);
        todo.shift(); whole = false;
        // The next one goes after the wait, as it may be refused too.
        if (todo.length) { l.rest = { w, todo }; return; }
        break;
      }
      todo.shift(); whole = false;
    }
    this.queue.done(w);
  }

  private accepted(l: Live, b: Body, a: Answered): void {
    const now = this.now(), lines = linesOf(b);
    if (l.status === 'failing') { l.status = 'ok'; l.since = now; }
    Object.assign(l, { http: a.status, error: null, failures: 0, nextAt: 0, sentAt: now });
    l.lines += lines - a.rejected; l.dropped += a.rejected;
    l.bytes += b.sizes.reduce((n, s) => n + s[0], 0);
    if (!l.why.length) return;
    const many = l.untold ? `${l.untold} line${l.untold === 1 ? '' : 's'}` : 'some lines', why = l.why.map((w) => WHY[w]).join(', ');
    l.untold = 0; l.why = [];
    this.queue.push(l.id, this.encode(l.format, [{ org_id: l.org, app_id: l.app ?? '', ts: new Date(now).toISOString(), event_key: `not_sent:${this.o.box}:${now}`, source: 'platform', level: 'warn', line: `platinum: ${many} from before this one could not be sent here: ${why}` }]));
  }

  private failed(l: Live, a: Answered): void {
    const now = this.now();
    // A key that is missing here is our fault and not the target's: that alone never switches it off.
    if (l.status !== 'failing' || (l.error === 'key') !== (a.error === 'key')) { l.status = 'failing'; l.since = now; }
    l.http = a.status; l.error = a.error; l.failures++;
    l.nextAt = now + Math.max(a.retryMs, waitFor(a, l.failures));
    if (l.error === 'key' || now - l.since < EXPORT_OFF_MS) return;
    l.status = 'off'; l.since = now;
    this.sort();
    void this.keep();
  }

  /** One request. Never throws. */
  private async request(l: { to?: To | null; format: LogFormat }, b: Body): Promise<Answered> {
    const began = performance.now(), answer = (x: Partial<Answered>): Answered => ({ ms: performance.now() - began, status: null, error: null, retryMs: 0, rejected: 0, ...x });
    try {
      const headers = new Headers();
      for (const [k, v] of Object.entries(l.to!.headers)) if (!RESERVED_HEADER.test(k)) headers.set(k, v);
      for (const [k, v] of Object.entries({ 'content-type': FORMATS[l.format].type, 'content-encoding': 'gzip', 'accept-encoding': 'identity', 'user-agent': 'Platinum-Logs/1' })) headers.set(k, v);
      const res = await (this.o.post ?? pinnedFetch)(l.to!.url, {
        method: 'POST', body: b.gz, headers, port: 443, timeoutMs: EXPORT_REQUEST_MS, signal: this.ending.signal, refuse: (ip) => this.isOurs(ip),
      });
      const reply = await firstBytes(res, EXPORT_REPLY);
      return answer({ status: res.status, retryMs: retryAfter(res.headers.get('retry-after'), this.now()), rejected: res.ok && l.format === 'otlp' ? Math.min(linesOf(b), rejectedIn(reply)) : 0 });
    } catch (e: any) { return answer({ error: faultOf(e) }); }
  }
  /** A platform's address, or this machine's own. The list comes with every feed; without one nothing is sent. */
  private isOurs(address: string): boolean {
    const ip = canonicalIp(address) ?? address;
    return this.ours.has(ip) || Object.values(networkInterfaces()).some((of) => of?.some((x) => canonicalIp(x.address) === ip));
  }

  /** Sends one line to a target, there already or not, and says what came back. */
  async test(t: Target & { to: To | null }): Promise<Tried> {
    if (!t.to) return { ok: false, http_status: null, error: 'key' };
    // Which addresses are ours is not known yet.
    if (!this.heardAt) throw new Error('there was no list of targets yet');
    const now = this.now(), [c] = this.encode(t.format, [{ org_id: t.org, app_id: t.app ?? '', ts: new Date(now).toISOString(), event_key: `test:${now}`, source: 'platform', level: 'info', line: 'platinum: a test line. The log lines of your apps will arrive here' }]);
    const { status, error } = await this.request(t, { gz: await gzip(c!.bytes), sizes: [[c!.bytes.length, 1]] });
    return { ok: !!status && status >= 200 && status < 300, http_status: status, error };
  }

  // ── on a clock ───────────────────────────────────────────────────────────────────────────────────────────────────
  /** Call it every EXPORT_LINGER_MS. */
  async tick(): Promise<void> {
    await this.queue.flush();
    this.pump();
    if (this.now() - this.savedAt >= SAVE_MS) this.save();
  }
  private said = '';
  /** Neither an address nor a header is in it. */
  private save(): void {
    this.savedAt = this.now();
    const text = JSON.stringify({ v: 1, names: this.names, targets: [...this.live.values()].map(({ id, org, app, format, rev, status, since, http, error, sentAt, lines, bytes, dropped, untold, why }): Kept => ({ id, org, app, format, rev, status, since, http, error, sentAt, lines, bytes, dropped, untold, why })) });
    if (text === this.said) return;
    try { writeFileSync(`${this.file}.tmp`, text, { mode: 0o600 }); renameSync(`${this.file}.tmp`, this.file); this.said = text; }
    catch (e: any) { console.warn(`[telemetry] how the targets of log lines do cannot be written: ${e?.code ?? e}`); }
  }

  /** Requests under way end, and their lines go again after the restart. Everything taken is on the disk when this resolves. */
  async stop(): Promise<void> {
    this.ending.abort();
    // The second for what came while the first wrote.
    await this.queue.flush(); await this.queue.flush();
    this.save();
  }
}

const alive = (k: Kept): Live => ({ ...k, to: undefined, failures: 0, nextAt: 0, lastAt: 0, sending: false, slow: false, rest: null, stuck: { id: '', times: 0 } });
const linesOf = (b: Body) => b.sizes.reduce((n, s) => n + s[1], 0);

async function halves(b: Body): Promise<Body[]> {
  const raw = await gunzip(b.gz), mid = b.sizes.length >> 1, at = b.sizes.slice(0, mid).reduce((n, s) => n + s[0], 0);
  return [{ gz: await gzip(raw.subarray(0, at), { level: 3 }), sizes: b.sizes.slice(0, mid) }, { gz: await gzip(raw.subarray(at), { level: 3 }), sizes: b.sizes.slice(mid) }];
}

/**
 * How long after its `nth` failure in a row a target is tried again. What passes by itself goes again soon and then less
 * often: no answer, 408, 429 and what is over 500.
 *
 * Every other answer is one the protocol of OTLP says not to repeat a request after: 401, 403, 404, 500 and the like. We
 * do, every EXPORT_RETRY_MAX_MS. The protocol speaks of a sender that has its lines from an app and nowhere to keep them.
 * Here they wait on a disk, and what answers so is most often a token that ran out or an address with a mistake in it,
 * which the owner puts right within the day: then their lines are still there. One request in five minutes, to a place its
 * owner named, harms nobody.
 */
function waitFor(a: Answered, nth: number): number {
  const soon = a.status === null ? a.error !== 'address' && a.error !== 'key' : a.status === 408 || a.status === 429 || a.status > 500;
  // One body that is refused says little of the next one.
  if (a.status === 400 || a.status === 413 || a.status === 422) nth--;
  const ms = soon || a.status === 400 || a.status === 413 || a.status === 422 ? (nth ? Math.min(EXPORT_RETRY_MAX_MS, EXPORT_RETRY_MS * 2 ** Math.min(nth - 1, 10)) : 0) : EXPORT_RETRY_MAX_MS;
  // Not all targets of one service at one moment.
  return ms * (0.8 + Math.random() * 0.2);
}
/** Seconds or a date, and no longer than we wait anyway. */
function retryAfter(said: string | null, now: number): number {
  const ms = said === null ? 0 : /^\d+$/.test(said) ? Number(said) * 1_000 : Date.parse(said) - now;
  return Math.min(EXPORT_RETRY_MAX_MS, Math.max(0, ms || 0));
}

function faultOf(e: any): Fault {
  if (e instanceof EgressRefused) return e.reason === 'unresolvable' ? 'name' : 'address';
  if (e?.name === 'TimeoutError') return 'timeout';
  return /CERT|SSL|TLS|SELF_SIGNED|ISSUER/i.test(`${e?.code} ${e?.message}`) ? 'certificate' : 'unreachable';
}

/** Lines a receiver of OTLP says it did not take of a body it took: ExportLogsServiceResponse { partial_success = 1 { rejected_log_records = 1 } }, or that as JSON. */
function rejectedIn(reply: Uint8Array): number {
  try {
    if (reply[0] === 0x7b) return Math.max(0, Number(JSON.parse(new TextDecoder().decode(reply)).partialSuccess?.rejectedLogRecords) || 0);
    const field = (bytes: Uint8Array, want: number, type: number) => { const r = new BinaryReader(bytes); while (r.pos < r.len) { const [no, t] = r.tag(); if (no === want && t === type) return r; r.skip(t); } return null; };
    const partial = field(reply, 1, 2)?.bytes();
    return partial ? Math.max(0, Number(field(partial, 1, 0)?.int64() ?? 0)) : 0;
  } catch { return 0; }
}

// ── in the process ─────────────────────────────────────────────────────────────────────────────────────────────────
export const LOG_TARGETS = 'log-targets', LOG_TARGET_SECRETS = 'log-target-secrets', LOG_TARGET_TEST = 'log-target-test';

/** Call it before the process listens. `take` is for the log reader (logs.ts). */
export function startLogExport(t: Pick<Telemetry, 'route' | 'stateDir' | 'writer'>, o: Partial<LogExportOptions> = {}): { take: LogExport['take']; states: LogExport['states']; stop(): Promise<void> } {
  const x = new LogExport({ dir: join(t.stateDir, '..', 'export'), stateDir: t.stateDir, box: t.writer.split('.')[0]!, ...o });
  const said = <T>(bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes)) as T;
  t.route(LOG_TARGETS, EXPORT_LIST_BYTES, ({ bytes }) => x.feed(said<TargetList>(bytes)));
  t.route(LOG_TARGET_SECRETS, MiB, ({ bytes }) => { x.told(said<TargetSecrets>(bytes)); return {}; });
  t.route(LOG_TARGET_TEST, 64 * KiB, ({ bytes }) => x.test(said<Parameters<LogExport['test']>[0]>(bytes)));
  const ticks = setInterval(() => void x.tick(), EXPORT_LINGER_MS);
  return { take: (rows) => x.take(rows), states: () => x.states(), stop: () => { clearInterval(ticks); return x.stop(); } };
}
