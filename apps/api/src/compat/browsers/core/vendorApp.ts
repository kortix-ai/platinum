// The Hono app every browser vendor mounts: the vendor's credential header, one Platinum
// authentication, one charge against the org's write budget per mutating call, the per-caller
// BrowserBackend on the context, and every error in the vendor's own envelope.
//
// A vendor's routes call c.get('backend') and throw BrowserCompatError; a path the vendor serves
// that this layer does not answers 501 in the vendor's envelope (with x-should-retry: false, so a
// Stainless SDK raises it at once instead of retrying a 5xx), never a false success.

import { Hono } from 'hono';
import { JsonBodyTooLargeError, readTextCapped } from '../../../jsonBodyCap';
import { scopeAllows } from '../../../scopes';
import { BrowserCompatError, NativeFieldUnsupported, reasonPhrase } from './errors';
import type { AuthCtx, BrowserBackend } from './types';

export type VendorSpec = {
  /** The path segment and flag name: /compat/<vendor>. */
  vendor: string;
  /** How the vendor names itself in messages. */
  label: string;
  /** Lower-case header names its SDK sends the API key in, in order; `Authorization: Bearer`
   *  is accepted after them, so a caller that sets the "wrong" one still authenticates. */
  tokenHeaders: string[];
  /** The vendor's error body for an error. */
  envelope: (e: BrowserCompatError) => unknown;
  /** The status the vendor answers an error with, when it is not the error's own (Browser Use
   *  answers a request it cannot take with FastAPI's 422, not 400). */
  status?: (e: BrowserCompatError) => number;
};

export type VendorDeps = {
  /** The Platinum identity for a raw key (compat/core/auth.ts authenticateCompatToken), or null.
   *  A throw (auth lane overloaded, database down) answers 503, never 401. */
  authenticate: (req: Request, token: string) => Promise<AuthCtx | null>;
  /** The backend that acts for this caller (native.ts nativeBackend in production). */
  backend: (auth: AuthCtx, token: string, req: Request) => BrowserBackend;
  /** One charge per mutating vendor call against the org's write budget (writeLimit.ts): the
   *  in-process native calls are exempt, as the volume S3 API's are. Returns the seconds to wait
   *  when refused, else null. */
  chargeWrite?: (auth: AuthCtx, method: string) => number | null;
  /** Keeps the vendor connection open through a long call (create, release): returns the restore. */
  hold?: (c: any) => (failed: boolean) => void;
  /** A create naming a Platinum region another control plane serves goes there whole, as the
   *  vendor request it is (core/regionForward.ts): its bookkeeping metadata may only be set by the
   *  compat layer in-process, so the owning region's layer must make it. Null: made here. */
  regionForward?: (req: Request, region: string, body: string) => Promise<Response | null>;
};

export type VendorVars = { auth: AuthCtx; backend: BrowserBackend; token: string; rawBody?: string };
export type VendorApp = Hono<{ Variables: VendorVars }>;

export function vendorToken(req: Request, headers: string[]): string | undefined {
  for (const h of headers) {
    const v = req.headers.get(h)?.trim();
    if (v) return v;
  }
  const a = req.headers.get('authorization')?.trim();
  return a?.startsWith('Bearer ') ? a.substring(7).trim() || undefined : undefined;
}

export function respondError(c: any, spec: VendorSpec, e: BrowserCompatError): Response {
  const headers: Record<string, string> = {};
  if (e.retryAfterS) headers['retry-after'] = String(Math.ceil(e.retryAfterS));
  // A 501, or an error after the work was done, is final: a Stainless SDK retries every 5xx
  // unless told not to, and a retried release would find the browser gone and report a success.
  if (e.status === 501 || e.final) headers['x-should-retry'] = 'false';
  return c.json(spec.envelope(e), (spec.status?.(e) ?? e.status) as any, headers);
}

/** The app with auth, backend and error handling in place; the vendor adds its routes, then
 *  calls finish() so every other path answers 501. */
