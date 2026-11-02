// How fast a process-output tail reads the guest's ring buffer.
//
// Shared by the two loops that tail a managed process: the native SSE route
// (GET /v1/sandboxes/:id/processes/:handle/stream) and the compat tail behind
// e2b/Daytona streams (compat/core/processService.ts tailProcess).
//
// THE BUG THIS REPLACES (giga L7, twin 2026-10-17, Dev 2026-10-18). Both loops
// read at most 64 KiB per stream per poll and then slept a fixed 100 ms. That is
// a hard ceiling of 64 KiB / (100 ms + one RPC) ~= 640 KB/s per stream. The
// guest keeps output in a 256 KiB ring that never blocks the writer
// (invm-agent procmgr.go procRing.Write), so a process writing faster than the
// ceiling filled the ring in under a second and from then on the guest evicted
// the oldest bytes before the tail could read them. Measured: 16 streams at
// 1 MB/s on the twin delivered 38.5 of 60 MB each (36% dropped); one stream on
// Dev at 1 MB/s delivered 13.2 of 20 MB, at 2 MB/s 13.4 of 40 MB. Every frame
// was exactly 65,536 bytes: the tail, not the guest, was the bottleneck.
//
// THE PACE NOW:
//   * one read asks for up to PROC_TAIL_WINDOW (1 MiB) per stream, which is
//     more than the whole default ring, so a reader that fell behind catches up
//     in one round trip instead of 64 KiB at a time;
//   * a read that came back FULL means more is waiting: read again at once;
//   * otherwise the next read is timed for when ~PROC_TAIL_TARGET_BYTES will
//     have piled up at the rate just observed, between PROC_TAIL_FLOOR_MS and
//     PROC_TAIL_MIN_MS. A stream under 640 KB/s polls exactly as before (every
//     100 ms); only a faster one polls sooner, in proportion to its rate;
//   * a quiet stream decays 1.5x per empty read to PROC_TAIL_MAX_MS, starting
//     from the second empty read in a row.
//
// What it costs: a 1 MB/s stream reads ~13 times a second instead of 10. The
// floor holds one stream to <= 40 reads/s, and every read still spends the
// sandbox's RPC budget (execFlood) like an /exec does. A stream the budget
// refuses asks again after the floor, not after a second, so when several fast
// streams share a sandbox they read less often and take more per read instead
// of sleeping while the ring overflows.
//
// What it does not fix: the ring is still bounded and still never blocks the
// writer, by design (an unread chatty process must cost bytes, never guest RAM).
// A quiet stream's poll interval decays to 1 s, so a process that is silent for
// a few seconds and then writes more than 256 KiB inside that one interval still
// loses the overflow, and so does a reader whose client cannot keep up. Both are
// reported to the caller as `dropped`, never silently.

/** Bytes asked for per stream per read. The guest caps a read at 4 MiB and holds
 *  256 KiB per stream by default (PT_PROC_BUF_BYTES), so 1 MiB empties a default
 *  ring in one read while keeping a reply frame (base64, two streams) under
 *  3 MiB. */
export const PROC_TAIL_WINDOW = 1024 * 1024;

/** Read again before about this much can pile up: a quarter of the default ring,
 *  which leaves three quarters of it for a slow round trip or a stalled loop. */
export const PROC_TAIL_TARGET_BYTES = 64 * 1024;

/** Fastest poll of a stream that is pouring output. Bounds one stream to ~40
 *  reads/s, under the 50/s per-sandbox RPC budget with room for the stdin
 *  writes that usually come with it. */
export const PROC_TAIL_FLOOR_MS = 25;

/** Slowest poll while output is flowing: where a scrolling log stops reading as
 *  "polled" to a human. */
export const PROC_TAIL_MIN_MS = 100;

/** Slowest poll of a quiet stream: an idle overnight process costs one RPC a
 *  second, not ten. */
export const PROC_TAIL_MAX_MS = 1000;

/** How long to wait before the next read.
 *
 *  `stdout`/`stderr` are the byte counts the read just returned, `window` the
 *  limit it asked for, `sinceLastReadMs` the time since the previous read
 *  returned (the span those bytes accumulated over), `quietReads` how many reads
 *  in a row, this one included, came back empty.
 *
 *  The FIRST empty read still waits only the flowing interval: it is usually the
 *  read that raced a process that had not printed yet, and stretching it to
 *  150 ms let a 2 MB/s process overflow the ring before the second read. */
export function nextTailNapMs(o: {
  stdout: number; stderr: number; window: number; sinceLastReadMs: number; quietReads: number;
}): number {
  const most = Math.max(o.stdout, o.stderr);
  if (most === 0) {
    const decay = Math.pow(1.5, Math.max(0, o.quietReads - 1));
    return Math.min(Math.round(PROC_TAIL_MIN_MS * decay), PROC_TAIL_MAX_MS);
  }
  // The guest stopped at the window, not at the end of what it holds.
  if (most >= o.window) return 0;
  const bytesPerMs = most / Math.max(1, o.sinceLastReadMs);
  const due = Math.round(PROC_TAIL_TARGET_BYTES / bytesPerMs);
  return Math.max(PROC_TAIL_FLOOR_MS, Math.min(PROC_TAIL_MIN_MS, due));
}
