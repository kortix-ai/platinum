// The one process of a control-plane box that hands telemetry to the store: scripts/telemetry.ts runs it as
// platinum-telemetry.service. The control planes beside it send it their rows over a socket only root can open
// (client.ts), and the readers that live in it call ship().
//
//   ship()  →  today's allowance (books.ts)  →  a batch  →  the spool (spool.ts)  →  "safe"  →  the store
//
// There is no other way through: a batch is on the disk before anyone is told it is safe, and it is sent from there. So
// a slow store, a store that is down, a crash and a deploy cost the caller nothing and lose nothing that was called
// safe. A batch may reach the store twice; it carries the same token and its rows the same identity both times.
//
// Nothing here is needed by an app, a deploy or a control plane, and nothing of theirs waits for it.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzip as gzipCb } from 'node:zlib';
import { capabilityLost } from '../capabilityLoss';
import { Books } from './books';
import { StoreError, insert } from './http';
import { BATCH_BYTES, LANE, LINGER_DOWN, LINGER_MS, type Lane, MEMORY_BYTES, MiB, NOTE_BYTES, SHIP_BYTES, SHIP_ROWS, SPOOL, TELL_MS, TELL_STORED_EVERY } from './limits';
import { type Kind, type RowOf, TABLES } from './rows';
import { STORED_TABLE } from './selfTest';
import { type Count, type Head, Refused, type Segment, Spool } from './spool';

const gzip = promisify(gzipCb);
const KINDS = Object.keys(TABLES) as Kind[];
const LANES = Object.keys(SPOOL) as Lane[];
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/** After this many refusals of one batch the ones behind it go first. Once one of them is stored it is tried a last time
 *  and then given up: the store is well and will never take it. */
const REFUSED_MAX = 5;
/** Refusals that say the store has no room or time now, and nothing about the batch. */
const BUSY = new Set([159, 160, 202, 203, 209, 210, 225, 241, 242, 252, 319, 394, 999]);
const WARN_AFTER_FAILURES = 3, PAGE_AFTER_MS = 10 * 60_000;
/** A control plane says every 15 s that it is there; unheard for this long it is gone, and what it held with it. */
const CLIENT_GONE_MS = 60_000;

export type Call = { bytes: Uint8Array; headers: Headers; query: URLSearchParams };
type Handler = (call: Call) => Promise<Response | object> | Response | object;

export type Options = {
  writeUrl: string;
  /** The spool, the books and `state/` live under it. */
  dir: string;
  limits?: typeof SPOOL;
  lingerMs?: number;
  /** Between two inserts of this box. */
  paceMs?: number;
  backoffMs?: number;
  saveMs?: number;
  /** How often usage and the progress marks are written. */
  tellMs?: number;
  /** After how long a control plane that says nothing is gone. */
  goneMs?: number;
  free?: () => Promise<number>;
};

export type LaneStatus = { bytes: number; files: number; limit_bytes: number; oldest_at: string | null; failing_since: string | null; error: string | null };
export type ProcessStatus = {
  up_since: string;
  /** False until today's use is known: nothing is taken before. */
  accepting: boolean;
  lanes: Record<Lane, LaneStatus>;
  /** Up to when everything this box was given is in the store, as the store was last told; null when it was not told yet. */
  stored_until: Record<Kind, string | null>;
  /** When rows of a signal were last lost on this box, or by a control plane beside it. Kept over a restart. */
  lost_at: Record<Kind, string | null>;
  /** Rows the store could not read, and rows whose batch was given up or made room, since the start. */
  bad_rows: number; dropped_rows: number;
  low_disk: boolean;
  memory: { reserved_bytes: number; limit_bytes: number; rss_bytes: number };
};

export type Telemetry = Awaited<ReturnType<typeof openTelemetry>>;

type Open = { parts: Buffer[]; bytes: number; rows: number; counts: Map<string, Count>; notes: unknown[]; noteBytes: number; since: number; waiters: { ok: () => void; no: (e: Error) => void }[]; release: (() => void)[]; timer: Timer };
const each = <T>(f: (k: Kind) => T) => Object.fromEntries(KINDS.map((k) => [k, f(k)])) as Record<Kind, T>;
const iso = (ms: number) => (ms ? new Date(ms).toISOString() : null);

