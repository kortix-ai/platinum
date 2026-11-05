// DATABASE EGRESS, PER STATEMENT, ALL THE TIME.
//
// The prod database bills every byte a query returns: PlanetScale Postgres in
// AWS Frankfurt, $0.06/GB. October 2026 was 7.03 TB, $425.64. Nothing in the
// control plane measured it: the statements behind it were found only by an
// ad-hoc trace, socket byte counters (ss) joined to pg_stat_activity by client
// port. On 2026-11-05 the control plane pulled ~1.3 MB/s around the clock and
// the nightly cas-gc (scripts/cas-sweep.ts) another ~1.45 MB/s while it ran. A
// statement that starts reading ten times what it needs is a few dollars a day
// that nobody sees until the invoice; this makes it a log line within minutes
// and an alert within the budget span.
//
// WHERE THE BYTES ARE COUNTED. In the driver (patches/postgres@3.4.9.patch,
// connection.js rx): every backend message, whole, goes to the statement that
// is in flight when it arrives. The server answers statements in the order they
// were sent, and the driver's `query` advances only in the handler of the
// message that ends the one before (ReadyForQuery, or CommandComplete inside a
// pipelined BEGIN's group), so pipelined statements never share a byte. A
// message with no statement in flight (startup, warm-on-open, a NOTICE between
// statements) is the connection's. The driver reports once per statement:
// `egress(statementText, bytes)`. The counts are protocol bytes; the wire adds
// TLS framing (~0.2%) and TCP/IP headers on top.
//
// WHAT THIS MODULE DOES WITH THEM. Per pool (req, ctl, sweep, status, ...) a
// running total, and per statement, keyed by its normalized text (literals and
// $n placeholders folded, IN lists and VALUES rows of any length folded), a
// count and a byte sum for the current window. The hot path is integer adds
// and two Map lookups per statement; a statement text is normalized once and
// then found by its raw string. Distinct statements are capped
// (PT_DB_EGRESS_MAX_KEYS); past the cap, a new one is counted as "(other)"
// until a window in which an old one went unused frees its slot.
//
// Counting is on in every process that uses db/client.ts. REPORTING is opt-in:
// only a process that calls startEgressReporter() (server.ts as the control
// plane, scripts/cas-sweep.ts) gets the timer, the budget alert and the exit
// report, and it writes them to STDERR. Importing the client module stays
// silent: scripts and child processes whose stdout is machine-read (the
// request-meter settlement children print JSON) must never get a line in it.
// journald keeps both streams.
//
// Every PT_DB_EGRESS_WINDOW_MIN minutes (default 5) the window closes and is
// logged: one line of totals, then the top PT_DB_EGRESS_TOP statements (default
// 10) by bytes:
//
//   [db.egress] window=300s total=412.3MB rate=1.374MB/s n=51234 stmts=287 req=1.102MB/s ctl=0.198MB/s cum=12.31GB
//   [db.egress] top 1/10: 38.1% 157.0MB 0.523MB/s n=1234 avg=127.2KB req #1a2b3c4d select [24 cols] from "sandboxes" where ...
//
// THE BUDGET. The rolling rate over PT_DB_EGRESS_BUDGET_SPAN_MIN (default 15)
// is checked at every window close against app_config
// limits.db_egress_budget_mbps (default PT_DB_EGRESS_BUDGET_MBPS, else 2 MB/s;
// 0 turns the alert off). Over it, capabilityLost('db.egress.over_budget')
// pages through the same Sentry / Better Stack path as the pool SATURATED
// probe, with the top statements over the span in the text; again every 6 h
// while it stays over; a line when it is back under. Per process: the control
// plane and the cas-gc each check their own.
//
// /metrics carries the totals: platinum_cp_db_egress_bytes_total{pool},
// platinum_cp_db_egress_statements_total{pool}, the rolling rate and the budget.
//
// PT_DB_EGRESS=0 leaves the driver hook out entirely (no counting at all).

/** Decimal: the bill is per GB of 1e9 bytes. */
export const MB = 1e6;
export const USD_PER_GB = 0.06;

export type EgressHook = (statement: string | null, bytes: number) => void;

/** One statement's (or the connection's) share of a window. */
export type EgressStatement = { pool: string; key: string; text: string; n: number; bytes: number };

