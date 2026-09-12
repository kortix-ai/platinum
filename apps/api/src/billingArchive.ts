// Operator-controlled archival for the billing tables. Disabled by default,
// dry-run first, and it refuses more than it does.
//
// WHY IT EXISTS. billing_events is the fastest-growing table in the system —
// one row per resource per running sandbox per minute, so its size is a function
// of TIME, not of activity — and nothing has ever reaped it. It was 999 MB and
// 72% of the production database when that was last measured. The request
// receipts and the ledger grow too, more slowly and for different reasons. There
// was no path to reclaim any of it, which is not the same as there being a
// decision not to.
//
// THREE CLASSES, THREE DIFFERENT ANSWERS. Treating them alike is the mistake
// this module exists to avoid:
//
//   billing_events            — usage EVIDENCE. Archivable, and the only class
//                               this tool will ever delete.
//   credit_ledger and the
//   payment tables            — the FINANCIAL record. Exportable, never
//                               deletable here. A wallet balance is a
//                               materialised sum of these rows; deleting one
//                               makes the balance unverifiable for ever, and
//                               reconcileWallets would report the gap as drift
//                               with nothing left to explain it.
//   billing_request_watermarks— REPLAY PROTECTION, and simultaneously reporting
//                               history. EXPORT-ONLY. A receipt is the only
//                               thing that stops a retried settlement charging
//                               twice, and receipts written with the raw-row
//                               sink off are ALSO the only record of that usage
//                               (usageSource unions them).
//
// WHY THE RECEIPTS ARE EXPORT-ONLY, and why the age-based fence that used to
// guard them was a lie. The fence assumed a pending batch cannot outlive some
// number of days. It can outlive any number of days: requestBuffer.sweep()
// removes a stream only when it has NO batch, so a stream whose settlement keeps
// failing holds its immutable pending batch for ever — simulated over 30 days,
// one pending batch survived 721 retries and was never swept. Elapsed time
// therefore proves nothing about whether a retry is still coming, and a fence
// measured in days is a guess dressed as a guarantee.
//
// What the guess costs when it is wrong. settleRequestBucket re-INSERTs the
// receipt at quantity 0 and then compares it to the batch's `from`:
//   * b.from > 0  — the stream dies permanently on "request receipt sequence
//     mismatch" and re-fires every <=60s for ever, each pass leaving a fresh
//     quantity-0 row carrying an old ts.
//   * b.from == 0 — it RE-SETTLES. The credit debit dedups on
//     credit_ledger.idempotency_key, but the billing_events INSERT and the
//     billing_usage_period_org accrual do NOT, so the usage is counted twice.
// Neither outcome is repairable from the archive file, which is why this class
// is exported and never deleted.
//
// HOW DELETION COULD BE RE-ENABLED, for whoever picks this up. It needs a
// LIVENESS signal, not a date: a cp_process heartbeat table (process_id,
// oldest_pending_batch_ts, seen_at) written on every flush tick, with the
// archiver refusing while any heartbeat is stale (a process that may still be
// holding a batch and is simply not reporting) or overlaps the cutoff. That is
// fail-closed and it is a measurement. Nothing DB-side can substitute for it
// today: a persisted receipt always has quantity >= 1 (settlement writes
// b.quantity, which is strictly greater than b.from >= 0), so a quantity-0 row
// only ever exists mid-transaction or after a deletion, and the dangerous
// b.from == 0 case is byte-for-byte indistinguishable from the legitimate first
// settlement of a brand-new stream id. There is no predicate to write.
//
// THE ANCHOR CONSTRAINT IS OBSOLETE, and saying so is load-bearing. billing.ts
// still carries a comment calling it a HARD CONSTRAINT that a retention purge
// must preserve each live sandbox's latest uptime/create row, or every sandbox
// retro-bills up to MAX_SAMPLE_SECS. That was true when MAX(billing_events.ts)
// was the billing anchor. It is not any more — the anchor is
// sandbox_billing_watermark, claimed by compare-and-swap, and no code path reads
// MAX(ts) over billing_events. Verified before this module was written; a stale
// constraint inherited into an archiver would have made it refuse work it can
// safely do, and would have hidden the real constraint, which is REPORTING.
//
// THE REAL CONSTRAINT IS REPORTING. getOrgUsage takes an arbitrary `since`, so
// any archived row is a row some window can no longer see. That makes retention
// a product decision, not an engineering one, and this module does not make it:
// there is NO DEFAULT CUTOFF. Every entry point requires an explicit one and
// refuses without it.

import { sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';

/**
 * What this module needs from a database handle.
 *
 * `transaction` is optional in the TYPE and mandatory for a delete: the timeouts
 * that bound a delete are SET LOCAL, which is a no-op outside a transaction, so
 * an executor that cannot open one gets refused rather than silently running the
 * delete unbounded (see runArchive). Drizzle satisfies this as-is. A raw
 * `postgres` client does NOT — wrap it in drizzle() at the call site rather than
 * growing a second adapter here; two shapes of executor is how one of them ends
 * up untested.
 */
export type Executor = {
  execute: (q: any) => Promise<any>;
  transaction?: <T>(fn: (tx: { execute: (q: any) => Promise<any> }) => Promise<T>) => Promise<T>;
};

/**
 * Everything this tool can be pointed at, and what it is allowed to do.
 *
 * `whyNotDeletable` is per-class on purpose. The two undeletable classes are
 * undeletable for completely different reasons, and one shared sentence about
 * the financial record told an operator asking about receipts something that was
 * not true of receipts.
 */
export const CLASSES = {
  usage_events: {
    table: 'billing_events',
    tsColumn: 'ts',
    idColumn: 'id',
    deletable: true,
    what: 'per-minute usage evidence',
  },
  request_receipts: {
    table: 'billing_request_watermarks',
    tsColumn: 'ts',
    idColumn: 'id',
    deletable: false,
    what: 'request settlement receipts — EXPORT-ONLY: replay protection AND, with the raw-row sink off, '
      + 'the only record of that usage',
    whyNotDeletable:
      'a receipt is replay protection and this tool never deletes it, at any cutoff. It is the only thing '
      + 'that stops a retried settlement charging twice, and no age proves the retry has stopped coming: a '
      + 'stream whose settlement keeps failing holds its pending batch in process memory indefinitely '
      + '(requestBuffer.sweep only drops streams with no batch). If the receipt is gone when that retry '
      + 'finally succeeds, the stream either wedges for ever on "request receipt sequence mismatch" or '
      + 're-settles and double-counts the usage, because only the credit debit dedups. Export it; deletion '
      + 'needs a process-liveness signal that does not exist yet (see the module header).',
  },
  credit_ledger: {
    table: 'credit_ledger',
    tsColumn: 'created_at',
    idColumn: 'id',
    deletable: false,
    what: 'the financial record — exportable, never deletable',
    whyNotDeletable:
      'this class is the financial record and is never deleted by this tool. A wallet balance is a '
      + 'materialised sum of these rows; removing one makes the balance unverifiable for ever, and '
      + 'reconcileWallets would report the gap as drift with nothing left to explain it. Export it if you '
      + 'need it elsewhere.',
  },
} as const;

export type ClassName = keyof typeof CLASSES;

export type ClassInventory = {
  class: ClassName;
  table: string;
  what: string;
  deletable: boolean;
  /** Rows at or older than the cutoff. */
  selected: number;
  /** Every row in the table. */
  total: number;
  oldest: string | null;
  newest: string | null;
  /** Oldest row that would REMAIN. */
  oldestRetained: string | null;
  totalBytes: number;
  /** Accounting totals over the selected rows, for the parity check. */
  selectedQuantity: number | null;
  selectedMicros: number | null;
  /** Why this class cannot be archived right now, if it cannot. */
  refusals: string[];
};

const CUTOFF_HELP =
  'pass an explicit cutoff in days. There is deliberately no default: an archived row is a row '
  + 'some reporting window can no longer see, which makes retention a product decision.';

function assertCutoff(days: unknown): number {
  if (typeof days !== 'number' || !Number.isFinite(days) || days <= 0 || !Number.isInteger(days)) {
    throw new Error(`billing-archive: ${CUTOFF_HELP}`);
  }
  return days;
}

/**
 * DRY RUN. What is there, what would be selected, what would remain, how big it
 * is, and every reason a class would be refused. Reads only.
 */
export async function inventory(
  ex: Executor, opts: { olderThanDays: number; classes?: ClassName[] },
): Promise<{ cutoff: string; classes: ClassInventory[] }> {
  const days = assertCutoff(opts.olderThanDays);
  const names = opts.classes ?? (Object.keys(CLASSES) as ClassName[]);
  const cutoffIso = new Date(Date.now() - days * 86_400_000).toISOString();
  const out: ClassInventory[] = [];

  for (const name of names) {
    const c = CLASSES[name];
    // The money columns exist only on the two usage classes; the ledger is
    // summed by its own signed amount instead.
    const money = name === 'credit_ledger'
      ? sql`NULL::numeric AS sel_qty, COALESCE(SUM(amount_micros) FILTER (WHERE created_at < ${cutoffIso}::timestamptz), 0)::numeric AS sel_micros`
      : sql`COALESCE(SUM(quantity) FILTER (WHERE ${sql.raw(c.tsColumn)} < ${cutoffIso}::timestamptz), 0)::numeric AS sel_qty,
            COALESCE(SUM(quantity * unit_price_micros) FILTER (WHERE ${sql.raw(c.tsColumn)} < ${cutoffIso}::timestamptz), 0)::numeric AS sel_micros`;
    const [r] = (await ex.execute(sql`
      SELECT count(*)::bigint AS total,
             count(*) FILTER (WHERE ${sql.raw(c.tsColumn)} < ${cutoffIso}::timestamptz)::bigint AS selected,
             MIN(${sql.raw(c.tsColumn)}) AS oldest,
             MAX(${sql.raw(c.tsColumn)}) AS newest,
             MIN(${sql.raw(c.tsColumn)}) FILTER (WHERE ${sql.raw(c.tsColumn)} >= ${cutoffIso}::timestamptz) AS oldest_retained,
             ${money},
             COALESCE(pg_total_relation_size(${c.table}), 0)::bigint AS bytes
        FROM ${sql.raw(c.table)}
    `)) as any[];

    // The refusal is the class's own. A cutoff cannot lift it: both undeletable
    // classes are undeletable for reasons that have nothing to do with age.
    const refusals: string[] = c.deletable ? [] : [c.whyNotDeletable];

    out.push({
      class: name,
      table: c.table,
      what: c.what,
      deletable: c.deletable,
      selected: Number(r?.selected ?? 0),
      total: Number(r?.total ?? 0),
      oldest: r?.oldest ? new Date(r.oldest).toISOString() : null,
      newest: r?.newest ? new Date(r.newest).toISOString() : null,
      oldestRetained: r?.oldest_retained ? new Date(r.oldest_retained).toISOString() : null,
      totalBytes: Number(r?.bytes ?? 0),
      selectedQuantity: r?.sel_qty == null ? null : Number(r.sel_qty),
      selectedMicros: r?.sel_micros == null ? null : Number(r.sel_micros),
      refusals,
    });
  }
  return { cutoff: cutoffIso, classes: out };
}

// ── the archive format ─────────────────────────────────────────────────────
//
// JSONL, one row per line, with a header line and a trailer line. Line-oriented
// so a partial file is still readable up to the last complete line, and so
// resume is a matter of reading the last line rather than parsing the whole
// archive. The trailer carries the SHA-256 of every data line concatenated, so
// integrity is checkable without trusting the filesystem.

export type ArchiveHeader = {
  kind: 'platinum-billing-archive';
  version: 1;
  class: ClassName;
  table: string;
  cutoff: string;
  startedAt: string;
};
export type ArchiveTrailer = {
  kind: 'trailer';
  rows: number;
  quantity: number | null;
  micros: number | null;
  sha256: string;
  /** The last id written. An interrupted run resumes strictly after this. */
  lastId: string | null;
  finishedAt: string;
};

/** Streaming writer. Hashes as it goes so integrity costs no second pass. */
export class ArchiveWriter {
  private hash = createHash('sha256');
  private rows = 0;
  private quantity = 0;
  private micros = 0;
  private lastId: string | null = null;
  private lines: string[] = [];
  constructor(readonly header: ArchiveHeader) {
    this.lines.push(JSON.stringify(header));
  }
  add(row: Record<string, unknown>, money?: { quantity?: number; micros?: number }): void {
    const line = JSON.stringify(row);
    this.hash.update(line);
    this.lines.push(line);
    this.rows++;
    if (money?.quantity != null) this.quantity += money.quantity;
    if (money?.micros != null) this.micros += money.micros;
    this.lastId = String(row.id ?? this.lastId);
  }
  get count(): number { return this.rows; }
  get cursor(): string | null { return this.lastId; }
  /** Everything written so far plus a trailer, as one string to append/flush. */
  finish(): { text: string; trailer: ArchiveTrailer } {
    const trailer: ArchiveTrailer = {
      kind: 'trailer', rows: this.rows, quantity: this.quantity, micros: this.micros,
      sha256: this.hash.copy().digest('hex'), lastId: this.lastId,
      finishedAt: new Date().toISOString(),
    };
    return { text: [...this.lines, JSON.stringify(trailer)].join('\n') + '\n', trailer };
  }
}

export type ArchiveVerdict = {
  ok: boolean;
  rows: number;
  header: ArchiveHeader | null;
  trailer: ArchiveTrailer | null;
  problems: string[];
};

/**
 * Read an archive back and check it against its own trailer.
 *
 * This is what makes "archived" mean something. An export that was never read
 * back is a claim, and the moment it is trusted is the moment the rows are
 * deleted — so the delete step below refuses to run until this has passed on the
 * file it is about to rely on.
 */
export function verifyArchive(text: string): ArchiveVerdict {
  const problems: string[] = [];
  const lines = text.split('\n').filter((l) => l.length > 0);
  if (lines.length < 2) return { ok: false, rows: 0, header: null, trailer: null, problems: ['archive is truncated: no header and trailer'] };
  let header: ArchiveHeader | null = null;
  let trailer: ArchiveTrailer | null = null;
  try { header = JSON.parse(lines[0]); } catch { problems.push('header is not valid JSON'); }
  try { trailer = JSON.parse(lines[lines.length - 1]); } catch { problems.push('trailer is not valid JSON'); }
  if (header && (header as any).kind !== 'platinum-billing-archive') problems.push('not a Platinum billing archive');
  if (trailer && (trailer as any).kind !== 'trailer') problems.push('last line is not a trailer — the run was interrupted');

  const data = lines.slice(1, lines.length - 1);
  const hash = createHash('sha256');
  let quantity = 0, micros = 0, parsed = 0;
  for (const line of data) {
    hash.update(line);
    try {
      const row = JSON.parse(line);
      parsed++;
      if (typeof row.quantity === 'number') quantity += row.quantity;
      if (typeof row.quantity === 'number' && typeof row.unit_price_micros === 'number') {
        micros += row.quantity * row.unit_price_micros;
      }
    } catch { problems.push(`row ${parsed + 1} is not valid JSON`); }
  }
  if (trailer) {
    if (trailer.rows !== data.length) problems.push(`trailer claims ${trailer.rows} rows, file has ${data.length}`);
    if (trailer.sha256 !== hash.digest('hex')) problems.push('content hash does not match the trailer — the file was altered or truncated');
    if (trailer.quantity != null && trailer.quantity !== quantity) problems.push(`quantity total ${quantity} does not match the trailer's ${trailer.quantity}`);
    if (trailer.micros != null && trailer.micros !== micros) problems.push(`money total ${micros} does not match the trailer's ${trailer.micros}`);
  }
  return { ok: problems.length === 0, rows: data.length, header, trailer, problems };
}

/**
 * Is the archive we just read back the archive we just WROTE?
 *
 * verifyArchive only proves a file is internally consistent — its own hash, its
 * own totals, its own row count. A COMPLETELY DIFFERENT but equally valid
 * archive of the same row count passes it. That matters because the delete is
 * driven by the ids of the ORIGINAL selection, not by the file: trusting a
 * readback that verifies is trusting that the sink handed back the same bytes,
 * and nothing else checked it. A swapped file, a stale path reused by two runs,
 * a sink that reads the previous archive — each one deletes rows whose only
 * copy is somewhere else.
 *
 * Field by field, deliberately: a JSON.stringify comparison would pass or fail
 * on key ORDER and would tell an operator only that "something" differs.
 */
export function readbackMatches(
  written: { header: ArchiveHeader; trailer: ArchiveTrailer },
  verdict: ArchiveVerdict,
): string[] {
  const problems: string[] = [];
  const w = written.trailer, h = written.header;
  const t = verdict.trailer, g = verdict.header;
  if (!g) problems.push('the archive read back has no header');
  if (!t) problems.push('the archive read back has no trailer');
  if (t) {
    if (t.sha256 !== w.sha256) problems.push(`trailer sha256 ${t.sha256} is not the ${w.sha256} that was written`);
    if (t.rows !== w.rows) problems.push(`trailer rows ${t.rows} is not the ${w.rows} that were written`);
    if (t.quantity !== w.quantity) problems.push(`trailer quantity ${t.quantity} is not the ${w.quantity} that was written`);
    if (t.micros !== w.micros) problems.push(`trailer micros ${t.micros} is not the ${w.micros} that was written`);
    if (t.lastId !== w.lastId) problems.push(`trailer lastId ${t.lastId} is not the ${w.lastId} that was written`);
    if (t.finishedAt !== w.finishedAt) problems.push(`trailer finishedAt ${t.finishedAt} is not the ${w.finishedAt} that was written`);
  }
  if (g) {
    if (g.class !== h.class) problems.push(`header class ${g.class} is not the ${h.class} that was written`);
    if (g.table !== h.table) problems.push(`header table ${g.table} is not the ${h.table} that was written`);
    if (g.cutoff !== h.cutoff) problems.push(`header cutoff ${g.cutoff} is not the ${h.cutoff} that was written`);
    if (g.startedAt !== h.startedAt) problems.push(`header startedAt ${g.startedAt} is not the ${h.startedAt} that was written`);
  }
  return problems;
}

/** Rows from an archive, for a restore. */
export function archiveRows(text: string): Record<string, unknown>[] {
  const lines = text.split('\n').filter((l) => l.length > 0);
  return lines.slice(1, lines.length - 1).map((l) => JSON.parse(l));
}

// ── the run ────────────────────────────────────────────────────────────────

export type RunOptions = {
  class: ClassName;
  olderThanDays: number;
  /** Rows per statement. Bounds both the transaction and the lock it holds. */
  batchSize?: number;
  /** Stop after this many rows. A run is meant to be repeatable, not exhaustive. */
  maxRows?: number;
  /** Wall-clock budget. A maintenance window is a real constraint. */
  maxMs?: number;
  /** Resume strictly after this id (the previous run's trailer.lastId). */
  after?: string | null;
  /**
   * DELETE after archiving. Default false: an archive run that only exports is
   * always safe, and safety being the default is the point.
   */
  deleteAfterArchive?: boolean;
  /**
   * Per-chunk SET LOCAL statement_timeout, in milliseconds. Bounds how long one
   * delete RUNS.
   */
  deleteStatementTimeoutMs?: number;
  /**
   * Per-chunk SET LOCAL lock_timeout, in milliseconds. Bounds how long one
   * delete WAITS behind a row lock — i.e. how long this maintenance job can sit
   * in front of the sampler's settlement.
   */
  deleteLockTimeoutMs?: number;
  /** Named so it appears in the audit trail rather than as "someone". */
  actor: string;
  clock?: () => number;
};

export type RunResult = {
  class: ClassName;
  cutoff: string;
  archived: number;
  deleted: number;
  quantity: number;
  micros: number;
  /**
   * Where to resume from. When the DELETE loop ended early this is the last id
   * of the last COMMITTED chunk, NOT the last id in the file: rows that were
   * archived but not deleted must be re-selected by the next run, and a cursor
   * past them would skip them for ever.
   */
  lastId: string | null;
  /** More rows match the cutoff than this run took. Run it again. */
  more: boolean;
  stoppedBecause: 'complete' | 'max_rows' | 'time_budget' | 'refused' | 'delete_timeout';
  refusals: string[];
  archive: string;
  verify: ArchiveVerdict;
  parity: ParityCheck | null;
};

export type ParityCheck = {
  ok: boolean;
  /** Accounting totals over the selected range, BEFORE anything was deleted. */
  beforeRows: number;
  beforeQuantity: number;
  beforeMicros: number;
  /** The same totals as the archive file holds. */
  archivedRows: number;
  archivedQuantity: number;
  archivedMicros: number;
  /** What is left in that range afterwards. Must be zero for what was deleted. */
  remainingRows: number;
  problems: string[];
};

/**
 * Archive one bounded batch-set, verify it, then (only if asked, and only if
 * verification passed) delete exactly what was archived.
 *
 * THE ORDER IS THE SAFETY. Select by keyset, write the archive, read the archive
 * back, check it against its own hash and its own accounting totals AND against
 * the header and trailer that were written, and only then delete BY THE IDS THAT
 * ARE IN THE FILE. Not by the predicate — re-running the predicate could match a
 * row written since, and deleting a row that was never archived is the one
 * outcome no later step can repair.
 *
 * Each delete chunk is its own transaction carrying SET LOCAL statement_timeout
 * and lock_timeout, so a run cannot park a lock waiter in front of the sampler's
 * settlement. That is also why an executor with no transaction() is refused for
 * a delete: SET LOCAL outside a transaction silently does nothing, and a delete
 * whose advertised bounds do not exist is worse than one that never ran.
 *
 * A chunk that times out does NOT escape as a stack trace. It is recorded as a
 * parity problem naming the SQLSTATE, ends the run at stoppedBecause
 * 'delete_timeout', and the returned lastId is the last chunk that COMMITTED —
 * so the archive file is still valid, and `--after lastId` re-selects everything
 * that was archived but not deleted rather than stepping over it.
 */
export async function runArchive(
  ex: Executor,
  write: (text: string) => Promise<void>,
  read: () => Promise<string>,
  opts: RunOptions,
): Promise<RunResult> {
  const days = assertCutoff(opts.olderThanDays);
  const c = CLASSES[opts.class];
  const clock = opts.clock ?? Date.now;
  const batchSize = Math.min(Math.max(1, opts.batchSize ?? 5_000), 50_000);
  const maxRows = Math.max(1, opts.maxRows ?? 500_000);
  const deadline = clock() + Math.max(1_000, opts.maxMs ?? 10 * 60_000);
  // Interpolated into SET LOCAL by sql.raw, so they are clamped to a positive
  // integer here and nowhere else. Milliseconds: a bare integer is what
  // statement_timeout/lock_timeout read as ms.
  const stmtTimeoutMs = clampMs(opts.deleteStatementTimeoutMs, 30_000);
  const lockTimeoutMs = clampMs(opts.deleteLockTimeoutMs, 2_000);
  const cutoffIso = new Date(clock() - days * 86_400_000).toISOString();
  const archiveName = `${opts.class}-${cutoffIso.slice(0, 10)}-${clock()}.jsonl`;

  const refusals: string[] = [];
  if (opts.deleteAfterArchive && !c.deletable) {
    refusals.push(`${c.table}: ${c.whyNotDeletable}`);
  }
  if (opts.deleteAfterArchive && typeof ex.transaction !== 'function') {
    refusals.push(
      'this executor cannot open a transaction, and a delete without one has no bounds: SET LOCAL '
      + 'statement_timeout and lock_timeout apply to the enclosing transaction and do nothing outside one, so '
      + 'the delete would run and wait unbounded in front of the sampler\'s settlement. Emitting BEGIN/COMMIT '
      + 'through execute() is not a fallback — on a pool those statements can land on different connections. '
      + 'Pass a drizzle handle (wrap a raw client with drizzle()).',
    );
  }
  if (opts.deleteAfterArchive && process.env.PT_BILLING_ARCHIVE_ALLOW_DELETE !== '1') {
    refusals.push(
      'deletion is disabled. Set PT_BILLING_ARCHIVE_ALLOW_DELETE=1 in the environment of the process that runs '
      + 'this, deliberately and per-invocation. It is not a config key on purpose: a destructive default that '
      + 'lives in the database can be turned on from a web form.',
    );
  }
  if (refusals.length) {
    return { class: opts.class, cutoff: cutoffIso, archived: 0, deleted: 0, quantity: 0, micros: 0,
             lastId: opts.after ?? null, more: true, stoppedBecause: 'refused', refusals,
             archive: archiveName, verify: { ok: false, rows: 0, header: null, trailer: null, problems: refusals },
             parity: null };
  }

  // The accounting totals over the range this run will touch, read BEFORE
  // anything moves. Parity is checked against these, not against a re-read.
  const before = await rangeTotals(ex, opts.class, cutoffIso, opts.after ?? null);

  const writer = new ArchiveWriter({
    kind: 'platinum-billing-archive', version: 1, class: opts.class, table: c.table,
    cutoff: cutoffIso, startedAt: new Date(clock()).toISOString(),
  });

  let cursor = opts.after ?? '';
  let stopped: RunResult['stoppedBecause'] = 'complete';
  const ids: string[] = [];
  for (;;) {
    if (writer.count >= maxRows) { stopped = 'max_rows'; break; }
    if (clock() >= deadline) { stopped = 'time_budget'; break; }
    const take = Math.min(batchSize, maxRows - writer.count);
    // Keyset, not OFFSET: an offset walk re-scans everything it has already
    // passed, and on the largest table in the database that is the whole run.
    const rows = (await ex.execute(sql`
      SELECT * FROM ${sql.raw(c.table)}
       WHERE ${sql.raw(c.tsColumn)} < ${cutoffIso}::timestamptz
         AND ${sql.raw(c.idColumn)} > ${cursor}
       ORDER BY ${sql.raw(c.idColumn)}
       LIMIT ${take}
    `)) as any[];
    if (rows.length === 0) break;
    for (const row of rows) {
      const plain = normalise(row);
      writer.add(plain, {
        quantity: typeof plain.quantity === 'number' ? plain.quantity : undefined,
        micros: typeof plain.quantity === 'number' && typeof plain.unit_price_micros === 'number'
          ? plain.quantity * plain.unit_price_micros : undefined,
      });
      ids.push(String(plain[c.idColumn]));
    }
    cursor = String(rows[rows.length - 1][c.idColumn]);
    if (rows.length < take) break;
  }

  const { text, trailer } = writer.finish();
  await write(text);

  // READ IT BACK. An export nobody read is a claim, and the moment it is trusted
  // is the moment the rows are deleted.
  const readback = verifyArchive(await read());
  // ...and internally consistent is not the same as ours. Only checked when the
  // readback verifies at all; a garbage readback has nothing to compare.
  const mismatch = readback.ok ? readbackMatches({ header: writer.header, trailer }, readback) : [];
  const verify: ArchiveVerdict = mismatch.length
    ? { ...readback, ok: false, problems: [...readback.problems, ...mismatch] }
    : readback;

  let deleted = 0;
  // The last id of the last chunk that COMMITTED. This, not trailer.lastId, is
  // the resume cursor when the loop ends early — see RunResult.lastId.
  let deletedThrough: string | null = null;
  let deleteStoppedEarly = false;
  const parityProblems: string[] = [];
  if (opts.deleteAfterArchive) {
    if (!readback.ok) {
      parityProblems.push(`archive failed verification, nothing deleted: ${readback.problems.join('; ')}`);
    } else if (mismatch.length) {
      parityProblems.push(`archive read back is not the archive that was written, nothing deleted: ${mismatch.join('; ')}`);
    } else if (verify.rows !== writer.count) {
      parityProblems.push(`archive holds ${verify.rows} rows, ${writer.count} were selected — nothing deleted`);
    } else {
      for (let i = 0; i < ids.length; i += batchSize) {
        const chunk = ids.slice(i, i + batchSize);
        try {
          // A bounded transaction with its own timeouts. lock_timeout bounds how
          // long this WAITS; statement_timeout bounds how long it RUNS. Without
          // both, a maintenance job can park in front of the sampler's
          // settlement. SET LOCAL takes no bind parameter, hence sql.raw over an
          // integer this function clamped itself.
          deleted += await ex.transaction!(async (tx) => {
            await tx.execute(sql`SET LOCAL statement_timeout = ${sql.raw(String(stmtTimeoutMs))}`);
            await tx.execute(sql`SET LOCAL lock_timeout = ${sql.raw(String(lockTimeoutMs))}`);
            const gone = (await tx.execute(sql`
              DELETE FROM ${sql.raw(c.table)}
               WHERE ${sql.raw(c.idColumn)} = ANY(${'{' + chunk.map(quoteId).join(',') + '}'}::text[])
              RETURNING 1
            `)) as any[];
            return gone.length;
          });
          deletedThrough = chunk[chunk.length - 1] ?? deletedThrough;
        } catch (e: any) {
          // A timeout is the DESIGNED outcome of the bounds above, not a crash.
          // Letting it escape gave the operator a stack trace and no cursor,
          // which contradicts every resumability claim this module makes.
          const code = String(e?.code ?? e?.cause?.code ?? '');
          const what = code === '55P03' ? 'waited past lock_timeout for a row lock (55P03)'
            : code === '57014' ? 'ran past statement_timeout (57014)'
            : `failed${code ? ` (${code})` : ''}`;
          parityProblems.push(
            `delete stopped after ${deleted} rows: chunk starting at ${chunk[0]} ${what}: ${String(e?.message ?? e)}. `
            + 'The archive file is complete and valid; resume from lastId.',
          );
          if (code === '55P03' || code === '57014') stopped = 'delete_timeout';
          deleteStoppedEarly = true;
          break;
        }
        if (clock() >= deadline) { stopped = 'time_budget'; deleteStoppedEarly = true; break; }
      }
    }
  }

  const parity: ParityCheck | null = opts.deleteAfterArchive
    ? await checkParity(ex, opts.class, cutoffIso, opts.after ?? null, before, trailer, deleted, parityProblems)
    : null;

  // Is there more beyond what this run took?
  const [rest] = (await ex.execute(sql`
    SELECT count(*)::bigint AS n FROM ${sql.raw(c.table)}
     WHERE ${sql.raw(c.tsColumn)} < ${cutoffIso}::timestamptz
       AND ${sql.raw(c.idColumn)} > ${cursor === '' ? sql`''` : sql`${cursor}`}
  `)) as any[];

  return {
    class: opts.class, cutoff: cutoffIso, archived: writer.count, deleted,
    quantity: trailer.quantity ?? 0, micros: trailer.micros ?? 0,
    // `more` stays on the SELECTION cursor — it answers "are there rows beyond
    // what this run looked at" — while lastId falls back to what was actually
    // deleted, so a resumed run re-covers the archived-but-undeleted tail.
    lastId: deleteStoppedEarly ? deletedThrough : trailer.lastId,
    more: Number(rest?.n ?? 0) > 0 || stopped !== 'complete',
    stoppedBecause: stopped, refusals: [], archive: archiveName, verify, parity,
  };
}

/**
 * A timeout that is about to be interpolated into SET LOCAL, so it must be an
 * integer and nothing else. Falls back to the default for anything unusable
 * rather than throwing: a bad knob should not stop a run that would otherwise be
 * correctly bounded.
 */
function clampMs(v: number | undefined, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 1) return fallback;
  return Math.min(Math.floor(v), 10 * 60_000);
}

