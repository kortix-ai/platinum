// Platinum Browsers: one row per browser, each backed by exactly one sandbox.
//
// The row holds only what the sandbox does not: the caller's name and
// idempotency key, and the browser's own lifecycle markers (ready, failed,
// deleted). Its status is derived from those plus the sandbox's state
// (browsers/service.ts), never stored twice.
//
// Re-exported from db/schema.ts so drizzle-kit and the migrator see it.

import { pgTable, text, integer, bigint, boolean, jsonb, timestamp, uniqueIndex, index, customType } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { primaryKey } from 'drizzle-orm/pg-core';
import { bauthOrganization } from '../auth/schema';
import type { ProxyView } from './proxy';
import type { CaptchaSettings } from './captchaBody';
import type { Machine } from './fingerprint';
import type { AutoState } from './auto';

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({ dataType: () => 'bytea' });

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
  // Set once the create handed the browser out. Null with no failure = still starting.
  readyAt: timestamp('ready_at', { withTimezone: true }),
  // Set once Chromium answered on its CDP endpoint. A create that waits for Chromium sets it with
  // ready_at; a restored create hands the browser out first (browsers/service.ts), and a probe
  // that gets an answer sets it later. Until then the browser reads `starting`, not `unresponsive`.
  chromiumAnsweredAt: timestamp('chromium_answered_at', { withTimezone: true }),
  failedAt: timestamp('failed_at', { withTimezone: true }),
  lastError: text('last_error'),
  // Web Bot Auth (browsers/webBotAuth.ts): sha256 hex of the token the guest's
  // signer presents. Null = the browser's requests are not signed.
  webBotAuthTokenHash: text('web_bot_auth_token_hash'),
  // The org's own signing key it signs with (browser_signing_keys.kid), and that key's
  // rotation line: once the key retires, the newest live key of the line signs instead.
  // Both null = the platform's key (or no signing at all, when the hash is null).
  webBotAuthKeyId: text('web_bot_auth_key_id'),
  webBotAuthKeyLineage: text('web_bot_auth_key_lineage'),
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
  // The saved profile the create started from (browser_profiles.id), null without one. With
  // `persist`, the browser holds the profile (browser_profiles.exclusive_browser_id, profileLease.ts)
  // until it is deleted, and every stop the API makes saves it into the profile first
  // (browsers/persist.ts). The outcome of the last such save: `last_persist_at` when one succeeded,
  // `last_persist_error` ({ code, message, at }) when the latest one failed, cleared by the next success.
  profileId: text('profile_id'),
  persist: boolean('persist').notNull().default(false),
  lastPersistAt: timestamp('last_persist_at', { withTimezone: true }),
  lastPersistError: jsonb('last_persist_error').$type<{ code: string; message: string; at: string }>(),
  // The one save-before-stop running for this browser (persist.ts): a token and when it was taken.
  // A pause, a delete and a sweep that find it held wait for it instead of saving again.
  persistClaim: text('persist_claim'),
  persistClaimAt: timestamp('persist_claim_at', { withTimezone: true }),
  // CAPTCHA solving (browsers/captcha.ts): the create's `captcha` ({ solve, max_solves,
  // max_spend_micros }), null = off. The guest's agent presents a per-browser token whose sha256
  // hex is kept here (the token itself only ever reaches the guest, as a root-owned 0600 file).
  captcha: jsonb('captcha').$type<CaptchaSettings>(),
  captchaTokenHash: text('captcha_token_hash'),
  // Restricted CDP (service.ts keepRestrictedCurrent): the filter generation its guest was last
  // proven to run (guest/cdp-filter.cjs GENERATION; null = full access, or set up before it was
  // recorded), how many upgrades in place have failed in a row since, and when the last one did
  // (an hour later the count starts over).
  restrictedCdpVersion: integer('restricted_cdp_version'),
  restrictedUpgradeFailures: integer('restricted_upgrade_failures').notNull().default(0),
  restrictedUpgradeFailedAt: timestamp('restricted_upgrade_failed_at', { withTimezone: true }),
  // mode "auto" (browsers/auto.ts): the browser's egress as it is now (direct, or residential once
  // a site blocked the datacenter address), its country, the hosts it reaches directly while on
  // the exit, and how many egress changes it made. Null = not an auto browser. The guest's agent
  // presents the captcha token above for auto's routes too.
  auto: jsonb('auto').$type<AutoState>(),
  // solve_captchas at create (guest/captcha-solver.cjs): reads show it, the org's hourly cap counts
  // it (deleted browsers included; index browsers_org_solve_captchas_idx, migrations/
  // 2026-12-04-browsers-solve-captchas-index.sql), and a handoff holds the solver (live.ts).
  solveCaptchas: boolean('solve_captchas').notNull().default(false),
  // Created with record: true (browsers/recordings.ts): the guest runs the recorder.
  record: boolean('record').notNull().default(false),
  // The page's viewport the create asked for (fingerprint.ts withViewport); null: the drawn one.
  viewport: jsonb('viewport').$type<{ width: number; height: number }>(),
  // Who reads the guest's recordings out right now (recordings.ts collect): one control-plane
  // process at a time per browser, until this passes.
  recordingLeaseUntil: timestamp('recording_lease_until', { withTimezone: true }),
  // The recorder's limits as the create gave them (recordingCollect.ts recorderSettings): what the
  // control plane holds this browser's recordings to, whatever the config says later.
  recordingLimits: jsonb('recording_limits').$type<{ maxSegmentMs: number; maxSegmentBytes: number }>(),
  // The machine the browser presents (fingerprint.ts Machine): { seed, platform } as drawn, or
  // { platform: 'linux' } for Chromium as it is (no fingerprint). A save into an unpinned profile
  // pins it there. Null for a browser made before migration 0228: its save pins nothing.
  fingerprint: jsonb('fingerprint').$type<Machine>(),
  // The extensions it was created with (browsers/extensions.ts attachedView), null when none.
  extensions: jsonb('extensions').$type<Array<{ id: string; name: string; version: string; chrome_id: string }>>(),
  // The org's login credentials (browser_credentials.id) this browser may sign in with
  // (browsers/credentials.ts, POST /v1/browsers/:id/login). Null or [] = none.
  credentialIds: jsonb('credential_ids').$type<string[]>(),
  // 'full' or 'restricted', as created (browsers/service.ts); null for a browser from before it was
  // recorded. Read by credentials.ts: a login is only ever sent to a restricted browser.
  cdpAccess: text('cdp_access'),
  // Set when the browser was created from a sealed profile (exportable: false), and never cleared:
  // it holds that profile's state, so it saves only into sealed profiles (browsers/profiles.ts).
  sealedAt: timestamp('sealed_at', { withTimezone: true }),
  // Set at the create when the browser started unlocked (browsers/unlocked.ts: the org's browserUnlocked grant and
  // nothing the in-VM isolation protects), and never after: a load-profile refuses such a browser (profiles.ts), so
  // no profile's sessions ever land in a Chromium with site isolation off. NULL for every other browser.
  unlockedAt: timestamp('unlocked_at', { withTimezone: true }),
  // Set the first time the sandbox API lets a call reach this browser's guest (exec, files, a terminal,
  // an exposure of another port...: browsers/sealedSandbox.ts). What it did may outlive a later mark,
  // so a sealed profile never loads into a touched browser.
  sandboxTouchedAt: timestamp('sandbox_touched_at', { withTimezone: true }),
  // Set by the create at row insert, from the release that records sandbox_touched_at on every gate
  // pass, and never after: a row without it may have been reached before touches were recorded (made
  // earlier, or touched through a control plane without the gate during a deploy), so a sealed profile
  // never loads into it (browsers/profiles.ts markSealedForLoad).
  pristineAt: timestamp('pristine_at', { withTimezone: true }),
  // Set while the browser is in its org's warm pool (browsers/warmPool.ts): the pool's key (kind,
  // network and the org's create settings). A pooled browser is no caller's yet: reads, lists, counts
  // and events leave it out, and its sandbox is platform inventory (metadata.pool). A create that
  // claims it clears this, once; it never goes back. Index browsers_org_pool_idx (org_id, pool_key) over
  // the pooled rows only: migrations/2026-12-05-browsers-warm-pool-index.sql (CONCURRENTLY, so not here).
  poolKey: text('pool_key'),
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
  // 'state' (the storageState above) or 'full': the whole Chromium user-data-dir, kept as sealed
  // archives in object storage (browsers/profileArchive.ts). `archives` lists the versions kept,
  // each with its object and its data key sealed under an AAD naming the org, the profile and the
  // version; `archive_version` is the one a browser loads; `archive_seq` the last version given out.
  format: text('format').$type<'state' | 'full'>().notNull().default('state'),
  archiveSeq: integer('archive_seq').notNull().default(0),
  archiveVersion: integer('archive_version'),
  archives: jsonb('archives').$type<import('./profileArchive').ArchiveVersion[]>().notNull().default(sql`'[]'::jsonb`),
  // The machine the profile is pinned to (fingerprint.ts Machine): the first browser saved into
  // it sets it, and every browser started from it presents it unless its create names another
  // platform. Null until then (a create draws browsers.default_platform). Migration 0228 pinned
  // every profile that existed before it to { platform: 'linux' }, the default it was saved under.
  fingerprint: jsonb('fingerprint').$type<Machine>(),
  // The zone each proxy session's exit last had for this profile's browsers, as the exit-IP lookup
  // through the proxy found it, keyed by the session (browsers/service.ts exitSessionKey: the proxy
  // type and requested country, plus a hash of a custom proxy's host and port):
  // {"managed:US":{"ip":"198.51.100.21","tz":"America/Chicago","at":1796300000}}. A browser whose
  // lookup fails keeps that zone, so the profile does not change timezone with the lookup. At most
  // 16 sessions, custom ones evicted before managed ones, oldest `at` first; a create reads only
  // its own session's entry. Not on reads. Null until a browser of it first follows an exit behind
  // a proxy that names a country.
  exitZones: jsonb('exit_zones').$type<Record<string, { ip: string; tz: string; at?: number }>>(),
  // The caller's own id for the profile (a platform customer's account id), unique in the org:
  // a create that names one already there answers that profile (profiles.ts createProfile). Null = none.
  externalId: text('external_id'),
  // The browser that holds the profile (profileLease.ts) until it is deleted: a create with
  // persist: true always, one with exclusive: true under the org's grant. Any other create from the
  // profile is refused with 409 profile_in_use, and only the holder saves into it. Null = none.
  exclusiveBrowserId: text('exclusive_browser_id'),
  createdBy: text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  orgName: uniqueIndex('browser_profiles_org_name_uniq').on(t.orgId, t.name),
  // Built CONCURRENTLY by apps/api/migrations/2026-12-05-browser-profiles-accounts.sql.
  orgExternal: uniqueIndex('browser_profiles_org_external_uniq').on(t.orgId, t.externalId).where(sql`${t.externalId} is not null`),
  // Built CONCURRENTLY by the same hand migration.
  exclusiveBrowser: index('browser_profiles_exclusive_browser_idx').on(t.exclusiveBrowserId).where(sql`${t.exclusiveBrowserId} is not null`),
}));