export function vendorApp(spec: VendorSpec, deps: VendorDeps): { app: VendorApp; finish: () => VendorApp } {
  const app: VendorApp = new Hono<{ Variables: VendorVars }>();

  app.onError((err, c) => {
    if (err instanceof BrowserCompatError) return respondError(c, spec, err);
    if (err instanceof NativeFieldUnsupported) {
      // A vendor router names its own field before this; reaching here is a field it forgot.
      return respondError(c, spec, new BrowserCompatError(400, `not supported by this Platinum deployment yet: ${err.fields.join(', ')}`, { code: 'unsupported_parameter' }));
    }
    console.warn(`[compat-${spec.vendor}] ${c.req.method} ${new URL(c.req.url).pathname}: ${(err as Error)?.stack ?? err}`);
    return respondError(c, spec, new BrowserCompatError(500, 'internal error', { code: 'internal_error' }));
  });

  app.use('*', async (c, next) => {
    const token = vendorToken(c.req.raw, spec.tokenHeaders);
    const header = spec.tokenHeaders[0] ?? 'authorization';
    if (!token) {
      return respondError(c, spec, new BrowserCompatError(401, `missing API key: send your Platinum API key (pt_live_…) in the ${header} header, as the ${spec.label} SDK does`, { code: 'unauthorized' }));
    }
    let auth: AuthCtx | null;
    try { auth = await deps.authenticate(c.req.raw, token); }
    catch {
      return respondError(c, spec, new BrowserCompatError(503, 'the API key could not be checked right now; retry shortly', { code: 'auth_unavailable', retryAfterS: 2 }));
    }
    if (!auth) return respondError(c, spec, new BrowserCompatError(401, 'invalid API key: use a Platinum API key (pt_live_…)', { code: 'unauthorized' }));
    // An organization's own credential only. The operator token reads every organization's
    // browsers (orgScope is true for it) and is exempt from the write budget: through a vendor
    // surface, Steel's release-all would end every organization's sessions.
    if (auth.role !== 'org') {
      return respondError(c, spec, new BrowserCompatError(403, 'this surface takes an organization API key (pt_live_…), not an operator credential', { code: 'operator_credential_refused' }));
    }
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      // Every mutating vendor call is a browsers:write action. Refused here, before any charge or
      // native call: a read-only key must not walk the org's sessions (a bulk release) or spend
      // its shared write budget on calls the native API would refuse one by one.
      if (!canWrite(auth)) return respondError(c, spec, writeScopeNeeded(`${c.req.method} on the ${spec.label} API`));
      const wait = deps.chargeWrite ? deps.chargeWrite(auth, c.req.method) : null;
      if (wait !== null) return respondError(c, spec, overBudget(wait));
    }
    c.set('auth', auth);
    c.set('token', token);
    c.set('backend', deps.backend(auth, token, c.req.raw));
    await next();
  });

  const finish = () => {
    app.all('*', (c) => respondError(c, spec, new BrowserCompatError(501,
      `${c.req.method} ${new URL(c.req.url).pathname.replace(/^.*?\/v1\//, '/v1/')} is not supported by Platinum's ${spec.label} compatibility`,
      { code: 'not_implemented' })));
    return app;
  };
  return { app, finish };
}

/** A vendor request body is a few hundred bytes of settings: read at most this much. */
export const BODY_MAX_BYTES = 1024 * 1024;

/** The request's JSON body; an empty body is undefined. A body that is not JSON is the vendor's
 *  400, one over BODY_MAX_BYTES its 413 (read no further than the cap). */
export async function jsonBody(c: any): Promise<unknown> {
  let text: string;
  try { text = await readTextCapped(c.req.raw, BODY_MAX_BYTES); }
  catch (e) {
    if (e instanceof JsonBodyTooLargeError) throw new BrowserCompatError(413, `the request body is over ${BODY_MAX_BYTES} bytes`, { code: 'payload_too_large' });
    throw e;
  }
  c.set('rawBody', text);
  if (!text.trim()) return undefined;
  try { return JSON.parse(text); }
  catch { throw new BrowserCompatError(400, 'the request body is not valid JSON', { code: 'bad_request' }); }
}

/** Whether the caller may mint a CDP URL or live link (a browsers:write action natively). */
export function canWrite(auth: AuthCtx): boolean {
  return !Array.isArray(auth.scopes) || scopeAllows(auth.scopes, 'browsers', 'write');
}

export const writeScopeNeeded = (what = 'minting a live view URL') =>
  new BrowserCompatError(403, `this API key is not authorized for browsers:write, which ${what} needs`, { code: 'insufficient_scope' });

/**
 * A read that costs more than a native read is charged as one write: a mint (a CDP URL or a live
 * link, each an audited native write), or each native page past the first of a list walk.
 * Returns the seconds to wait when the org is over its write budget, else null. A read that only
 * would have minted skips the URL instead of failing.
 */
export function readCharge(c: any, deps: VendorDeps): number | null {
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return null;   // charged by the middleware
  return deps.chargeWrite ? deps.chargeWrite(c.get('auth'), 'POST') : null;
}

/** One more write charged within a mutating call (each session past the first of a release-all). */
export function extraCharge(c: any, deps: VendorDeps): number | null {
  return deps.chargeWrite ? deps.chargeWrite(c.get('auth'), 'POST') : null;
}

/** A list walk's chargePage: each native page past the first, whatever the vendor call's method
 *  (a walk inside a mutating call, such as a bulk release, is not covered by its one charge),
 *  or 429 once over budget. */
export const pageCharge = (c: any, deps: VendorDeps) => () => {
  const wait = extraCharge(c, deps);
  if (wait !== null) throw overBudget(wait);
};

export const overBudget = (wait: number) =>
  new BrowserCompatError(429, 'too many write requests for this organization; retry shortly', { code: 'rate_limited', retryAfterS: wait });

/** Holds the connection open through `fn` when the deployment can (deps.hold). */
export async function held<T>(c: any, deps: VendorDeps, fn: () => Promise<T>): Promise<T> {
  const restore = deps.hold?.(c);
  try { return await fn(); } finally { restore?.(false); }
}

export { reasonPhrase };

/**
 * A page-numbered vendor list that read its scan cap (session.ts SCAN_MAX): the page is answered
 * while it lies within the rows read, with X-Pt-List-Capped naming the cap; a page past them is
 * refused, never answered empty as if the list ended there.
 */
export function capNote(c: any, kept: number, page: number, size: number, what: string, cap: number, param = 'page'): void {
  if (page > 1 && (page - 1) * size >= kept) {
    throw new BrowserCompatError(400, `${param} is past the newest ${cap} ${what} this list reads; narrow it with filters`, { code: 'bad_request', param });
  }
  c.header('X-Pt-List-Capped', String(cap));
}
