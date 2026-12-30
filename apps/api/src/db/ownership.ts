// WHICH DATABASE OWNS WHICH TABLE.
//
// A Platinum deployment has one GLOBAL database (the home region's) and one
// database per region. Every table has exactly one writer side:
//
//   GLOBAL   — written only by control planes in the home region (or through
//              dbGlobal from anywhere), copied to every regional database by
//              Postgres logical replication, READ-ONLY there. Accounts, keys,
//              organisations, the template catalogue, configuration, webhooks,
//              audit, money. A regional control plane reads them locally with
//              no code change; the copy has the same name.
//   REGIONAL — written only by the control planes of that region, in that
//              region's database. Hosts, commands, sandboxes, volumes, the
//              metering the region produces. Never replicated.
//
// One writer per row is what makes this a plain replication setup and not a
// sync problem: there is nothing to merge. The regional databases carry the
// GLOBAL tables under REVOKEd write grants (scripts/regional-grants.ts), so a
// write that reaches a copy by mistake fails loudly instead of forking the
// data. In a single-region deployment the two databases are the same one and
// nothing here changes behaviour.
//
// ownership.test.ts requires every table in the schema to appear in exactly
// one list, so a new table cannot land without a decision.

/** Tables owned by the home region's database and replicated read-only to the regions. */
export const GLOBAL_TABLES: ReadonlySet<string> = new Set([
  // identity and tenancy (better-auth, migrations/bauth_*.sql) — no drizzle model
  'bauth_user', 'bauth_session', 'bauth_account', 'bauth_verification',
  'bauth_organization', 'bauth_member', 'bauth_invitation', 'bauth_user_avatar',
  'bauth_oauth_client', 'bauth_cutover',
  // ours
  'api_keys', 'token_revocations', 'org_tombstones', 'org_suspensions', 'org_auto_tier',
  // credential-cache invalidations (authInvalidation.ts). Global for the same
  // reason api_keys is, and it MUST ride the same publication: a regional
  // control plane reads it from its replica so that the row and the revoke it
  // describes become visible in one apply transaction.
  'auth_invalidations',
  'user_spend_limits', 'cloud_providers',
  // configuration
  'app_config',
  // org-owned definitions edited in the dashboard: apps (with their custom
  // domains, written through dbGlobal in api/apps.ts) and secrets (a
  // sandbox's BINDINGS to a secret are regional, see below)
  'apps', 'app_custom_domains', 'org_secrets', 'org_secret_versions',
  // the pull requests an org's app previews are made for. Read and written through dbGlobal only (apps/schema.ts):
  // no region reads a copy.
  'app_pull_requests',
  // the projects an org groups its apps in, with the variables they share. The same (apps/projects.ts).
  'app_projects',
  // where an org wants its apps' log lines sent. Through dbGlobal only (apps/schema.ts): no region reads a copy.
  'app_log_targets',
  // agent profiles: named sets of an org's secrets, used by creates in every region (agentProfiles/).
  'agent_profiles',
  // ChatGPT sign-ins behind a profile's Codex login: refreshed by the global leader only, through
  // dbGlobal (agentProfiles/chatgpt/).
  'chatgpt_logins',
  // saved browser profiles: an org's credential, loadable by a browser in any
  // region. Read and written through dbGlobal (browsers/profiles.ts).
  'browser_profiles',
  // a deleted sealed profile's id (browsers/profiles.ts deleteProfile), so its browsers stay sealed once
  // it is gone. Read and written through dbGlobal only (browsers/sealedSandbox.ts): no region reads a copy.
  'sealed_profile_tombstones',
  // what an org's auto browsers learned per site: used by its browsers in every region.
  // Through dbGlobal (browsers/auto.ts).
  'browser_site_routes',
  // an org's own Web Bot Auth signing keys: used by its browsers in any region and
  // served in its public key directory from any region. Through dbGlobal
  // (browsers/signingKeys.ts).
  'browser_signing_keys',
  // an org's Chrome extensions: attached to its browsers in any region. Through dbGlobal
  // (browsers/extensions.ts).
  'browser_extensions',
  // an org's browser login credentials (sealed username, password, TOTP secret): used by its
  // browsers in any region. Through dbGlobal (browsers/credentials.ts).
  'browser_credentials',
  // OIDC trusts: which CI tokens may be exchanged for an org's short-lived
  // API key. Global beside the api_keys the exchange mints, through dbGlobal
  // (oidc/service.ts).
  'oidc_trusts',
  // Managed PI (agents/schema.ts): agent definitions and their versions, the
  // sessions, and each session's journaled history and blob index. Global:
  // agent_sessions and agent_versions reference agents, and a session is read
  // by its org from any region. The sandboxes and volumes they name are
  // ordinary regional rows, referenced by id.
  'agents', 'agent_versions', 'agent_sessions', 'agent_session_events', 'agent_session_blobs',
  // the template catalogue. Residency rows (template_regions) are NOT here:
  // each region writes and reads its own, see the regional list.
  'templates',
  // webhooks: subscriptions are edited in the dashboard; deliveries are written
  // by whichever region fires them, through dbGlobal, so one list shows them all
  'webhooks', 'webhook_deliveries', 'webhook_create_receipts',
  // audit: buffered inserts, through dbGlobal
  'audit_events',
  // Raw User-Agent observations from every ingress, through dbGlobal.
  'user_agents',
  // money: the ledger and everything Stripe-facing
  'credit_accounts', 'credit_ledger', 'billing_customers', 'billing_invoices', 'billing_orders',
  'billing_payment_methods', 'billing_promotions', 'billing_promotion_redemptions',
  'billing_refund_requests', 'billing_tier_grants', 'billing_milestone_claims',
  'billing_notifications', 'stripe_webhook_events', 'topup_attempts',
  // QR card links (platinum.dev/cm/<id>) and their scan records, beside the
  // printed promo codes: made in the admin surface, and every scan record is
  // written through dbGlobal (api/cardLinksAdmin.ts), so one list holds them all
  'card_links', 'card_link_scans',
  // The referral program (referrals.ts): codes, attributions, landing counts,
  // earnings and payout requests. Global beside the users and orgs they name and
  // the credit_ledger rows they are paid from; every write goes through dbGlobal,
  // and a credits payout writes its payout row and its ledger row in one
  // dbGlobal transaction.
  'referral_codes', 'referrals', 'referral_hits', 'referral_earnings', 'referral_payouts',
  // month-to-date usage per org/user is what invoices read: one copy, written by
  // the settlement path through dbGlobal
  'billing_usage_period_org', 'billing_usage_period_user',
  // monthly usage statements (usageInvoices.ts): each region's share of an
  // org's month, written by that region through dbGlobal, and the claim row
  // that raises the one Stripe invoice from the home region
  'billing_usage_region_reports', 'billing_usage_invoices',
  // exactly-once gate for shipped settlements (billingSettlementShip.ts)
  'billing_settlement_claims',
  // A TRIGGER ON app_config WRITES THIS. volume_billing_capture_config() fires
  // AFTER INSERT/UPDATE/DELETE ON app_config (migration 0108) and inserts the
  // priced settings here, so it cannot live in another database than the table
  // whose trigger fills it. It is also fleet-wide pricing: a region with its own
  // epochs would price the same byte-hour differently.
  'volume_billing_config_epochs',
  // Where each volume lives: name and home region only, so any region can
  // route to it. The volume itself (rows, commits, blocks) stays regional.
  // Written by the owning region through dbGlobal (vol/directory.ts).
  'volume_directory',
]);

