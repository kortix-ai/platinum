// The guest command one GET /:id/files/watch poll runs (sandboxes.ts).
//
// The watch is a polled watermark: a stamp file in /tmp, and every poll lists
// what under `path` is newer than it. The next watermark must be taken BEFORE
// the scan. The first version scanned and then touched the stamp, so a write
// that landed while find was running (or between find and the touch) ended up
// older than the new watermark without ever having been listed: its change
// event was lost for good. The giga check files.deep.watch_sse writes right
// after `ready`, during the first poll, and lost its event 3 times in 3 on the
// load lane (2026-10-27). With the stamp taken first, a write during the scan
// is either listed now or newer than the next watermark. What remains is a
// write inside the same filesystem timestamp tick as `touch next`.

const q = (s: string): string => "'" + s.replace(/'/g, "'\\''") + "'";

/**
 * One poll: take the next watermark, list paths newer than the current one
 * (one `mtime|type|path` line each), then make the next watermark current.
 * `-printf` is GNU-only and busybox `find` drops the line, so `stat -c` gives
 * type and mtime; pipe-delimited because %F is several words ('regular file').
 * `! -path` instead of `-not -path` for older busybox.
 */
export function watchPollScript(path: string, ref: string, next: string): string {
  return `touch ${q(next)}; `
    + `find ${q(path)} -newer ${q(ref)} ! -path ${q(ref)} ! -path ${q(next)} 2>/dev/null | head -500 `
    + `| while IFS= read -r p; do stat -c '%Y|%F|%n' "$p" 2>/dev/null; done; `
    + `mv -f ${q(next)} ${q(ref)}`;
}
