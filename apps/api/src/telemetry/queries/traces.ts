// What reads app_spans. A request is an entry span, and is listed by when it began, on the app's clock. `received`, ours,
// is what the table is divided by: a span comes up to a day after it began, or ten minutes before by a clock that is ahead.
import type { Query } from '../queries';

/** All that is kept of an app: what belongs to a trace is looked for here, whenever it came. */
const KEPT = `org_id = {org:String} AND app_id = {app:String} AND received >= {kept_from:DateTime('UTC')} AND received < {kept_until:DateTime('UTC')}`;
/** Where the spans that began in the range asked for can be. */
const OF_APP = `org_id = {org:String} AND app_id = {app:String} AND received >= {received_from:DateTime('UTC')} AND received < {received_until:DateTime('UTC')}`;
/** In the range asked for. Written against the bare column, so that only its part of the table is read. */
const IN_RANGE = `started >= {since:DateTime64(3, 'UTC')} AND started <= {until:DateTime64(3, 'UTC')}`;
/** What a caller asked for; an empty value asks for nothing. */
const OF_VM = `({vm:String} = '' OR sandbox_id = {vm:String}) AND ({release:UInt32} = 0 OR release = {release:UInt32})`;
/** Of a request or a step, in the list and in a trace. */
const FAILED = '(error OR status >= 500)';
/** The first of a trace's steps that are here. */
const FIRST = '(started, span_id)';
const ASKED = `${OF_VM} AND ({route:String} = '' OR route = {route:String}) AND duration_us >= {min_us:UInt64} AND ({errors:UInt8} = 0 OR ${FAILED})`;
const REQUEST = `started AS began, toUnixTimestamp64Micro(started) AS at_us, trace_id AS trace, span_id AS span, name AS title, route AS way, status AS answer, duration_us AS took,
  ${FAILED} AS failed, sandbox_id AS vm, release AS release_seq`;
/** Spans left out in the range asked for, by the reasons that match. Put in brackets, with a grouping of its own. */
const leftOut = (reasons: string) => `FROM app_usage FINAL
  WHERE org_id = {org:String} AND app_id = {app:String} AND minute >= toStartOfMinute({since:DateTime64(3, 'UTC')}) AND minute < {until:DateTime64(3, 'UTC')} AND signal = 'spans' AND ${reasons} AND {first:UInt8} = 1`;
/** Of sampling.ts sampledOut(): one trace in how many was kept. */
const ONE_IN = 'toUInt32OrZero(substring(reason, 9))';
/**
 * The strictest that spans were left out by while the spans of a group came in, 0 for not at all: one trace in how many
 * was kept, or by a limit or a fault, which spares none, more than any of those. A group whose request is here ends a
 * minute after its last span; of any other the rest is still to come.
 */
const LEFT_OUT = `arrayMax(arrayMap(m -> if(m.1 >= toStartOfMinute(least(toDateTime(min(started), 'UTC'), min(received))) AND (NOT max(entry) OR m.1 <= max(received) + 60), m.2, 0),
    (SELECT groupArray((minute, strictest)) FROM (
      SELECT minute, max(if(startsWith(reason, 'sampled_'), ${ONE_IN}, 4294967295)) AS strictest
      FROM app_usage FINAL
      WHERE org_id = {org:String} AND app_id = {app:String} AND minute >= {kept_from:DateTime('UTC')} AND minute < {kept_until:DateTime('UTC')} AND signal = 'spans' AND reason != 'stored'
      GROUP BY minute))))`;
const PLACE = `fromUnixTimestamp64Micro({at_us:Int64}, 'UTC'), {at_trace:String}, {at_span:String}`;

