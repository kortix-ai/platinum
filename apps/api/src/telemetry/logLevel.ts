// What a line of an app's log says about itself: how bad it is, and which
// request it belongs to. The one rule for both: the writer stores the answer,
// and the dashboard's own guess for a live log (apps/web lib/apps.ts lineTone)
// goes by the same words, which a test holds it to.

export type LogLevel = 'unknown' | 'debug' | 'info' | 'warn' | 'error';

const NAMED: Record<string, LogLevel> = {
  trace: 'debug', verbose: 'debug', debug: 'debug',
  info: 'info', information: 'info', notice: 'info',
  warn: 'warn', warning: 'warn',
  error: 'error', err: 'error', severe: 'error', critical: 'error', crit: 'error', alert: 'error', emergency: 'error', emerg: 'error', fatal: 'error', panic: 'error',
};
/** A level as a word, or as the number loggers write: 10 trace, 20 debug, 30 info, 40 warn, 50 error, 60 fatal. */
function named(v: unknown): LogLevel | null {
  if (typeof v === 'string') return NAMED[v.toLowerCase()] ?? null;
  if (typeof v !== 'number' || !(v >= 10 && v <= 100)) return null;
  return v >= 50 ? 'error' : v >= 40 ? 'warn' : v >= 30 ? 'info' : 'debug';
}
function byWords(line: string): LogLevel {
  if (/^\s*(==>|---)/.test(line)) return /fail|error/i.test(line) ? 'error' : 'unknown';
  if (/\b(error|fatal|panic|exception|traceback|failed)\b/i.test(line) && !/\b(0|no) (errors?|failed)\b/i.test(line)) return 'error';
  return /\b(warn|warning|deprecated)\b/i.test(line) ? 'warn' : 'unknown';
}
function asJson(line: string): Record<string, unknown> | null {
  if (!/^\s*\{/.test(line) || !/"(level|severity|trace_id|traceId)"/.test(line)) return null;
  try { return JSON.parse(line); } catch { return null; }
}
const traceId = (v: unknown): string => (typeof v === 'string' && /^[0-9a-f]{32}$/i.test(v) && !/^0+$/.test(v) ? v.toLowerCase() : '');

/** The level of a line and its trace id ('' = none). `line` is what is stored: what is left out of it says nothing here either. */
export function readLine(line: string): { level: LogLevel; trace: string } {
  const json = asJson(line);
  return {
    level: named(json?.level) ?? named(json?.severity) ?? byWords(line),
    trace: json ? traceId(json.trace_id) || traceId(json.traceId) : traceId(/\btrace_id=([0-9a-f]{32})(?![0-9a-z])/i.exec(line)?.[1]),
  };
}
