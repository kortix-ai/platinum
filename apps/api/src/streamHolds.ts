// ── RESPONSES THAT OUTLIVE THEIR HANDLER, AND THE DRAIN THAT WAITS FOR THEM ──
//
// server.ts counts a request as in flight until its handler RETURNS the
// Response. A streamed exec (api/sandboxes.ts streamExec) returns its 200 at
// once and keeps writing for up to 290 s, so a graceful shutdown that waited
// only on that count exited while the body was still open: the client got
// 200, some spaces and EOF (a JSON parse error, no `code`), and the call's
// audit row was never written.
//
// So such a response registers here for its lifetime (holdStream), and the
// drain (drainRequestsAndStreams, called by gracefulShutdown) waits for both
// counts within its existing deadline. STREAM_FINISH_LEAD_MS before that
// deadline it asks every stream still open to finish now: the stream writes a
// final JSON body saying the control plane restarted (`exec_interrupted`),
// records its audit row and releases its hold, so the process exits with every
// streamed caller holding a typed answer. A stream that ends on its own before
// then answers normally. The deadline itself is not lengthened.

/** How long before the drain deadline open streams are asked to finish. */
export const STREAM_FINISH_LEAD_MS = 2_000;

type Hold = { finish: () => void };
const holds = new Set<Hold>();
let finishing = false;

/**
 * Register a streamed response for its lifetime. `finish` is called at most
 * once, when the drain asks the stream to end now; it must write the stream's
 * final body and then call the returned release. Release is idempotent and
 * must run on every way the stream ends (its own end, the client cancelling).
 */
export function holdStream(finish: () => void): () => void {
  let asked = false;
  const hold: Hold = {
    finish: () => {
      if (asked) return;
      asked = true;
      try { finish(); } catch (e) { console.warn('[stream-holds] finish threw:', (e as Error)?.message ?? e); }
    },
  };
  holds.add(hold);
  if (finishing) queueMicrotask(hold.finish);
  return () => { holds.delete(hold); };
}

/** Streamed responses open now. */
export function streamHolds(): number { return holds.size; }

/** True once the drain has asked open streams to finish: a new one would be cut at once. */
export function streamsFinishing(): boolean { return finishing; }

/** Ask every open stream to finish now. Idempotent. */
export function finishStreams(): void {
  finishing = true;
  for (const h of [...holds]) h.finish();
}

/**
 * Wait until no request is in flight and no stream is open, or until
 * `deadline` (epoch ms). Asks the open streams to finish STREAM_FINISH_LEAD_MS
 * before it. Returns what was still open when it stopped waiting.
 */
export async function drainRequestsAndStreams(
  deadline: number,
  inFlight: () => number,
  sleep: (ms: number) => Promise<unknown> = (ms) => Bun.sleep(ms),
): Promise<{ inFlight: number; streams: number }> {
  while (Date.now() < deadline && (inFlight() > 0 || holds.size > 0)) {
    if (!finishing && holds.size > 0 && Date.now() >= deadline - STREAM_FINISH_LEAD_MS) finishStreams();
    await sleep(100);
  }
  return { inFlight: inFlight(), streams: holds.size };
}

/** Test hook. */
export function _resetStreamHoldsForTests(): void {
  holds.clear();
  finishing = false;
}
