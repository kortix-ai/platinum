// What reads app_usage: what was stored, and what was left out and why (0001_apps.sql). Its rows add up.
import type { Query } from '../queries';

export const USAGE_QUERIES = {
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
