-- Up to when each box has stored each signal (telemetry/process.ts writes it every 15 s, store.ts storedUntil reads it).
-- No tenant's rows: they belong to an org of the store's own, STORE_ORG in telemetry/selfTest.ts. So the rules of
-- 0001_apps.sql hold here too, and a release that does not know this table can still prove that it keeps orgs apart.
--
-- One row a box and signal is left when parts merge. A box that is gone leaves within two days.

CREATE TABLE IF NOT EXISTS stored_until (
  org_id  String,
  app_id  String DEFAULT '',
  writer  String DEFAULT '',                        -- the box
  signal  LowCardinality(String) DEFAULT '',
  until   DateTime64(3, 'UTC') DEFAULT 0,
  lost_at DateTime64(3, 'UTC') DEFAULT 0,
  at      DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(at)
PARTITION BY toDate(at)
ORDER BY (org_id, writer, signal)
TTL toDate(at) + INTERVAL 2 DAY
SETTINGS ttl_only_drop_parts = 1, non_replicated_deduplication_window = 1000;

CREATE ROW POLICY IF NOT EXISTS one_org ON stored_until USING org_id = getSetting('SQL_org_id') TO telemetry_reader;
GRANT SELECT ON stored_until TO telemetry_reader;
GRANT INSERT ON stored_until TO telemetry_writer;