export const TRACE_QUERIES = {
  /**
   * The newest requests before a place in the list. Among them, traces whose first span is still to come: a request that is
   * not over, or whose VM never got to say so. One that began outside of any request (a timer) is neither, and it can have
   * begun long before the range: so its first span is looked for in all that is kept, once those with a request are out.
   */
  traces_new: {
    sql: `SELECT * FROM (
  SELECT ${REQUEST}, false AS open_still
  FROM app_spans FINAL
  WHERE ${OF_APP} AND entry = true AND ${IN_RANGE} AND ${ASKED}
  UNION ALL
  SELECT min(started) AS began, toUnixTimestamp64Micro(began) AS at_us, trace_id AS trace, argMin(span_id, ${FIRST}) AS span, '' AS title, '' AS way, 0 AS answer, 0 AS took,
    max(${FAILED}) AS failed, argMin(sandbox_id, ${FIRST}) AS vm, argMin(release, ${FIRST}) AS release_seq, true AS open_still
  FROM app_spans FINAL
  WHERE ${OF_APP} AND entry = false AND ${IN_RANGE} AND ${OF_VM} AND {with_open:UInt8} = 1
    AND trace_id IN (SELECT trace_id FROM app_spans FINAL WHERE ${KEPT} AND entry = false
      AND trace_id IN (SELECT trace_id FROM app_spans FINAL WHERE ${OF_APP} AND entry = false AND ${IN_RANGE}
        AND trace_id NOT IN (SELECT trace_id FROM app_spans FINAL WHERE ${KEPT} AND entry = true
          AND trace_id IN (SELECT trace_id FROM app_spans FINAL WHERE ${OF_APP} AND entry = false AND ${IN_RANGE})))
      GROUP BY trace_id
      HAVING argMin(parent_id, ${FIRST}) != '')
  GROUP BY trace_id
  HAVING ({errors:UInt8} = 0 OR failed)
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
   * What goes with a page of either list: of each trace on it how many spans it has and whether some were left out, and
   * with `first`: the routes with the most requests; for each day that the app, or its organization, had used up, when
   * spans began to be left out; and each time that one trace in `n` was kept, of all the spans of that time. Such times
   * less than `join_s` apart are one. One question, as an organization may ask only two at once.
   */
  traces_beside: {
    sql: `SELECT * FROM (
  SELECT 'trace' AS what, trace_id AS of, uniqExact(span_id) AS n, 0 AS first_s, 0 AS last_s, ${LEFT_OUT} AS left_out
  FROM app_spans FINAL
  WHERE ${KEPT} AND trace_id IN {ids:Array(String)}
  GROUP BY trace_id
  UNION ALL
  SELECT 'route' AS what, route AS of, count() AS n, 0 AS first_s, 0 AS last_s, 0 AS left_out
  FROM app_spans FINAL
  WHERE ${OF_APP} AND entry = true AND ${IN_RANGE} AND route != '' AND {first:UInt8} = 1
  GROUP BY route
  ORDER BY n DESC, of
  LIMIT 100
  UNION ALL
  SELECT 'capped' AS what, '' AS of, count() AS n, toUnixTimestamp(min(minute)) AS first_s, 0 AS last_s, 0 AS left_out
  ${leftOut("reason IN ('app_day', 'org_day')")}
  GROUP BY toDate(minute)
  UNION ALL
  SELECT 'sampled' AS what, '' AS of, toUInt64(round(1 + sum(gone) / sum(gone / (every - 1)))) AS n, toUnixTimestamp(min(at)) AS first_s, toUnixTimestamp(max(at)) AS last_s, 0 AS left_out
  FROM (
    SELECT at, every, gone, sum(begins) OVER (ORDER BY at, every) AS part
    FROM (
      SELECT minute AS at, ${ONE_IN} AS every, sum(rows) AS gone, at > lagInFrame(at) OVER (ORDER BY at, every ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) + {join_s:UInt32} AS begins
      ${leftOut("startsWith(reason, 'sampled_')").replaceAll('\n', '\n    ')}
      GROUP BY at, every
      HAVING every > 1 AND gone > 0
    )
  )
  GROUP BY part
)
ORDER BY what, n DESC, of, first_s`,
    schema: 2,
  },
  /**
   * The spans of one trace, as many as fit in `max_size` of text and in fewer than `limit`, but one at least. Where not all
   * fit, those from {span} on come first: a trace can hold many requests, and that is the one asked for. The last three of
   * a row are of all the trace, whatever fits: how many spans it has, whether it is partial, and what was left out of it.
   */
  trace_spans: {
    sql: `SELECT *, all_of.1 AS of_all, all_of.2 AS open_still, all_of.3 AS left_out FROM (
  SELECT *, row_number() OVER w AS nth, sum(own) OVER w AS size, (
    SELECT (uniqExact(span_id), NOT max(entry) AND argMin(parent_id, ${FIRST}) != '', ${LEFT_OUT}) FROM app_spans FINAL WHERE ${KEPT} AND trace_id = {trace:String}
  ) AS all_of
  FROM (
    SELECT span_id AS id, parent_id AS caller, name AS title, toString(kind) AS sort_of, toUnixTimestamp64Micro(started) AS at_us, duration_us AS took, ${FAILED} AS failed, message AS said, entry AS asked,
      sandbox_id AS vm, release AS release_seq, attributes AS attrs, events AS happened, 200 + length(toJSONString(name)) + length(toJSONString(message)) + length(toJSONString(attributes)) + length(events) AS own,
      (started, span_id) < ((SELECT min(started) FROM app_spans FINAL WHERE ${KEPT} AND trace_id = {trace:String} AND span_id = {span:String}), {span:String}) AS earlier
    FROM app_spans FINAL
    WHERE ${KEPT} AND trace_id = {trace:String}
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
