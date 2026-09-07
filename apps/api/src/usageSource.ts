import { sql } from 'drizzle-orm';

// THE ONE SOURCE OF METERED USAGE, for every reader that reports it.
//
// Legacy rows plus compact requests captured with the raw-row sink off. Dual
// mode reads only its raw rows, never both representations of the same usage.
//
// It lives in its own module rather than in billing.ts because billing.ts is
// mock.module'd wholesale by several route suites; a partial stub there does not
// carry this export, and importing it from billing.ts breaks those files at load
// with "Export named 'usageEvents' not found". Readers are spread across
// billing.ts, userSpendLimits.ts, api/admin.ts and server.ts, and a reader left
// on raw `billing_events` reports zero requests once the raw-row sink is off —
// two readers disagreeing about one user's spend is worse than either number
// alone. So the fragment must be importable without dragging billing.ts in.
export const usageEvents = sql`(SELECT org_id, sandbox_id, user_id, event_type, size_class,
    quantity, unit_price_micros, ts FROM billing_events
  UNION ALL SELECT org_id, sandbox_id, user_id, 'sandbox.requests', 'requests',
    quantity, unit_price_micros, ts FROM billing_request_watermarks
    WHERE NOT rows_enabled)`;
