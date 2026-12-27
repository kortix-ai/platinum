-- How far each VM's log is stored, for the reader that takes over from another (telemetry/logReader.ts).
-- The rules of 0001_apps.sql hold here too.
--
-- `done_to` is the byte before which everything of that boot's file is in app_logs, or was left out and counted in
-- app_usage. It is not the highest position in app_logs: before that a batch can still be missing. It only grows, so
-- the highest row is the answer and the others go when parts merge.
--
-- `emptied_from`: the app's log was emptied or replaced while its VM ran, when it was read up to there, and it is not
-- known yet whether the app writes on at that place or at the first byte. It says something only while done_to is 0.

CREATE TABLE IF NOT EXISTS app_log_progress (
  org_id      String,
  app_id      String,
  sandbox_id  String DEFAULT '',
  boot        String DEFAULT '',
  done_to     UInt64 DEFAULT 0,
  emptied_from UInt64 DEFAULT 0,
  ts          DateTime('UTC'),
  ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(done_to)
PARTITION BY toDate(ts)
ORDER BY (org_id, app_id, sandbox_id, boot)
TTL toDate(ts) + INTERVAL 8 DAY
SETTINGS ttl_only_drop_parts = 1, non_replicated_deduplication_window = 1000;

CREATE ROW POLICY IF NOT EXISTS one_org ON app_log_progress USING org_id = getSetting('SQL_org_id') TO telemetry_reader;
CREATE ROW POLICY IF NOT EXISTS all_orgs ON app_log_progress USING 1 TO telemetry_writer;
GRANT SELECT ON app_log_progress TO telemetry_reader;
GRANT INSERT, SELECT ON app_log_progress TO telemetry_writer;