/** Ids are ULID-suffixed and generated by us; anything else is refused, not escaped. */
function quoteId(id: string): string {
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(id)) {
    throw new Error(`billing-archive: refusing to inline unexpected id ${JSON.stringify(id)}`);
  }
  return `"${id}"`;
}

/** Postgres types that do not survive JSON.stringify as themselves. */
function normalise(row: Record<string, any>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (v instanceof Date) out[k] = v.toISOString();
    else if (typeof v === 'bigint') out[k] = Number(v);
    // numeric/bigint arrive as strings from the driver; keep money numeric so
    // the archive's own totals are checkable arithmetic rather than text.
    else if ((k === 'quantity' || k === 'unit_price_micros' || k === 'amount_micros') && typeof v === 'string') out[k] = Number(v);
    else out[k] = v;
  }
  return out;
}

async function rangeTotals(
  ex: Executor, name: ClassName, cutoffIso: string, after: string | null,
): Promise<{ rows: number; quantity: number; micros: number }> {
  const c = CLASSES[name];
  const money = name === 'credit_ledger'
    ? sql`0::numeric AS q, COALESCE(SUM(amount_micros), 0)::numeric AS m`
    : sql`COALESCE(SUM(quantity), 0)::numeric AS q, COALESCE(SUM(quantity * unit_price_micros), 0)::numeric AS m`;
  const [r] = (await ex.execute(sql`
    SELECT count(*)::bigint AS n, ${money} FROM ${sql.raw(c.table)}
     WHERE ${sql.raw(c.tsColumn)} < ${cutoffIso}::timestamptz
       AND ${sql.raw(c.idColumn)} > ${after ?? ''}
  `)) as any[];
  return { rows: Number(r?.n ?? 0), quantity: Number(r?.q ?? 0), micros: Number(r?.m ?? 0) };
}