/** Tables owned by each region's own database. Listed explicitly so the test can demand a decision for every table. */
export const REGIONAL_TABLES: ReadonlySet<string> = new Set([
  // the fleet
  'hosts', 'host_bootstrap_tokens', 'host_commands', 'host_events',
  // capacity just reserved on this region's hosts, read with their counters (scheduler.ts RESERVATION_GRACE_S)
  'host_recent_reservations',
  // capacity a delete's report gave back on this region's hosts, folded into their counters (scheduler.ts foldCapacityGivebacks)
  'host_capacity_givebacks',
  'cache_nodes', 'cache_node_bootstrap_tokens', 'cache_node_insight',
  // sandboxes
  'sandboxes', 'sandbox_replicas', 'sandbox_deletions', 'sandbox_idempotency_keys', 'sandbox_process_idempotency_keys', 'snapshots',
  // each running cell's celld /state, as this region's hosts report it (cellStates.ts)
  'cell_states',
  // in-flight create admissions: counted with this region's sandboxes rows
  'sandbox_spawn_admissions',
  // Permanent opaque generation fences, locked with the owning region's create transaction.
  'regional_create_generations',
  'orphan_backups', 'sandbox_secret_bindings', 'app_deployments', 'app_deployment_logs', 'app_runtime', 'app_vms', 'app_sites', 'app_site_files',
  // an org's connections to code hosts: written by the control plane that is asked, and read by those that build there
  'git_connections',
  // an app's alerts: decided from its releases and the health of its VMs, by the region that has both
  'app_alert_events', 'app_alert_state',
  // how each box of the region does with a target of log lines
  'app_log_target_state',
  // an app's cron jobs and their runs: each run is a VM of a release
  'app_crons', 'app_cron_runs',
  // a browser is its sandbox plus a name: written where the sandbox is
  'browsers',
  // a browser's CAPTCHA solves: with the browser, and with the billing_events they charge
  'browser_captcha_solves',
  // a browser's lifecycle events: written with the browser row they number
  'browser_events',
  // a browser's recordings and their chunks: with the browser, in its region's bucket
  'browser_recordings', 'browser_recording_chunks',
  // a runner VM is its sandbox plus a GitHub job: written where the sandbox is.
  // The org's GitHub link and repositories sit with them, so one transaction
  // covers a webhook delivery; runners run in the region that holds the link.
  'runner_installations', 'runner_repos', 'runner_runs', 'runner_jobs', 'runner_vms',
  'runner_webhook_deliveries', 'runner_spawn_failures', 'runner_abuse_flags',
  // a runner VM's CPU and memory samples, read from its sandbox row
  'runner_metric_points',
  // a job's start trace: written beside the job and the VM that ran it
  'runner_trace_spans',
  // a sticky disk and its leases name volumes, which are regional: with the VMs that mount them
  'runner_sticky_disks', 'runner_sticky_leases',
  // test analytics: written by the runner VMs' uploads, read beside their jobs
  'runner_test_tokens', 'runner_test_uploads', 'runner_test_cases', 'runner_test_results', 'runner_test_settings',
  // the Runners service's incidents: with the runner tables they describe
  'runner_incidents', 'runner_incident_updates',
  // the shared runner cache's entries, counters, retention and sweep leases:
  // written by this region's cache nodes beside the runner VMs they serve
  'runner_cache_entries', 'runner_cache_repo_stats', 'runner_cache_policies', 'runner_cache_sweeps',
  // runner image builds and rebuild requests: built from this region's templates by its leader
  'runner_images', 'runner_image_requests',
  // which templates are resident in THIS region's bucket — written by this
  // region's replicator, read by this region's placement; nothing else needs it
  'template_regions',
  // storage
  'volumes', 'volume_attachments', 'volume_snapshots', 'volume_write_leases', 'volume_org_usage',
  // a volume cache entry names a volume of this region (volcache/schema.ts)
  'volume_cache_entries',
  'local_volume_quota_reservations', 'local_volume_rate_events',
  'shared_volume_quota_reservations', 'shared_volume_rate_events', 'shared_volume_rw_capabilities',
  'shared_volume_rw_multipart_parts', 'shared_volume_rw_multipart_uploads', 'shared_volume_rw_operations',
  'shared_volume_rw_targets', 'shared_volume_usage_reconciliation',
  'juicefs_filesystem_bootstraps', 'juicefs_filesystem_recovery_epochs',
  'juicefs_filesystem_recovery_evidence_attempts', 'juicefs_filesystem_recovery_evidence_submissions',
  'juicefs_filesystem_recovery_maintenance_members', 'juicefs_filesystem_recovery_participants',
  'juicefs_filesystem_recovery_resource_obligations', 'juicefs_filesystem_recovery_round_observations',
  'juicefs_filesystem_recovery_rounds', 'juicefs_git_checkpoints', 'juicefs_git_merges', 'juicefs_git_projects',
  'juicefs_git_usage_evidence_outbox', 'juicefs_git_usage_evidence_samples', 'juicefs_git_usage_evidence_watermarks',
  'juicefs_git_workspaces', 'juicefs_host_enrollments', 'juicefs_recovery_handoffs', 'juicefs_transport_closures',
  'juicefs_usage_evidence_outbox', 'juicefs_usage_evidence_samples', 'juicefs_usage_evidence_watermarks',
  'juicefs_volume_operations', 'juicefs_volume_rate_events',
  // Volumes v1: commit chain, mounts, write intents, the merge FIFO and derived
  // sub_path images. All keyed to volumes, which is regional.
  'volume_commits', 'volume_tags', 'volume_mounts', 'volume_node_replicas', 'volume_commit_intents', 'volume_merge_jobs',
  'volume_drive_log', 'volume_retention_marks', 'volume_commit_redactions',
  'volume_subimages', 'volume_commit_meta', 'volume_pending_blocks', 'volume_pending_commits', 'volume_commit_uploads', 'volume_ext4_features', 'volume_recipe_writes',
  // A volume's connected bucket, its per-object sync records and its sync runs.
  'volume_sources', 'volume_source_objects', 'volume_source_runs',
  // the volume S3 API's per-object headers and checksums (vol/s3Objects.ts)
  'volume_s3_objects',
  // A volume's latest conversion between block and shared asked through the API.
  'volume_convert_runs',
  'volume_move_recovery',
  // Format 2's chunk catalog: per org, the packs a region's volumes store chunks in.
  'volume_chunks', 'volume_chunk_refs', 'volume_chunk_copy',
  // metering, produced where the sandboxes run; settled into the global ledger
  // by the region's own finalizer through dbGlobal (billing_usage_outbox is the
  // hand-off queue and lives with its producer)
  'billing_events', 'sandbox_billing_watermark', 'billing_usage_segments', 'billing_usage_outbox',
  'billing_settlement_outbox',
  // Audit rows waiting to be shipped to the global audit_events (schema.ts).
  'audit_outbox',
  // usage export (OpenMeter) runs per region: its outbox, gap and rollup accounting stay with it
  'billing_usage_export_rollup', 'billing_usage_export_gaps',
  // per-region scratch state (the sampler cursor)
  'region_state',
  // this region's allocation per org and host pool, every 5 minutes: the
  // demand side of the capacity plan (capacitySampler.ts)
  'capacity_samples',
  // admin analytics rollups (adminRollups.ts), built by each region's leader from its own tables
  'admin_usage_hourly', 'admin_inference_hourly', 'admin_inference_upstream_hourly', 'admin_op_latency_daily',
  'billing_request_watermarks', 'billing_request_journal', 'billing_writer_fence_hits', 'status_samples',
  // where the erasure of an archived org stands in this region (orgErasure.ts):
  // each region erases its own rows and objects and keeps its own evidence row
  'org_erasures',
  // one row per named-model inference request, written by the serving region
  'inference_requests',
  // coordination among this region's control planes
  // Volume metering. Written by triggers on volumes / volume_snapshots
  // (migration 0108), which are regional, so a trigger cannot place them
  // anywhere else. The money they become reaches the global database the same
  // way every other regional meter does — through the settlement outbox.
  'volume_billing_intervals', 'volume_billing_interval_closes', 'volume_billing_usage', 'volume_barriers',
  // A sandbox's scratch disk: one host's local file, billed through the same
  // volume meter (migration 0159), so regional with its sandbox.
  'sandbox_scratch_disks',
  // The volume meter's billing events (GET /v1/billing/events), written with its
  // receipts; a Worker folder's measured bytes, billed by the same meter; and
  // the per-org counters of work Platinum absorbs (migration 0165).
  'volume_billing_events', 'worker_storage_usage', 'org_internal_costs',
  // Storage nodes are fleet hardware, like hosts and cache_nodes.
  'storage_nodes', 'storage_node_bootstrap_tokens',
  // Per-host CAS tier counters: foreign-keyed to hosts, which is regional.
  'host_cas_tier_hourly', 'host_cas_tier_cursor',
  // Network egress metering: reported by this region's hosts for this region's
  // sandboxes, settled into the global ledger through the settlement outbox.
  'sandbox_egress_cursor', 'sandbox_egress_hourly', 'sandbox_schedules',
  'leader_lease',
]);

type TableOwner = 'global' | 'regional';

export function ownerOf(table: string): TableOwner {
  if (GLOBAL_TABLES.has(table)) return 'global';
  if (REGIONAL_TABLES.has(table)) return 'regional';
  throw new Error(`db/ownership: table "${table}" is not classified — add it to GLOBAL_TABLES or REGIONAL_TABLES`);
}
