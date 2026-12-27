// What reads app_logs. A line is (sandbox_id, boot, pos, event_key), whoever stored it and however often: a VM read
// again after a hand-over gives the same line a later `ts` and `ingested_at`. The first copy is the line (logs_copies).
import type { Query } from '../queries';

/** A line's identity as a number, short enough to send back in a cursor. */
const ID = 'cityHash64(sandbox_id, boot, pos, event_key)';
const COLUMNS = `toString(${ID}) AS id, toUnixTimestamp64Milli(ts) AS at_ms, toUnixTimestamp64Milli(ingested_at) AS arrived_ms,
  sandbox_id AS vm, boot AS vm_boot, toString(pos) AS place, event_key AS event, release AS release_seq, toString(source) AS said_by, toString(level) AS tone, trace_id AS trace, line AS body, cut_bytes AS cut`;
const OF_APP = 'org_id = {org:String} AND app_id = {app:String}';
/** What a caller asked for; an empty value asks for nothing. */
const ASKED = `({vm:String} = '' OR sandbox_id = {vm:String})
  AND ({release:UInt32} = 0 OR release = {release:UInt32})
  AND ({trace:String} = '' OR trace_id = {trace:String})
  AND (empty({levels:Array(String)}) OR has({levels:Array(String)}, toString(level)))
  AND ({q:String} = '' OR positionCaseInsensitiveUTF8(line, {q:String}) > 0 OR trace_id = lower({q:String}) OR sandbox_id = {q:String})`;

