// What every route that reads an app's saved telemetry does first, and how it
// answers when the store cannot. The organization and the app are those of the
// row loadApp returned: never of the query, a cursor or the store.
import { z } from 'zod';
import { rateCheck } from '../../rateLimit';
import { TelemetryUnavailable, TooBroad, TooMany, telemetryOn } from '../../telemetry/store';
import type { AppRow } from '../../apps/state';
import { gate, loadApp } from '../apps';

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
  const rate = rateCheck(`observe:${app.orgId}`, RATE.perS, RATE.burst);
  if (!rate.ok) return refusal(c, 429, 'rate_limited', 'too many requests for logs and metrics', rate.retryAfterS);
  try { return c.json(await read(app, c.req.raw.signal)); }
  catch (e) {
    // Whoever asked is gone, and so is the query.
    if (c.req.raw.signal.aborted) return new Response(null, { status: 499 });
    if (e instanceof TooBroad) return refusal(c, e.status, e.code, e.message);
    if (e instanceof TooMany) return refusal(c, e.status, e.code, e.message, 1);
    if (e instanceof TelemetryUnavailable) return refusal(c, e.status, e.code, e.message, 5);
    throw e;
  }
}

const DAY_MS = 86_400_000;
/** Whole days before today that are kept: expiry drops a day late, and nothing older is shown meanwhile. */
export const KEPT_DAYS = { logs: 7, traces: 7, metrics: 31 };
export const keptSince = (what: keyof typeof KEPT_DAYS, now: number): number => Math.floor(now / DAY_MS) * DAY_MS - KEPT_DAYS[what] * DAY_MS;
export const nextDay = (now: number): number => (Math.floor(now / DAY_MS) + 1) * DAY_MS;

export const isoOf = (ms: number): string => new Date(ms).toISOString();

/** The parameters every such route takes; one it does not know is refused, so that a typo never shows unfiltered data. */
export const VmZ = z.string().regex(/^sbx_[0-9A-Za-z]{1,64}$/, 'a VM is sbx_…');
export const ReleaseZ = z.string().regex(/^[1-9]\d{0,8}$/, 'a release is its number').transform(Number);

/** A cursor: a place, made here and checked like any input. It gives no rights. */
export const sealCursor = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
export const cursorZ = <T extends z.ZodType>(of: T) => z.string().max(8192).transform((s, x): z.infer<T> => {
  let v: unknown;
  try { v = JSON.parse(Buffer.from(s, 'base64url').toString()); } catch { v = undefined; }
  const r = of.safeParse(v);
  if (r.success) return r.data;
  x.addIssue({ code: 'custom', message: 'not a cursor this API gave' });
  return z.NEVER;
});
