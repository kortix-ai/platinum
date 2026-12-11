// [req-err]: a failed mutation's error code, on its own line after its [req] line.
//
// 2026-12-10 16:00 to 2026-12-11 10:2x, every Kortix Dev sandbox create in
// us-east answered 404 while global-table replication into the region was down
// (docs/multi-region-db.md, "Replication is down"). The access log said only
// `[req] POST /v1/sandboxes 404 40ms org:...`. The create route has four
// different 404s (template, parent, volumes off, exclusive mounts off), and only
// one of them is audited, so which global row the region was missing is still
// unknown. The response body named it, and nothing kept the body.
//
// ensureErrorCode (apiError.ts) already parses every 4xx/5xx JSON body to give
// it a code. It hands the parsed code and error here (noteReqErr). The access
// log then writes them synchronously, with no second read of the body. The
// [req] line keeps its exact shape, because scripts and evidence commands read
// it by field position.
//
// Which failures get a line: mutations (not GET/HEAD/OPTIONS) under /v1/, never
// a 401 (the pre-auth flood), and nothing ensureErrorCode never saw: the load
// shed's 503s answer before it, and a route miss is plain text. The `error` text
// can carry personal data (the auth routes put an email in it) and
// caller-chosen names, so it is logged only for the resource routes in
// MESSAGE_ROUTES, scrubbed and capped. Everywhere else the line has the code alone.

export const REQ_ERR_KEY = 'reqErr';
export interface ReqErr { code: string | null; error: string | null }

const CODE_MAX = 64;
const ERROR_MAX = 100;
const QUIET_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const MESSAGE_ROUTES = /^\/v1\/(sandboxes|volumes|templates|browsers|snapshots)(\/|$)/;

const scrub = (v: string) => v.replace(/[\u0000-\u001f\u007f]/g, '�');

/** Pure. The loggable code and error of a parsed JSON error body. */
export function reqErrFields(body: unknown): ReqErr {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { code: null, error: null };
  const b = body as Record<string, unknown>;
  // Our envelope is {error: string, code}; inference answers OpenAI's {error: {message, code}}.
  const nested = b.error && typeof b.error === 'object' ? b.error as Record<string, unknown> : null;
  const rawCode = b.code ?? nested?.code;
  const rawError = typeof b.error === 'string' ? b.error : nested?.message ?? b.message;
  const code = typeof rawCode === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(rawCode) ? rawCode.slice(0, CODE_MAX) : null;
  const error = typeof rawError === 'string' && rawError.length > 0
    ? (() => { const s = scrub(rawError).replace(/\s+/g, ' '); return s.length > ERROR_MAX ? s.slice(0, ERROR_MAX) + '…' : s; })()
    : null;
  return { code, error };
}

/** ensureErrorCode's hand-off: remember what this response's body said. Never throws. */
export function noteReqErr(c: { set?: (k: string, v: unknown) => void }, body: unknown): void {
  try { c.set?.(REQ_ERR_KEY, reqErrFields(body)); } catch { /* logging must never break a response */ }
}

/**
 * Pure. The [req-err] line, or null. `method` and `path` are the [req] line's
 * own, already scrubbed and capped; `rec` is what noteReqErr kept.
 */
export function reqErrLine(method: string, path: string, status: number, who: string, rec: ReqErr | undefined): string | null {
  if (!rec || status < 400 || status === 401 || QUIET_METHODS.has(method.toUpperCase())) return null;
  if (!path.startsWith('/v1/')) return null;
  const error = MESSAGE_ROUTES.test(path) ? rec.error : null;
  if (!rec.code && !error) return null;
  return `[req-err] ${method} ${path} ${status} code:${rec.code ?? '-'} ${who}${error ? ` error:${error}` : ''}`;
}