export const LOG_QUERIES = {
  /** The newest lines before a place in the log, and not from before `from`. */
  logs_before: {
    sql: `SELECT ${COLUMNS}
FROM app_logs
WHERE ${OF_APP} AND ts >= {from:DateTime64(3, 'UTC')} AND ts <= {at:DateTime64(3, 'UTC')}
  AND (ts, sandbox_id, boot, pos, event_key) < ({at:DateTime64(3, 'UTC')}, {at_vm:String}, {at_boot:String}, {at_pos:UInt64}, {at_event:String})
  AND ${ASKED}
ORDER BY ts DESC, sandbox_id DESC, boot DESC, pos DESC, event_key DESC
LIMIT {limit:UInt32}`,
  },
  /** The lines after a place among those that arrived, less those already seen. */
  logs_after: {
    sql: `SELECT ${COLUMNS}
FROM app_logs
WHERE ${OF_APP} AND ts >= {since:DateTime64(3, 'UTC')} AND ts <= {until:DateTime64(3, 'UTC')} AND ingested_at >= {after:DateTime64(3, 'UTC')}
  AND (ingested_at, ts, sandbox_id, boot, pos, event_key) > ({after:DateTime64(3, 'UTC')}, {after_ts:DateTime64(3, 'UTC')}, {after_vm:String}, {after_boot:String}, {after_pos:UInt64}, {after_event:String})
  AND NOT has(arrayMap(i -> toUInt64(i), {seen:Array(String)}), ${ID})
  AND (ingested_at > {older_at:DateTime64(3, 'UTC')} OR (ts, sandbox_id, boot, pos, event_key) >= ({older_ts:DateTime64(3, 'UTC')}, {older_vm:String}, {older_boot:String}, {older_pos:UInt64}, {older_event:String}))
  AND ${ASKED}
ORDER BY ingested_at, ts, sandbox_id, boot, pos, event_key
LIMIT {limit:UInt32}`,
  },
  /** When each of these lines was read, and stored, each time. */
  logs_copies: {
    sql: `SELECT toString(${ID}) AS id, groupUniqArray(CAST((toUnixTimestamp64Milli(ts), toUnixTimestamp64Milli(ingested_at)), 'Tuple(at_ms Int64, arrived_ms Int64)')) AS copies
FROM app_logs
WHERE ${OF_APP} AND ts >= {from:DateTime64(3, 'UTC')} AND ts <= {until:DateTime64(3, 'UTC')}
  AND pos BETWEEN {pos_min:UInt64} AND {pos_max:UInt64} AND has({ids:Array(String)}, toString(${ID}))
GROUP BY id`,
  },
  /**
   * How many lines, by level, in each step of time, as the search shows them: a line that was read again counts where it
   * was first read, and one more time only when no copy of it is from the 24 hours before the hour it was read again in
   * (api/observe/logFilters.ts againFrom). `from`: where those begin for the first line.
   *
   * Of each boot, level and piece of time the lines are kept as a bitmap of their places, about two bytes a line. How
   * many more there are with a piece than with only those before it is how many are first seen there: exact, and 10
   * million lines fit where a table of them would not. `k`, twice the seconds, puts the pieces in order: an odd one is
   * the start of a step, or of its hours one by one. The even ones, whole hours from before `since`, only tell what is
   * known by then. Each is placed so that 86,400 s back from any second of an hour finds the same of them.
   */
  logs_counted: {
    sql: `SELECT toUInt32(intDiv(intDiv(k, 2), {step:UInt32}) * {step:UInt32}) AS t_s, sumIf(n, tone = 'info') AS info, sumIf(n, tone = 'warn') AS warn, sumIf(n, tone = 'error') AS error
FROM (
  SELECT tone, k, groupBitmapMerge(places) OVER (PARTITION BY sandbox_id, boot, tone ORDER BY k RANGE BETWEEN 172801 PRECEDING AND CURRENT ROW)
    - groupBitmapMerge(places) OVER (PARTITION BY sandbox_id, boot, tone ORDER BY k RANGE BETWEEN 172801 PRECEDING AND 1 PRECEDING) AS n
  FROM (
    SELECT sandbox_id, boot, multiIf(level = 'warn', 'warn', level = 'error', 'error', 'info') AS tone, groupBitmapState(if(event_key = '', pos, cityHash64(pos, event_key))) AS places,
      if(ts < {since:DateTime64(3, 'UTC')}, least(2 * (intDiv(toInt64(toUnixTimestamp(ts)), 3600) * 3600 + 3599), 2 * intDiv(toInt64(toUnixTimestamp({since:DateTime64(3, 'UTC')})), {piece:UInt32}) * {piece:UInt32}),
        2 * intDiv(toInt64(toUnixTimestamp(ts)), {piece:UInt32}) * {piece:UInt32} + 1) AS k
    FROM app_logs
    WHERE ${OF_APP} AND ts >= {from:DateTime64(3, 'UTC')} AND ts <= {until:DateTime64(3, 'UTC')} AND ${ASKED}
    GROUP BY sandbox_id, boot, tone, k
  )
)
WHERE k % 2 = 1
GROUP BY t_s
ORDER BY t_s`,
  },
  /** The VMs that printed them. */
  logs_vms: {
    sql: `SELECT sandbox_id AS vm, argMax(release, ts) AS release_seq, toUnixTimestamp64Milli(max(ts)) AS last_ms
FROM app_logs
WHERE ${OF_APP} AND ts >= {since:DateTime64(3, 'UTC')} AND ts <= {until:DateTime64(3, 'UTC')} AND sandbox_id != '' AND ${ASKED}
GROUP BY sandbox_id
ORDER BY last_ms DESC, vm
LIMIT {limit:UInt32}`,
  },
  /** Log text left out because the app, or its organization, had used up its day: a row for each day. */
  logs_capped: {
    sql: `SELECT toUnixTimestamp(min(minute)) AS first_s, sum(bytes) AS left_out
FROM app_usage FINAL
WHERE ${OF_APP} AND minute >= {since:DateTime('UTC')} AND minute < {until:DateTime('UTC')} AND signal = 'logs' AND reason IN ('app_day', 'org_day')
GROUP BY toDate(minute)
ORDER BY first_s`,
  },
} satisfies Record<string, Query>;