// A login an organization's browsers may sign in with (browsers/credentials.ts): a username,
// a password and an optional TOTP secret, for an exact set of https origins. Org-owned and used
// by browsers in any region, so a global table, read and written through dbGlobal like
// browser_profiles.
//
// The secret fields are stored only sealed: `secret_enc` is secrets.ts's AES-256-GCM
// `{ v: 2, n, c }` over {username, password, totp?}, its AAD naming the org, the credential and
// the origin set and login URL (where the password may be typed): a write to `origins` alone makes
// the row unopenable rather than sending the password somewhere new. Never returned, logged or
// audited. `has_totp` is what reads show of the TOTP secret.
export const browserCredentials = pgTable('browser_credentials', {
  id: text('id').primaryKey(),                                   // bcr_<ulid>
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  name: text('name').notNull(),
  // Exact https origins (scheme, host, port), canonical and sorted.
  origins: jsonb('origins').$type<string[]>().notNull(),
  // Where a login starts when the call names no URL; on one of `origins`.
  loginUrl: text('login_url'),
  secretEnc: jsonb('secret_enc').$type<{ v: 2; n: string; c: string }>().notNull(),
  hasTotp: boolean('has_totp').notNull().default(false),
  // The login pace (credentials.ts LOGIN_PACE): logins started in the current window.
  windowStart: timestamp('window_start', { withTimezone: true }),
  windowUses: integer('window_uses').notNull().default(0),
  // Logins in a row the site refused. At LOGIN_REFUSALS_MAX the credential stops logging in
  // until it is updated, so an agent's retries cannot lock the account.
  refusals: integer('refusals').notNull().default(0),
  // Set while a login with this credential runs (one at a time); a stale one (a crashed control
  // plane) is taken over after LOGIN_LOCK_S.
  loginStartedAt: timestamp('login_started_at', { withTimezone: true }),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  lastOutcome: text('last_outcome'),
  createdBy: text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  orgName: uniqueIndex('browser_credentials_org_name_uniq').on(t.orgId, t.name),
}));