export type EgressWindow = {
  startMs: number;
  endMs: number;
  seconds: number;
  bytes: number;
  /** Statements answered (connection-level bytes are not statements). */
  n: number;
  /** Distinct statements with bytes in the window. */
  statements: number;
  pools: Array<{ pool: string; bytes: number; n: number; cumBytes: number }>;
  /** Highest bytes first, at most the `keep` asked of roll(). */
  top: EgressStatement[];
  cumBytes: number;
};

type Entry = { pool: string; key: string; text: string; n: number; bytes: number };
type Pool = {
  name: string;
  bytes: number;
  n: number;
  wBytes: number;
  wN: number;
  entries: Map<string, Entry>;
  conn: Entry;
  other: Entry;
};
type Stmt = { key: string; text: string };

export const CONNECTION_KEY = '(connection)';
export const OTHER_KEY = '(other)';
const CONNECTION_TEXT = '(no statement in flight: startup, auth, warm-on-open batch, notices)';
const OTHER_TEXT = '(statements past PT_DB_EGRESS_MAX_KEYS distinct ones)';

/** Statement text shown in a line, after normalization. */
export const TEXT_CHARS = 160;
/** Longer statements are normalized on their first NORMALIZE_CHARS characters. */
const NORMALIZE_CHARS = 16_384;
/** Raw text -> key cache: strings longer than this are normalized every time. */
const CACHE_STRING_CHARS = 32_768;
/** Raw text -> key cache: total characters held before it is dropped and refilled (~4 MB). */
const CACHE_TOTAL_CHARS = 4_000_000;

