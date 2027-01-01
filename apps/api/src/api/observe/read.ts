// What every route that reads an app's saved telemetry does first, and how it
// answers when the store cannot. The organization and the app are those of the
// row loadApp returned: never of the query, a cursor or the store.
import { rateCheck } from '../../rateLimit';
import { TelemetryUnavailable, TooBroad, TooMany, telemetryOn } from '../../telemetry/store';
import type { AppRow } from '../../apps/state';
import { gate, loadApp } from '../apps';

/** What a route over it takes and gives is in params.ts; it is to be had from here too. */
export * from './params';

/** Requests a second an organization makes of these routes, and how many at once after a quiet while. */
const RATE = { perS: 10, burst: 30 };

const refusal = (c: any, status: 400 | 404 | 429 | 503, code: string, error: string, retryAfterS?: number): Response => {
  if (retryAfterS) c.header('retry-after', String(retryAfterS));
  return c.json({ error, code }, status);
};

/** Answer with what `read` makes of the caller's own app. */
export async function observe<T extends object>(c: any, read: (app: AppRow, signal: AbortSignal) => Promise<T>): Promise<Response> {
  const g = gate(c); if (g) return g;
  const { app } = await loadApp(c);
  if (!app) return c.json({ error: 'app not found' }, 404);
  if (!telemetryOn()) return refusal(c, 404, 'telemetry_off', 'this installation keeps no logs or metrics of apps');
  return answer(c, app, (signal) => read(app, signal));
}

/** Answer with what `read` gets from the store, which there is, for the caller's own `app`. */
export async function answer<T extends object>(c: any, app: AppRow, read: (signal: AbortSignal) => Promise<T>): Promise<Response> {
  const rate = rateCheck(`observe:${app.orgId}`, RATE.perS, RATE.burst);
  if (!rate.ok) return refusal(c, 429, 'rate_limited', 'too many requests for logs and metrics', rate.retryAfterS);
  try { return c.json(await read(c.req.raw.signal)); }
  catch (e) {
    // Whoever asked is gone, and so is the query.
    if (c.req.raw.signal.aborted) return new Response(null, { status: 499 });
    if (e instanceof TooBroad) return refusal(c, e.status, e.code, e.message);
    if (e instanceof TooMany) return refusal(c, e.status, e.code, e.message, 1);
    if (e instanceof TelemetryUnavailable) return refusal(c, e.status, e.code, e.message, 5);
    throw e;
  }
}

/** Out of time, and not because whoever asked has left: to them that is a store that is too slow. */
export const late = (e: unknown, time: AbortSignal, signal: AbortSignal): unknown => (time.aborted && !signal.aborted ? new TelemetryUnavailable() : e);
export async function inTime<T>(time: AbortSignal, signal: AbortSignal, ask: () => Promise<T>): Promise<T> {
  try { return await ask(); } catch (e) { throw late(e, time, signal); }
}