// A sealed profile that was deleted (browsers/profiles.ts deleteProfile): its id, written in the same
// transaction as the delete, so a browser started from it is still known to hold sealed state once the
// profile is gone, in every region (browsers/sealedSandbox.ts browserSandboxSealed reads it through
// dbGlobal). Never updated. Global, beside browser_profiles; read and written through dbGlobal only.
export const sealedProfileTombstones = pgTable('sealed_profile_tombstones', {
  profileId: text('profile_id').primaryKey(),
  orgId: text('org_id').notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }).defaultNow().notNull(),
});

// An organization's own Web Bot Auth signing key (browsers/signingKeys.ts): an Ed25519 key
// pair its browsers can sign with instead of the platform's, so one org's reputation with a
// verifier is its own. Org-owned and used by browsers in any region, so a global table, read
// and written through dbGlobal like browser_profiles.
//
// The private key is stored only sealed: `private_key_enc` is secrets.ts's AES-256-GCM
// `{ v: 2, n, c }` over the 32-byte seed, its AAD naming the org and the key id. It is never
// returned, logged or audited. `kid` is the key's RFC 7638 JWK thumbprint: the id the API
// uses and the `keyid` a verifier sees.
export const browserSigningKeys = pgTable('browser_signing_keys', {
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  kid: text('kid').notNull(),
  name: text('name'),
  // The public key, base64url (the JWK's `x`).
  x: text('x').notNull(),
  privateKeyEnc: jsonb('private_key_enc').$type<{ v: 2; n: string; c: string }>().notNull(),
  // 'generated' (Platinum made it) or 'uploaded' (the org brought it).
  source: text('source').notNull(),
  // The Signature-Agent its signatures carry, fixed at create: Platinum's directory for the
  // org (agent_type 'hosted', /v1/web-bot-auth/directories/<directory_id>) or the org's own
  // directory URL ('own').
  signatureAgent: text('signature_agent').notNull(),
  agentType: text('agent_type').notNull(),
  // wbd_<hex>: derived from the org id, the same for every key of the org; names its hosted directory.
  directoryId: text('directory_id').notNull(),
  // The kid of the first key of its rotation line; a rotation's new key inherits it.
  lineage: text('lineage').notNull(),
  replaces: text('replaces'),
  replacedBy: text('replaced_by'),
  // Set by a rotation: after it the key leaves the directory and stops signing.
  retiresAt: timestamp('retires_at', { withTimezone: true }),
  createdBy: text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.orgId, t.kid] }),
  directory: index('browser_signing_keys_directory_idx').on(t.directoryId),
}));

