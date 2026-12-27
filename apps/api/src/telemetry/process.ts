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
import { gunzip as gunzipCb, gzip as gzipCb } from 'node:zlib';
import { capabilityLost } from '../capabilityLoss';
import { Books } from './books';
import { StoreError, insert } from './http';
import { BATCH_BYTES, LANE, LINGER_DOWN, LINGER_MS, type Lane, MEMORY_BYTES, MiB, NOTE_BYTES, SHIP_BYTES, SHIP_ROWS, SPOOL, STOP_MS, TELL_MS, TELL_STORED_EVERY } from './limits';
import { type Kind, type RowOf, TABLES } from './rows';
import { STORED_TABLE } from './selfTest';
import { type Count, type Head, type Reason, Refused, type Segment, Spool } from './spool';

const gzip = promisify(gzipCb), gunzip = promisify(gunzipCb);
const KINDS = Object.keys(TABLES) as Kind[];
const LANES = Object.keys(SPOOL) as Lane[];
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;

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
  memory: { reserved_bytes: number; limit_bytes: number; rss_bytes: number };
};

export type Telemetry = Awaited<ReturnType<typeof openTelemetry>>;

/** The rows of one call: safe as a whole, or given back as a whole. */
type Part = { org: string; data: Buffer; rows: number; counts: Count[]; note: unknown; since: number; ok: () => void; no: (e: Refused) => void };
type Open = { parts: Part[]; bytes: number; noteBytes: number; timer: Timer };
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

