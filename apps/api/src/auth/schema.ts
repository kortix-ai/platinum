// Better Auth schema (Drizzle PG). Hand-rolled (not CLI-generated) so it
// lives in our source tree alongside the rest of the schema and Drizzle
// migrations stay one source of truth.
//
// Table set:
//   bauth_user                        — Better Auth core
//   bauth_session                     — Better Auth core (httpOnly cookie)
//   bauth_account                     — Better Auth core (per-provider creds)
//   bauth_verification                — Better Auth core (email verify, password reset codes)
//   bauth_organization                — organization plugin
//   bauth_member                      — organization plugin (user ↔ org with role)
//   bauth_invitation                  — organization plugin (pending invites)
//
// Naming: prefixed `bauth_` so it can coexist with our existing `users`/`orgs`/
// `user_sessions`/`org_*` legacy tables during the migration. New routes read
// from these; the legacy tables are kept only so that `api_keys.user_id` FKs
// don't break until we cut over the API-key plugin (next phase).

import { pgTable, text, integer, jsonb, timestamp, boolean, index, uniqueIndex, customType } from 'drizzle-orm/pg-core';

// Postgres bytea ↔ Node Buffer. Drizzle pg-core has no native bytea type, so
// map it: raw bytes on disk/wire (no base64 33% inflation), Buffer in JS.
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() { return 'bytea'; },
});

// ── Better Auth core ────────────────────────────────────────────────────
export const bauthUser = pgTable('bauth_user', {
  id:            text('id').primaryKey(),
  email:         text('email').notNull().unique('bauth_user_email_key'),
  emailVerified: boolean('email_verified').notNull().default(false),
  name:          text('name'),
  image:         text('image'),
  // admin plugin fields
  role:          text('role'),       // 'admin' | 'user' | null
  banned:        boolean('banned').notNull().default(false),
  banReason:     text('ban_reason'),
  banExpires:    timestamp('ban_expires', { withTimezone: true }),
  createdAt:     timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt:     timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  emailIdx: index('bauth_user_email_idx').on(t.email),
}));

// Uploaded profile pictures live OUT of bauth_user on purpose. Better Auth's
// session cookie cache (src/auth/index.ts) serialises the whole bauth_user row
// — name, image, etc. — into the signed `pt.session_data` cookie. A data-URL
// avatar stored on bauth_user.image (~30 KB) blew that cookie past Node's
// ~16 KB header limit → HPE_HEADER_OVERFLOW → 500s on sign-in and dropped
// sessions. So the bytes live here, and bauth_user.image only ever holds a
// SHORT reference: our `/v1/auth/users/:id/avatar?v=…` URL for uploads, or the
// provider's https URL for OAuth logins. One row per user; cascades on delete.
export const bauthUserAvatar = pgTable('bauth_user_avatar', {
  userId:      text('user_id').primaryKey().references(() => bauthUser.id, { onDelete: 'cascade' }),
  contentType: text('content_type').notNull(),       // e.g. image/jpeg
  data:        bytea('data').notNull(),               // raw image bytes
  updatedAt:   timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const bauthSession = pgTable('bauth_session', {
  id:                     text('id').primaryKey(),
  userId:                 text('user_id').notNull().references(() => bauthUser.id, { onDelete: 'cascade' }),
  token:                  text('token').notNull().unique('bauth_session_token_key'),
  expiresAt:              timestamp('expires_at', { withTimezone: true }).notNull(),
  ipAddress:              text('ip_address'),
  userAgent:              text('user_agent'),
  // organization plugin — session's currently active org. Switched via
  // POST /api/auth/organization/set-active.
  activeOrganizationId:   text('active_organization_id'),
  // admin plugin — `impersonatedBy` is the admin user id when this session
  // is an admin "view as" of another account. null normally.
  impersonatedBy:         text('impersonated_by'),
  createdAt:              timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt:              timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  userIdx:  index('bauth_session_user_idx').on(t.userId),
  tokenIdx: index('bauth_session_token_idx').on(t.token),
}));

export const bauthAccount = pgTable('bauth_account', {
  id:                     text('id').primaryKey(),
  userId:                 text('user_id').notNull().references(() => bauthUser.id, { onDelete: 'cascade' }),
  accountId:              text('account_id').notNull(),
  providerId:             text('provider_id').notNull(),
  // OAuth fields (null for email/password accounts)
  accessToken:            text('access_token'),
  refreshToken:           text('refresh_token'),
  idToken:                text('id_token'),
  accessTokenExpiresAt:   timestamp('access_token_expires_at', { withTimezone: true }),
  refreshTokenExpiresAt:  timestamp('refresh_token_expires_at', { withTimezone: true }),
  scope:                  text('scope'),
  // Email/password account stores the argon2id hash here.
  password:               text('password'),
  createdAt:              timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt:              timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  userIdx:     index('bauth_account_user_idx').on(t.userId),
  providerIdx: index('bauth_account_provider_idx').on(t.providerId, t.accountId),
}));

