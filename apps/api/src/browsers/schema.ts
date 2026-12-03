// Platinum Browsers: one row per browser, each backed by exactly one sandbox.
//
// The row holds only what the sandbox does not: the caller's name and
// idempotency key, and the browser's own lifecycle markers (ready, failed,
// deleted). Its status is derived from those plus the sandbox's state
// (browsers/service.ts), never stored twice.
//
// Re-exported from db/schema.ts so drizzle-kit and the migrator see it.

import { pgTable, text, integer, boolean, jsonb, timestamp, uniqueIndex, index } from 'drizzle-orm/pg-core';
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
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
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
  orgCreated: index('browsers_org_created_idx').on(t.orgId, t.createdAt).where(sql`${t.deletedAt} is null`),
}));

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