/**
 * ACCOUNTING PARITY. Every unit and every µ$ that left the table is in the file,
 * and the range this run covered is empty afterwards.
 *
 * Checked over the run's OWN range (cutoff plus the resume cursor), not over the
 * whole table: a concurrent sampler is writing new rows the entire time, and a
 * whole-table comparison would fail for a reason that has nothing to do with
 * this run.
 */
async function checkParity(
  ex: Executor, name: ClassName, cutoffIso: string, after: string | null,
  before: { rows: number; quantity: number; micros: number },
  trailer: ArchiveTrailer, deleted: number, problems: string[],
): Promise<ParityCheck> {
  const c = CLASSES[name];
  const [r] = (await ex.execute(sql`
    SELECT count(*)::bigint AS n FROM ${sql.raw(c.table)}
     WHERE ${sql.raw(c.tsColumn)} < ${cutoffIso}::timestamptz
       AND ${sql.raw(c.idColumn)} > ${after ?? ''}
       AND ${sql.raw(c.idColumn)} <= ${trailer.lastId ?? ''}
  `)) as any[];
  const remaining = Number(r?.n ?? 0);
  const p = [...problems];
  if (deleted !== trailer.rows) {
    p.push(`deleted ${deleted} rows but archived ${trailer.rows} — these must be equal, the delete is by archived id`);
  }
  if (remaining !== 0) {
    p.push(`${remaining} rows remain in the archived range — the delete did not cover what the file holds`);
  }
  if (before.rows < trailer.rows) {
    p.push(`the archive holds ${trailer.rows} rows but only ${before.rows} were in range before the run`);
  }
  if ((trailer.quantity ?? 0) !== before.quantity && before.rows === trailer.rows) {
    p.push(`archived quantity ${trailer.quantity} does not match the ${before.quantity} in range before the run`);
  }
  if ((trailer.micros ?? 0) !== before.micros && before.rows === trailer.rows) {
    p.push(`archived money ${trailer.micros} does not match the ${before.micros} in range before the run`);
  }
  return {
    ok: p.length === 0,
    beforeRows: before.rows, beforeQuantity: before.quantity, beforeMicros: before.micros,
    archivedRows: trailer.rows, archivedQuantity: trailer.quantity ?? 0, archivedMicros: trailer.micros ?? 0,
    remainingRows: remaining, problems: p,
  };
}

