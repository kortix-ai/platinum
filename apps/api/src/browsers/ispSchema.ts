// ISP mode (ispPool.ts): Platinum's pool of static ISP IPs, and the claims that tie one IP to
// one saved profile, or to one browser started without a profile.
//
// GLOBAL tables (db/ownership.ts), read and written through dbGlobal. A profile is global and
// may start browsers in any region; two regions claiming for one org must see one row, and the
// rule that an IP is never held by two orgs at once has to be one unique index in one database.
//
// Re-exported from db/schema.ts so drizzle-kit and the migrator see them.

import { pgTable, text, timestamp, uniqueIndex, index, integer, jsonb } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { bauthOrganization } from '../auth/schema';

/** One static ISP IP the provider allocated to Platinum. */
export const ispPoolIps = pgTable('isp_pool_ips', {
  id: text('id').primaryKey(),                                   // isp_<ulid>
  // The provider adapter that builds its proxy URL (residentialProxy.ts PROVIDERS[*].isp).
  provider: text('provider').notNull(),
  ip: text('ip').notNull(),
  // ISO 3166-1 alpha-2, lowercase: the country it was BOUGHT for (isp_purchases), or for an IP
  // first seen in the zone's list, the provider's geolocation then. A later sync never rewrites
  // it: a claim's country, and the pool count the top-up reads, stay put (ispSweep.ts).
  country: text('country').notNull(),
  // The provider's zone the IP is allocated in.
  zone: text('zone').notNull(),
  // available: claimable (subject to the reuse cooldown); claimed: an open claim holds it;
  // retired: the provider no longer lists it, so nothing may claim it.
  state: text('state').notNull().default('available'),
  // When its last claim ended. Another org may claim it ISP_REUSE_COOLDOWN_DAYS later.
  releasedAt: timestamp('released_at', { withTimezone: true }),
  // The org that held it last; that org may claim it again at once.
  lastOrgId: text('last_org_id'),
  // An operator reservation (limits.org_overrides[orgId].ispReserved): only this org may claim it.
  reservedOrgId: text('reserved_org_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  providerIp: uniqueIndex('isp_pool_ips_provider_ip_uniq').on(t.provider, t.ip),
  pick: index('isp_pool_ips_pick_idx').on(t.country, t.state),
}));

/** One org holding one pool IP, for a profile or for one browser. Kept after release, as the
 *  record of who held which IP when (abuse reports name an IP and a time). */
export const ispClaims = pgTable('isp_claims', {
  id: text('id').primaryKey(),                                   // ispc_<ulid>
  ipId: text('ip_id').notNull().references(() => ispPoolIps.id),
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  // Exactly one of the two (isp_claims_one_holder_check). No foreign key to browser_profiles:
  // a profile's delete releases its claim in code (cooldown, last org), and the sweep releases
  // any claim whose profile is gone. browsers is regional, so it cannot be referenced here.
  profileId: text('profile_id'),
  browserId: text('browser_id'),
  claimedAt: timestamp('claimed_at', { withTimezone: true }).defaultNow().notNull(),
  // Every grant of the IP to a running browser, at most once an hour. Idle for
  // ISP_IDLE_RELEASE_DAYS: released. A create alone never stamps it: a create that is then
  // refused (an org at $0) must not keep an idle claim alive.
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }).defaultNow().notNull(),
  // The first grant of the IP to a host. Null: the claim never carried traffic.
  grantedAt: timestamp('granted_at', { withTimezone: true }),
  // A later create of the profile picked the claim up (claimIspIp). What tells a create's
  // give-back that another create is using the claim.
  pickedAt: timestamp('picked_at', { withTimezone: true }),
  // The pool row's released_at and last_org_id before this claim took it. A claim given back
  // before any grant puts them back, so a refused create starts no cooldown (ispPool.ts).
  prevReleasedAt: timestamp('prev_released_at', { withTimezone: true }),
  prevLastOrgId: text('prev_last_org_id'),
  // The billing cursor: every hour before it is charged (ispSweep.ts billIspClaims).
  billedThrough: timestamp('billed_through', { withTimezone: true }).notNull(),
  releasedAt: timestamp('released_at', { withTimezone: true }),
  // profile_deleted | browser_deleted | browser_failed | owner | idle | retired | create_refused
  releaseReason: text('release_reason'),
}, (t) => ({
  openIp: uniqueIndex('isp_claims_open_ip_uniq').on(t.ipId).where(sql`${t.releasedAt} is null`),
  openProfile: uniqueIndex('isp_claims_open_profile_uniq').on(t.profileId).where(sql`${t.releasedAt} is null and ${t.profileId} is not null`),
  openBrowser: uniqueIndex('isp_claims_open_browser_uniq').on(t.browserId).where(sql`${t.releasedAt} is null and ${t.browserId} is not null`),
  openLastUsed: index('isp_claims_open_last_used_idx').on(t.lastUsedAt).where(sql`${t.releasedAt} is null`),
}));

/** Every ISP IP purchase the top-up asked a provider for (ispSweep.ts topUp). Written BEFORE the
 *  provider is called, so a purchase whose answer was lost still counts against the monthly
 *  budget (isp.monthly_purchase_max_ips); `requested` is what counts, whatever came back. */
export const ispPurchases = pgTable('isp_purchases', {
  id: text('id').primaryKey(),                                   // ispbuy_<ulid>
  provider: text('provider').notNull(),
  zone: text('zone').notNull(),
  // The country asked for, ISO 3166-1 alpha-2, lowercase. Bought IPs keep it.
  country: text('country').notNull(),
  requested: integer('requested').notNull(),
  // pending (asked, no answer yet) | bought | failed
  status: text('status').notNull().default('pending'),
  bought: integer('bought'),
  ips: jsonb('ips').$type<string[]>(),
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  answeredAt: timestamp('answered_at', { withTimezone: true }),
}, (t) => ({
  created: index('isp_purchases_created_idx').on(t.createdAt),
}));