// A literal or placeholder inside a parenthesized list.
const ATOM = String.raw`(?:\$|\?|default|null|true|false)(?:::[\w\[\]]+)?`;
const TUPLE = String.raw`\( ?${ATOM}(?: ?, ?${ATOM})* ?\)`;
const TUPLES = new RegExp(`${TUPLE}(?: ?, ?${TUPLE})*`, 'gi');
const COLUMNS = /(?:"[^"]*"\.)?"[^"]*"(?: ?, ?(?:"[^"]*"\.)?"[^"]*"){2,}/g;

/**
 * The statement's identity, without the values in it: string and numeric
 * literals become ?, every $n placeholder becomes $, whitespace is collapsed,
 * and a parenthesized list of only literals and placeholders (an IN list, a
 * VALUES row, several VALUES rows) becomes (…) whatever its length. Drizzle's
 * inArray() and multi-row inserts otherwise make one statement per length.
 */
export function normalizeStatement(sql: string): string {
  const s = sql.length > NORMALIZE_CHARS ? sql.slice(0, NORMALIZE_CHARS) : sql;
  return s
    .replace(/'(?:[^']|'')*'/g, '?')
    .replace(/(?<![\w$."?])\d+(?:\.\d+)?(?:e[+-]?\d+)?(?![\w"])/gi, '?')
    .replace(/\$\d+/g, '$')
    .replace(/\s+/g, ' ')
    .replace(TUPLES, '(…)')
    .trim();
}

/** What a log line shows: the normalized text with long column lists counted, cut at TEXT_CHARS. */
export function displayText(normalized: string): string {
  const s = normalized.replace(COLUMNS, (m) => `[${m.split(',').length} cols]`);
  return s.length > TEXT_CHARS ? s.slice(0, TEXT_CHARS - 1) + '…' : s;
}

/** 64 bits from two 32-bit string hashes (FNV-1a and a multiply-xor), as 16 hex characters. */
export function hash64(s: string): string {
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995) ^ (b >>> 15);
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

/** The key two runs of one statement share, and the text a line shows for it. */
export function statementKey(sql: string): Stmt {
  const normalized = normalizeStatement(sql);
  return { key: hash64(normalized), text: displayText(normalized) };
}

const entry = (pool: string, key: string, text: string): Entry => ({ pool, key, text, n: 0, bytes: 0 });
const copy = (e: Entry): EgressStatement => ({ pool: e.pool, key: e.key, text: e.text, n: e.n, bytes: e.bytes });

export class EgressMeter {
  private readonly pools = new Map<string, Pool>();
  private readonly stmts = new Map<string, Stmt>();
  private stmtChars = 0;
  private distinct = 0;
  private windowStart: number;
  readonly maxKeys: number;
  private readonly cacheChars: number;

  constructor(opts: { maxKeys?: number; cacheChars?: number; now?: () => number } = {}) {
    this.maxKeys = Math.max(1, Math.floor(opts.maxKeys ?? 512));
    this.cacheChars = opts.cacheChars ?? CACHE_TOTAL_CHARS;
    this.now = opts.now ?? Date.now;
    this.windowStart = this.now();
  }

  private readonly now: () => number;

  /** The driver callback for one pool (postgres() option `egress`). */
  hook(pool: string): EgressHook {
    const p = this.pool(pool);
    return (statement, bytes) => this.record(p, statement, bytes);
  }

  private pool(name: string): Pool {
    let p = this.pools.get(name);
    if (!p) {
      p = {
        name, bytes: 0, n: 0, wBytes: 0, wN: 0, entries: new Map(),
        conn: entry(name, CONNECTION_KEY, CONNECTION_TEXT),
        other: entry(name, OTHER_KEY, OTHER_TEXT),
      };
      this.pools.set(name, p);
    }
    return p;
  }

  /** One statement's bytes (statement null: the connection's). */
  private record(p: Pool, statement: string | null, bytes: number): void {
    if (!(bytes > 0)) return;
    p.bytes += bytes;
    p.wBytes += bytes;
    let e: Entry;
    if (statement === null) {
      e = p.conn;
    } else {
      p.n++;
      p.wN++;
      const s = this.stmts.get(statement) ?? this.learn(statement);
      e = p.entries.get(s.key) ?? this.admit(p, s);
    }
    e.n++;
    e.bytes += bytes;
  }

  private learn(statement: string): Stmt {
    const s = statementKey(statement);
    if (statement.length <= CACHE_STRING_CHARS) {
      if (this.stmtChars + statement.length > this.cacheChars) {
        this.stmts.clear();
        this.stmtChars = 0;
      }
      this.stmts.set(statement, s);
      this.stmtChars += statement.length;
    }
    return s;
  }

  private admit(p: Pool, s: Stmt): Entry {
    if (this.distinct >= this.maxKeys) return p.other;
    const e = entry(p.name, s.key, s.text);
    p.entries.set(s.key, e);
    this.distinct++;
    return e;
  }

  /** Distinct statements held across pools (bounded by maxKeys), and the raw-text cache. */
  stats(): { keys: number; cachedTexts: number; cachedChars: number } {
    return { keys: this.distinct, cachedTexts: this.stmts.size, cachedChars: this.stmtChars };
  }

  /** Cumulative totals since the process started, per pool. */
  totals(): Array<{ pool: string; bytes: number; n: number }> {
    return [...this.pools.values()].map((p) => ({ pool: p.name, bytes: p.bytes, n: p.n }));
  }

  /**
   * Close the current window: its totals and its `keep` biggest statements,
   * highest bytes first. Counters start again from zero, and a statement with
   * nothing in the window just closed gives its slot back.
   */
  roll(keep = 10, now = this.now()): EgressWindow {
    const all: EgressStatement[] = [];
    const pools: EgressWindow['pools'] = [];
    let bytes = 0;
    let n = 0;
    let statements = 0;
    let cumBytes = 0;
    for (const p of this.pools.values()) {
      pools.push({ pool: p.name, bytes: p.wBytes, n: p.wN, cumBytes: p.bytes });
      bytes += p.wBytes;
      n += p.wN;
      cumBytes += p.bytes;
      p.wBytes = 0;
      p.wN = 0;
      for (const [k, e] of p.entries) {
        if (e.bytes === 0) {
          p.entries.delete(k);
          this.distinct--;
          continue;
        }
        all.push(copy(e));
        statements++;
        e.n = 0;
        e.bytes = 0;
      }
      for (const e of [p.conn, p.other]) {
        if (e.bytes > 0) all.push(copy(e));
        e.n = 0;
        e.bytes = 0;
      }
    }
    all.sort((a, b) => b.bytes - a.bytes);
    const startMs = this.windowStart;
    this.windowStart = now;
    return {
      startMs, endMs: now, seconds: Math.max(0.001, (now - startMs) / 1000),
      bytes, n, statements, pools, top: all.slice(0, Math.max(0, keep)), cumBytes,
    };
  }
}

// ── formatting ───────────────────────────────────────────────────────────────

export function fmtBytes(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}KB`;
  return `${Math.round(n)}B`;
}

export const fmtRate = (bps: number): string => `${(bps / MB).toFixed(3)}MB/s`;

const usdPerDay = (bps: number): number => (bps * 86_400 / 1e9) * USD_PER_GB;

function statementLine(s: EgressStatement, total: number, seconds: number): string {
  const pct = total > 0 ? (100 * s.bytes / total).toFixed(1) : '0.0';
  const avg = s.n > 0 ? ` avg=${fmtBytes(s.bytes / s.n)}` : '';
  const id = s.key === CONNECTION_KEY || s.key === OTHER_KEY ? '' : `#${s.key.slice(0, 8)} `;
  return `${pct}% ${fmtBytes(s.bytes)} ${fmtRate(s.bytes / seconds)} n=${s.n}${avg} ${s.pool} ${id}${s.text}`;
}