// One CAPTCHA solve asked of the solver (browsers/captcha.ts), per browser. The row is written
// BEFORE the solver is asked (status 'pending'), so a solve the solver charged us for is found
// again after a crash and billed once (the sweep), and the caps count what is still pending.
// 'solved' rows carry the charge (billing_events id bill_captcha:<id>); 'failed' rows are free.
// Regional, with its browser. `solution_enc` holds the answer sealed (secrets.ts AES-256-GCM, AAD
// naming the org and the solve) until the guest has taken it, then null.
export const browserCaptchaSolves = pgTable('browser_captcha_solves', {
  id: text('id').primaryKey(),                                   // cap_<ulid>
  orgId: text('org_id').notNull(),
  browserId: text('browser_id').notNull(),
  sandboxId: text('sandbox_id'),
  // recaptcha_v2 | recaptcha_v3 | turnstile | cloudflare_challenge | aws_waf | geetest
  type: text('type').notNull(),
  // The page's host (never its path or query): what the event and the list show.
  host: text('host'),
  // auto (the browser's own agent) | manual (POST /v1/browsers/:id/captcha/solve)
  mode: text('mode').notNull(),
  // pending | solved | failed
  status: text('status').notNull(),
  errorCode: text('error_code'),
  // The solver's own task id, once it took the task: the sweep asks it again by this.
  taskId: text('task_id'),
  // The solve went through the browser's own exit (IP-bound types, captcha.ts).
  viaExit: boolean('via_exit').notNull().default(false),
  // What a success costs the org (µ$, the price table times the markup) and what the solver
  // charges us for it (µ$, the price table): equal while the markup is 0.
  priceMicros: bigint('price_micros', { mode: 'number' }).notNull().default(0),
  providerMicros: bigint('provider_micros', { mode: 'number' }).notNull().default(0),
  solutionEnc: jsonb('solution_enc').$type<{ v: 2; n: string; c: string }>(),
  latencyMs: integer('latency_ms'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  settledAt: timestamp('settled_at', { withTimezone: true }),
}, (t) => ({
  browserCreated: index('browser_captcha_solves_browser_created_idx').on(t.browserId, t.createdAt),
  orgCreated: index('browser_captcha_solves_org_created_idx').on(t.orgId, t.createdAt),
  pending: index('browser_captcha_solves_pending_idx').on(t.updatedAt).where(sql`${t.status} = 'pending'`),
}));

// What an org's auto browsers learned per site (browsers/auto.ts): the egress that loaded a host
// after the other one was blocked there. Written only when the change worked (the page after it
// passed the agent's verdict); read when a browser starts from a profile (a remembered residential
// site starts it on the exit) and when an auto browser changes egress (remembered direct hosts stay
// direct). Org-owned and used by browsers in every region, so a global table through dbGlobal,
// like browser_profiles. Keyed by the exact host the top document came from: the host egress
// policy matches exact hosts too, and no public-suffix list is needed to get it right.
export const browserSiteRoutes = pgTable('browser_site_routes', {
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  host: text('host').notNull(),
  // direct | residential
  egress: text('egress').notNull(),
  // ISO 3166-1 alpha-2 of the exit for residential, null for direct.
  country: text('country'),
  // What the agent saw on the other egress (auto.ts BLOCK_SIGNALS), e.g. aws_waf_challenge.
  signal: text('signal'),
  okCount: integer('ok_count').notNull().default(1),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  // After it the cheaper route is tried again (auto.ts MEMORY_TTL_DAYS).
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.orgId, t.host] }),
}));

