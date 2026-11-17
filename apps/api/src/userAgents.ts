export type UserAgentObservation = {
  rawUserAgent: string;
  firstSeen: number;
  lastSeen: number;
  observationCount: number;
};

type Options = {
  write: (rows: UserAgentObservation[]) => Promise<void>;
  maxUnique?: number;
  maxBytes?: number;
  batchSize?: number;
  intervalMs?: number;
  now?: () => number;
  novelPerHour?: number;
  novelBytesPerHour?: number;
  knownMax?: number;
  knownMaxBytes?: number;
};

// Counts retained string payload (UTF-16 plus its hex fingerprint), not total
// heap. The separate entry cap bounds Map/row/date overhead. In-flight rows
// consume BOTH budgets too; an outage cannot double the configured allowance.
const retainedBytes = (raw: string) => raw.length * 2 + 128;

const HOUR_MS = 3_600_000;

/** Best-effort aggregation: no database work on observe(), no raw-value logs.
 *
 * Every request is observed, anonymous ones included, and each value this
 * process has not written before becomes a new user_agents row. The pending
 * caps bound memory per flush, not the rate: before the novel budget, one
 * client cycling headers could insert 10,000 rows (up to 8 MiB) every two
 * seconds into the shared database. Values written before (the `known` set)
 * are always counted; only values never written by this process spend the
 * hourly novel budget. Prod adds ~100 new values a day across every process. */
export function createUserAgentCollector({
  write, maxUnique = 10_000, maxBytes = 8 * 1024 * 1024,
  batchSize = 250, intervalMs = 2_000, now = Date.now,
  novelPerHour = 1_000, novelBytesPerHour = 2 * 1024 * 1024,
  knownMax = 4_096, knownMaxBytes = 4 * 1024 * 1024,
}: Options) {
  const pending = new Map<string, UserAgentObservation>();
  const known = new Set<string>();
  let knownBytes = 0;
  let novelWindow = -1;
  let novelCount = 0;
  let novelBytes = 0;
  let entries = 0;
  let bytes = 0;
  let accepting = true;
  let timer: ReturnType<typeof setInterval> | null = null;
  let flight: Promise<void> | null = null;
  let observed = 0;
  let dropped = 0;
  let errors = 0;
  let written = 0n;

  function observe(raw: string | null): void {
    // Missing is not a header value. Explicitly empty headers ARE retained.
    if (raw === null) return;
    observed++;
    if (!accepting) { dropped++; return; }
    const previous = pending.get(raw);
    const at = now();
    if (previous) {
      previous.firstSeen = Math.min(previous.firstSeen, at);
      previous.lastSeen = Math.max(previous.lastSeen, at);
      previous.observationCount++;
      return;
    }
    const size = retainedBytes(raw);
    if (entries >= maxUnique || bytes + size > maxBytes) { dropped++; return; }
    if (!known.has(raw)) {
      const window = Math.floor(at / HOUR_MS);
      if (window !== novelWindow) { novelWindow = window; novelCount = 0; novelBytes = 0; }
      if (novelCount >= novelPerHour || novelBytes + size > novelBytesPerHour) { dropped++; return; }
      novelCount++;
      novelBytes += size;
    }
    pending.set(raw, {
      rawUserAgent: raw, firstSeen: at, lastSeen: at, observationCount: 1,
    });
    entries++;
    bytes += size;
    if (!timer && intervalMs > 0) {
      timer = setInterval(() => { void flush(); }, intervalMs);
      timer.unref?.();
    }
  }

  function release(row: UserAgentObservation) {
    entries--;
    bytes -= retainedBytes(row.rawUserAgent);
  }

  // A written value is free from then on. When the set is full it starts
  // over: the values seen again spend novel budget once more, nothing else.
  function remember(raw: string) {
    if (known.has(raw)) return;
    const size = retainedBytes(raw);
    if (size > knownMaxBytes) return;
    if (known.size >= knownMax || knownBytes + size > knownMaxBytes) { known.clear(); knownBytes = 0; }
    known.add(raw);
    knownBytes += size;
  }

  function flush(): Promise<void> {
    if (flight) return flight;
    if (!pending.size) return Promise.resolve();
    // Defer execution until flight is assigned, including synchronous writer
    // failures. Concurrent callers join the entire drain, not just one batch.
    flight = Promise.resolve().then(async () => {
      while (pending.size) {
        const batch: UserAgentObservation[] = [];
        for (const [raw, row] of pending) {
          pending.delete(raw);
          batch.push(row);
          if (batch.length >= batchSize) break;
        }
        try {
          await write(batch);
        } catch {
          // The DB error may contain the parameterized raw header; never log it.
          errors++;
          for (const row of batch) {
            const newer = pending.get(row.rawUserAgent);
            if (newer) {
              newer.firstSeen = Math.min(newer.firstSeen, row.firstSeen);
              newer.lastSeen = Math.max(newer.lastSeen, row.lastSeen);
              newer.observationCount += row.observationCount;
              release(row);
            } else {
              pending.set(row.rawUserAgent, row);
            }
          }
          return; // Retain within the same bounds; retry on the next timer tick.
        }
        for (const row of batch) { written += BigInt(row.observationCount); release(row); remember(row.rawUserAgent); }
      }
    }).finally(() => { flight = null; });
    return flight;
  }

  function stats() {
    return { observed, dropped, errors, written: written.toString(), retainedEntries: entries, retainedBytes: bytes };
  }

  async function drain(timeoutMs = 5_000) {
    accepting = false;
    if (timer) { clearInterval(timer); timer = null; }
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        flush(),
        new Promise<void>((resolve) => { deadline = setTimeout(resolve, timeoutMs); }),
      ]);
    } finally { clearTimeout(deadline); }
    return stats();
  }

  return { observe, flush, drain, stats };
}