/** The lines one closed window is logged as: totals, then the top statements. */
export function formatWindow(w: EgressWindow, top = 10, tag = ''): string[] {
  const pools = w.pools
    .filter((p) => p.bytes > 0)
    .sort((a, b) => b.bytes - a.bytes)
    .map((p) => `${p.pool}=${fmtRate(p.bytes / w.seconds)}`)
    .join(' ');
  const head = `[db.egress] window=${Math.round(w.seconds)}s${tag ? ` ${tag}` : ''} total=${fmtBytes(w.bytes)} ` +
    `rate=${fmtRate(w.bytes / w.seconds)} n=${w.n} stmts=${w.statements}${pools ? ` ${pools}` : ''} cum=${fmtBytes(w.cumBytes)}`;
  const shown = w.top.slice(0, top);
  return [head, ...shown.map((s, i) => `[db.egress] top ${i + 1}/${shown.length}: ${statementLine(s, w.bytes, w.seconds)}`)];
}

// ── the budget ───────────────────────────────────────────────────────────────

export type BudgetVerdict =
  | { kind: 'over'; level: 'error'; rateBps: number; budgetBps: number; seconds: number; message: string; top: EgressStatement[] }
  | { kind: 'recovered'; rateBps: number; budgetBps: number; seconds: number; message: string }
  | { kind: 'none'; rateBps: number | null };

export const REALERT_MS = 6 * 3_600_000;

/**
 * The rolling rate over the last `spanMs` of closed windows, and whether it
 * breaks the budget. Alerts when the rate first goes over, again every
 * `realertMs` while it stays over, and says so once when it is back under.
 */
export class EgressBudget {
  private recent: EgressWindow[] = [];
  private over = false;
  private lastAlertAt = -Infinity;
  private lastRate: number | null = null;

  constructor(readonly spanMs: number, readonly realertMs = REALERT_MS) {}

  /** Bytes/s over the newest windows that cover the span; null until they do. */
  get rateBps(): number | null { return this.lastRate; }

  private covered(): { bytes: number; seconds: number; windows: EgressWindow[] } | null {
    const want = this.spanMs / 1000;
    let bytes = 0;
    let seconds = 0;
    const windows: EgressWindow[] = [];
    for (let i = this.recent.length - 1; i >= 0; i--) {
      const w = this.recent[i]!;
      bytes += w.bytes;
      seconds += w.seconds;
      windows.push(w);
      // 2% slack: a 5-minute interval timer closes windows a few ms short.
      if (seconds >= want * 0.98) return { bytes, seconds, windows };
    }
    return null;
  }