export async function openTelemetry(o: Options) {
  const stateDir = join(o.dir, 'state');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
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
    dir: join(o.dir, 'spool'), limits: o.limits, free: o.free, found: (s, head) => books.found(s, head), dropped: (head, lane, why) => gone(head, lane, why),
  });
  await books.save().catch(() => {});

  /** Tells the usage table, for the minute of `at`; when it has no room for that, the signal is marked instead. */
  function say(kind: Kind, org: string, app: string, reason: string, rows: number, bytes: number, at = Date.now()): void { if (!books.tell(kind, org, app, reason, rows, bytes, at)) lost(kind); }

  /** Tells it of rows that a caller did not hand over, on purpose. They are not lost, and the time is not marked. */
  const leftOut = (kind: Kind, org: string, app: string, reason: string, rows: number): void => say(kind, org, app, reason, rows, 0);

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
   * room; the caller still has them. `note` is given to onStored once the store has every one of these rows. `since`:
   * when the caller had the first of them, in ms.
   *
   * Rows of logs and spans in one call belong to one org, so that no org waits for another's room.
   */
  async function ship<K extends Kind>(kind: K, rows: readonly RowOf[K][], note?: unknown, since?: number): Promise<number> {
    if (ending) throw new Refused('stopping');
    const { taken, safe } = await take(kind, rows, note, { since });
    await safe;
    return taken;
  }

  /**
   * As ship(), for rows of one app and a caller that has someone waiting: resolves as soon as they are in a batch, before
   * that is on the disk. A crash in that second loses them. The caller keeps nothing, so what there is no room for, now or
   * on the disk then, is counted here as gone; only while the process starts or stops are they still the caller's.
   */
  async function accept<K extends Kind>(kind: K, rows: readonly RowOf[K][]): Promise<number> {
    if (ending) throw new Refused('stopping');
    const none = (e: unknown) => {
      if (!(e instanceof Refused) || e.reason === 'starting') return;
      lost(kind); droppedRows += rows.length;
      say(kind, rows[0]!.org_id, rows[0]!.app_id, 'refused', rows.length, 0);
    };
    try {
      const { taken, safe } = await take(kind, rows);
      safe.catch(none);
      return taken;
    } catch (e) { none(e); throw e; }
  }

  const linger = (lane: Lane) => (ending ? 0 : (o.lingerMs ?? LINGER_MS) * (failing(lane) ? LINGER_DOWN : 1));

  /** Puts rows in a batch. `safe` settles when that is on the disk, or is not kept. `own`: rows this process makes itself.
   *  They are bounded by how often it does (tell()), not by a day's allowance. */
  async function take<K extends Kind>(kind: K, rows: readonly RowOf[K][], note?: unknown, { own = false, since = Date.now() } = {}): Promise<{ taken: number; safe: Promise<void> }> {
    if (!books.known) throw new Refused('starting');
    if (rows.length > SHIP_ROWS) throw new RangeError(`ship: at most ${SHIP_ROWS} rows at once`);
    const noteBytes = note === undefined ? 0 : Buffer.byteLength(JSON.stringify(note));
    if (noteBytes > NOTE_BYTES) throw new RangeError(`ship: a note is at most ${NOTE_BYTES} bytes`);
    const lane = LANE[kind], org = rows[0]?.org_id ?? '';
    if (lane !== 'metrics' && rows.some((r) => r.org_id !== org)) throw new TypeError(`ship: ${kind} of one org at a time`);

    const call = { since }, memory = room(), counts = new Map<string, Count>();
    const done = () => { memory(0); under.delete(call); };
    under.add(call);
    try {
      if (spool.orgFull(lane, org)) throw new Refused('org_full');
      if (await spool.full(lane)) throw new Refused('spool_full');
      const flush = ++shipped, lines: string[] = [];
      const stamped = kind === 'requests' || kind === 'usage';
      let bytes = 0;
      /** What is over the day's limits: told once the rest is safe, because a caller who is refused brings it all again. */
      const over = new Map<string, Parameters<typeof say>>();
      for (const of of together(kind, rows)) {
        const made: string[] = [], r = rows[of[0]!]!;
        let size = 0;
        for (const i of of) {
          const row = rows[i]!;
          if (!ID.test(row.org_id) || !ID.test(row.app_id)) { badRows++; lost(kind); continue; }
          // Room for the next row before it is written out. Only this loop holds more than it asked for, one row's worth.
          if (!memory(bytes + size + noteBytes + MiB)) throw new Refused('memory');
          const line = JSON.stringify(stamped && !(row as any).writer ? { ...row, writer, flush, row: i } : row);
          made.push(line); size += Buffer.byteLength(line) + 1;
        }
        if (!made.length) continue;
        const limit = own ? null : books.take(kind, r.org_id, r.app_id, size, made.length);
        if (limit) {
          // What says that rows were left out is not left out itself: it is added up, by the minute it is about.
          const u = kind === 'usage' ? r as RowOf['usage'] : { signal: kind, reason: limit, rows: made.length, bytes: size };
          const minute = Date.parse((r as RowOf['requests']).minute) || since;
          const key = `${r.org_id}\t${r.app_id}\t${u.signal}\t${u.reason}\t${minute}`, was = over.get(key);
          if (was) { was[4] += u.rows; was[5] += u.bytes; } else over.set(key, [u.signal, r.org_id, r.app_id, u.reason, u.rows, u.bytes, minute]);
          continue;
        }
        for (const line of made) lines.push(line);
        bytes += size;
        if (own) continue;
        const key = `${r.org_id}\t${r.app_id}`, c = counts.get(key);
        if (c) { c.rows += made.length; c.bytes += size; } else counts.set(key, { org: r.org_id, app: r.app_id, rows: made.length, bytes: size });
        if (bytes > SHIP_BYTES) throw new RangeError(`ship: at most ${SHIP_BYTES} bytes at once`);
      }
      const tellOver = () => { for (const x of over.values()) say(...x); };
      if (!lines.length && note === undefined) { tellOver(); done(); return { taken: 0, safe: Promise.resolve() }; }
      if (!memory(bytes + noteBytes)) throw new Refused('memory');

      if ((open.get(kind)?.bytes ?? 0) + bytes > BATCH_BYTES) close(kind);
      let b = open.get(kind);
      if (!b) open.set(kind, b = { parts: [], bytes: 0, noteBytes: 0, timer: setTimeout(() => close(kind), linger(lane)) });
      b.bytes += bytes; b.noteBytes += noteBytes;
      const data = Buffer.from(lines.length ? `${lines.join('\n')}\n` : ''), { parts } = b;
      const safe = new Promise<void>((ok, no) => parts.push({ org, data, rows: lines.length, counts: [...counts.values()], note, since, ok, no })).then(tellOver).finally(done);
      if (b.bytes >= BATCH_BYTES || b.noteBytes >= MiB) close(kind);
      return { taken: lines.length, safe };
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
      for (const p of b.parts) if (spool.orgFull(lane, p.org)) refuse(p, 'org_full'); else parts.push(p);
      if (!parts.length) return;
      try {
        const ms = lastId = Math.max(lastId + 1, Date.now()), id = `${String(ms).padStart(14, '0')}-${writer.slice(-8)}`;
        const counts = new Map<string, Count>(), head: Head = { kind, token: `${box}-${id}`, since: ms, rows: 0, counts: [], notes: [] };
        for (const p of parts) {
          head.since = Math.min(head.since, p.since);
          if (p.note !== undefined) head.notes.push({ note: p.note, from: head.rows, to: head.rows + p.rows });
          head.rows += p.rows;
          for (const c of p.counts) { const key = `${c.org}\t${c.app}`, t = counts.get(key); if (t) { t.rows += c.rows; t.bytes += c.bytes; } else counts.set(key, { ...c }); }
        }
        head.counts = [...counts.values()];
        await spool.add(id, head, head.rows ? await gzip(Buffer.concat(parts.map((p) => p.data)), { level: 3 }) : new Uint8Array());
        books.written(id);
        for (const p of parts) p.ok();
        wake(lane);
      } catch (e) { for (const p of parts) refuse(p, e instanceof Refused ? e.reason : 'disk'); }
    });
  }

  // ── rows out ─────────────────────────────────────────────────────────────────────────────────────────────────────
  const listeners = new Map<Kind, ((note: any) => unknown)[]>();
  /** Calls `f` with the note of every ship() of this kind once the store has confirmed every row of it: at least once each,
   *  also for batches written before a restart. Never for one with a row the store could not read, or one that was dropped.
   *  A batch whose `f` throws is sent again. Register before listen(). */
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

  async function store(s: Segment): Promise<void> {
    const head = spool.head(s);
    if (!head || !await spool.whole(s, head)) { gone(head, s.lane, 'damaged', s.rows); await spool.remove(s, head); return; }
    let unread: Unread[] = [];
    // Read from the disk as it is sent.
    if (head.rows) try { await put(s.kind, head.token, head.rows, spool.body(s), { gzip: true, bytes: s.bytes }); } catch (e) { if (!refusal(e)) throw e; unread = await halve(s, head.token); }
    for (const { note, from, to } of head.notes) if (!unread.some((u) => u.from < to && from < u.to)) for (const f of listeners.get(s.kind) ?? []) await f(note);
    // What is left out is told before the file goes, what is stored after it: so a crash in between never tells too much.
    for (const { rows, one } of unread) { badRows += rows; if (one) say(s.kind, one.org, one.app, 'unreadable', 1, one.bytes, one.at); else lost(s.kind); }
    if (unread.length) console.warn(`[telemetry] the store could not read ${unread.reduce((n, u) => n + u.rows, 0)} of ${head.rows} ${s.kind} rows`);
    await spool.remove(s, head);
    for (const c of head.counts) {
      const not = unread.flatMap(({ one }) => (one?.org === c.org && one.app === c.app ? [one.bytes] : []));
      say(s.kind, c.org, c.app, 'stored', c.rows - not.length, c.bytes - not.reduce((a, b) => a + b, 0));
    }
  }

  let nextInsert = 0;
  async function run(lane: Lane): Promise<void> {
    const me = out[lane];
    while (!stopping) {
      const list = spool.waiting(lane), s = list.find((x) => x.refused < REFUSED_MAX) ?? list[0];
      if (!s) { await pause(lane, 'idle', 60_000); continue; }
      const now = performance.now(), at = Math.max(now, nextInsert);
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
        if (e instanceof StoreError && !refusal(e)) s.last = false;
        else if (++s.refused >= REFUSED_MAX && s.last) { await giveUp(s, why); continue; }
        me.failures++; me.since ||= Date.now(); me.error = why;
        report(lane);
        await pause(lane, 'waits', Math.min(10_000, (o.backoffMs ?? 1_000) * 2 ** Math.min(me.failures - 1, 6)));
      }
    }
  }

  async function giveUp(s: Segment, why: string): Promise<void> {
    const h = spool.head(s);
    gone(h, s.lane, 'refused', s.rows);
    await spool.remove(s, h);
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
  }

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url), said = (status: number, error: string) => Response.json({ error }, { status });
    const client = req.headers.get('x-client') ?? '', holds = Number(req.headers.get('x-holds-since')) || Date.now();
    if (/^[\w-]{1,64}$/.test(client)) {
      for (const k of (req.headers.get('x-lost') ?? '').split(',')) if (KINDS.includes(k as Kind)) lost(k as Kind);
      if (req.headers.has('x-leaving')) { clients.delete(client); rmSync(join(clientDir, client), { force: true }); }
      else clients.set(client, { heard: performance.now(), holds });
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
      const answers = await Promise.allSettled(byOrg.map((x) => ship(kind, x, undefined, holds)));
      const no = answers.flatMap((a, i) => (a.status === 'rejected' ? [{ e: a.reason, rows: byOrg[i]! }] : []));
      for (const { e } of no) if (!(e instanceof Refused)) throw e;
      // The message comes again as it is, or not at all. Not once some of it is safe, or it would be stored and counted
      // twice; and not for an org that has its share, or it would hold up the others. What is refused then is left out.
      if (no.length && no.length === byOrg.length && no.some(({ e }) => e.reason !== 'org_full')) throw no[0]!.e;
      for (const x of no) for (const r of x.rows) { droppedRows++; say(kind, r.org_id, r.app_id, 'spool_full', 1, Buffer.byteLength(JSON.stringify(r)) + 1, holds); }
      return Response.json({ accepted: answers.reduce((n, a) => n + (a.status === 'fulfilled' ? a.value : 0), 0) });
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
    const marks = KINDS.map((signal) => ({ writer: box, signal, until: storedUntil(signal), lost_at: lostAt[signal] })).filter((m) => m.until);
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
      await (await take('usage', part, undefined, { own: true, since: Math.min(Date.now(), books.oldest()) })).safe;
      books.told(part.length);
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
  every(o.tellMs ?? TELL_MS, async function usage() { await tell(); });
  every(o.markMs ?? 15_000, mark);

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
      await books.save(true);
      return true;
    };
    const done = await Promise.race([inOrder().catch(() => false), Bun.sleep(ms).then(() => false)]);
    if (!done) console.warn('[telemetry] this process did not stop in order; the time is marked as not whole when it is back');
    stopping = true;
    await Promise.race([server?.stop(true), Bun.sleep(500)]);
  }

  return { ship, accept, leftOut, onStored, route, reserve, stateDir, dayLeft: books.left.bind(books), status, listen, stop, writer };
}
