// What reads app_usage: what was stored, and what was left out and why (0001_apps.sql). Its rows add up.
import type { Query } from '../queries';

export const USAGE_QUERIES = {
  /** What was stored of an app's telemetry and what was left out, by signal and reason, beside what its whole organization stored. */
  usage_by_signal: {
    sql: `SELECT toString(signal) AS kind, toString(reason) AS why, sumIf(rows, app_id = {app:String}) AS app_rows, sumIf(bytes, app_id = {app:String}) AS app_bytes, sum(rows) AS org_rows, sum(bytes) AS org_bytes,
  toUnixTimestamp(minIf(minute, app_id = {app:String})) AS first_s, toUnixTimestamp(maxIf(minute, app_id = {app:String})) AS last_s
FROM app_usage FINAL
WHERE org_id = {org:String} AND minute >= {since:DateTime('UTC')} AND minute < {until:DateTime('UTC')}
GROUP BY signal, reason
ORDER BY signal, reason`,
  },
  /** When some of an app's logs or requests were not stored, whatever the reason, by steps of time. Bytes alone, of requests that were counted, are none. */
  left_out_by_time: {
    sql: `SELECT toUInt32(intDiv(toUnixTimestamp(minute), {step:UInt32}) * {step:UInt32}) AS t_s, toUnixTimestamp(min(minute)) AS first_s, toUnixTimestamp(max(minute)) AS last_s,
  toUnixTimestamp(maxIf(minute, endsWith(reason, '_day'))) AS last_day_s, sum(rows) AS left_out
FROM app_usage FINAL
WHERE org_id = {org:String} AND app_id = {app:String} AND minute >= {since:DateTime('UTC')} AND minute < {until:DateTime('UTC')}
  AND toString(signal) = {signal:String} AND reason != 'stored' AND (rows > 0 OR bytes > 0 AND {signal:String} != 'requests')
GROUP BY t_s
ORDER BY t_s`,
  },
} satisfies Record<string, Query>;
