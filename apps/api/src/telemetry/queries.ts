// Every question the control plane may ask the telemetry store, by name. store.ts runs these and nothing else.
//
// A new area adds a file under queries/ and spreads it here, and asks each question in walls.int.test.ts. schema.test.ts
// holds every text to these rules:
//   - a table is read as `FROM table WHERE org_id = {org:String} AND ...`, each time it is read, and an OR stands in
//     brackets. store.ts binds {org}, and the store enforces the same org a second time;
//   - a table whose rows can arrive twice is read `FINAL`, so nothing is summed twice.
// Give every time range two ends, and never read past what a table promises to keep: expiry runs late.

import { LOG_QUERIES } from './queries/logs';
import { REQUEST_QUERIES } from './queries/requests';
import { SAMPLE_QUERIES } from './queries/samples';
import { USAGE_QUERIES } from './queries/usage';
import { TRACE_QUERIES } from './queries/traces';

export type Query = {
  sql: string;
  /** Most rows the answer may have; past it the caller gets TooBroad. Default MAX_ROWS (store.ts). */
  rows?: number;
  /** The clickhouse/ file that made what it reads. An older store answers TelemetryUnavailable. Default 1. */
  schema?: number;
};

export const QUERIES = {
  /** What was stored of an app's telemetry in a time range, and what was left out and why. */
  app_usage: {
    sql: `SELECT signal, reason, sum(rows) AS rows, sum(bytes) AS bytes
FROM app_usage FINAL
WHERE org_id = {org:String} AND app_id = {app:String} AND minute >= {since:DateTime('UTC')} AND minute < {until:DateTime('UTC')}
GROUP BY signal, reason
ORDER BY signal, reason`,
  },
  ...LOG_QUERIES,
  ...REQUEST_QUERIES,
  ...SAMPLE_QUERIES,
  ...USAGE_QUERIES,
  ...TRACE_QUERIES,
} satisfies Record<string, Query>;

export type QueryName = keyof typeof QUERIES;
