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
import { dlopen } from 'bun:ffi';
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzip as gunzipCb, gzip as gzipCb } from 'node:zlib';
import { capabilityLost } from '../capabilityLoss';
import { Books } from './books';
import { StoreError, insert } from './http';
import { BATCH_BYTES, HURRY_MS, HURRY_SHARE, LANE, LINGER_DOWN, LINGER_MS, type Lane, MARK_MS, MEMORY_BYTES, MiB, NOTE_BYTES, SHIP_BYTES, SHIP_ROWS, SPOOL, STOP_MS, TELL_MS, TELL_STORED_EVERY } from './limits';
import { type Kind, NOT_MISSING, type RowOf, TABLES } from './rows';
import { STORED_TABLE, STORE_ORG } from './selfTest';
import { type Count, HEAD_MAX, type Head, type Reason, Refused, type Segment, Spool, passes } from './spool';

const gzip = promisify(gzipCb), gunzip = promisify(gunzipCb);
const KINDS = Object.keys(TABLES) as Kind[];
const LANES = Object.keys(SPOOL) as Lane[];
const ID = /^[A-Za-z0-9_.:-]{1,128}$/, isId = (x: unknown) => typeof x === 'string' && ID.test(x);

/** After this many refusals of one batch the ones behind it go first. Once one of them is stored it is tried a last time
 *  and then given up: the store is well and will never take it. */
const REFUSED_MAX = 5;
/** Refusals that say the store has no room or time now, and nothing about the batch. */
const BUSY = new Set([159, 160, 202, 203, 209, 210, 225, 241, 242, 252, 319, 394, 999]);
/** An answer that is about the batch itself, whatever the state of the store. */
const refusal = (e: unknown): e is StoreError => e instanceof StoreError && e.code !== null && !BUSY.has(e.code);
/** Inserts spent on finding the rows of one batch that the store cannot read: enough for two among 50,000. */
const TRIES = 64;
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
  /** How often usage is written, and the progress marks. */
  tellMs?: number;
  markMs?: number;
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
  /** `answers`: messages of control planes whose outcome is kept, one for each control plane and kind. */
  memory: { reserved_bytes: number; limit_bytes: number; rss_bytes: number; answers: number };
};

export type Telemetry = Awaited<ReturnType<typeof openTelemetry>>;

/** A message of a control plane: who it is from and its kind, and its number. It has the same ones when it comes again. */
type Message = { key: string; n: number };
/** The rows of one call: safe as a whole, or given back as a whole. */
type Part = { org: string; data: Buffer; rows: number; counts: Count[]; note: unknown; since: number; message?: Message; ok: () => void; no: (e: Refused) => void };
/** `head`: what its parts take in the head of the file, at most. */
type Open = { parts: Part[]; bytes: number; head: number; timer: Timer; hurried: boolean };
/** `rows` of a batch's rows [from, to) the store could not read; when it is one, whose it is. */
type Unread = { from: number; to: number; rows: number; one: { org: string; app: string; bytes: number; at: number } | null };
const each = <T>(f: (k: Kind) => T) => Object.fromEntries(KINDS.map((k) => [k, f(k)])) as Record<Kind, T>;
const iso = (ms: number) => (ms ? new Date(ms).toISOString() : null);

/** Which rows of a call are taken out of the day's allowance as one, by their places: of spans those of one trace, as a
 *  request without its steps, or steps without their request, would say something else than what happened. */
function* together(kind: Kind, rows: readonly RowOf[Kind][]): Iterable<number[]> {
  if (kind !== 'spans') { for (let i = 0; i < rows.length; i++) yield [i]; return; }
  const traces = new Map<string, number[]>();
  (rows as readonly RowOf['spans'][]).forEach((r, i) => { const key = `${r.app_id}\t${r.trace_id}`, t = traces.get(key); if (t) t.push(i); else traces.set(key, [i]); });
  yield* traces.values();
}

/** Takes a directory for this process alone, until what it returns is called or the process ends, however it does: the
 *  kernel keeps the lock, not a file. Throws when another has it. */
function lock(dir: string): () => void {
  const { symbols } = dlopen(process.platform === 'darwin' ? 'libc.dylib' : 'libc.so.6', { flock: { args: ['i32', 'i32'], returns: 'i32' } });
  const fd = openSync(dir, 'r');
  // LOCK_EX | LOCK_NB
  if (symbols.flock(fd, 2 | 4)) { closeSync(fd); throw new Error(`another telemetry process has ${dir}`); }
  return () => closeSync(fd);
}

