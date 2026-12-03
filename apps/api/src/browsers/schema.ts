// Platinum Browsers: one row per browser, each backed by exactly one sandbox.
//
// The row holds only what the sandbox does not: the caller's name and
// idempotency key, and the browser's own lifecycle markers (ready, failed,
// deleted). Its live status is derived from those plus the sandbox's state
// (browsers/service.ts), never stored twice: the sandbox layer moves that
// state (idle pause, wake on connect, a host lost) without asking this module.
// What it stores is the end: `ended_at` and `end_reason`, written once by the
// path that ended the browser, kept for the retention window, then purged.
//
// Re-exported from db/schema.ts so drizzle-kit and the migrator see it.

import { pgTable, text, integer, boolean, jsonb, timestamp, uniqueIndex, index, check } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { bauthOrganization } from '../auth/schema';
import type { ProxyView } from './proxy';

export const browsers = pgTable('browsers', {
  id: text('id').primaryKey(),                                   // brw_<ulid>
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  // No .references() to sandboxes: db/schema.ts re-exports this file, so the
  // import would be a cycle (same call as app_deployments.sandbox_id). Null
  // until the sandbox create answers.
  sandboxId: text('sandbox_id'),
  name: text('name'),
  // The region the caller asked for; the sandbox row says where it landed.
  region: text('region'),
  idleTimeoutMinutes: integer('idle_timeout_minutes').notNull().default(0),
  // Per actor, like POST /v1/sandboxes: two keys of one org never collide.
  idempotencyKey: text('idempotency_key'),
  actorKey: text('actor_key'),
  // Set once CDP first answered. Null with no failure = still starting.
  readyAt: timestamp('ready_at', { withTimezone: true }),
  failedAt: timestamp('failed_at', { withTimezone: true }),
  lastError: text('last_error'),
  // Web Bot Auth (browsers/webBotAuth.ts): sha256 hex of the token the guest's
  // signer presents. Null = the browser's requests are not signed.
  webBotAuthTokenHash: text('web_bot_auth_token_hash'),
  createdBy: text('created_by'),
  // Milliseconds, as the list's cursor and every region's merge compare it (browsers/cursor.ts):
  // a microsecond the API never shows would put a row on both sides of a page boundary.
  createdAt: timestamp('created_at', { withTimezone: true }).default(sql`date_trunc('milliseconds', now())`).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  // How the browser ended, set once with failed_at or deleted_at by the path that ended it:
  // 'deleted' (DELETE /v1/browsers/:id), 'failed' (its create failed or was interrupted),
  // 'orphaned' (its sandbox was deleted outside the browsers API). Both null while it lives.
  endedAt: timestamp('ended_at', { withTimezone: true }),
  endReason: text('end_reason').$type<EndReason>(),
  // The saved profile the browser started from (browsers/profiles.ts), null without one or for
  // a browser made before this was recorded. No FK: profiles are global, this table regional.
  profileId: text('profile_id'),
  // The browser's proxy (browsers/proxy.ts), null without one. `proxy` is what reads show
  // (server, whether it signs in, the exit and geo seen at start), never a credential;
  // `proxy_enc` is the upstream with its credentials, sealed as secrets.ts AES-256-GCM
  // `{ v: 2, n, c }` with an AAD naming the org and the browser.
  proxy: jsonb('proxy').$type<ProxyView>(),
  proxyEnc: jsonb('proxy_enc').$type<{ v: 2; n: string; c: string }>(),
  // The caller's owner tags (browsers/metadata.ts): string to string, null when none.
  metadata: jsonb('metadata').$type<Record<string, string>>(),
}, (t) => ({
  sandboxUniq: uniqueIndex('browsers_sandbox_id_uniq').on(t.sandboxId).where(sql`${t.sandboxId} is not null`),
  idemUniq: uniqueIndex('browsers_org_actor_idem_uniq').on(t.orgId, t.actorKey, t.idempotencyKey)
    .where(sql`${t.idempotencyKey} is not null`),
  // The list's order (created_at DESC, id DESC), scanned backwards: every row, and the live ones
  // apart, since the default list reads only those and counts them for `total`.
  orgCreated: index('browsers_org_created_id_idx').on(t.orgId, t.createdAt, t.id),
  orgActive: index('browsers_org_active_idx').on(t.orgId, t.createdAt, t.id).where(sql`${t.endedAt} is null`),
  orgProfile: index('browsers_org_profile_idx').on(t.orgId, t.profileId).where(sql`${t.profileId} is not null`),
  // The retention purge's scan (browsers/service.ts purgeEndedBrowsers).
  ended: index('browsers_ended_idx').on(t.endedAt).where(sql`${t.endedAt} is not null`),
  // An end has both halves, and only a browser marked failed or deleted has one: so a row whose
  // status is live has no ended_at, which is what lets the live list read browsers_org_active_idx.
  endCk: check('browsers_end_ck', sql`(${t.endedAt} IS NULL) = (${t.endReason} IS NULL) AND (${t.endedAt} IS NULL OR ${t.deletedAt} IS NOT NULL OR ${t.failedAt} IS NOT NULL)`),
}));

/** How a browser ended (browsers.end_reason). Clients treat a value they do not know as opaque. */
export type EndReason = 'deleted' | 'failed' | 'orphaned';

// A saved profile: a browser's cookies and localStorage under a name, for later
// browsers to start from (browsers/profiles.ts). Org-owned and usable from any
// region, so it is a global table, read and written through dbGlobal.
//
// The state is a credential (live session cookies), so it is stored only
// sealed: `state_enc` is secrets.ts's AES-256-GCM `{ v: 2, n, c }`, its AAD
// naming the org and the profile. The counts beside it are what reads show.
export const browserProfiles = pgTable('browser_profiles', {
  id: text('id').primaryKey(),                                   // bpf_<ulid>
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  name: text('name').notNull(),
  // Null until the first save or upload.
  stateEnc: jsonb('state_enc').$type<{ v: 2; n: string; c: string }>(),
  stateBytes: integer('state_bytes').notNull().default(0),
  cookieCount: integer('cookie_count').notNull().default(0),
  origins: jsonb('origins').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  savedAt: timestamp('saved_at', { withTimezone: true }),
  // false = non-exportable (a "sealed profile" to the API): the state loads into
  // browsers and takes saves and uploads, and is never downloaded, by any key.
  // One way: a trigger (migration 0218) refuses setting it back to true.
  exportable: boolean('exportable').notNull().default(true),
  // The caller's owner tags (browsers/metadata.ts): string to string, null when none.
  metadata: jsonb('metadata').$type<Record<string, string>>(),
  createdBy: text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  orgName: uniqueIndex('browser_profiles_org_name_uniq').on(t.orgId, t.name),
}));
