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
export type UsageRow = Of & { minute: string; signal: 'logs' | 'requests' | 'samples' | 'spans'; reason: string; rows: number; bytes: number };
/** app_spans comes with the traces: its columns are its own file's. */
export type SpanRow = Of & Record<string, unknown>;

export type RowOf = { logs: LogRow; requests: RequestRow; samples: SampleRow; spans: SpanRow; usage: UsageRow };
