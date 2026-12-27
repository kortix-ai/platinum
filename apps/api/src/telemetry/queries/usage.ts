// What reads app_usage: what was stored, and what was left out and why (0001_apps.sql). Its rows add up.
import type { Query } from '../queries';

export const USAGE_QUERIES = {
  /**
   * When some of an app's logs or requests were not stored, whatever the reason: from the first to the last of minutes that
   * follow each other, however long a step of a chart is. At most `most` times: past that those with the shortest gaps
   * between them are one. Bytes alone, of requests that were counted, are none.
   */
  left_out_by_time: {
    sql: `SELECT min(m) AS first_s, max(m) AS last_s, max(day_m) AS last_day_s, sum(n) AS left_out
FROM (
  SELECT m, day_m, n, sum(gap > 60 AND place <= {most:UInt32}) OVER (ORDER BY m) AS part
  FROM (
    SELECT m, day_m, n, gap, row_number() OVER (ORDER BY gap DESC, m) AS place
    FROM (
      SELECT m, day_m, n, m - lagInFrame(m) OVER (ORDER BY m ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS gap
      FROM (
        SELECT toInt64(toUnixTimestamp(minute)) AS m, if(max(endsWith(reason, '_day')), m, 0) AS day_m, sum(rows) AS n
        FROM app_usage FINAL
        WHERE org_id = {org:String} AND app_id = {app:String} AND minute >= {since:DateTime('UTC')} AND minute < {until:DateTime('UTC')}
          AND toString(signal) = {signal:String} AND reason != 'stored' AND (rows > 0 OR bytes > 0 AND {signal:String} != 'requests')
        GROUP BY minute
      )
    )
  )
)
GROUP BY part
ORDER BY first_s`,
  },
} satisfies Record<string, Query>;
