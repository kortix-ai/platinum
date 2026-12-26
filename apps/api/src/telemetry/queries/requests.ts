// What reads app_requests: rows of counters that add up, made unique by FINAL before anything is added (0001_apps.sql).
import type { Query } from '../queries';

/** WebSockets are no requests: only their bytes are traffic. */
const REQUEST = `kind != 'websocket'`;
/** Answered by us in the app's place, because it did not. */
const NO_ANSWER = `answered_by = 'platform' AND status IN (502, 503, 504)`;

export const REQUEST_QUERIES = {
  /** Requests, traffic and the latency histogram of an app, by steps of time. */
  requests_by_time: {
    sql: `SELECT toUInt32(intDiv(toUnixTimestamp(minute), {step:UInt32}) * {step:UInt32}) AS t_s,
  sumIf(requests, ${REQUEST}) AS n, sumIf(requests, ${REQUEST} AND status < 300) AS s2, sumIf(requests, ${REQUEST} AND status BETWEEN 300 AND 399) AS s3,
  sumIf(requests, ${REQUEST} AND status BETWEEN 400 AND 499) AS s4, sumIf(requests, ${REQUEST} AND status >= 500 AND NOT (${NO_ANSWER})) AS s5, sumIf(requests, ${REQUEST} AND ${NO_ANSWER}) AS no_answer,
  sumIf(requests, kind = 'wake') AS wakes, sum(bytes_in) AS received, sum(bytes_out) AS sent, sumMapIf(bucket, bucket_count, kind IN ('http', 'static')) AS latency
FROM app_requests FINAL
WHERE org_id = {org:String} AND app_id = {app:String} AND minute >= {since:DateTime('UTC')} AND minute < {until:DateTime('UTC')}
  AND ({vm:String} = '' OR sandbox_id = {vm:String}) AND ({release:UInt32} = 0 OR release = {release:UInt32})
GROUP BY t_s
ORDER BY t_s`,
  },
  /** Requests that were served and not counted, for want of room: a day's limit, or a moment's. */
  requests_capped: {
    sql: `SELECT toUnixTimestamp(min(minute)) AS first_s, toUnixTimestamp(max(minute)) AS last_s, toUnixTimestamp(maxIf(minute, endsWith(reason, '_day'))) AS last_day_s, sum(rows) AS left_out
FROM app_usage FINAL
WHERE org_id = {org:String} AND app_id = {app:String} AND minute >= {since:DateTime('UTC')} AND minute < {until:DateTime('UTC')} AND signal = 'requests' AND reason != 'stored' AND rows > 0`,
  },
} satisfies Record<string, Query>;
