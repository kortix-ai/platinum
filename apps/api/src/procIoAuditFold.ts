// stdin and resize arrive at keystroke rate, and one audit row per call was 96%
// of every audit write on prod: 199.8 rows/s from one org's interactive agents
// (2026-10-18). The lossy buffer batched them, but each was still a row in the
// largest table, and that saturated the database every request shares (503s and
// 60 s creates for every org). Now one row per process and action per window,
// carrying how many calls the previous window folded. The first call of a window
// writes at once, so a process that is used at all is always on the record.
export const PROC_IO_AUDIT_WINDOW_MS = 60_000;
export const PROC_IO_AUDIT_MAX_KEYS = 50_000;

// replica-local: a fold counter per (action, sandbox, handle). Another replica
// folds its own calls and writes its own row per window, so the record is at
// most one row per replica per window, never zero for a used process.
const fold = new Map<string, { at: number; folded: number }>();

/**
 * Whether this call writes an audit row. Null folds it into the open window;
 * otherwise the row carries how many calls the previous window folded.
 */
export function procIoAuditRow(action: string, sbxId: string, handle: string, now = Date.now()): { callsSinceLastRow: number } | null {
  const key = `${action}:${sbxId}:${handle}`;
  const prev = fold.get(key);
  if (prev && now - prev.at < PROC_IO_AUDIT_WINDOW_MS) {
    prev.folded += 1;
    return null;
  }
  if (!prev && fold.size >= PROC_IO_AUDIT_MAX_KEYS) {
    for (const [k, v] of fold) if (now - v.at >= PROC_IO_AUDIT_WINDOW_MS) fold.delete(k);
    const oldest = fold.keys().next();
    if (fold.size >= PROC_IO_AUDIT_MAX_KEYS && !oldest.done) fold.delete(oldest.value);
  }
  fold.delete(key);
  fold.set(key, { at: now, folded: 0 });
  return { callsSinceLastRow: prev?.folded ?? 0 };
}

/**
 * procIoAuditRow for a request. The fold is this call's audit decision, so the
 * request is marked audited even when no row is written. Without the mark,
 * auditSafetyNet records every folded call as an unaudited_mutation: one row per
 * call again, the flood this file exists to stop (prod, 2026-10-18 14:50Z, 124k
 * rows from one org in 9 minutes).
 */
export function procIoAuditRowFor(c: { set(key: 'audited', value: true): void }, action: string, sbxId: string, handle: string): { callsSinceLastRow: number } | null {
  c.set('audited', true);
  return procIoAuditRow(action, sbxId, handle);
}

/** Test-only. */
export function __resetProcIoAuditFoldForTests(): void { fold.clear(); }
export function __procIoAuditFoldSizeForTests(): number { return fold.size; }