// A session recording (browsers/recordings.ts): one running period of a browser created with
// record: true, as H.264 in fragmented MP4. Regional, with its browser. The video is stored in
// this region's bucket as numbered chunks (browser_recording_chunks), each sealed under the
// recording's own data key, which is kept here only sealed (secrets.ts encryptWithAad, its AAD
// naming the org, the browser and the recording). Erasing `key_enc` erases the video wherever a
// copy of an object survives. A deleted recording keeps its row (deleted_at, no key, no chunks)
// so its storage interval closes (billing) and its deletion stays on record.
export const browserRecordings = pgTable('browser_recordings', {
  id: text('id').primaryKey(),                                   // brec_<ulid>
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  browserId: text('browser_id').notNull().references(() => browsers.id),
  // The guest's name for it: its directory in the recorder's (recordingGuest.ts GUEST_ID_RE).
  guestId: text('guest_id').notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
  // Null while it records. Set by the guest's end of it, or by the control plane when the browser
  // stopped or was deleted under it (recordings.ts settleOpen).
  endedAt: timestamp('ended_at', { withTimezone: true }),
  endReason: text('end_reason'),
  // The time of the last byte stored: what a reader can play up to.
  lastAt: timestamp('last_at', { withTimezone: true }).notNull(),
  width: integer('width'),
  height: integer('height'),
  // The MP4's bytes, and the sealed bytes the bucket holds.
  bytes: bigint('bytes', { mode: 'number' }).notNull().default(0),
  storedBytes: bigint('stored_bytes', { mode: 'number' }).notNull().default(0),
  // What storage is billed on (the meter's trigger reads it): stored_bytes, copied every
  // BILL_EVERY_MS and when the recording ends, so a recording opens a billing interval every few
  // minutes rather than one per chunk (recordingCollect.ts).
  billedBytes: bigint('billed_bytes', { mode: 'number' }).notNull().default(0),
  billedAt: timestamp('billed_at', { withTimezone: true }),
  chunks: integer('chunks').notNull().default(0),
  // The bucket the chunks are in (this region's when it was recorded) and the sealed data key.
  bucket: text('bucket').notNull(),
  keyEnc: jsonb('key_enc').$type<{ v: 2; n: string; c: string }>(),
  // Deleted by the retention sweep once this passes, or earlier by DELETE.
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  guestUniq: uniqueIndex('browser_recordings_browser_guest_uniq').on(t.browserId, t.guestId),
  browserStarted: index('browser_recordings_browser_started_idx').on(t.browserId, t.startedAt),
  expiry: index('browser_recordings_expiry_idx').on(t.expiresAt).where(sql`${t.deletedAt} is null`),
  open: index('browser_recordings_open_idx').on(t.browserId).where(sql`${t.endedAt} is null and ${t.deletedAt} is null`),
  // The per-org cap on what is stored (recordingCollect.ts ORG_MAX_BYTES), and the erase retries.
  orgLive: index('browser_recordings_org_live_idx').on(t.orgId).where(sql`${t.deletedAt} is null`),
}));