/**
 * Put an archive back.
 *
 * ON CONFLICT DO NOTHING, so restoring a file twice, or restoring one that
 * overlaps rows still present, is a no-op rather than a duplicate. The count
 * that comes back is what was actually inserted, which is what makes "the
 * archive is restorable" a demonstrated fact rather than an assumption.
 */
export async function restoreArchive(
  ex: Executor, text: string, opts: { batchSize?: number } = {},
): Promise<{ verify: ArchiveVerdict; inserted: number; presented: number }> {
  const verify = verifyArchive(text);
  if (!verify.ok || !verify.header) return { verify, inserted: 0, presented: 0 };
  const c = CLASSES[verify.header.class];
  const rows = archiveRows(text);
  const batchSize = Math.min(Math.max(1, opts.batchSize ?? 1_000), 10_000);
  let inserted = 0;
  for (let i = 0; i < rows.length; i += batchSize) {
    for (const row of rows.slice(i, i + batchSize)) {
      const cols = Object.keys(row);
      const res = (await ex.execute(sql`
        INSERT INTO ${sql.raw(c.table)} (${sql.raw(cols.map((k) => `"${k}"`).join(','))})
        VALUES (${sql.join(cols.map((k) => sql`${row[k] as any}`), sql`,`)})
        ON CONFLICT DO NOTHING
        RETURNING 1
      `)) as any[];
      inserted += res.length;
    }
  }
  return { verify, inserted, presented: rows.length };
}
