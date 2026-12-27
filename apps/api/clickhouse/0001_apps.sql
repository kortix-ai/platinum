-- What apps on this installation did: their log lines, requests, resource use, and what was kept of it.
-- Applied by scripts/telemetry-migrate.ts to the database PT_TELEMETRY_OWNER_URL names. Once applied a
-- file is never edited: a change is a new file, and only ever adds.
--
-- Rules for every table (telemetry/schema.test.ts checks them, and migrate.ts before it records the file):
--   PARTITION BY toDate(<a time>)   expiry drops whole days and rewrites nothing. The day 2100-01-01 holds
--                                   the self-test's two rows (selfTest.ts), so give a time range two ends.
--   ROW POLICY one_org              the reader sees the org its request names, and none when it names none
--   GRANT SELECT to the reader, INSERT to the writer; the writer reads nothing it is not granted by name
--
-- A row can arrive twice: an insert is sent again when its answer was lost. Tables whose rows are added up,
-- or are one per minute, sort by the row's identity and are read with FINAL, which drops the second copy
-- BEFORE anything is summed. A log line's identity is (sandbox_id, boot, pos, event_key); its time is when
-- it was read, so a second reader's copy has another time and the reading query removes it.

CREATE TABLE IF NOT EXISTS app_logs (
  org_id      String,
  app_id      String,
  ts          DateTime64(3, 'UTC'),                 -- when we read the line
  sandbox_id  String DEFAULT '',                    -- '' = a line about the app, not of one VM
  boot        String DEFAULT '',                    -- one start of the VM
  pos         UInt64 DEFAULT 0,                     -- the line's first byte in that boot's file
  event_key   String DEFAULT '',                    -- a platform line's own identity: the same event, the same key
  release     UInt32 DEFAULT 0,
  source      Enum8('app' = 1, 'platform' = 2) DEFAULT 'app',
  level       Enum8('unknown' = 0, 'debug' = 1, 'info' = 2, 'warn' = 3, 'error' = 4) DEFAULT 'unknown',
  trace_id    String DEFAULT '',                    -- 32 hex digits or ''
  line        String DEFAULT '' CODEC(ZSTD(3)),
  cut_bytes   UInt32 DEFAULT 0,                     -- left out at the end of a long line
  ingested_at DateTime64(3, 'UTC') DEFAULT now64(3),
  INDEX by_arrival ingested_at TYPE minmax GRANULARITY 1
) ENGINE = MergeTree
PARTITION BY toDate(ts)
ORDER BY (org_id, app_id, ts, sandbox_id, boot, pos)
TTL toDate(ts) + INTERVAL 8 DAY
SETTINGS ttl_only_drop_parts = 1, non_replicated_deduplication_window = 1000;

CREATE ROW POLICY IF NOT EXISTS one_org ON app_logs USING org_id = getSetting('SQL_org_id') TO telemetry_reader;
GRANT SELECT ON app_logs TO telemetry_reader;
GRANT INSERT ON app_logs TO telemetry_writer;

