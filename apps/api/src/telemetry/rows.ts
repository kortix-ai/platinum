// The rows of the telemetry store as the code that measures writes them. The columns are clickhouse/*.sql's; a
// column left out takes its default there. Times are ISO strings or `YYYY-MM-DD hh:mm:ss`, in UTC.

/** Every signal, and the table its rows go to. */
export const TABLES = {
  logs: 'app_logs',
  requests: 'app_requests',
  samples: 'app_vm_samples',
  spans: 'app_spans',
  usage: 'app_usage',
} as const;
export type Kind = keyof typeof TABLES;

type Of = { org_id: string; app_id: string };

export type LogRow = Of & {
  ts: string; sandbox_id?: string; boot?: string; pos?: number; event_key?: string; release?: number;
  source?: 'app' | 'platform'; level?: 'unknown' | 'debug' | 'info' | 'warn' | 'error'; trace_id?: string; line: string; cut_bytes?: number;
};
/** app_log_progress, which only the log reader writes: every byte of that boot's log before `done_to` is in the store, or was left out for a reason that was counted. `emptied_from`: logReader.ts Cursor.was. */
export type ProgressRow = Of & { sandbox_id: string; boot: string; done_to: number; emptied_from: number; ts: string };
export type RequestRow = Of & {
  minute: string; release: number; sandbox_id: string; kind: 'http' | 'static' | 'websocket' | 'wake'; answered_by: 'app' | 'platform'; status: number;
  requests: number; bytes_in: number; bytes_out: number; messages?: number; sockets_open?: number; open_at?: string; latency_ms_sum?: number; bucket?: number[]; bucket_count?: number[];
};
export type SampleRow = Of & {
  minute: string; sandbox_id: string; release: number;
  cpu_pct?: number | null; mem_mb?: number | null; mem_limit_mb?: number | null; mem_guest_used_mb?: number | null; mem_guest_total_mb?: number | null;
  disk_used_mb?: number | null; disk_total_mb?: number | null; net_in_bytes?: number | null; net_out_bytes?: number | null;
  egress_hour?: string | null; egress_hour_bytes?: number | null;
};
/** Reasons in the usage table for which nothing is missing: what was stored, and the lines of our own health check, which no log shows and which are only counted. */
export const NOT_MISSING: readonly string[] = ['stored', 'health_check'];
export type UsageRow = Of & { minute: string; signal: 'logs' | 'requests' | 'samples' | 'spans'; reason: string; rows: number; bytes: number };
export type SpanRow = Of & {
  /** By our clock, and by the app's (with microseconds). */
  received: string; started: string;
  trace_id: string; span_id: string; parent_id?: string; entry?: boolean; name: string; kind: 'internal' | 'server' | 'client' | 'producer' | 'consumer';
  duration_us: number; error?: boolean; message?: string; route?: string; status?: number; sandbox_id: string; release: number;
  attributes?: Record<string, string>; events?: string;
  /** One trace in so many was kept then. */
  one_of?: number;
};

export type RowOf = { logs: LogRow; requests: RequestRow; samples: SampleRow; spans: SpanRow; usage: UsageRow };
