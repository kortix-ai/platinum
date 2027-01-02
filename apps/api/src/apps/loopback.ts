// Drive a mounted route in this process, as a given principal.
//
// Apps compose the real /v1/templates and /v1/sandboxes handlers, so scheduling,
// quota, billing and audit are exactly the API's own. The sub-app needs the
// API's own error handler: without it a refused body (a ZodError) came back as a
// bare 500 with no JSON, and the user read "build failed (500): unknown".

import { Hono } from 'hono';
import { apiOnError } from '../apiOnError';
import type { AuthCtx } from '../auth';
import { internalRequest } from '../internalRequest';

export type LoopbackResult = { status: number; body: any; retryAfterS: number | null };

export async function loopback(
  route: Hono<any>, auth: AuthCtx, method: string, path: string,
  /** `auditedBySender`: who sends it has its own record of it, so the route writes no audit row (internalRequest.ts). */
  opts: { body?: unknown; headers?: Record<string, string>; vars?: Record<string, unknown>; auditedBySender?: boolean } = {},
): Promise<LoopbackResult> {
  const app = new Hono();
  app.use('*', async (c: any, next) => {
    c.set('auth', auth);
    for (const [k, v] of Object.entries(opts.vars ?? {})) c.set(k, v);
    await next();
  });
  app.route('/', route);
  app.onError(apiOnError);
  const init: RequestInit = {
    method,
    headers: { ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}), ...opts.headers },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  };
  const res = await app.request(opts.auditedBySender ? internalRequest(path, init, auth, { auditedBySender: true }) : path, opts.auditedBySender ? undefined : init, { __auth: auth });
  const retry = Number(res.headers.get('retry-after'));
  return { status: res.status, body: await res.json().catch(() => ({})), retryAfterS: Number.isFinite(retry) && retry > 0 ? retry : null };
}

/** A refusal in words: the route's own message, with its detail when it has one. */
export function refusalText(r: LoopbackResult): string {
  const b = r.body ?? {};
  const msg = typeof b.error === 'string' && b.error ? b.error : `request refused (${r.status})`;
  return typeof b.detail === 'string' && b.detail ? `${msg}: ${b.detail}` : msg;
}