export const bauthVerification = pgTable('bauth_verification', {
  id:         text('id').primaryKey(),
  identifier: text('identifier').notNull(),
  value:      text('value').notNull(),
  expiresAt:  timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt:  timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt:  timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  identifierIdx: index('bauth_verification_identifier_idx').on(t.identifier),
}));

// ── organization plugin ─────────────────────────────────────────────────
export const bauthOrganization = pgTable('bauth_organization', {
  id:        text('id').primaryKey(),
  name:      text('name').notNull(),
  slug:      text('slug').notNull().unique('bauth_organization_slug_key'),
  logo:      text('logo'),
  metadata:  jsonb('metadata').$type<Record<string, unknown>>(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const bauthMember = pgTable('bauth_member', {
  id:             text('id').primaryKey(),
  organizationId: text('organization_id').notNull().references(() => bauthOrganization.id, { onDelete: 'cascade' }),
  userId:         text('user_id').notNull().references(() => bauthUser.id, { onDelete: 'cascade' }),
  role:           text('role').notNull().default('member'),  // 'owner' | 'admin' | 'member'
  createdAt:      timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  orgUserIdx: index('bauth_member_org_user_idx').on(t.organizationId, t.userId),
}));

export const bauthInvitation = pgTable('bauth_invitation', {
  id:             text('id').primaryKey(),
  organizationId: text('organization_id').notNull().references(() => bauthOrganization.id, { onDelete: 'cascade' }),
  email:          text('email').notNull(),
  role:           text('role'),
  status:         text('status').notNull().default('pending'), // 'pending' | 'accepted' | 'rejected' | 'cancelled'
  expiresAt:      timestamp('expires_at', { withTimezone: true }).notNull(),
  inviterId:      text('inviter_id').notNull().references(() => bauthUser.id, { onDelete: 'cascade' }),
  // Required by the organization plugin: its adapter writes createdAt on every
  // invitation, and the drizzle adapter refuses a field the table does not
  // declare. Without it POST /api/auth/organization/invite-member answered 500
  // ("The field \"createdAt\" does not exist in the \"invitation\" Drizzle
  // schema") in every region. The DB default covers our own inserts
  // (invites.ts), which do not set it. Migration 0148.
  createdAt:      timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  emailIdx: index('bauth_invitation_email_idx').on(t.email),
}));

// ── Better Auth OAuth 2.1 Provider ─────────────────────────────────
// Exact adapter models required by @better-auth/oauth-provider. Arrays stay
// native Postgres text[] values: the provider reads and compares them as
// arrays and must never receive JSON-encoded strings.
export const bauthOAuthClient = pgTable('bauth_oauth_client', {
  id:                     text('id').primaryKey(),
  clientId:               text('client_id').notNull().unique('bauth_oauth_client_client_id_key'),
  clientSecret:           text('client_secret'),
  disabled:               boolean('disabled').notNull().default(false),
  skipConsent:            boolean('skip_consent'),
  enableEndSession:       boolean('enable_end_session'),
  subjectType:            text('subject_type'),
  scopes:                 text('scopes').array(),
  userId:                 text('user_id').references(() => bauthUser.id, { onDelete: 'cascade' }),
  createdAt:              timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt:              timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  name:                   text('name'),
  uri:                    text('uri'),
  icon:                   text('icon'),
  contacts:               text('contacts').array(),
  tos:                    text('tos'),
  policy:                 text('policy'),
  softwareId:             text('software_id'),
  softwareVersion:        text('software_version'),
  softwareStatement:      text('software_statement'),
  redirectUris:           text('redirect_uris').array().notNull(),
  postLogoutRedirectUris: text('post_logout_redirect_uris').array(),
  tokenEndpointAuthMethod: text('token_endpoint_auth_method'),
  grantTypes:             text('grant_types').array(),
  responseTypes:          text('response_types').array(),
  public:                 boolean('public'),
  type:                   text('type'),
  requirePKCE:            boolean('require_pkce'),
  referenceId:            text('reference_id'),
  metadata:               jsonb('metadata').$type<Record<string, unknown>>(),
  // @better-auth/oauth-provider 1.7 client metadata (discovery documents,
  // client-credentials scopes, back-channel logout, private_key_jwt, DPoP).
  // All nullable: rows registered before 1.7 carry none of them.
  clientDiscoveryId:      text('client_discovery_id'),
  clientCredentialsScopes: text('client_credentials_scopes').array(),
  backchannelLogoutUri:   text('backchannel_logout_uri'),
  backchannelLogoutSessionRequired: boolean('backchannel_logout_session_required'),
  applicationType:        text('application_type'),
  jwks:                   text('jwks'),
  jwksUri:                text('jwks_uri'),
  dpopBoundAccessTokens:  boolean('dpop_bound_access_tokens'),
}, (t) => ({
  userIdx: index('bauth_oauth_client_user_idx').on(t.userId),
  referenceIdx: index('bauth_oauth_client_reference_idx').on(t.referenceId),
}));

export const bauthOAuthRefreshToken = pgTable('bauth_oauth_refresh_token', {
  id:          text('id').primaryKey(),
  token:       text('token').notNull().unique('bauth_oauth_refresh_token_token_key'),
  clientId:    text('client_id').notNull().references(() => bauthOAuthClient.clientId, { onDelete: 'cascade' }),
  sessionId:   text('session_id').references(() => bauthSession.id, { onDelete: 'set null' }),
  userId:      text('user_id').notNull().references(() => bauthUser.id, { onDelete: 'cascade' }),
  referenceId: text('reference_id'),
  expiresAt:   timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt:   timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  revoked:     timestamp('revoked', { withTimezone: true }),
  authTime:    timestamp('auth_time', { withTimezone: true }),
  scopes:      text('scopes').array().notNull(),
  // oauth-provider 1.7: resource binding, rotation replay, DPoP confirmation.
  authorizationCodeId:     text('authorization_code_id'),
  resources:               text('resources').array(),
  requestedUserInfoClaims: text('requested_user_info_claims').array(),
  rotatedAt:               timestamp('rotated_at', { withTimezone: true }),
  rotationReplayResponse:  text('rotation_replay_response'),
  rotationReplayExpiresAt: timestamp('rotation_replay_expires_at', { withTimezone: true }),
  confirmation:            jsonb('confirmation').$type<Record<string, unknown>>(),
}, (t) => ({
  clientIdx: index('bauth_oauth_refresh_token_client_idx').on(t.clientId),
  sessionIdx: index('bauth_oauth_refresh_token_session_idx').on(t.sessionId),
  userIdx: index('bauth_oauth_refresh_token_user_idx').on(t.userId),
  referenceIdx: index('bauth_oauth_refresh_token_reference_idx').on(t.referenceId),
}));

export const bauthOAuthAccessToken = pgTable('bauth_oauth_access_token', {
  id:          text('id').primaryKey(),
  token:       text('token').notNull().unique('bauth_oauth_access_token_token_key'),
  clientId:    text('client_id').notNull().references(() => bauthOAuthClient.clientId, { onDelete: 'cascade' }),
  sessionId:   text('session_id').references(() => bauthSession.id, { onDelete: 'set null' }),
  userId:      text('user_id').references(() => bauthUser.id, { onDelete: 'cascade' }),
  referenceId: text('reference_id'),
  refreshId:   text('refresh_id').references(() => bauthOAuthRefreshToken.id, { onDelete: 'cascade' }),
  expiresAt:   timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt:   timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  scopes:      text('scopes').array().notNull(),
  // oauth-provider 1.7: resource binding, session-end revocation, DPoP.
  authorizationCodeId:     text('authorization_code_id'),
  resources:               text('resources').array(),
  requestedUserInfoClaims: text('requested_user_info_claims').array(),
  revoked:                 timestamp('revoked', { withTimezone: true }),
  confirmation:            jsonb('confirmation').$type<Record<string, unknown>>(),
}, (t) => ({
  clientIdx: index('bauth_oauth_access_token_client_idx').on(t.clientId),
  sessionIdx: index('bauth_oauth_access_token_session_idx').on(t.sessionId),
  userIdx: index('bauth_oauth_access_token_user_idx').on(t.userId),
  refreshIdx: index('bauth_oauth_access_token_refresh_idx').on(t.refreshId),
  referenceIdx: index('bauth_oauth_access_token_reference_idx').on(t.referenceId),
}));

export const bauthOAuthConsent = pgTable('bauth_oauth_consent', {
  id:          text('id').primaryKey(),
  clientId:    text('client_id').notNull().references(() => bauthOAuthClient.clientId, { onDelete: 'cascade' }),
  userId:      text('user_id').references(() => bauthUser.id, { onDelete: 'cascade' }),
  referenceId: text('reference_id'),
  scopes:      text('scopes').array().notNull(),
  createdAt:   timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt:   timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  resources:               text('resources').array(),
  requestedUserInfoClaims: text('requested_user_info_claims').array(),
}, (t) => ({
  clientIdx: index('bauth_oauth_consent_client_idx').on(t.clientId),
  userIdx: index('bauth_oauth_consent_user_idx').on(t.userId),
  referenceIdx: index('bauth_oauth_consent_reference_idx').on(t.referenceId),
}));

export const bauthJwks = pgTable('bauth_jwks', {
  id:         text('id').primaryKey(),
  publicKey:  text('public_key').notNull(),
  privateKey: text('private_key').notNull(),
  createdAt:  timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  expiresAt:  timestamp('expires_at', { withTimezone: true }),
  // better-auth 1.7 records each key's algorithm and curve (per-resource
  // signing pins). Null on keys minted before it.
  alg:        text('alg'),
  crv:        text('crv'),
});

// ── oauth-provider 1.7 resources ─────────────────────────────────────────
// Protected resources the provider issues access tokens for, seeded at boot
// from oauthProvider({ resources }) in auth/index.ts (insert-only, keyed by
// identifier). Like the token tables these are not in GLOBAL_TABLES: each
// control plane seeds and reads its own copy from the same config.
export const bauthOAuthResource = pgTable('bauth_oauth_resource', {
  id:                            text('id').primaryKey(),
  identifier:                    text('identifier').notNull().unique('bauth_oauth_resource_identifier_key'),
  name:                          text('name').notNull(),
  accessTokenTtl:                integer('access_token_ttl'),
  refreshTokenTtl:               integer('refresh_token_ttl'),
  signingAlgorithm:              text('signing_algorithm'),
  signingKeyId:                  text('signing_key_id'),
  allowedScopes:                 text('allowed_scopes').array(),
  customClaims:                  jsonb('custom_claims').$type<Record<string, unknown>>(),
  dpopBoundAccessTokensRequired: boolean('dpop_bound_access_tokens_required').default(false),
  disabled:                      boolean('disabled').default(false),
  createdAt:                     timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt:                     timestamp('updated_at', { withTimezone: true }).defaultNow(),
  policyVersion:                 integer('policy_version').default(1),
  metadata:                      jsonb('metadata').$type<Record<string, unknown>>(),
});

// Which clients may request which resources. Only consulted when
// enforcePerClientResources is on, which auth/index.ts leaves off.
export const bauthOAuthClientResource = pgTable('bauth_oauth_client_resource', {
  id:         text('id').primaryKey(),
  clientId:   text('client_id').notNull().references(() => bauthOAuthClient.clientId, { onDelete: 'cascade' }),
  resourceId: text('resource_id').notNull().references(() => bauthOAuthResource.identifier, { onDelete: 'cascade' }),
  metadata:   jsonb('metadata').$type<Record<string, unknown>>(),
  createdAt:  timestamp('created_at', { withTimezone: true }).defaultNow(),
}, (t) => ({
  clientIdx:   index('bauth_oauth_client_resource_client_idx').on(t.clientId),
  resourceIdx: index('bauth_oauth_client_resource_resource_idx').on(t.resourceId),
  pairKey:     uniqueIndex('bauth_oauth_client_resource_pair_key').on(t.clientId, t.resourceId),
}));

// Replay guard for private_key_jwt client assertions (jti until expiry).
export const bauthOAuthClientAssertion = pgTable('bauth_oauth_client_assertion', {
  id:        text('id').primaryKey(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});
