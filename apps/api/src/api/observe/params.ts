// What the routes over an app's saved telemetry take and give: how long it is kept, times, and cursors. It imports none
// of them, so that each can be loaded alone.
import { z } from 'zod';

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
