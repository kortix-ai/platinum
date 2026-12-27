// What reads app_spans. A request is an entry span, and is listed by when it began, on the app's clock. `received`, ours,
// is what the table is divided by: a span comes up to a day after it began, or ten minutes before by a clock that is ahead.
import type { Query } from '../queries';

const OF_APP = `org_id = {org:String} AND app_id = {app:String} AND received >= {received_from:DateTime('UTC')} AND received < {received_until:DateTime('UTC')}`;
/** In the range asked for. Written against the bare column, so that only its part of the table is read. */
const IN_RANGE = `started >= {since:DateTime64(3, 'UTC')} AND started <= {until:DateTime64(3, 'UTC')}`;
/** What a caller asked for; an empty value asks for nothing. */
const OF_VM = `({vm:String} = '' OR sandbox_id = {vm:String}) AND ({release:UInt32} = 0 OR release = {release:UInt32})`;
const FAILED = '(error OR status >= 500)';
const ASKED = `${OF_VM} AND ({route:String} = '' OR route = {route:String}) AND duration_us >= {min_us:UInt64} AND ({errors:UInt8} = 0 OR ${FAILED})`;
const REQUEST = `started AS began, toUnixTimestamp64Micro(started) AS at_us, trace_id AS trace, span_id AS span, name AS title, route AS way, status AS answer, duration_us AS took,
  ${FAILED} AS failed, sandbox_id AS vm, release AS release_seq`;
const PLACE = `fromUnixTimestamp64Micro({at_us:Int64}, 'UTC'), {at_trace:String}, {at_span:String}`;

export const TRACE_QUERIES = {
  /**
   * The newest requests before a place in the list. Among them, traces whose first span is still to come: a request that is
   * not over, or whose VM never got to say so. One that began outside of any request (a timer) is neither.
   */
  traces_new: {
    sql: `SELECT * FROM (
  SELECT ${REQUEST}, false AS open_still
  FROM app_spans FINAL
  WHERE ${OF_APP} AND entry = true AND ${IN_RANGE} AND ${ASKED}
  UNION ALL
  SELECT min(started) AS began, toUnixTimestamp64Micro(began) AS at_us, trace_id AS trace, argMin(span_id, (started, span_id)) AS span, '' AS title, '' AS way, 0 AS answer, 0 AS took,
    max(error) AS failed, argMin(sandbox_id, started) AS vm, argMin(release, started) AS release_seq, true AS open_still
  FROM app_spans FINAL
  WHERE ${OF_APP} AND entry = false AND ${IN_RANGE} AND ${OF_VM} AND {with_open:UInt8} = 1
    AND trace_id NOT IN (SELECT trace_id FROM app_spans FINAL
      WHERE org_id = {org:String} AND app_id = {app:String} AND entry = true AND received >= {request_from:DateTime('UTC')} AND received < {received_until:DateTime('UTC')})
  GROUP BY trace_id
  HAVING argMin(parent_id, started) != '' AND ({errors:UInt8} = 0 OR failed)
)
WHERE (began, trace, span) < (${PLACE})
ORDER BY began DESC, trace DESC, span DESC
LIMIT 1 BY began, trace, span
LIMIT {limit:UInt32}`,
    schema: 2,
  },
  /** The slowest requests, from a place in that list on. */
  traces_slow: {
    sql: `SELECT ${REQUEST}, false AS open_still
FROM app_spans FINAL
WHERE ${OF_APP} AND entry = true AND ${IN_RANGE} AND ${ASKED}
  AND (duration_us, started, trace_id, span_id) < ({at_took:UInt64}, ${PLACE})
ORDER BY duration_us DESC, started DESC, trace_id DESC, span_id DESC
LIMIT 1 BY started, trace_id, span_id
LIMIT {limit:UInt32}`,
    schema: 2,
  },
  /**
   * What goes with a page of either list: how many spans its traces have and, with `first`, the routes with the most
   * requests, and when spans were left out because the app, or its organization, had used up its day. One question, as an
   * organization may ask only two at once.
   */
  traces_beside: {
    sql: `SELECT * FROM (
  SELECT 'spans' AS what, trace_id AS of, uniqExact(span_id) AS n, 0 AS first_s, 0 AS last_s
  FROM app_spans FINAL
  WHERE org_id = {org:String} AND app_id = {app:String} AND received >= {page_from:DateTime('UTC')} AND received < {page_until:DateTime('UTC')} AND trace_id IN {ids:Array(String)}
  GROUP BY trace_id
  UNION ALL
  SELECT 'route' AS what, route AS of, count() AS n, 0 AS first_s, 0 AS last_s
  FROM app_spans FINAL
  WHERE ${OF_APP} AND entry = true AND ${IN_RANGE} AND route != '' AND {first:UInt8} = 1
  GROUP BY route
  ORDER BY n DESC, of
  LIMIT 100
  UNION ALL
  SELECT 'capped' AS what, '' AS of, count() AS n, toUnixTimestamp(min(minute)) AS first_s, toUnixTimestamp(max(minute)) AS last_s
  FROM app_usage FINAL
  WHERE org_id = {org:String} AND app_id = {app:String} AND minute >= toStartOfMinute({since:DateTime64(3, 'UTC')}) AND minute < {until:DateTime64(3, 'UTC')} AND signal = 'spans' AND reason IN ('app_day', 'org_day') AND {first:UInt8} = 1
  HAVING n > 0
)
ORDER BY what, n DESC, of`,
    schema: 2,
  },
  /**
   * The spans of one trace, as many as fit in `max_size` of text and in fewer than `limit`, but one at least, and how many
   * there are. Where not all fit, those from {span} on come first: a trace can hold many requests, and that is the one asked for.
   */
  trace_spans: {
    sql: `SELECT * FROM (
  SELECT *, row_number() OVER w AS nth, sum(own) OVER w AS size, count() OVER () AS of_all, max(asked) OVER () AS has_request
  FROM (
    SELECT span_id AS id, parent_id AS caller, name AS title, toString(kind) AS sort_of, toUnixTimestamp64Micro(started) AS at_us, duration_us AS took, error AS failed, message AS said, entry AS asked,
      sandbox_id AS vm, release AS release_seq, attributes AS attrs, events AS happened, 200 + length(toJSONString(name)) + length(toJSONString(message)) + length(toJSONString(attributes)) + length(events) AS own,
      (started, span_id) < ((SELECT min(started) FROM app_spans FINAL WHERE ${OF_APP} AND trace_id = {trace:String} AND span_id = {span:String}), {span:String}) AS earlier
    FROM app_spans FINAL
    WHERE ${OF_APP} AND trace_id = {trace:String}
    ORDER BY earlier, started, span_id
    LIMIT 1 BY span_id
    LIMIT {limit:UInt32}
  )
  WINDOW w AS (ORDER BY earlier, at_us, id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
)
WHERE nth < {limit:UInt32} AND (size <= {max_size:UInt64} OR nth = 1)
ORDER BY at_us, id`,
    rows: 2_000,
    schema: 2,
  },
} satisfies Record<string, Query>;
