// GET /v1/apps/:id/telemetry: how long an app's logs and metrics are kept, how much of today's limits it has used, and
// what was left out and why.
import { z } from 'zod';
import type { AppRow } from '../../apps/state';
import { boundApp } from '../../appScope';
import { type Allowance, DAY } from '../../telemetry/limits';
import { query } from '../../telemetry/store';
import { KEPT_DAYS, isoOf, keptSince, nextDay } from './params';
import { inTime, observe } from './read';

const MIN = 60;
/** For everything one answer asks the store. */
const READ_MS = 4_000;
const DAY_MS = 86_400_000;
/** Each signal, and how long it is kept. */
const SIGNALS = { logs: 'logs', requests: 'metrics', samples: 'metrics' } as const;

export type Kept = {
  signal: keyof typeof SIGNALS;
  kept_days: number; kept_since: string;
  /** Stored since `day.since`: of this app, and of all apps of the organization, which share a limit too: not for a key that is bound to this app. */
  stored: { app: Allowance; org?: Allowance };
  /** What a day may hold. */
  limit: { app: Allowance; org: Allowance };
  /** Of this app since `day.since`, the most bytes first. Rows is 0 for text that was passed over unread. */
  left_out: Array<{ reason: string; since: string; until: string; rows: number; bytes: number }>;
  /** Over a limit of the day: the rest of it is stored only in part, or not at all, until then. */
  resumes_at: string | null;
};
export type AppTelemetry = { day: { since: string; until: string }; signals: Kept[] };
type Used = { kind: string; why: string; app_rows: number; app_bytes: number; org_rows: number; org_bytes: number; first_s: number; last_s: number };

async function usage(app: AppRow, signal: AbortSignal, ofOrg: boolean): Promise<AppTelemetry> {
  const now = Date.now(), until = nextDay(now), since = until - DAY_MS, time = AbortSignal.timeout(READ_MS);
  const rows = await inTime(time, signal, () => query<Used>(app.orgId, 'usage_by_signal', { app: app.id, since: new Date(since), until: new Date(until) }, { signal: AbortSignal.any([signal, time]) }));
  return {
    day: { since: isoOf(since), until: isoOf(until) },
    signals: (Object.keys(SIGNALS) as Kept['signal'][]).map((s) => {
      const of = rows.filter((r) => r.kind === s), stored = of.find((r) => r.why === 'stored');
      const left = of.filter((r) => r.why !== 'stored' && (r.app_rows || r.app_bytes)).sort((a, b) => b.app_bytes - a.app_bytes);
      return {
        signal: s, kept_days: KEPT_DAYS[SIGNALS[s]], kept_since: isoOf(keptSince(SIGNALS[s], now)),
        stored: { app: { rows: stored?.app_rows ?? 0, bytes: stored?.app_bytes ?? 0 }, ...(ofOrg ? { org: { rows: stored?.org_rows ?? 0, bytes: stored?.org_bytes ?? 0 } } : {}) },
        limit: DAY[s],
        left_out: left.map((r) => ({ reason: r.why, since: isoOf(r.first_s * 1000), until: isoOf((r.last_s + MIN) * 1000), rows: r.app_rows, bytes: r.app_bytes })),
        resumes_at: left.some((r) => r.why.endsWith('_day')) ? isoOf(until) : null,
      };
    }),
  };
}

const Asked = z.strictObject({});
export const appTelemetry = (c: any): Promise<Response> => observe(c, (app, signal) => { Asked.parse(c.req.query()); return usage(app, signal, !boundApp(c.get('auth').scopes)); });