export async function openTelemetry(o: Options) {
  const stateDir = join(o.dir, 'state');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const unlock = lock(o.dir);
  // This box, for as long as its disk lives, and this process on it.
  const boxFile = Bun.file(join(stateDir, 'box')), known = await boxFile.exists() ? (await boxFile.text()).trim() : '';
  const box = known || crypto.randomUUID().slice(0, 12).replace('-', '');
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

  const books = new Books(join(stateDir, 'books.json'), box);
  // A process that did not stop in order may have left rows out and not written it down.
  if (known && !books.whole) lost('usage');
  const spool = new Spool({
    dir: join(o.dir, 'spool'), limits: o.limits, free: o.free, spare: (s) => s.id <= books.saved, found: (s, head) => books.found(s, head), dropped: (head, lane, why) => gone(head, lane, why),
  });
  await books.save().catch(() => {});

  /** Tells the usage table what was stored or left out, by a reader in this process too, for the minute of `at`; when it has no room for that, the signal is marked instead. */
  function say(kind: Kind, org: string, app: string, reason: string, rows: number, bytes: number, at = Date.now()): void { if (!books.tell(kind, org, app, reason, rows, bytes, at)) lost(kind); }

  /** A batch will not be stored. Each app is told, for when its rows were handed over; `head` null: nobody knows whose they were. */
  function gone(head: Head | null, lane: Lane, why: 'spool_full' | 'damaged' | 'refused', rows = head?.rows ?? 0): void {
    for (const k of head ? [head.kind] : KINDS.filter((x) => LANE[x] === lane)) lost(k);
    droppedRows += rows;
    for (const c of head?.counts ?? []) say(head!.kind, c.org, c.app, why, c.rows, c.bytes, head!.since);
    if (why === 'damaged') console.warn(`[telemetry] a file of the ${lane} spool is not as it was written and was deleted`);
  }

  // ── memory ───────────────────────────────────────────────────────────────────────────────────────────────────────
  let reserved = 0;
  /** Some of the process's memory, as much as was last asked for. False: there is no room for that now, and it stays as it was. */
  function room(): (bytes: number) => boolean {
    let mine = 0;
    return (bytes) => { if (bytes > mine && reserved - mine + bytes > MEMORY_BYTES) return false; reserved += bytes - mine; mine = bytes; return true; };
  }
  /** Takes `bytes` of it before they are filled. null: there is no room now, so wait or say no. */
  function reserve(bytes: number): (() => void) | null { const r = room(); return r(bytes) ? () => void r(0) : null; }

  // ── rows in ──────────────────────────────────────────────────────────────────────────────────────────────────────
  const open = new Map<Kind, Open>();
  /** Calls whose rows are not on the disk yet, or what was left out of them not in the books. */
  const under = new Set<{ since: number }>();
  let shipped = 0, lastId = Number(books.upto.split('-')[0]);

  /**
   * Takes rows to be stored. Resolves once they are safe on this box's disk, with how many were taken: the rest were over
   * the day's limit of their app or org, and are counted. Rejects with Refused when none was taken because there is no
   * room; the caller still has them. `note` is given to onStored once the store has every one of `rows`: so never when
   * fewer were taken than there are, or when there are none. `since`: when the caller had the first of them, in ms.
   * `each` is given the rows that were taken: a long one can be over the limit and a short one after it not.
   *
   * Rows of logs and spans in one call belong to one org, so that no org waits for another's room.
   */
  async function ship<K extends Kind>(kind: K, rows: readonly RowOf[K][], note?: unknown, since?: number, each?: (rows: readonly RowOf[K][]) => void): Promise<number> {
    if (ending) throw new Refused('stopping');
    const { taken, safe, which } = await take(kind, rows, note, { since });
    await safe;
    each?.(which);
    return taken;
  }

  /**
   * As ship(), for rows of one app and a caller that has someone waiting: resolves as soon as they are in a batch, before
   * that is on the disk. A crash in that second loses them. The caller keeps nothing, so what there is no room for on the
   * disk, now or then, is counted here as gone. While the process starts or stops, or has no memory for them at the
   * moment, they are not taken and still the caller's, to bring again.
   */
  async function accept<K extends Kind>(kind: K, rows: readonly RowOf[K][]): Promise<number> {
    if (ending) throw new Refused('stopping');
    const none = (e: unknown) => {
      if (!(e instanceof Refused)) return;
      lost(kind); droppedRows += rows.length;
      say(kind, rows[0]!.org_id, rows[0]!.app_id, 'refused', rows.length, 0);
    };
    try {
      const { taken, safe } = await take(kind, rows);
      safe.catch(none);
      return taken;
    } catch (e) { if (!passes(e)) none(e); throw e; }
  }

  const linger = (lane: Lane) => (ending ? 0 : (o.lingerMs ?? LINGER_MS) * (failing(lane) ? LINGER_DOWN : 1));

  /** Puts rows in a batch. `safe` settles when that is on the disk, or is not kept. `own`: rows this process makes itself.
   *  They are bounded by how often it does (tell()), not by a day's allowance. `message`: they came in one, of any orgs. An
   *  org that has its share of the disk is left out of it: the others would wait in the control plane until it has room. */
  async function take<K extends Kind>(kind: K, rows: readonly RowOf[K][], note?: unknown, { own = false, since = Date.now(), message }: { own?: boolean; since?: number; message?: Message } = {}): Promise<{ taken: number; safe: Promise<void>; which: readonly RowOf[K][] }> {
    if (!books.known) throw new Refused('starting');
    if (rows.length > SHIP_ROWS) throw new RangeError(`ship: at most ${SHIP_ROWS} rows at once`);
    const noteBytes = note === undefined ? 0 : Buffer.byteLength(JSON.stringify(note));
    if (noteBytes > NOTE_BYTES) throw new RangeError(`ship: a note is at most ${NOTE_BYTES} bytes`);
    const lane = LANE[kind], org = rows[0]?.org_id ?? '';
    if (lane !== 'metrics' && !message && rows.some((r) => r.org_id !== org)) throw new TypeError(`ship: ${kind} of one org at a time`);
    // Until these are stored nobody knows that rows of their minutes were left out.
    if (kind === 'usage') for (const r of rows as readonly RowOf['usage'][]) if (!NOT_MISSING.includes(r.reason)) since = Math.min(since, Date.parse(r.minute) || since);

    const call = { since }, memory = room(), counts = new Map<string, Count>();
    const done = () => { memory(0); under.delete(call); };
    under.add(call);
    try {
      if (!message && spool.orgFull(lane, org)) throw new Refused('org_full');
      if (await spool.full(lane)) throw new Refused('spool_full');
      const flush = ++shipped, lines: string[] = [], which: RowOf[K][] = [];
      const stamped = kind === 'requests' || kind === 'usage';
      let bytes = 0;
      /** What is left out: told once the rest is safe, because a caller who is refused brings it all again. */
      const over = new Map<string, Parameters<typeof say>>();
      for (const of of together(kind, rows)) {
        const made: string[] = [], ofThem: RowOf[K][] = [], r = rows[of[0]!]!;
        let size = 0;
        for (const i of of) {
          const row = rows[i]!;
          if (!isId(row.org_id) || !isId(row.app_id)) { badRows++; lost(kind); continue; }
          // Room for the next row before it is written out. Only this loop holds more than it asked for, one row's worth.
          if (!memory(bytes + size + noteBytes + MiB)) throw new Refused('memory');
          const line = JSON.stringify(stamped && !(row as any).writer ? { ...row, writer, flush, row: i } : row);
          made.push(line); ofThem.push(row); size += Buffer.byteLength(line) + 1;
        }
        if (!made.length) continue;
        const limit = own ? null : message && spool.orgFull(lane, r.org_id) ? 'spool_full' : books.take(kind, r.org_id, r.app_id, size, made.length);
        if (limit) {
          // What says that rows were left out is not left out itself: it is added up, by the minute it is about.
          const u = kind === 'usage' ? r as RowOf['usage'] : { signal: kind, reason: limit, rows: made.length, bytes: size };
          const minute = Date.parse((r as RowOf['requests']).minute) || since;
          const key = `${r.org_id}\t${r.app_id}\t${u.signal}\t${u.reason}\t${minute}`, was = over.get(key);
          if (was) { was[4] += u.rows; was[5] += u.bytes; } else over.set(key, [u.signal, r.org_id, r.app_id, u.reason, u.rows, u.bytes, minute]);
          continue;
        }
        for (const line of made) lines.push(line);
        for (const row of ofThem) which.push(row);
        bytes += size;
        if (own) continue;
        const key = `${r.org_id}\t${r.app_id}`, c = counts.get(key);
        if (c) { c.rows += made.length; c.bytes += size; } else counts.set(key, { org: r.org_id, app: r.app_id, rows: made.length, bytes: size });
        if (bytes > SHIP_BYTES) throw new RangeError(`ship: at most ${SHIP_BYTES} bytes at once`);
      }
      const tellOver = () => { for (const x of over.values()) say(...x); };
      if (!lines.length) { tellOver(); if (message) books.tookNone(message.key, message.n); done(); return { taken: 0, safe: Promise.resolve(), which }; }
      const apps = [...counts.values()], head = Buffer.byteLength(JSON.stringify(apps)) + noteBytes + 512;
      if (head > HEAD_MAX / 2) throw new RangeError(`ship: at most ${HEAD_MAX / 2} bytes of apps and notes at once`);
      if (!memory(bytes + head)) throw new Refused('memory');

      if ((open.get(kind)?.bytes ?? 0) + bytes > BATCH_BYTES) close(kind);
      let b = open.get(kind);
      if (!b) open.set(kind, b = { parts: [], bytes: 0, head: 0, timer: setTimeout(() => close(kind), linger(lane)), hurried: false });
      b.bytes += bytes; b.head += head;
      const data = Buffer.from(`${lines.join('\n')}\n`), { parts } = b;
      const safe = new Promise<void>((ok, no) => parts.push({ org, data, rows: lines.length, counts: apps, note: lines.length === rows.length ? note : undefined, since, message, ok, no })).then(tellOver).finally(done);
      // So a head is at most this and one call's, which its reader takes.
      if (b.bytes >= BATCH_BYTES || b.head >= MiB) close(kind);
      return { taken: lines.length, safe, which };
    } catch (e) { books.giveBack(kind, [...counts.values()]); done(); throw e; }
  }

  let writing: Promise<unknown> = Promise.resolve();
  /** Ends a batch. One is packed and written at a time. */
  function close(kind: Kind): void {
    const b = open.get(kind);
    if (!b) return;
    open.delete(kind); clearTimeout(b.timer);
    writing = writing.then(async () => {
      const lane = LANE[kind], parts: Part[] = [], refuse = (p: Part, why: Reason) => { books.giveBack(kind, p.counts); p.no(new Refused(why)); };
      // A message was looked at row by row, and a control plane sends one at a time: an org gets past its share by one from each.
      for (const p of b.parts) if (!p.message && spool.orgFull(lane, p.org)) refuse(p, 'org_full'); else parts.push(p);
      if (!parts.length) return;
      try {
        const ms = lastId = Math.max(lastId + 1, Date.now()), id = `${String(ms).padStart(14, '0')}-${writer.slice(-8)}`;
        const counts = new Map<string, Count>(), head: Head = { kind, token: `${box}-${id}`, since: ms, rows: 0, counts: [], notes: [], answers: [] };
        for (const p of parts) {
          head.since = Math.min(head.since, p.since);
          if (p.note !== undefined) head.notes.push({ note: p.note, org: p.org, from: head.rows, to: head.rows + p.rows });
          if (p.message) head.answers.push({ ...p.message, taken: p.rows });
          head.rows += p.rows;
          for (const c of p.counts) { const key = `${c.org}\t${c.app}`, t = counts.get(key); if (t) { t.rows += c.rows; t.bytes += c.bytes; } else counts.set(key, { ...c }); }
        }
        head.counts = [...counts.values()];
        await spool.add(id, head, await gzip(Buffer.concat(parts.map((p) => p.data)), { level: 3 }));
        books.written(id, kind, head.counts, head.answers);
        for (const p of parts) p.ok();
        wake(lane);
      } catch (e) { for (const p of parts) refuse(p, e instanceof Refused ? e.reason : 'disk'); }
    });
  }

  /** Batches that did not linger since their lane holds more than half its files. */
  const hurried = Object.fromEntries(LANES.map((l) => [l, 0])) as Record<Lane, number>;
  /** Somebody waits for the rows of this kind that were shipped so far and cannot wait long: their batch does not linger, whoever began it. */
  function hurry(kind: Kind): void {
    const b = open.get(kind), lane = LANE[kind], most = (o.limits ?? SPOOL)[lane].files;
    if (!b || b.hurried) return;
    if (spool.used(lane).files * 2 < most) hurried[lane] = 0;
    else if (hurried[lane] >= most * HURRY_SHARE) return;
    else hurried[lane]++;
    b.hurried = true;
    clearTimeout(b.timer);
    b.timer = setTimeout(() => close(kind), HURRY_MS);
  }

  // ── rows out ─────────────────────────────────────────────────────────────────────────────────────────────────────
  const listeners = new Map<Kind, ((note: any) => unknown)[]>();
  /** Calls `f` with the note of every ship() of this kind once the store has confirmed every row it was given: at least once
   *  each, also for batches written before a restart. Never for one of which a row was left out for any reason, or could
   *  not be read by the store, or was dropped. A batch whose `f` throws is sent again. Register before listen(). */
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

  /** Stores `rows` rows, once however often they are tried under one token. Returns how many of them could not be read:
   *  none, unless `pass` lets the store pass over them. Throws as well when it does not confirm the others. */
  async function put(kind: Kind, token: string, rows: number, body: Bun.BodyInit, o_: { gzip?: boolean; bytes: number; pass?: boolean }): Promise<number> {
    const took = await insert(o.writeUrl, `INSERT INTO ${TABLES[kind]} FORMAT JSONEachRow`, {
      // The wait allows for a slow line: 1 MiB a second.
      body, gzip: o_.gzip, timeoutMs: 10_000 + Math.ceil(o_.bytes / 1024),
      settings: {
        insert_deduplication_token: token, async_insert: 0, date_time_input_format: 'best_effort', input_format_skip_unknown_fields: 1,
        input_format_allow_errors_num: o_.pass ? rows : 0, input_format_json_throw_on_bad_escape_sequence: 0,
      },
    });
    if (took === null || (took < rows && !o_.pass)) throw new StoreError(`the telemetry store confirmed ${took ?? 'no number'} of ${rows} rows`, null);
    return Math.max(0, rows - took);
  }

  /** Stores a batch the store refused, but for the rows it cannot read: they are other orgs' rows. It finds them by halving.
   *  Past TRIES what is left goes at once, and only how many of it could not be read is known. */
  async function halve(s: Segment, token: string): Promise<Unread[]> {
    const release = reserve(2 * SHIP_BYTES);
    if (!release) throw new StoreError('there is no memory now to find the rows the telemetry store cannot read', null);
    try {
      const lines = (await gunzip(new Uint8Array(await spool.body(s).arrayBuffer()))).toString().split('\n'), unread: Unread[] = [];
      let tries = TRIES;
      const half = async (from: number, to: number): Promise<void> => {
        const last = to - from === 1 || tries-- <= 0, body = lines.slice(from, to).join('\n');
        try {
          const rows = await put(s.kind, `${token}-${from}-${to}`, to - from, body, { bytes: body.length, pass: last });
          if (!rows) return;
          const r = to - from === 1 ? JSON.parse(body) : null;
          unread.push({ from, to, rows, one: r && { org: r.org_id, app: r.app_id, bytes: Buffer.byteLength(body) + 1, at: Date.parse(r.minute) || s.since } });
        } catch (e) {
          if (last || !refusal(e)) throw e;
          const mid = (from + to) >> 1;
          await half(from, mid); await half(mid, to);
        }
      };
      await half(0, s.rows);
      return unread;
    } finally { release(); }
  }

  /** Segments that are done with, and what is told once their file is gone. Not before: a crash in between would send it and
   *  tell it again, and the crash itself is a mark. They stay `sending`, so nothing else is done with them. */
  const settled = new Map<Segment, { head: Head | null; tell: () => void }>();
  function finish(s: Segment, head: Head | null, tell: () => void): Promise<void> { settled.set(s, { head, tell }); return sweep([s]); }
  /** Deletes their files, once the books on the disk say what the control planes were told of them: at once, or after the
   *  next save. One that cannot be deleted is tried again after each. */
  async function sweep(of: Iterable<Segment> = settled.keys()): Promise<void> {
    let stuck: unknown;
    for (const s of of) if (s.id <= books.saved) {
      const { head, tell } = settled.get(s)!;
      try { await spool.remove(s, head); } catch (e: any) { stuck = e?.code ?? e; continue; }
      if (settled.delete(s)) tell();
    }
    if (stuck) console.warn(`[telemetry] what is stored cannot be deleted from the spool (${stuck}), and counts until it is`);
  }

  async function store(s: Segment): Promise<void> {
    const head = spool.head(s);
    if (!head || !await spool.whole(s, head)) return finish(s, head, () => gone(head, s.lane, 'damaged', s.rows));
    let unread: Unread[] = [];
    // Read from the disk as it is sent.
    try { await put(s.kind, head.token, head.rows, spool.body(s), { gzip: true, bytes: s.bytes }); } catch (e) { if (!refusal(e)) throw e; unread = await halve(s, head.token); }
    for (const { note, from, to } of head.notes) if (!unread.some((u) => u.from < to && from < u.to)) for (const f of listeners.get(s.kind) ?? []) await f(note);
    await finish(s, head, () => {
      for (const { rows, one } of unread) { badRows += rows; if (one) say(s.kind, one.org, one.app, 'unreadable', 1, one.bytes, one.at); else lost(s.kind); }
      if (unread.length) console.warn(`[telemetry] the store could not read ${unread.reduce((n, u) => n + u.rows, 0)} of ${head.rows} ${s.kind} rows`);
      for (const c of head.counts) {
        const not = unread.flatMap(({ one }) => (one?.org === c.org && one.app === c.app ? [one.bytes] : []));
        say(s.kind, c.org, c.app, 'stored', c.rows - not.length, c.bytes - not.reduce((a, b) => a + b, 0));
      }
    });
  }

  let nextInsert = 0;
  async function run(lane: Lane): Promise<void> {
    const me = out[lane];
    while (!stopping) {
      const list = spool.waiting(lane), s = list.find((x) => !x.sending && x.refused < REFUSED_MAX) ?? list.find((x) => !x.sending);
      if (!s) { await pause(lane, 'idle', 60_000); continue; }
      // Its turn, also while it waits for the pace.
      s.sending = true;
      const now = performance.now(), at = Math.max(now, nextInsert);
      nextInsert = at + (o.paceMs ?? 250);
      if (at > now) await Bun.sleep(at - now);
      if (stopping) return;
      try {
        await store(s);
        if (me.said !== 'nothing') console.log(`[telemetry] the store takes ${lane} again; ${list.filter((x) => !x.sending).length} batches wait`);
        Object.assign(me, { failures: 0, since: 0, error: null, said: 'nothing' });
        for (const x of list) if (x.kind === s.kind && x.refused >= REFUSED_MAX) { x.refused = REFUSED_MAX - 1; x.last = true; }
      } catch (e: any) {
        s.sending = false;
        const why = e instanceof StoreError ? e.message : `what waits for it here failed (${e?.name ?? 'error'})`;
        if (e instanceof StoreError && !refusal(e)) s.last = false;
        else if (++s.refused >= REFUSED_MAX && s.last) { await giveUp(s, why); continue; }
        me.failures++; me.since ||= Date.now(); me.error = why;
        report(lane);
        await pause(lane, 'waits', Math.min(10_000, (o.backoffMs ?? 1_000) * 2 ** Math.min(me.failures - 1, 6)));
      }
    }
  }

  function giveUp(s: Segment, why: string): Promise<void> {
    const head = spool.head(s);
    s.sending = true;
    return finish(s, head, () => {
      gone(head, s.lane, 'refused', s.rows);
      capabilityLost('telemetry.batch', `one batch of ${s.kind} failed ${REFUSED_MAX} times, and again after another was stored; its ${s.rows} rows were dropped and counted. ${why}.`, {}, 'warning');
    });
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
  /** The control planes that may hold rows: when each was last heard (performance.now()), and since when it holds some (ms;
   *  0: it never said). */
  const clients = new Map<string, { heard: number; holds: number }>();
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
      } else if (!clients.has(id)) clients.set(id, { heard: performance.now(), holds: 0 });
    }
    for (const [id, c] of clients) if (performance.now() - c.heard > (o.goneMs ?? CLIENT_GONE_MS)) { lost(null); rmSync(join(clientDir, id), { force: true }); clients.delete(id); }
    books.forget((id) => !clients.has(id));
  }

  /** Messages that are being taken. */
  const working = new Map<string, { n: number; taken: Promise<number> }>();
  /** Takes a message, or says what became of it when it was here before: a control plane whose answer was lost sends it again.
   *  It sends the next of a kind only once it knows, so the last one of each kind and control plane is all that is kept, in
   *  memory and in the books. Past CLIENT_GONE_MS without a word it is forgotten: a control plane that was away longer, and
   *  not gone, is marked as a loss already, and what it sends again is charged again. */
  function once(m: Message, work: () => Promise<number>): Promise<number> {
    const known = books.answer(m.key, m.n), now = working.get(m.key);
    if (known !== undefined) return Promise.resolve(known);
    if (now?.n === m.n) return now.taken;
    const taken = work().finally(() => { if (working.get(m.key)?.taken === taken) working.delete(m.key); });
    working.set(m.key, { n: m.n, taken });
    return taken;
  }

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url), said = (status: number, error: string) => Response.json({ error }, { status });
    const client = req.headers.get('x-client') ?? '', holds = Number(req.headers.get('x-holds-since')) || Date.now(), named = /^[\w-]{1,64}$/.test(client);
    if (named) {
      for (const k of (req.headers.get('x-lost') ?? '').split(',')) if (KINDS.includes(k as Kind)) lost(k as Kind);
      if (req.headers.has('x-leaving')) { clients.delete(client); rmSync(join(clientDir, client), { force: true }); }
      else clients.set(client, { heard: performance.now(), holds });
    }
    if (url.pathname === '/v1/status') return Response.json(status());
    const [, v, what, name = ''] = url.pathname.split('/');
    const kind = name as Kind, r = v === 'v1' && what === 'call' ? routes.get(name) : undefined;
    if (!r && !(v === 'v1' && what === 'rows' && KINDS.includes(kind))) return said(404, 'unknown');
    const n = Number(req.headers.get('x-message'));
    if (!r && !(named && n > 0 && Number.isSafeInteger(n))) return said(400, 'no_message_number');
    const length = Number(req.headers.get('content-length') ?? NaN), max = r?.maxBytes ?? SHIP_BYTES;
    if (!Number.isInteger(length) || length < 0) return said(411, 'length_required');
    if (length > max) return said(413, 'too_large');
    // Twice for rows: the text and what it is read into.
    const release = reserve(r ? length : 2 * length);
    if (!release) return said(503, 'memory');
    try {
      const bytes = new Uint8Array(await req.arrayBuffer());
      if (r) { const a = await r.f({ bytes, headers: req.headers, query: url.searchParams }); return a instanceof Response ? a : Response.json(a); }
      const message = { key: `${client} ${kind}`, n };
      return Response.json({ accepted: await once(message, async () => {
        let rows: any[];
        try { rows = new TextDecoder().decode(bytes).split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { throw new TypeError('not rows'); }
        if (ending) throw new Refused('stopping');
        const { taken, safe } = await take(kind, rows, undefined, { since: holds, message });
        await safe;
        return taken;
      }) });
    } catch (e: any) {
      if (e instanceof Refused) return said(503, e.reason);
      if (e instanceof RangeError || e instanceof TypeError) return said(400, 'not_rows');
      console.error('[telemetry] a call failed:', e?.stack ?? e);
      return said(500, 'failed');
    } finally { release(); }
  }

  // ── what is kept and said on a clock ─────────────────────────────────────────────────────────────────────────────
  /** Up to when everything given to this box is stored, and what was left out of it told: now, unless something older still
   *  waits here or in a control plane. What was left out of any signal is told in the usage table, so it holds back
   *  `usage`, and with it every signal (store.ts storedUntil). */
  function storedUntil(kind: Kind): number {
    if (!clients.size) return 0;
    const now = Date.now();
    let t = kind === 'usage' ? Math.min(now, books.oldest()) : now;
    for (const c of clients.values()) t = Math.min(t, c.holds, now - (performance.now() - c.heard));
    for (const c of under) t = Math.min(t, c.since);
    for (const s of spool.waiting(LANE[kind])) if (s.kind === kind) t = Math.min(t, s.since);
    return t;
  }

  let lowSaid = false;
  async function mark(): Promise<void> {
    if (spool.lowDisk && !lowSaid) capabilityLost('telemetry.disk', 'less than 5 GiB is free on the disk of this control-plane box: saved logs and counters of apps may not take more of it, so what the telemetry store does not take at once is refused or dropped, and counted.', {}, 'warning');
    lowSaid = spool.lowDisk;
    rollCall();
    const marks = KINDS.map((signal) => ({ org_id: STORE_ORG, writer: box, signal, until: storedUntil(signal), lost_at: lostAt[signal] })).filter((m) => m.until);
    if (!marks.length) return;
    await insert(o.writeUrl, `INSERT INTO ${STORED_TABLE} FORMAT JSONEachRow`, {
      body: marks.map((m) => JSON.stringify({ ...m, until: iso(m.until), lost_at: iso(m.lost_at) ?? '1970-01-01T00:00:00Z' })).join('\n'),
      settings: { async_insert: 0, date_time_input_format: 'best_effort' }, timeoutMs: 10_000,
    });
    for (const m of marks) told[m.signal] = m.until;
  }

  let rounds = 0, told_: Promise<void> = Promise.resolve();
  /** One round after the other, also when the process stops during one. */
  const tell = () => (told_ = told_.catch(() => {}).then(tellOnce));
  async function tellOnce(): Promise<void> {
    if (!books.known) return;
    const rows = books.seal(ending || ++rounds % TELL_STORED_EVERY === 0, writer, ++shipped);
    if (!rows.length) return;
    // Their identity is on the disk before they are, so a crash after that sends the same rows again, not others.
    await books.save();
    while (rows.length) {
      const part = rows.slice(0, SHIP_ROWS);
      // Refused: they stay on their way, for the next round.
      await (await take('usage', part, undefined, { own: true })).safe;
      books.told(part.length);
    }
  }

  function status(): ProcessStatus {
    return {
      up_since: iso(upSince)!, accepting: books.known && !ending,
      lanes: Object.fromEntries(LANES.map((l) => { const u = spool.used(l), w = spool.waiting(l)[0]; return [l, { bytes: u.bytes, files: u.files, limit_bytes: u.limit, oldest_at: iso(w?.at ?? 0), failing_since: iso(out[l].since), error: out[l].error }]; })) as Record<Lane, LaneStatus>,
      stored_until: each((k) => iso(told[k])), lost_at: each((k) => iso(lostAt[k])),
      bad_rows: badRows, dropped_rows: droppedRows, low_disk: spool.lowDisk,
      memory: { reserved_bytes: reserved, limit_bytes: MEMORY_BYTES, rss_bytes: process.memoryUsage.rss(), answers: books.answered },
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
  every(o.saveMs ?? 5_000, async function save() { await books.save(); await sweep(); });
  every(o.tellMs ?? TELL_MS, async function usage() { await tell(); });
  every(o.markMs ?? MARK_MS, mark);

  let server: { stop(force?: boolean): Promise<void> | void } | null = null;
  let lanes: Promise<unknown> = Promise.resolve();
  /** Starts sending what waits and answering the control planes. */
  async function listen(socket: string): Promise<void> {
    // One that a crash left: the directory is this process's own.
    rmSync(socket, { force: true });
    lanes = Promise.all(LANES.map(run));
    server = Bun.serve({
      unix: socket, maxRequestBodySize: SHIP_BYTES, fetch: handle, error: () => Response.json({ error: 'failed' }, { status: 500 }),
      // Not in the types for a unix socket, yet a call that waits ends after 10 s without it.
      ...({ idleTimeout: 60 } as object),
    });
  }

  /** Everything handed over is on the disk and in the books when this resolves; or `ms` are over, and nobody was told that
   *  what is missing there is safe. What waits is sent by the next process. */
  async function stop(ms = STOP_MS): Promise<void> {
    if (ending) return;
    ending = true;
    for (const t of timers) clearInterval(t);
    const inOrder = async () => {
      for (const k of KINDS) close(k);
      await tell().catch(() => {});
      while (under.size) { for (const k of KINDS) close(k); await Bun.sleep(5); }
      stopping = true;
      for (const l of LANES) { out[l].idle?.(); out[l].waits?.(); }
      // A store that is slow to answer is not waited for: the batch goes again, under the same token.
      await Promise.race([lanes, Bun.sleep(ms / 2)]);
      await books.save();
      await sweep();
      await books.save(true);
      return true;
    };
    const done = await Promise.race([inOrder().catch(() => false), Bun.sleep(ms).then(() => false)]);
    if (!done) console.warn('[telemetry] this process did not stop in order; the time is marked as not whole when it is back');
    stopping = true;
    await Promise.race([server?.stop(true), Bun.sleep(500)]);
    // Not in order: something may still write, so it goes with the process.
    if (done) unlock();
  }

  return { ship, accept, hurry, leftOut: say, onStored, route, reserve, stateDir, dayLeft: books.left.bind(books), status, listen, stop, writer };
}
