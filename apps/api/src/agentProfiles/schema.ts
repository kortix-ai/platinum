// Agent profiles: a named set of an org's AI credentials and agent settings.
//
// A profile holds no credential. It names org secrets (org_secrets, placeholder
// mode) by provider, and a sandbox created with `profile` gets them attached
// through the ordinary secrets path, so the key never enters the sandbox. The
// rest is plain settings: which agent is the default and which model each one runs.
//
// Global, like org_secrets: a profile is an org definition edited in the
// dashboard and used by creates in every region (db/ownership.ts).

import { pgTable, text, boolean, jsonb, timestamp, uniqueIndex, index } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { bauthOrganization } from '../auth/schema';

/** provider id (catalog.ts) -> org secret id, or several in the order they are
 *  used: the next one takes over when an account runs out (orgSecrets/keyFailover.ts). */
export type ProfileKeys = Record<string, string | string[]>;
/** agent id (catalog.ts) -> its settings in this profile. */
export type ProfileAgents = Record<string, { provider?: string; model?: string }>;
/** provider id -> its plain settings, e.g. {"amazon-bedrock": {"region": "eu-west-1"}}. */
export type ProfileProviderSettings = Record<string, { region?: string }>;

export const agentProfiles = pgTable('agent_profiles', {
  id: text('id').primaryKey(),                       // apf_<ulid>
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  name: text('name').notNull(),
  // At most one live default per org (defaultUniq).
  isDefault: boolean('is_default').notNull().default(false),
  defaultAgent: text('default_agent'),
  keys: jsonb('keys').$type<ProfileKeys>().notNull().default({}),
  agents: jsonb('agents').$type<ProfileAgents>().notNull().default({}),
  providerSettings: jsonb('provider_settings').$type<ProfileProviderSettings>().notNull().default({}),
  createdBy: text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (t) => ({
  nameUniq: uniqueIndex('agent_profiles_org_name_uniq').on(t.orgId, t.name).where(sql`${t.deletedAt} is null`),
  defaultUniq: uniqueIndex('agent_profiles_org_default_uniq').on(t.orgId).where(sql`${t.isDefault} and ${t.deletedAt} is null`),
  orgIdx: index('agent_profiles_org_idx').on(t.orgId).where(sql`${t.deletedAt} is null`),
}));
