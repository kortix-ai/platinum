// OIDC trusts: which CI identity tokens may be exchanged for a short-lived API
// key of an organization (oidc/service.ts, POST /v1/auth/oidc/exchange).
//
// GLOBAL (db/ownership.ts) beside api_keys: the keys an exchange mints live
// there, and every read and write goes through dbGlobal.
//
// Re-exported from db/schema.ts so drizzle-kit and the migrator see it.

import { pgTable, text, integer, jsonb, timestamp, index } from 'drizzle-orm/pg-core';
import { bauthOrganization } from '../auth/schema';

export const oidcTrusts = pgTable('oidc_trusts', {
  id: text('id').primaryKey(),                                   // oidct_<ulid>
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  // Normalized: https, lowercase host, no trailing slash. Equal to the token's
  // `iss` byte for byte once the token's is normalized the same way.
  issuer: text('issuer').notNull(),
  audience: text('audience').notNull(),
  // Glob on the token's `sub` (oidc/match.ts): `*` any run of characters, `?` one.
  subjectPattern: text('subject_pattern').notNull(),
  // Extra claims that must match, { claim: glob }. Empty object = none.
  claims: jsonb('claims').notNull().$type<Record<string, string>>().default({}),
  // Canonical scopes (scopes.ts normalizeScopes) the minted key carries.
  scopes: jsonb('scopes').notNull().$type<string[]>(),
  // Lifetime of a minted key, seconds.
  ttlSeconds: integer('ttl_seconds').notNull(),
  name: text('name'),
  // What the trust stands on (service.ts trustMaker): the API key it was made
  // with (key_...), else the dashboard session's user id. It mints only while
  // that key is live and its person an owner or admin (trustCreatorRefusal).
  createdBy: text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  // Soft delete: the row stays so audit rows and minted keys keep resolving.
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (t) => ({
  // The exchange's one lookup: live trusts for an issuer.
  issuerIdx: index('oidc_trusts_issuer_idx').on(t.issuer),
  orgIdx: index('oidc_trusts_org_idx').on(t.orgId),
}));
