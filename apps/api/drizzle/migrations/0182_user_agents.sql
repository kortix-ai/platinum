-- Global operational telemetry, not caller identity. Store the complete header
-- as text, indexing only its SHA256 hex digest (large User-Agents exceed btree
-- text-key limits). No public read endpoint is provided for this table.
CREATE TABLE "user_agents" (
  "fingerprint" text PRIMARY KEY NOT NULL,
  "raw_user_agent" text NOT NULL,
  "first_seen" timestamp with time zone NOT NULL,
  "last_seen" timestamp with time zone NOT NULL,
  "observation_count" bigint NOT NULL,
  CONSTRAINT "user_agents_fingerprint_ck" CHECK ("fingerprint" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "user_agents_count_ck" CHECK ("observation_count" > 0),
  CONSTRAINT "user_agents_seen_ck" CHECK ("first_seen" <= "last_seen")
);
