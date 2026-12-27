-- The spans of the traces apps send (apps/otlp.ts reads them). The rules of 0001_apps.sql hold here too.
--
-- Two questions are asked of it. "Which requests did this app serve?" reads the entry spans of a time range, which
-- the order keeps together. "What is in this trace?" has only an id, and finds the few places it is in by the index.
--
-- Its day, and so its expiry, is by our clock. `started` is the app's, up to a day before it or ten minutes after.
-- A span's identity is (trace_id, span_id) in its app. The same one sent twice on two days is there twice.

CREATE TABLE IF NOT EXISTS app_spans (
  org_id      String,
  app_id      String,
  received    DateTime('UTC'),                      -- when we took it in
  started     DateTime64(6, 'UTC') DEFAULT received,
  trace_id    String DEFAULT '' CODEC(ZSTD(1)),     -- 32 hex digits
  span_id     String DEFAULT '' CODEC(ZSTD(1)),     -- 16
  parent_id   String DEFAULT '' CODEC(ZSTD(1)),     -- 16, or '' for a span that has none
  entry       Bool DEFAULT false,                   -- the first span of a request, in this app
  name        String DEFAULT '',
  kind        Enum8('internal' = 1, 'server' = 2, 'client' = 3, 'producer' = 4, 'consumer' = 5) DEFAULT 'internal',
  duration_us UInt64 DEFAULT 0,
  error       Bool DEFAULT false,
  message     String DEFAULT '' CODEC(ZSTD(3)),     -- what the app said of the error
  route       String DEFAULT '',                    -- of an entry span, as the app's framework names it: GET /users/:id
  status      UInt16 DEFAULT 0,                     -- of an entry span: its HTTP answer, 0 = none
  sandbox_id  String DEFAULT '',
  release     UInt32 DEFAULT 0,
  attributes  Map(String, String) CODEC(ZSTD(3)),
  events      String DEFAULT '[]' CODEC(ZSTD(3)),   -- JSON: [{ atUs, name, attributes }]
  one_of      UInt8 DEFAULT 1,                      -- of a busy app: one trace in so many was kept then
  ingested_at DateTime64(3, 'UTC') DEFAULT now64(3),
  INDEX by_trace trace_id TYPE bloom_filter(0.001) GRANULARITY 1
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toDate(received)
ORDER BY (org_id, app_id, entry, started, trace_id, span_id)
TTL toDate(received) + INTERVAL 8 DAY
SETTINGS ttl_only_drop_parts = 1, non_replicated_deduplication_window = 1000;

CREATE ROW POLICY IF NOT EXISTS one_org ON app_spans USING org_id = getSetting('SQL_org_id') TO telemetry_reader;
GRANT SELECT ON app_spans TO telemetry_reader;
GRANT INSERT ON app_spans TO telemetry_writer;
