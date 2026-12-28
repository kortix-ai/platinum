// Sends the log lines of apps to places of their owners' own ("targets"), from the telemetry process.
//
//   the log reader  →  ship()  →  take(): once the rows are taken here, a copy for each target of their org
//                                 →  its queue (exportQueue.ts)  →  a request, one at a time for a target
//
// The reader never waits for it, and no target for another: each has a queue of its own, and those that are slow share
// half of the requests. The control planes beside it say every few seconds which targets there are (feed), whole, and are
// told how each does. Where a target is they say once (told); that and its headers are kept in memory only.
//
// Two rules hold all of it together. Where a line is, only the queue knows: what is sent is read from it for each request,
// and settled in it once there is an answer, so nothing waits here. And whether a request may go only `may` says: for
// lines and for tests, right before it, and again before each address that is tried. So nothing goes before the first list,
// or once no control plane is heard, or to a target that is no more, or where it was before a change.
//
// What no list can say by itself is whether it is late or of a database that was put back to an earlier day: both are older
// than the last one. So an older one is taken only once none has come for a minute, and what waits for a target that it
// lacks is not deleted by it: that target is paused. A target is deleted by a list that is newer than the last one that had
// it, or after a day on pause. What a late list costs is a pause.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzip as gzipCb } from 'node:zlib';
import { BinaryReader } from '@bufbuild/protobuf/wire';
import { EgressRefused, type PinnedInit, canonicalIp, firstBytes, pinnedFetch } from '../net/publicEgress';
import { FORMATS, type Chunk, type LogFormat, encode } from './exportFormats';
import { ExportQueue, type ExportQueueOptions, type Gone, type Part, type Waiting } from './exportQueue';
import { EXPORT_AT_ONCE, EXPORT_LINGER_MS, EXPORT_LIST_BYTES, EXPORT_LIST_MS, EXPORT_OFF_MS, EXPORT_REPLY, EXPORT_REQUEST_MS, EXPORT_RETRY_MAX_MS, EXPORT_RETRY_MS, EXPORT_SLOW_AT_ONCE, EXPORT_SLOW_MS, EXPORT_TARGET, KiB, MiB } from './limits';
import type { Telemetry } from './process';
import type { LogRow } from './rows';

const gzip = promisify(gzipCb);

/**
 * `rev` is another one after each change of it. `version` is made of all that says what goes where (and of `rev`), so that
 * two that are alike in it are alike: a database that was put back can give the same `rev` to another address.
 * `off`: it was switched off, and has not been changed since.
 */
export type Target = { id: string; org: string; app: string | null; format: LogFormat; rev: number; version: string; off: boolean };
export type To = { url: string; headers: Record<string, string> };
/** When the database was read, by its own count: of two, the one with the larger first number is newer, or of the same first the larger second. */
export type ReadAt = [number, number];
/** Every target there is, the names of the apps they are about, and the addresses that are our own. */
export type TargetList = { read: ReadAt; targets: Target[]; names: Record<string, string>; ours: string[] };
/** Where targets are, by id. Sent once for each that the process says it lacks. `to` null: the control plane cannot read it. */
export type TargetSecrets = Record<string, { version: string; to: To | null }>;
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
  id: string; org: string; app: string | null; format: LogFormat; rev: number; version: string; status: 'ok' | 'failing' | 'off'; since: number;
  http: number | null; error: Fault | null; sentAt: number; lines: number; bytes: number; dropped: number;
  /** Lines that were lost here and that the stream does not say yet, and why. */
  untold: number; why: Gone[];
  /** Since when the list that is gone by lacks it, though it is no newer than the last one that had it. 0: it has it. */
  paused: number;
};
/** `seen` of a target that is paused; any other is in the list that was read at `read`. */
type Saved = { v: 1; read: ReadAt; names: Record<string, string>; targets: (Kept & { seen?: ReadAt })[] };
type Live = Kept & {
  /** Undefined: not told yet. */
  to: To | null | undefined; failures: number; nextAt: number; lastAt: number; slow: boolean;
  /** The last list that had it. */
  seen: ReadAt;
  /** Of the file that goes now: how often the receiver failed on it by itself (HTTP 500), and the most bytes of it at once, after one was too large. */
  file: { id: string; failed: number; most: number };
};
type Answered = { ms: number; status: number | null; error: Fault | null; retryMs: number; rejected: number };