export async function openTelemetry(o: Options) {
  const stateDir = join(o.dir, 'state');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  // This box, for as long as its disk lives, and this process on it.
  const boxFile = Bun.file(join(stateDir, 'box'));
  const box = (await boxFile.exists() ? (await boxFile.text()).trim() : '') || crypto.randomUUID().slice(0, 12).replace('-', '');
  await Bun.write(boxFile, box);
  const writer = `${box}.${crypto.randomUUID().slice(0, 8)}`;
  const upSince = Date.now();

  const lostFile = join(stateDir, 'lost.json'), lostAt = each(() => 0), told = each(() => 0);
  try { Object.assign(lostAt, JSON.parse(readFileSync(lostFile, 'utf8'))); } catch { /* nothing was ever lost */ }
  let badRows = 0, droppedRows = 0, ending = false, stopping = false;
  /** Rows of a kind (null: of any) are gone, of this moment or before it. Written down at once, to the second. */
  function lost(kind: Kind | null, at = Date.now()): void {
    let news = false;
    for (const k of kind ? [kind] : KINDS) { news ||= at > lostAt[k] + 1_000; lostAt[k] = Math.max(lostAt[k], at); }
    if (news) try { writeFileSync(`${lostFile}.tmp`, JSON.stringify(lostAt), { mode: 0o600 }); renameSync(`${lostFile}.tmp`, lostFile); } catch { /* a full disk: it is still told to the store */ }
  }

  let books!: Books;
  const spool = new Spool({
    dir: join(o.dir, 'spool'), limits: o.limits, free: o.free,
    dropped(head, kind, why) {
      lost(kind);
      droppedRows += head?.rows ?? 0;
      for (const c of head?.counts ?? []) say(head!.kind, c.org, c.app, why, c.rows, c.bytes);
      if (why === 'damaged') console.warn('[telemetry] a file of the spool could not be read and was deleted');
    },
  });
  books = new Books(join(stateDir, 'books.json'), box, LANES.flatMap((l) => spool.waiting(l)).flatMap((segment) => { const head = spool.head(segment); return head ? [{ segment, head }] : []; }));

  /** Tells the usage table; when it has no room for that, the signal is marked instead. */
  const say = (kind: Kind, org: string, app: string, reason: string, rows: number, bytes: number) => { if (!books.tell(kind, org, app, reason, rows, bytes)) lost(kind); };

  // ── memory ───────────────────────────────────────────────────────────────────────────────────────────────────────
  let reserved = 0;
  /** Takes `bytes` of the process's memory before they are filled. null: there is no room now, so wait or say no. */
  function reserve(bytes: number): (() => void) | null {
    if (reserved + bytes > MEMORY_BYTES) return null;
    reserved += bytes;
    let held = true;
    return () => { if (held) { held = false; reserved -= bytes; } };
  }

  // ── rows in ──────────────────────────────────────────────────────────────────────────────────────────────────────
  const open = new Map<Kind, Open>();
  let shipped = 0, lastId = 0;

  /**
   * Takes rows to be stored. Resolves once they are safe on this box's disk, with how many were taken: the rest were over
   * the day's limit of their app or org, and are counted. Rejects with Refused when none was taken because there is no
   * room; the caller still has them. `note` is given to onStored once the store has these rows.
   *
   * Rows of logs and spans in one call belong to one org, so that no org waits for another's room.
   */
  async function ship<K extends Kind>(kind: K, rows: readonly RowOf[K][], note?: unknown): Promise<number> {
    if (ending) throw new Refused('stopping');
    return take(kind, rows, note);
  }

  /**
   * As ship(), for a caller that has someone waiting: resolves as soon as the rows are in a batch, before that is on the
   * disk. A crash in that second loses them. The caller keeps nothing, so what there is no room for, now or on the disk
   * then, is counted here as gone; only while the process starts or stops are they still the caller's.
   */
  async function accept<K extends Kind>(kind: K, rows: readonly RowOf[K][]): Promise<number> {
    if (ending) throw new Refused('stopping');
    try { return await take(kind, rows, undefined, { wait: false }); }
    catch (e) { if (e instanceof Refused && e.reason !== 'starting') gone(kind, rows.map((r) => ({ org: r.org_id, app: r.app_id, rows: 1, bytes: 0 }))); throw e; }
  }
  function gone(kind: Kind, counts: Iterable<Count>): void {
    lost(kind);
    for (const c of counts) { droppedRows += c.rows; say(kind, c.org, c.app, 'refused', c.rows, c.bytes); }
  }

  const linger = (lane: Lane) => (ending ? 0 : (o.lingerMs ?? LINGER_MS) * (failing(lane) ? LINGER_DOWN : 1));

  /** `own`: rows this process makes itself. They are bounded by how often it does (tell()), not by a day's allowance. */
  async function take<K extends Kind>(kind: K, rows: readonly RowOf[K][], note?: unknown, { own = false, wait = true } = {}): Promise<number> {
    if (!books.known) throw new Refused('starting');
    if (rows.length > SHIP_ROWS) throw new RangeError(`ship: at most ${SHIP_ROWS} rows at once`);
    const noteBytes = note === undefined ? 0 : JSON.stringify(note).length;
    if (noteBytes > NOTE_BYTES) throw new RangeError(`ship: a note is at most ${NOTE_BYTES} bytes`);
    const lane = LANE[kind], org = rows[0]?.org_id ?? '';
    if (lane !== 'metrics' && rows.some((r) => r.org_id !== org)) throw new TypeError(`ship: ${kind} of one org at a time`);
    if (await spool.full(lane, org)) throw new Refused('spool_full');

    const flush = ++shipped, lines: string[] = [], counts = new Map<string, Count>();
    const stamped = kind === 'requests' || kind === 'usage';
    let bytes = 0;
    const undo = () => books.giveBack(kind, [...counts.values()]);
    /** What is over the day's limits: told once the rest is safe, because a caller who is refused brings it all again. */
    const over = new Map<string, [Kind, string, string, string, number, number]>();
    const tellOver = () => { for (const x of over.values()) say(...x); };
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      if (!ID.test(r.org_id) || !ID.test(r.app_id)) { badRows++; lost(kind); continue; }
      const line = JSON.stringify(stamped && !(r as any).writer ? { ...r, writer, flush, row: i } : r);
      const size = Buffer.byteLength(line) + 1;
      lines.push(line); bytes += size;
      if (own) continue;
      const limit = books.take(kind, r.org_id, r.app_id, size);
      if (limit) {
        lines.pop(); bytes -= size;
        // What says that rows were left out is not left out itself: it is added up, and told as of the minute it is told.
        const u = kind === 'usage' ? r as RowOf['usage'] : { signal: kind, reason: limit, rows: 1, bytes: size };
        const at = `${r.org_id}\t${r.app_id}\t${u.signal}\t${u.reason}`, was = over.get(at);
        if (was) { was[4] += u.rows; was[5] += u.bytes; } else over.set(at, [u.signal, r.org_id, r.app_id, u.reason, u.rows, u.bytes]);
        continue;
      }
      const key = `${r.org_id}\t${r.app_id}`, c = counts.get(key);
      if (c) { c.rows++; c.bytes += size; } else counts.set(key, { org: r.org_id, app: r.app_id, rows: 1, bytes: size });
      if (bytes > SHIP_BYTES) { undo(); throw new RangeError(`ship: at most ${SHIP_BYTES} bytes at once`); }
    }
    if (!lines.length && note === undefined) { tellOver(); return 0; }
    const release = reserve(bytes);
    if (!release) { undo(); throw new Refused('memory'); }

    if ((open.get(kind)?.bytes ?? 0) + bytes > BATCH_BYTES) close(kind);
    let b = open.get(kind);
    if (!b) {
      b = { parts: [], bytes: 0, rows: 0, counts: new Map(), notes: [], noteBytes: 0, since: Date.now(), waiters: [], release: [], timer: setTimeout(() => close(kind), linger(lane)) };
      open.set(kind, b);
    }
    if (lines.length) b.parts.push(Buffer.from(`${lines.join('\n')}\n`));
    b.bytes += bytes; b.rows += lines.length; b.noteBytes += noteBytes; b.release.push(release);
    if (note !== undefined) b.notes.push(note);
    for (const [k, c] of counts) { const t = b.counts.get(k); if (t) { t.rows += c.rows; t.bytes += c.bytes; } else b.counts.set(k, { ...c }); }
    const safe = new Promise<void>((ok, no) => b.waiters.push({ ok, no }));
    if (b.bytes >= BATCH_BYTES || b.noteBytes >= MiB) close(kind);
    if (wait) await safe;
    else safe.catch(() => gone(kind, counts.values()));
    tellOver();
    return lines.length;
  }

  let writing: Promise<unknown> = Promise.resolve();
  const inWriting = new Map<Open, Kind>();
  /** Ends a batch. One is packed and written at a time. */
  function close(kind: Kind): void {
    const b = open.get(kind);
    if (!b) return;
    open.delete(kind); clearTimeout(b.timer); inWriting.set(b, kind);
    writing = writing.then(async () => {
      const counts = [...b.counts.values()];
      try {
        const ms = lastId = Math.max(lastId + 1, Date.now()), id = `${String(ms).padStart(14, '0')}-${writer.slice(-8)}`;
        const head: Head = { kind, token: `${box}-${id}`, since: b.since, rows: b.rows, counts, notes: b.notes };
        await spool.add(id, head, b.rows ? await gzip(Buffer.concat(b.parts), { level: 3 }) : new Uint8Array());
        books.written(id);
        for (const w of b.waiters) w.ok();
        wake(LANE[kind]);
      } catch (e: any) {
        books.giveBack(kind, counts);
        for (const w of b.waiters) w.no(e instanceof Refused ? e : new Refused('disk'));
      } finally { inWriting.delete(b); for (const r of b.release) r(); }
    });
  }

  // ── rows out ─────────────────────────────────────────────────────────────────────────────────────────────────────
  const listeners = new Map<Kind, ((note: any) => unknown)[]>();
  /** Calls `f` with the note of every batch of this kind once the store has it: at least once each, also for batches
   *  written before a restart. A batch whose `f` throws is sent again. Register before listen(). */
  function onStored(kind: Kind, f: (note: any) => unknown): void { listeners.set(kind, [...listeners.get(kind) ?? [], f]); }

  type Out = { failures: number; since: number; error: string | null; said: 'nothing' | 'warning' | 'error'; idle: (() => void) | null; waits: (() => void) | null };
  const out = Object.fromEntries(LANES.map((l) => [l, { failures: 0, since: 0, error: null, said: 'nothing', idle: null, waits: null } as Out])) as Record<Lane, Out>;
  const failing = (l: Lane) => out[l].failures > 0;
  /** A new batch ends an idle lane's sleep, never a failing one's wait. */
  const wake = (l: Lane) => out[l].idle?.();
  const pause = (l: Lane, how: 'idle' | 'waits', ms: number) => new Promise<void>((done) => {
    const end = () => { clearTimeout(t); out[l][how] = null; done(); }, t = setTimeout(end, ms);
    out[l][how] = end;
  });

  async function store(s: Segment): Promise<void> {
    const head = spool.head(s);
    if (!head) { await spool.remove(s); lost(s.kind); droppedRows += s.rows; return; }
    let took: number | null = head.rows;
    if (head.rows) {
      took = await insert(o.writeUrl, `INSERT INTO ${TABLES[s.kind]} FORMAT JSONEachRow`, {
        // Read from the disk as it is sent. The wait allows for a slow line: 1 MiB a second.
        body: spool.body(s), gzip: true, timeoutMs: 10_000 + Math.ceil(s.bytes / 1024),
        settings: {
          insert_deduplication_token: head.token, async_insert: 0, date_time_input_format: 'best_effort', input_format_skip_unknown_fields: 1,
          // One row nobody can read must not take the others of its batch with it: they are other orgs' rows.
          input_format_allow_errors_num: head.rows, input_format_json_throw_on_bad_escape_sequence: 0,
        },
      });
    }
    for (const f of listeners.get(s.kind) ?? []) for (const note of head.notes) await f(note);
    if (took !== null && took < head.rows) { badRows += head.rows - took; lost(s.kind); console.warn(`[telemetry] the store could not read ${head.rows - took} of ${head.rows} ${s.kind} rows`); }
    for (const c of head.counts) say(s.kind, c.org, c.app, 'stored', c.rows, c.bytes);
    await spool.remove(s);
  }

  let nextInsert = 0;
  async function run(lane: Lane): Promise<void> {
    const me = out[lane];
    while (!stopping) {
      const list = spool.waiting(lane), s = list.find((x) => x.refused < REFUSED_MAX) ?? list[0];
      if (!s) { await pause(lane, 'idle', 60_000); continue; }
      const now = Date.now(), at = Math.max(now, nextInsert);
      nextInsert = at + (o.paceMs ?? 250);
      if (at > now) await Bun.sleep(at - now);
      if (stopping) return;
      s.sending = true;
      try {
        await store(s);
        if (me.said !== 'nothing') console.log(`[telemetry] the store takes ${lane} again; ${spool.waiting(lane).length} batches wait`);
        Object.assign(me, { failures: 0, since: 0, error: null, said: 'nothing' });
        for (const x of list) if (x.kind === s.kind && x.refused >= REFUSED_MAX) { x.refused = REFUSED_MAX - 1; x.last = true; }
      } catch (e: any) {
        s.sending = false;
        const why = e instanceof StoreError ? e.message : `what waits for it here failed (${e?.name ?? 'error'})`;
        if (e instanceof StoreError && (e.code === null || BUSY.has(e.code))) s.last = false;
        else if (++s.refused >= REFUSED_MAX && s.last) { await giveUp(s, why); continue; }
        me.failures++; me.since ||= Date.now(); me.error = why;
        report(lane);
        await pause(lane, 'waits', Math.min(10_000, (o.backoffMs ?? 1_000) * 2 ** Math.min(me.failures - 1, 6)));
      }
    }
  }

  async function giveUp(s: Segment, why: string): Promise<void> {
    const h = spool.head(s);
    await spool.remove(s);
    lost(s.kind); droppedRows += s.rows;
    for (const c of h?.counts ?? []) say(s.kind, c.org, c.app, 'refused', c.rows, c.bytes);
    capabilityLost('telemetry.batch', `one batch of ${s.kind} failed ${REFUSED_MAX} times, and again after another was stored; its ${s.rows} rows were dropped and counted. ${why}.`, {}, 'warning');
  }

  function report(lane: Lane): void {
    const me = out[lane], u = spool.used(lane), full = Math.round(100 * u.bytes / u.limit);
    const level = Date.now() - me.since >= PAGE_AFTER_MS ? 'error' : me.failures >= WARN_AFTER_FAILURES ? 'warning' : 'nothing';
    if (level === 'nothing' || level === me.said || me.said === 'error') return;
    me.said = level;
    capabilityLost('telemetry.store_down', `${me.error}. The ${lane} of apps wait on this box's disk (${full}% of their room) and are stored once it takes them; apps are not affected.`, { lane }, level);
  }

  // ── the control planes beside it ─────────────────────────────────────────────────────────────────────────────────
  const routes = new Map<string, { maxBytes: number; f: Handler }>();
  /** Answers client.ts handOver(name, bytes). The bytes come as they were sent and are at most `maxBytes`; their memory
   *  is reserved before they are read. An object is answered as JSON. Register before listen(). */
  function route(name: string, maxBytes: number, f: Handler): void { routes.set(name, { maxBytes, f }); }
  /** The control planes that may hold rows: when each was last heard, and since when it holds some. 0: it never said. */
  const clients = new Map<string, { at: number; holds: number }>();
  /** Each has a file here from its start until it leaves with nothing in hand (client.ts), so that none goes unseen, not
   *  even one that ends while this process is down too. What is in the file: the kinds it could not hand over. */
  const clientDir = join(stateDir, 'clients');
  mkdirSync(clientDir, { recursive: true, mode: 0o700 });
  function rollCall(): void {
    for (const id of readdirSync(clientDir)) {
      const path = join(clientDir, id), kinds = readFileSync(path, 'utf8');
      if (kinds) {
        for (const k of KINDS) if (kinds.split(',').includes(k)) lost(k, statSync(path).mtimeMs);
        rmSync(path, { force: true }); clients.delete(id);
      } else if (!clients.has(id)) clients.set(id, { at: Date.now(), holds: 0 });
    }
    for (const [id, c] of clients) if (Date.now() - c.at > (o.goneMs ?? CLIENT_GONE_MS)) { lost(null); rmSync(join(clientDir, id), { force: true }); clients.delete(id); }
  }

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url), said = (status: number, error: string) => Response.json({ error }, { status });
    const client = req.headers.get('x-client') ?? '';
    if (/^[\w-]{1,64}$/.test(client)) {
      for (const k of (req.headers.get('x-lost') ?? '').split(',')) if (KINDS.includes(k as Kind)) lost(k as Kind);
      if (req.headers.has('x-leaving')) { clients.delete(client); rmSync(join(clientDir, client), { force: true }); }
      else clients.set(client, { at: Date.now(), holds: Number(req.headers.get('x-holds-since')) || Date.now() });
    }
    if (url.pathname === '/v1/status') return Response.json(status());
    const [, v, what, name = ''] = url.pathname.split('/');
    const kind = name as Kind, r = v === 'v1' && what === 'call' ? routes.get(name) : undefined;
    if (!r && !(v === 'v1' && what === 'rows' && KINDS.includes(kind))) return said(404, 'unknown');
    const length = Number(req.headers.get('content-length') ?? NaN), max = r?.maxBytes ?? SHIP_BYTES;
    if (!Number.isInteger(length) || length < 0) return said(411, 'length_required');
    if (length > max) return said(413, 'too_large');
    // Twice for rows: the text and what it is read into.
    const release = reserve(r ? length : 2 * length);
    if (!release) return said(503, 'memory');
    try {
      const bytes = new Uint8Array(await req.arrayBuffer());
      if (r) { const a = await r.f({ bytes, headers: req.headers, query: url.searchParams }); return a instanceof Response ? a : Response.json(a); }
      let rows: any[];
      try { rows = new TextDecoder().decode(bytes).split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return said(400, 'not_rows'); }
      // Logs and spans of several orgs go one org at a time.
      const byOrg = LANE[kind] === 'metrics' ? [rows] : [...Map.groupBy(rows, (x) => x.org_id).values()];
      const taken = await Promise.all(byOrg.map((x) => ship(kind, x)));
      return Response.json({ accepted: taken.reduce((a, b) => a + b, 0) });
    } catch (e: any) {
      if (e instanceof Refused) return said(503, e.reason);
      if (e instanceof RangeError || e instanceof TypeError) return said(400, 'not_rows');
      console.error('[telemetry] a call failed:', e?.stack ?? e);
      return said(500, 'failed');
    } finally { release(); }
  }

  // ── what is kept and said on a clock ─────────────────────────────────────────────────────────────────────────────
  /** Up to when everything given to this box is stored: now, unless something older still waits here or in a control plane. */
  function storedUntil(kind: Kind): number {
    let t = Date.now();
    if (!clients.size) return 0;
    for (const c of clients.values()) t = Math.min(t, c.holds, c.at);
    const s = spool.waiting(LANE[kind]).find((x) => x.kind === kind), b = open.get(kind);
    if (s) t = Math.min(t, s.since);
    if (b) t = Math.min(t, b.since);
    for (const [w, k] of inWriting) if (k === kind) t = Math.min(t, w.since);
    return t;
  }

  let lowSaid = false;
  async function mark(): Promise<void> {
    if (spool.lowDisk && !lowSaid) capabilityLost('telemetry.disk', 'less than 5 GiB is free on the disk of this control-plane box: saved logs and counters of apps may not take more of it, so what the telemetry store does not take at once is refused or dropped, and counted.', {}, 'warning');
    lowSaid = spool.lowDisk;
    rollCall();
    const marks = KINDS.map((signal) => ({ writer: box, signal, until: storedUntil(signal), lost_at: lostAt[signal] })).filter((m) => m.until);
    if (!marks.length) return;
    await insert(o.writeUrl, `INSERT INTO ${STORED_TABLE} FORMAT JSONEachRow`, {
      body: marks.map((m) => JSON.stringify({ ...m, until: iso(m.until), lost_at: iso(m.lost_at) ?? '1970-01-01T00:00:00Z' })).join('\n'),
      settings: { async_insert: 0, date_time_input_format: 'best_effort' }, timeoutMs: 10_000,
    });
    for (const m of marks) told[m.signal] = m.until;
  }

  let rounds = 0;
  async function tell(): Promise<void> {
    if (!books.known) return;
    const rows = books.drain(ending || ++rounds % TELL_STORED_EVERY === 0);
    for (let i = 0; i < rows.length; i += SHIP_ROWS) {
      const part = rows.slice(i, i + SHIP_ROWS);
      try { await take('usage', part, undefined, { own: true }); } catch { for (const r of part) say(r.signal, r.org_id, r.app_id, r.reason, r.rows, r.bytes); }
    }
  }

  function status(): ProcessStatus {
    return {
      up_since: iso(upSince)!, accepting: books.known && !ending,
      lanes: Object.fromEntries(LANES.map((l) => { const u = spool.used(l), w = spool.waiting(l)[0]; return [l, { bytes: u.bytes, files: u.files, limit_bytes: u.limit, oldest_at: iso(w?.at ?? 0), failing_since: iso(out[l].since), error: out[l].error }]; })) as Record<Lane, LaneStatus>,
      stored_until: each((k) => iso(told[k])), lost_at: each((k) => iso(lostAt[k])),
      bad_rows: badRows, dropped_rows: droppedRows, low_disk: spool.lowDisk,
      memory: { reserved_bytes: reserved, limit_bytes: MEMORY_BYTES, rss_bytes: process.memoryUsage.rss() },
    };
  }

  const timers: Timer[] = [];
  const every = (ms: number, f: () => Promise<void>) => {
    let busy = false;
    timers.push(setInterval(() => { if (busy) return; busy = true; void f().catch((e) => { if (!(e instanceof StoreError)) console.warn(`[telemetry] ${f.name}: ${e?.message ?? e}`); }).finally(() => { busy = false; }); }, ms));
  };
  const others = () => books.askOthers(o.writeUrl);
  void others().catch((e) => { if (!books.known) console.warn(`[telemetry] what apps used today is not known yet (${e?.message ?? e}); nothing is taken until it is`); });
  every(5 * 60_000, others);
  every(5_000, async function firstUse() { if (!books.known) await others(); });
  every(o.saveMs ?? 5_000, async function save() { await books.save(); });
  every(o.tellMs ?? TELL_MS, tell);
  every(Math.min(o.tellMs ?? 15_000, 15_000), mark);

  let server: { stop(force?: boolean): Promise<void> | void } | null = null;
  let lanes: Promise<unknown> = Promise.resolve();
  /** Starts sending what waits and answering the control planes. */
  async function listen(socket: string): Promise<void> {
    lanes = Promise.all(LANES.map(run));
    if (existsSync(socket)) {
      if (await fetch('http://telemetry/v1/status', { unix: socket, signal: AbortSignal.timeout(2_000) } as RequestInit).then((r) => r.ok, () => false)) throw new Error('another telemetry process answers on this socket');
      rmSync(socket, { force: true });
    }
    server = Bun.serve({
      unix: socket, maxRequestBodySize: SHIP_BYTES, fetch: handle, error: () => Response.json({ error: 'failed' }, { status: 500 }),
      // Not in the types for a unix socket, yet a call that waits ends after 10 s without it.
      ...({ idleTimeout: 60 } as object),
    });
  }

  /** Everything handed over is on the disk and in the books when this resolves. What waits is sent by the next process. */
  async function stop(): Promise<void> {
    if (ending) return;
    ending = true;
    for (const t of timers) clearInterval(t);
    for (const k of KINDS) close(k);
    await tell().catch(() => {});
    while (open.size || inWriting.size) { for (const k of KINDS) close(k); await writing; }
    stopping = true;
    for (const l of LANES) { out[l].idle?.(); out[l].waits?.(); }
    await Promise.race([lanes, Bun.sleep(5_000)]);
    await server?.stop(true);
    await books.save().catch(() => {});
  }

  return { ship, accept, onStored, route, reserve, stateDir, dayLeft: books.left.bind(books), status, listen, stop, writer };
}