// One stored chunk of a recording: bytes [offset, offset + bytes) of its MP4, in one object,
// sealed in SEGMENT_BYTES segments (recordingSeal.ts) under the recording's key and this nonce.
export const browserRecordingChunks = pgTable('browser_recording_chunks', {
  recordingId: text('recording_id').notNull().references(() => browserRecordings.id),
  seq: integer('seq').notNull(),
  key: text('key').notNull(),
  offset: bigint('offset', { mode: 'number' }).notNull(),
  bytes: integer('bytes').notNull(),
  storedBytes: integer('stored_bytes').notNull(),
  nonce: text('nonce').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.recordingId, t.seq] }),
}));

// An organization's Chrome extension (browsers/extensions.ts): uploaded once, attached to browsers
// at create. Org-owned and used by browsers in any region, so a global table, read and written
// through dbGlobal like browser_profiles. `bundle` is the extension's files, normalized and
// gzipped (extensions.ts packFiles), at most 40 MiB unpacked; the rest is what reads show.
export const browserExtensions = pgTable('browser_extensions', {
  id: text('id').primaryKey(),                                   // bex_<ulid>
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  name: text('name').notNull(),
  version: text('version').notNull(),
  description: text('description'),
  // The ID Chromium gives it: its manifest key's, else its folder's in the guest.
  chromeId: text('chrome_id').notNull(),
  permissions: jsonb('permissions').$type<string[]>().notNull(),
  hostPermissions: jsonb('host_permissions').$type<string[]>().notNull(),
  // The dangerous permissions the upload allowed by name (extensions.ts DANGEROUS_PERMISSIONS).
  allowedPermissions: jsonb('allowed_permissions').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  // Each content script's world, "MAIN" or "ISOLATED" (extensions.ts restrictedBlockers).
  contentScriptWorlds: jsonb('content_script_worlds').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  bundle: bytea('bundle').notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  unpackedBytes: integer('unpacked_bytes').notNull(),
  files: integer('files').notNull(),
  sha256: text('sha256').notNull(),
  createdBy: text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  orgCreated: index('browser_extensions_org_created_idx').on(t.orgId, t.createdAt),
}));