-- One row per counter and flush of a process that serves visitors. Rows add up. (writer, flush, row) is the
-- row's identity: the process, its flush and the place in it, stamped once and kept through every retry.
CREATE TABLE IF NOT EXISTS app_requests (
  org_id         String,
  app_id         String,
  minute         DateTime('UTC'),
  writer         String DEFAULT '',
  flush          UInt32 DEFAULT 0,
  row            UInt32 DEFAULT 0,
  release        UInt32 DEFAULT 0,
  sandbox_id     String DEFAULT '',                 -- '' = a static site
  kind           Enum8('http' = 1, 'static' = 2, 'websocket' = 3, 'wake' = 4) DEFAULT 'http',
  answered_by    Enum8('app' = 1, 'platform' = 2) DEFAULT 'app',
  status         UInt16 DEFAULT 0,
  requests       UInt32 DEFAULT 0,
  bytes_in       UInt64 DEFAULT 0,
  bytes_out      UInt64 DEFAULT 0,
  messages       UInt32 DEFAULT 0,
  sockets_open   UInt32 DEFAULT 0,                  -- open at the flush: the writer's last value counts, not the sum
  open_at        DateTime('UTC') DEFAULT minute,    -- when that was so: over 30 s ago, it counts no more
  latency_ms_sum UInt64 DEFAULT 0,
  bucket         Array(UInt8),
  bucket_count   Array(UInt32),                     -- the latency histogram, added up with sumMap
  ingested_at    DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toDate(minute)
ORDER BY (org_id, app_id, minute, writer, flush, row)
TTL toDate(minute) + INTERVAL 32 DAY
SETTINGS ttl_only_drop_parts = 1, non_replicated_deduplication_window = 1000;

CREATE ROW POLICY IF NOT EXISTS one_org ON app_requests USING org_id = getSetting('SQL_org_id') TO telemetry_reader;
GRANT SELECT ON app_requests TO telemetry_reader;
GRANT INSERT ON app_requests TO telemetry_writer;

-- One row per VM and minute. A value nobody measured is NULL, never 0.
CREATE TABLE IF NOT EXISTS app_vm_samples (
  org_id             String,
  app_id             String,
  minute             DateTime('UTC'),
  sandbox_id         String DEFAULT '',
  release            UInt32 DEFAULT 0,
  cpu_pct            Nullable(Float32),
  mem_mb             Nullable(UInt32),
  mem_limit_mb       Nullable(UInt32),
  mem_guest_used_mb  Nullable(UInt32),              -- as the guest counts it; empty until hosts report it
  mem_guest_total_mb Nullable(UInt32),
  disk_used_mb       Nullable(UInt32),
  disk_total_mb      Nullable(UInt32),
  net_in_bytes       Nullable(UInt64),              -- of this minute; empty until hosts report it
  net_out_bytes      Nullable(UInt64),
  egress_hour        Nullable(DateTime('UTC')),
  egress_hour_bytes  Nullable(UInt64),              -- that hour's counter so far: take its highest, never a sum
  ingested_at        DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toDate(minute)
ORDER BY (org_id, app_id, minute, sandbox_id)
TTL toDate(minute) + INTERVAL 32 DAY
SETTINGS ttl_only_drop_parts = 1, non_replicated_deduplication_window = 1000;

CREATE ROW POLICY IF NOT EXISTS one_org ON app_vm_samples USING org_id = getSetting('SQL_org_id') TO telemetry_reader;
GRANT SELECT ON app_vm_samples TO telemetry_reader;
GRANT INSERT ON app_vm_samples TO telemetry_writer;

-- What was stored, and what was left out and why. Rows add up; identity as in app_requests.
CREATE TABLE IF NOT EXISTS app_usage (
  org_id      String,
  app_id      String,
  minute      DateTime('UTC'),
  writer      String DEFAULT '',
  flush       UInt32 DEFAULT 0,
  row         UInt32 DEFAULT 0,
  signal      Enum8('logs' = 1, 'requests' = 2, 'samples' = 3, 'spans' = 4) DEFAULT 'logs',
  reason      LowCardinality(String) DEFAULT 'stored',   -- stored, or the limit or fault that left them out
  rows        UInt64 DEFAULT 0,                     -- 0 for bytes that were passed over unread
  bytes       UInt64 DEFAULT 0,
  ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toDate(minute)
ORDER BY (org_id, app_id, minute, writer, flush, row)
TTL toDate(minute) + INTERVAL 61 DAY
SETTINGS ttl_only_drop_parts = 1, non_replicated_deduplication_window = 1000;

CREATE ROW POLICY IF NOT EXISTS one_org ON app_usage USING org_id = getSetting('SQL_org_id') TO telemetry_reader;
CREATE ROW POLICY IF NOT EXISTS all_orgs ON app_usage USING 1 TO telemetry_writer;
GRANT SELECT ON app_usage TO telemetry_reader;
GRANT INSERT, SELECT ON app_usage TO telemetry_writer;
