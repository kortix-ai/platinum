-- One cumulative replay receipt per CP journal / sandbox / hour / price / mode.
-- Attribution must survive resource deletion; intentionally no cascading FKs.
CREATE TABLE billing_request_watermarks (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  sandbox_id text NOT NULL,
  user_id text,
  ts timestamptz NOT NULL,
  unit_price_micros bigint NOT NULL CHECK (unit_price_micros >= 0),
  rows_enabled boolean NOT NULL,
  quantity bigint NOT NULL CHECK (quantity >= 0)
);
--> statement-breakpoint
CREATE INDEX billing_request_watermarks_org_ts ON billing_request_watermarks(org_id, ts);