  /** Add a closed window and judge the span it completes. `budgetBps` <= 0: no budget. */
  push(w: EgressWindow, budgetBps: number, now = w.endMs): BudgetVerdict {
    this.recent.push(w);
    const span = this.covered();
    if (span) this.recent = this.recent.slice(this.recent.length - span.windows.length);
    if (this.recent.length > 1024) this.recent = this.recent.slice(-1024);
    if (!span) return { kind: 'none', rateBps: (this.lastRate = null) };
    const rate = span.bytes / span.seconds;
    this.lastRate = rate;
    if (!(budgetBps > 0) || rate <= budgetBps) {
      const was = this.over;
      this.over = false;
      if (!was || !(budgetBps > 0)) return { kind: 'none', rateBps: rate };
      return {
        kind: 'recovered', rateBps: rate, budgetBps, seconds: span.seconds,
        message: `[db.egress] back under budget: ${fmtRate(rate)} over the last ${Math.round(span.seconds / 60)} min ` +
          `(budget ${fmtRate(budgetBps)}, limits.db_egress_budget_mbps)`,
      };
    }
    if (this.over && now - this.lastAlertAt < this.realertMs) return { kind: 'none', rateBps: rate };
    this.over = true;
    this.lastAlertAt = now;
    const top = mergeTop(span.windows);
    const shown = top.slice(0, 5).map((s) => statementLine(s, span.bytes, span.seconds)).join(' | ');
    const pools = new Map<string, number>();
    for (const x of span.windows) for (const p of x.pools) pools.set(p.pool, (pools.get(p.pool) ?? 0) + p.bytes);
    const poolText = [...pools].filter(([, b]) => b > 0).sort((a, b) => b[1] - a[1])
      .map(([p, b]) => `${p}=${fmtRate(b / span.seconds)}`).join(' ');
    return {
      kind: 'over', level: 'error', rateBps: rate, budgetBps, seconds: span.seconds, top,
      message:
        `this process received ${fmtRate(rate)} from the database over the last ${Math.round(span.seconds / 60)} min, ` +
        `budget ${fmtRate(budgetBps)} (app_config limits.db_egress_budget_mbps). The database bills it as egress at ` +
        `$${USD_PER_GB}/GB: ~$${usdPerDay(rate).toFixed(2)}/day at this rate. Pools: ${poolText}. ` +
        `Top statements: ${shown}. Find the change that made them read more; raise the budget only for a known cause.`,
    };
  }
}

/** The windows' top lists summed by pool and statement: the span's biggest statements. */
export function mergeTop(windows: EgressWindow[]): EgressStatement[] {
  const m = new Map<string, EgressStatement>();
  for (const w of windows) {
    for (const s of w.top) {
      const k = `${s.pool}\u0000${s.key}`;
      const e = m.get(k);
      if (e) { e.n += s.n; e.bytes += s.bytes; } else m.set(k, { ...s });
    }
  }
  return [...m.values()].sort((a, b) => b.bytes - a.bytes);
}

// ── the process's meter ──────────────────────────────────────────────────────

function envNumber(v: string | undefined, d: number, min: number, max: number): number {
  if (v === undefined || v.trim() === '') return d;
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
}

export const EGRESS_ENABLED = process.env.PT_DB_EGRESS !== '0';
const WINDOW_MS = envNumber(process.env.PT_DB_EGRESS_WINDOW_MIN, 5, 0.1, 60) * 60_000;
const TOP = Math.floor(envNumber(process.env.PT_DB_EGRESS_TOP, 10, 1, 50));
const SPAN_MS = envNumber(process.env.PT_DB_EGRESS_BUDGET_SPAN_MIN, 15, 1, 24 * 60) * 60_000;
/** The default for limits.db_egress_budget_mbps, and the budget wherever app_config is not loaded. */
export const EGRESS_BUDGET_MBPS_DEFAULT = envNumber(process.env.PT_DB_EGRESS_BUDGET_MBPS, 2, 0, 1000);
/** Kept per window for the alert's span-wide top list; the log shows TOP of them. */
const KEEP = Math.max(TOP, 25);

export const egressMeter = new EgressMeter({ maxKeys: envNumber(process.env.PT_DB_EGRESS_MAX_KEYS, 512, 16, 10_000) });
const budget = new EgressBudget(SPAN_MS);
let budgetMBps: () => number = () => EGRESS_BUDGET_MBPS_DEFAULT;
let started = false;

/** postgres() options that count this pool's bytes; empty with PT_DB_EGRESS=0. */
export function egressOption(pool: string): Record<string, unknown> {
  return EGRESS_ENABLED ? { egress: egressMeter.hook(pool) } : {};
}

/** The pool name in a `platinum-cp-<pool>-<pid>` application_name. */
export function poolLabel(applicationName: string): string {
  return applicationName.match(/^platinum-cp-(.+?)-\d+$/)?.[1] ?? applicationName;
}

function currentBudgetBps(): number {
  try {
    const v = budgetMBps();
    return Number.isFinite(v) && v > 0 ? v * MB : 0;
  } catch {
    return EGRESS_BUDGET_MBPS_DEFAULT * MB;
  }
}