/** A receiver that fails on one file this often, about an hour, does not get it again: it may be what is in it. */
const STUCK_TIMES = 12;
const SAVE_MS = 5_000;
const WHY: Record<Gone, string> = {
  memory: 'too many came at once', full: `more waited than the ${EXPORT_TARGET.bytes / MiB} MiB that are kept`, old: 'they waited for more than 24 hours',
  disk: 'they could not be written to the disk', damaged: 'they could not be read from the disk again',
  refused: 'it refused them', off: 'sending had been switched off',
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
  /** Requests under way, by target: one for each at most, for lines or for a test, also of a target that is no more. `slow`: it is of those that share half of the places. */
  private under = new Map<string, { slow: boolean; ended: Promise<unknown> }>();
  /** Targets that a test waits for its turn at, or is sent to. */
  private testing = new Set<string>();
  /** When a list was last taken. 0: not since the start. */
  private heardAt = 0;
  /** Of that list, or of the last one an earlier process had. */
  private read: ReadAt = [0, 0];
  private startedAt: number;
  private queue: ExportQueue;
  private now: () => number;
  private file: string;
  private savedAt = 0;
  private ending = new AbortController();

  constructor(private o: LogExportOptions) {
    this.now = o.now ?? Date.now;
    this.startedAt = this.now();
    this.file = join(o.stateDir, 'log-export.json');
    // Lines are taken for these from the first moment: the list comes only seconds after the reader begins.
    try {
      const s = JSON.parse(readFileSync(this.file, 'utf8')) as Saved;
      if (s.v === 1) { this.names = s.names; this.read = s.read; for (const { seen, ...k } of s.targets) this.live.set(k.id, alive(k, seen ?? s.read)); }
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
    l.dropped += lines;
    // It knows of these.
    if (why === 'refused') return;
    l.untold += lines;
    if (!l.why.includes(why)) l.why.push(why);
  }

  // ── the list ─────────────────────────────────────────────────────────────────────────────────────────────────────
  /** The whole list, from a control plane beside this process. Answers how each target does here. */
  async feed(list: TargetList): Promise<TargetAnswer> {
    if (this.news(list.read)) {
      const now = this.now(), had = this.live, gone: string[] = [];
      this.heardAt = now; this.read = list.read;
      this.names = list.names;
      this.ours = new Set(list.ours.map((ip) => canonicalIp(ip) ?? ip));
      this.live = new Map();
      let changed = false;
      for (const { off, ...t } of list.targets) {
        const l = had.get(t.id) ?? alive({ ...t, status: 'ok', since: now, http: null, error: null, sentAt: 0, lines: 0, bytes: 0, dropped: 0, untold: 0, why: [], paused: 0 }, list.read);
        if (!had.delete(t.id) || l.paused) changed = true;
        l.paused = 0; l.seen = list.read;
        // A change begins anew what failed, and may bring back what was switched off. What waits goes to where it is now.
        if (l.version !== t.version) { changed = true; Object.assign(l, t, { ...FRESH, status: 'ok', since: now, http: null, error: null }); }
        if (off && l.status !== 'off') { changed = true; Object.assign(l, { status: 'off', since: now }); }
        this.live.set(t.id, l);
      }
      for (const l of had.values()) {
        if (older(l.seen, list.read) || (l.paused && now - l.paused > EXPORT_TARGET.ms)) { changed = true; gone.push(l.id); continue; }
        if (!l.paused) { changed = true; l.paused = now; console.warn(`[telemetry] the list of targets is older than the last one, and lacks ${l.id}: its lines wait`); }
        this.live.set(l.id, l);
      }
      this.sort();
      this.sweep();
      // So that no older list brings a target back, or takes one away, after a restart.
      if (changed) this.save();
      await this.queue.end(gone);
      this.pump();
    }
    // One that could not be read is asked for each time: the key may be there by now.
    return { box: this.o.box, states: this.states(), need: [...this.live.values()].filter((l) => !l.to && l.status !== 'off' && !l.paused).map((l) => l.id) };
  }
  /**
   * Whether to go by a list. Several control planes send theirs, and one that took long on its way is older than the last.
   * One of those is taken only when there has been no other for a while: then it is that or nothing.
   */
  private news(read: ReadAt): boolean { return !older(read, this.read) || this.now() - (this.heardAt || this.startedAt) > EXPORT_LIST_MS; }
  told(secrets: TargetSecrets): void {
    for (const [id, { version, to }] of Object.entries(secrets)) { const l = this.live.get(id); if (l?.version === version) l.to = to; }
    this.pump();
  }
  /** What waits for a target that is off is lost. What is being written or sent at this moment is looked at the next time. */
  private sweep(): void { for (const l of this.live.values()) if (l.status === 'off') this.queue.empty(l.id, 'off'); }

  /** Those that are paused, for tests. */
  waiting(): string[] { return [...this.live.values()].filter((l) => l.paused).map((l) => l.id); }

  states(): TargetState[] {
    const iso = (ms: number | null) => (ms ? new Date(ms).toISOString() : null);
    return [...this.live.values()].map((l) => {
      const q = this.queue.used(l.id);
      return { target: l.id, org: l.org, rev: l.rev, status: l.status, since: iso(l.since)!, http_status: l.http, error: l.error, sent_at: iso(l.sentAt), sent_lines: l.lines, sent_bytes: l.bytes, dropped_lines: l.dropped, waiting_bytes: q.size, oldest_at: iso(q.at) };
    });
  }

  // ── lines out ────────────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * Whether a request for a target may go now. `version`: as it was when the request was thought of. The one place that says
   * so, for lines and for tests. A test may go to one that is off: its owner looks whether it would work again.
   */
  private may(l: Live, version: string, test = false): boolean {
    return !this.ending.signal.aborted && !!this.heardAt && this.now() - this.heardAt <= EXPORT_LIST_MS && this.live.get(l.id) === l && l.version === version && !l.paused && (test || l.status !== 'off');
  }
  /** How many more requests there may be, and how many of them to targets that are slow, or of which nobody knows: tests. */
  private places(): { all: number; slow: number } {
    return { all: EXPORT_AT_ONCE - this.under.size, slow: EXPORT_SLOW_AT_ONCE - [...this.under.values()].filter((x) => x.slow).length };
  }
  /** Runs `work`, which is one request for a target, in one of the places. */
  private async place<T>(id: string, slow: boolean, work: () => Promise<T>): Promise<T> {
    const p = work();
    this.under.set(id, { slow, ended: p.catch(() => {}) });
    try { return await p; } finally { this.under.delete(id); this.soon(); }
  }

  private due: Timer | null = null;
  /** Once for all that is ready within a few milliseconds. */
  private soon(): void { this.due ??= setTimeout(() => { this.due = null; this.pump(); }, 5); }
  /** Begins as many requests as there may be: who waited longest goes first. */
  private pump(): void {
    const now = this.now(), free = this.places();
    for (const l of [...this.live.values()].filter((x) => !this.under.has(x.id) && !this.testing.has(x.id) && x.nextAt <= now && x.to !== undefined && this.may(x, x.version)).sort((a, b) => a.lastAt - b.lastAt)) {
      if (free.all <= 0) return;
      if (l.slow && free.slow <= 0) continue;
      if (!l.to) { this.failed(l, { ms: 0, status: null, error: 'key', retryMs: EXPORT_RETRY_MAX_MS, rejected: 0 }); continue; }
      const w = this.queue.next(l.id);
      if (!w) continue;
      free.all--; if (l.slow) free.slow--;
      l.lastAt = now;
      void this.place(l.id, l.slow, () => this.send(l, w).catch((e) => { console.error('[telemetry] sending to a target failed:', e?.stack ?? e); this.queue.back(w); l.nextAt = this.now() + EXPORT_RETRY_MAX_MS; })
        .finally(() => this.sweep()));
    }
  }

  /** One request with what goes next of a target's queue. */
  private async send(l: Live, w: Waiting): Promise<void> {
    const { version } = l;
    if (l.file.id !== w.id) l.file = { id: w.id, failed: 0, most: Infinity };
    const b = await this.queue.read(w, l.file.most);
    if (!b) return;
    const a = await this.request(l, version, b);
    if (!a) return this.queue.back(w);
    // These lines are there, whatever has become of the target meanwhile.
    const taken = ok(a.status);
    if (taken) {
      l.lines += linesOf(b) - a.rejected; l.dropped += a.rejected; l.bytes += bytesOf(b); l.sentAt = this.now();
      this.queue.settle(w, b.sizes);
    }
    // It went to where the target was before a change, or is off by now, or this process ends: then that says nothing of how it does.
    if (this.live.get(l.id) !== l || l.version !== version || l.status === 'off' || this.ending.signal.aborted) { if (!taken) this.queue.back(w); return; }
    l.slow = a.ms > EXPORT_SLOW_MS;
    if (taken) return this.accepted(l, a);
    if (a.status === 413 && b.sizes.length > 1) { l.file.most = bytesOf(b) / 2; return this.queue.back(w); }
    if (a.status === 500) l.file.failed++;
    // It will not take these, whenever they come. The next ones go after the wait, as they may be refused too.
    if (a.status === 400 || a.status === 413 || a.status === 422 || (a.status === 500 && l.file.failed >= STUCK_TIMES)) this.queue.settle(w, b.sizes, 'refused'); else this.queue.back(w);
    this.failed(l, a);
  }

  private accepted(l: Live, a: Answered): void {
    const now = this.now();
    if (l.status === 'failing') { l.status = 'ok'; l.since = now; }
    Object.assign(l, { http: a.status, error: null, failures: 0, nextAt: 0 });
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
    this.sweep();
  }

  /** One request. null: it was not to go any more, and did not. Never throws. */
  private async request(l: Live, version: string, b: Part, test = false): Promise<Answered | null> {
    // Its name is looked up first, which can take seconds, and so can an address of it that does not answer.
    let held = false;
    const refuse = (ip: string) => (held = !this.may(l, version, test)) || this.isOurs(ip);
    if (!l.to || !this.may(l, version, test)) return null;
    const began = performance.now(), answer = (x: Partial<Answered>): Answered => ({ ms: performance.now() - began, status: null, error: null, retryMs: 0, rejected: 0, ...x });
    try {
      const headers = new Headers();
      for (const [k, v] of Object.entries(l.to.headers)) if (!RESERVED_HEADER.test(k)) headers.set(k, v);
      for (const [k, v] of Object.entries({ 'content-type': FORMATS[l.format].type, 'content-encoding': 'gzip', 'accept-encoding': 'identity', 'user-agent': 'Platinum-Logs/1' })) headers.set(k, v);
      const res = await (this.o.post ?? pinnedFetch)(l.to.url, {
        method: 'POST', body: b.gz, headers, port: 443, timeoutMs: EXPORT_REQUEST_MS, signal: this.ending.signal, refuse,
      });
      const reply = await firstBytes(res, EXPORT_REPLY);
      return answer({ status: res.status, retryMs: retryAfter(res.headers.get('retry-after'), this.now()), rejected: res.ok && l.format === 'otlp' ? Math.min(linesOf(b), rejectedIn(reply)) : 0 });
    } catch (e: any) { return held ? null : answer({ error: faultOf(e) }); }
  }
  /** A platform's address, or this machine's own. The list comes with every feed; without one nothing is sent. */
  private isOurs(address: string): boolean {
    const ip = canonicalIp(address) ?? address;
    return this.ours.has(ip) || Object.values(networkInterfaces()).some((of) => of?.some((x) => canonicalIp(x.address) === ip));
  }

  /** Sends one line to a target and says what came back. Throws when it cannot go now: the target is not known here as `version`, or every place is taken. */
  async test({ id, version }: { id: string; version: string }): Promise<Tried> {
    const l = this.live.get(id);
    if (!l || l.to === undefined || !this.may(l, version, true)) throw new Error('no list has this target as it is asked for');
    if (!l.to) return { ok: false, http_status: null, error: 'key' };
    if (this.testing.has(id)) throw new Error('it is being tested');
    // No lines of it begin before this has gone, and those that are under way end first.
    this.testing.add(id);
    try {
      while (this.under.has(id)) await this.under.get(id)!.ended;
      const places = this.places();
      if (places.all <= 0 || places.slow <= 0) throw new Error('too many requests at this moment');
      const now = this.now(), [c] = this.encode(l.format, [{ org_id: l.org, app_id: l.app ?? '', ts: new Date(now).toISOString(), event_key: `test:${now}`, source: 'platform', level: 'info', line: 'platinum: a test line. The log lines of your apps will arrive here' }]);
      const a = await this.place(id, true, async () => this.request(l, version, { gz: await gzip(c!.bytes), sizes: [[c!.bytes.length, 1]] }, true));
      if (!a) throw new Error('the target was changed');
      return { ok: ok(a.status), http_status: a.status, error: a.error };
    } finally { this.testing.delete(id); this.soon(); }
  }

  // ── on a clock ───────────────────────────────────────────────────────────────────────────────────────────────────
  /** Call it every EXPORT_LINGER_MS. */
  async tick(): Promise<void> {
    await this.queue.flush();
    this.sweep();
    this.pump();
    if (this.now() - this.savedAt >= SAVE_MS) this.save();
  }
  private said = '';
  /** Neither an address nor a header is in it. */
  private save(): boolean {
    this.savedAt = this.now();
    const targets = [...this.live.values()].map(({ id, org, app, format, rev, version, status, since, http, error, sentAt, lines, bytes, dropped, untold, why, paused, seen }): Saved['targets'][number] => ({ id, org, app, format, rev, version, status, since, http, error, sentAt, lines, bytes, dropped, untold, why, paused, ...(paused ? { seen } : {}) })), text = JSON.stringify({ read: this.read, names: this.names, targets });
    if (text === this.said) return true;
    try { writeFileSync(`${this.file}.tmp`, JSON.stringify({ v: 1, read: this.read, names: this.names, targets } satisfies Saved), { mode: 0o600 }); renameSync(`${this.file}.tmp`, this.file); this.said = text; return true; }
    catch (e: any) { console.warn(`[telemetry] how the targets of log lines do cannot be written: ${e?.code ?? e}`); return false; }
  }

  /**
   * Requests under way end, and their lines go again after the restart. Everything taken is on the disk when this resolves,
   * and what was sent is off it. Rejects when the disk would not have that: then it says what comes of it.
   */
  async stop(): Promise<void> {
    this.ending.abort();
    await Promise.race([Promise.all([...this.under.values()].map((x) => x.ended)), Bun.sleep(1_000)]);
    let again = 0, saved = false;
    // The second for what came while the first wrote, and the others for a disk that fails for a moment.
    for (let i = 0; i < 5 && (i < 2 || again || !saved); i++) {
      if (i > 1) await Bun.sleep(200);
      await this.queue.flush();
      again = this.queue.unsaved(); saved = this.save();
    }
    const wrong = [again && `${again} lines that targets have go to them again after the restart`, !saved && 'how targets do is as it was some seconds before the end'].filter(Boolean);
    if (wrong.length) throw new Error(`the disk did not take all of the log export: ${wrong.join('; ')}`);
  }
}

/** Of a target that nothing was sent to since the start, or since a change. */
const FRESH = { to: undefined, failures: 0, nextAt: 0, slow: false, file: { id: '', failed: 0, most: Infinity } };
const alive = (k: Kept, seen: ReadAt): Live => ({ ...k, ...FRESH, seen, lastAt: 0 });
const older = (a: ReadAt, b: ReadAt): boolean => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
const ok = (status: number | null): boolean => !!status && status >= 200 && status < 300;
const bytesOf = (b: Part) => b.sizes.reduce((n, s) => n + s[0], 0);
const linesOf = (b: Part) => b.sizes.reduce((n, s) => n + s[1], 0);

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
