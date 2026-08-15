// On-demand app deployment (EXPERIMENTAL, flag-gated by flags.apps_enabled).
//
// ISOLATED module: two thin orchestration tables. An App's real state lives in
// the REUSED tables — the built rootfs is a `templates` row, the live VM is a
// `sandboxes` row — so app VMs inherit billing/metering, backup, host-loss
// failover and audit for free. We deliberately add NO columns to
// sandboxes/templates; these two tables + their FKs are the entire footprint.
//
// Removability: drop these tables (migration is additive) + delete the apps/
// dir + the wiring lines and the feature is gone with zero residue in the core
// path. Nothing in the core schema references these.

import { pgTable, text, integer, jsonb, timestamp, uniqueIndex, index } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { bauthOrganization, bauthUser } from '../auth/schema';

// A deploy source is a tagged union. image + source (build-from-context) +
// git (clone → Dockerfile if present, else nixpacks framework auto-detect).
// Stored as jsonb so adding a kind never migrates.
export type AppSource =
  | { kind: 'image'; image: string }
  | { kind: 'source'; context_s3_key: string; dockerfile?: string }
  // token_enc: an ENCRYPTED git access token (PAT / fine-grained / installation
  // token) for PRIVATE repos. Stored encrypted (secrets vault), decrypted only
  // at build time, injected as x-access-token into the clone URL, never logged.
  // connection_id: a reusable git_connections row (PAT or GitHub App install) —
  // resolved to a fresh token at build time. Preferred over inline token_enc.
  | { kind: 'git'; repo: string; ref?: string; subdir?: string; dockerfile?: string; token_enc?: { n: string; c: string }; connection_id?: string };

// runtime_env value: a secret value is encrypted at rest (EncryptedSecret shape
// {n,c}); a plain value is a string. GET masks secrets (write-only).
export type AppEnvValue = { value: string } | { secret: { n: string; c: string } };

// An App = stable identity (app_<ulid>, org-unique slug) + source + env +
// pointers to the CURRENT live deployment/VM + a stable name-based URL.
export const apps = pgTable('apps', {
  id: text('id').primaryKey(),                    // app_<ulid>
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  slug: text('slug').notNull(),                   // DNS label → <slug>.apps.<domain>
  name: text('name'),
  source: jsonb('source').$type<AppSource>().notNull(),
  // Build-time args (→ from-spec steps / build channel). Distinct from runtime.
  buildEnv: jsonb('build_env').$type<Record<string, string>>().notNull().default({}),
  // Runtime env (→ /etc/pt-env). Secret values encrypted at rest.
  runtimeEnv: jsonb('runtime_env').$type<Record<string, AppEnvValue>>().notNull().default({}),
  port: integer('port').notNull(),                // the app's HTTP port (health + URL front)
  healthPath: text('health_path').notNull().default('/'),
  cpu: integer('cpu'),
  ramMb: integer('ram_mb'),
  diskGb: integer('disk_gb'),
  region: text('region'),
  // The live release + its VM. current_sandbox_id is denormalized so the CP
  // proxy resolves the slug → VM in one JOIN. Both null until the first deploy
  // reaches healthy.
  currentDeploymentId: text('current_deployment_id'),
  currentSandboxId: text('current_sandbox_id'),
  // created | deploying | running | degraded | stopped | failed
  state: text('state').notNull().default('created'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  createdBy: text('created_by'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (t) => ({
  // Slug is unique per org among live apps — mirrors sandboxes' org-name uniq.
  slugUniq: uniqueIndex('apps_org_slug_uniq').on(t.orgId, t.slug).where(sql`${t.deletedAt} is null`),
}));

// A Deployment = one immutable release. env_snapshot freezes the (decryptable)
// env at deploy so a rollback restores the exact image+env of that release.
export const appDeployments = pgTable('app_deployments', {
  id: text('id').primaryKey(),                    // dpl_<ulid>
  appId: text('app_id').notNull().references(() => apps.id, { onDelete: 'cascade' }),
  orgId: text('org_id').notNull(),                // denormalized for org-scoped queries
  seq: integer('seq').notNull(),                  // 1,2,3… human release number
  source: jsonb('source').$type<AppSource>().notNull(),
  templateId: text('template_id'),                // built rootfs (null while building)
  sandboxId: text('sandbox_id'),                  // booted VM (null until boot)
  envSnapshot: jsonb('env_snapshot').$type<Record<string, AppEnvValue>>(),
  // building | booting | healthy | live | superseded | failed
  status: text('status').notNull().default('building'),
  errorMessage: text('error_message'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  createdBy: text('created_by'),
}, (t) => ({
  seqUniq: uniqueIndex('app_deployments_app_seq_uniq').on(t.appId, t.seq),
}));

// A reusable git provider connection, per org. Two kinds:
//   'pat'                      — token_enc = encrypted {pat}
//   'github_app_installation'  — token_enc = {} (minted just-in-time from
//                                installation_id via the App private key)
// Referenced by a git AppSource's connection_id → resolved to a fresh clone
// token at build time. Isolated + additive; drop with the apps feature.
export type GitConnectionKind = 'pat' | 'github_app_installation';
export const gitConnections = pgTable('git_connections', {
  id: text('id').primaryKey(),                        // gc_<ulid>
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  provider: text('provider').notNull().default('github'),
  kind: text('kind').$type<GitConnectionKind>().notNull(),
  name: text('name'),                                 // user-facing label
  accountLogin: text('account_login'),                // GitHub user/org the creds belong to
  tokenEnc: jsonb('token_enc').$type<{ n: string; c: string }>(),   // encrypted {pat} for kind='pat'
  installationId: integer('installation_id'),         // for kind='github_app_installation'
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  createdBy: text('created_by'),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (t) => ({
  orgIdx: index('git_connections_org_idx').on(t.orgId),
  liveInstallationUniq: uniqueIndex('git_connections_live_installation_uniq')
    .on(t.orgId, t.installationId)
    .where(sql`${t.installationId} is not null and ${t.deletedAt} is null`),
}));

// One-time, short-lived CSRF states for the public GitHub App callback. Only a
// SHA-256 digest is stored so a database read cannot recover a live callback
// credential. Atomic consumedAt claiming makes replay fail across CP replicas.
export const githubInstallStates = pgTable('github_install_states', {
  stateHash: text('state_hash').primaryKey(),
  orgId: text('org_id').notNull().references(() => bauthOrganization.id, { onDelete: 'cascade' }),
  createdBy: text('created_by').references(() => bauthUser.id, { onDelete: 'set null' }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  liveIdx: index('github_install_states_live_idx').on(t.expiresAt),
}));