/** Close the window now: log it, judge the budget. Exported for the exit report and tests. */
export function egressTick(tag = '', deps: {
  log?: (line: string) => void;
  alert?: (what: string, detail: string, context: Record<string, unknown>) => void;
} = {}): EgressWindow {
  // stderr: never in a stdout someone parses.
  const log = deps.log ?? ((line: string) => console.warn(line));
  const w = egressMeter.roll(KEEP);
  if (w.bytes > 0) for (const line of formatWindow(w, TOP, tag)) log(line);
  if (tag) return w; // a partial window (the exit report) is not judged
  const v = budget.push(w, currentBudgetBps());
  if (v.kind === 'recovered') log(v.message);
  if (v.kind === 'over') {
    const ctx = {
      alertKey: 'db.egress.over_budget',
      rateBps: Math.round(v.rateBps), budgetBps: Math.round(v.budgetBps), spanS: Math.round(v.seconds),
      top: v.top.slice(0, 10).map((s) => ({ pool: s.pool, key: s.key, bytes: s.bytes, n: s.n, text: s.text })),
      cumulative: egressMeter.totals(),
    };
    if (deps.alert) deps.alert('db.egress.over_budget', v.message, ctx);
    else {
      void import('../capabilityLoss')
        .then((m) => m.capabilityLost('db.egress.over_budget', v.message, ctx, v.level))
        .catch(() => console.error(`[db.egress] OVER BUDGET: ${v.message}`));
    }
  }
  return w;
}

/**
 * Opt in to reporting, once per process: the [db.egress] window lines every
 * PT_DB_EGRESS_WINDOW_MIN, the budget alert, and the last partial window at
 * exit, all on stderr. `budgetMBps` is read at each window close (server.ts
 * and cas-sweep pass app_config limits.db_egress_budget_mbps); without it the
 * budget is EGRESS_BUDGET_MBPS_DEFAULT. A process that never calls this only
 * counts (/metrics) and prints nothing.
 */
export function startEgressReporter(budgetSource?: () => number): void {
  if (budgetSource) budgetMBps = budgetSource;
  if (started || !EGRESS_ENABLED) return;
  started = true;
  setInterval(() => {
    try { egressTick(); } catch (e) { console.warn(`[db.egress] report failed: ${(e as Error)?.message ?? e}`); }
  }, WINDOW_MS).unref();
  process.once('exit', () => {
    try { egressTick('(exit, partial)'); } catch { /* nothing to salvage at exit */ }
  });
}

/** Prometheus lines for /metrics. */
export function egressMetricsLines(): string[] {
  const totals = egressMeter.totals();
  return [
    `# HELP platinum_cp_db_egress_bytes_total Bytes this process received from Postgres since it started, per client pool: every protocol message, counted in the driver (db/egressMeter.ts). The database bills them as egress.`,
    `# TYPE platinum_cp_db_egress_bytes_total counter`,
    ...totals.map((t) => `platinum_cp_db_egress_bytes_total{pool="${t.pool}"} ${t.bytes}`),
    `# HELP platinum_cp_db_egress_statements_total Statements answered since this process started, per client pool.`,
    `# TYPE platinum_cp_db_egress_statements_total counter`,
    ...totals.map((t) => `platinum_cp_db_egress_statements_total{pool="${t.pool}"} ${t.n}`),
    `# HELP platinum_cp_db_egress_rate_bytes_per_second Rolling receive rate over the budget span (PT_DB_EGRESS_BUDGET_SPAN_MIN, default 15 min), all pools; -1 until one span of windows has closed.`,
    `# TYPE platinum_cp_db_egress_rate_bytes_per_second gauge`,
    `platinum_cp_db_egress_rate_bytes_per_second ${budget.rateBps === null ? -1 : Math.round(budget.rateBps)}`,
    `# HELP platinum_cp_db_egress_budget_bytes_per_second The budget the rolling rate is held to (app_config limits.db_egress_budget_mbps); 0 = no alert.`,
    `# TYPE platinum_cp_db_egress_budget_bytes_per_second gauge`,
    `platinum_cp_db_egress_budget_bytes_per_second ${Math.round(currentBudgetBps())}`,
  ];
}
