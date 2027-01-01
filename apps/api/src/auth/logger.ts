// better-auth's logger, as this app configures it (auth/index.ts `logger`).
//
// Left at its default, better-auth writes its message verbatim, plus every extra
// argument as its own console argument. Several messages carry what the caller
// sent: the origin check logs `Invalid callbackURL: <url>` for any untrusted
// callbackURL, redirectTo or origin, before any session exists. A URL is up to
// the 1 MiB /api/auth body cap, and better-auth parses it from the body, where
// a newline is just a character: one unauthenticated request wrote a 1 MiB line,
// or a second, forged, line into the journal (journald splits on LF; ESC drives
// a reader's terminal).
//
// So: warn and error only (the default level), every control character replaced
// with U+FFFD (visible, like the [req] access log's scrub in server.ts), each
// line clipped to AUTH_LOG_MAX_CHARS, and the extra arguments dropped, except
// an Error's name and message, which are folded into the clipped line.

/** Longest message, after the `[bauth] LEVEL` prefix, one better-auth log line keeps. */
export const AUTH_LOG_MAX_CHARS = 300;

// C0 (CR, LF, TAB, ESC, NUL…), DEL and C1 (whose CSI some terminals honour).
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

function part(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (v instanceof Error) return `${v.name}: ${v.message}`;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return null;
}

/** One log line's text: the message and any Error arguments, clipped, then scrubbed. */
export function authLogText(message: unknown, args: readonly unknown[] = []): string {
  const parts = [part(message) ?? '[non-text message]'];
  for (const a of args) if (a instanceof Error) parts.push(part(a)!);
  const raw = parts.join(' ');
  // Clip before scrubbing: every replacement is one code unit for one, so the
  // order cannot move the cap, and the regex never walks a 1 MiB string.
  const clipped = raw.length > AUTH_LOG_MAX_CHARS ? raw.slice(0, AUTH_LOG_MAX_CHARS) + '…' : raw;
  return clipped.replace(CONTROL, '�');
}

type Level = 'debug' | 'info' | 'warn' | 'error';

export const authLogger = {
  level: 'warn' as const,
  log(level: Level, message: string, ...args: unknown[]): void {
    const line = `[bauth] ${level.toUpperCase()} ${authLogText(message, args)}`;
    if (level === 'error') console.error(line);
    else console.warn(line);
  },
};
