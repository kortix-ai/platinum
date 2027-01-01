// ChatGPT sign-ins: what the control plane keeps so that Codex in a sandbox can
// run on a ChatGPT plan without the sandbox ever holding the login.
//
// One row is one sign-in. It starts `pending` (a device code waiting for the
// user), and once approved it owns a refresh token and points at the org secret
// that holds the current access token. That secret is an ordinary
// placeholder-mode secret, so reaching a sandbox, the egress swap, rotation and
// deletion all stay the secrets path's. The refresh token is here and nowhere
// else: it is not an org secret because those can be listed, bound to a sandbox
// and leased to a host, and this one must never be.
//
// Global (db/ownership.ts), like agent_profiles and org_secrets.

import { pgTable, text, integer, jsonb, timestamp, uniqueIndex, index } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { bauthOrganization } from '../../auth/schema';
import { orgSecrets } from '../../orgSecrets/schema';
import type { SecretEnvelopeV2 } from '../../orgSecrets/crypto';

/**
 * pending     a device code the user has not approved yet
 * active      signed in; refreshed before each expiry (refresh.ts)
 * signed_out  OpenAI refused the refresh token: the user has to sign in again
 * failed      the sign-in did not complete; kept briefly so the dashboard can say why
 */
export type ChatgptLoginStatus = 'pending' | 'active' | 'signed_out' | 'failed';

/** The id-token claims that are kept. `email` is shown in the dashboard and never written into a sandbox. */
export type ChatgptAccount = { accountId: string; userId: string | null; plan: string | null; email: string | null };

export const chatgptLogins = pgTable('chatgpt_logins', {
  id: text('id').primaryKey(),                       // cgl_<ulid>
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  // The profile the sign-in was started from. No FK: a profile is soft-deleted,
  // and its sandboxes keep their login.
  profileId: text('profile_id').notNull(),
  status: text('status').$type<ChatgptLoginStatus>().notNull().default('pending'),
  // The org secret holding the current access token. Null until approved.
  secretId: text('secret_id').references(() => orgSecrets.id, { onDelete: 'cascade' }),
  account: jsonb('account').$type<ChatgptAccount>(),
  // Why the sign-in failed or was lost, for the dashboard. Never a token or a response body.
  error: text('error'),

  // While pending.
  deviceEnc: jsonb('device_enc').$type<SecretEnvelopeV2>(),
  pollIntervalS: integer('poll_interval_s'),
  nextPollAt: timestamp('next_poll_at', { withTimezone: true }),
  codeExpiresAt: timestamp('code_expires_at', { withTimezone: true }),

  // Once approved. refresh_gen is bound into the envelope and bumped by every rotation.
  refreshEnc: jsonb('refresh_enc').$type<SecretEnvelopeV2>(),
  refreshGen: integer('refresh_gen').notNull().default(0),
  accessExpiresAt: timestamp('access_expires_at', { withTimezone: true }),
  refreshAt: timestamp('refresh_at', { withTimezone: true }),
  refreshedAt: timestamp('refreshed_at', { withTimezone: true }),
  refreshFailures: integer('refresh_failures').notNull().default(0),
  // The one refresher: refresh tokens rotate, and using one twice signs the
  // account out, so a refresh runs only while holding this claim.
  claimId: text('claim_id'),
  claimedUntil: timestamp('claimed_until', { withTimezone: true }),

  createdBy: text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  secretUniq: uniqueIndex('chatgpt_logins_secret_uniq').on(t.secretId),
  orgIdx: index('chatgpt_logins_org_idx').on(t.orgId),
  refreshIdx: index('chatgpt_logins_refresh_idx').on(t.refreshAt).where(sql`${t.status} = 'active'`),
}));
