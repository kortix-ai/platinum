// Better Auth instance for Platinum.
//
// Mounts at `/api/auth/*` (Better Auth convention). The legacy `/v1/auth/*`
// route tree stays for now so existing API-key callers don't break — only
// browser/session auth flips to this. After the dashboard cuts over, we
// delete the legacy email/password routes.
//
// Self-hosted, single Postgres, same DB our existing schema lives in.
// No external SaaS dependency — the Better-Auth.com dashboard is OPTIONAL
// (it's an analytics overlay; the library runs fully standalone).

import { baseTrustedOrigins, configuredTrustedOrigins } from '../publicUrl';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { organization, admin, bearer, jwt } from 'better-auth/plugins';
import { oauthProvider } from '@better-auth/oauth-provider';
import { createAuthMiddleware, APIError } from 'better-auth/api';
import { BASE_ERROR_CODES } from 'better-auth';
import { ulid } from 'ulid';
import { eq, and, or, isNull, ne, inArray, sql } from 'drizzle-orm';
import { db } from '../db/client';
// The identity tables Better Auth and the hooks below write (bauth_user,
// _session, _account, _verification, _organization, _member, _invitation,
// _oauth_client) are GLOBAL (db/ownership.ts), and so is org_tombstones:
// writes go home through dbGlobal, reads stay on db. On a regional control
// plane db is a read-only copy of them, and sign-in, sign-up, the day-old
// session refresh inside getSession, org and member changes and org delete all
// died there with 42501 (auth.betterauth.regional.int.test.ts).
import { dbGlobal } from '../db/global';
import { apiKeys } from '../db/schema';
import { authCacheKey, evict } from '../authCache';
import { cookieCacheGuard } from './cookieCacheGuard';
import { invalidateMember, invalidateUserBan, revokeDepartedMember } from './departedMember';
import {
  actingUserId, assertActingOwner, changeRoleUnderOwnerLock, lastOwnerError, removeUnderOwnerLock, restoreLeaverIfOrphaned,
} from './ownerGuard';
import { recordAuthInvalidations } from '../authInvalidation';
import { routeGlobalWrites } from '../db/globalWrites';
import { keepPlatformKeys } from '../orgMetadata';
import { invalidateOrgTombstone, isOrgTombstoned } from '../orgTombstone';
import { auditRaw } from '../audit';
import { grantTrialCredits } from '../credits';
import { attributeSignup } from '../referrals';
import { signupsPaused } from '../config';
import { clientIp, rateIpKey } from '../rateLimit';
import {
  OAUTH_CLIENT_CAPS, OAUTH_CLIENT_WRITE_PATHS, OAUTH_REGISTER_PATH,
  oauthClientMetadataRefusal, oauthRegisterAdmit, wildcardRedirectUri,
} from '../oauthRegisterLimit';
import { brakeShed, spreadRetryAfterSeconds } from '../sheddingBrake';
import { maybeEvaluateOrg, grantEmailMilestone } from '../tierUpgrade';
import { sendEmail, appBaseUrl, emailEnabled } from '../email/client';
import { renderVerifyEmail } from '../email/templates/verify';
import { renderResetPasswordEmail } from '../email/templates/reset';
import { INVITE_EMAIL_UNVERIFIED, INVITE_TTL_MS, inviterEmailVerified, takeInviteSend } from '../invites';
import {
  OAUTH_SUPPORTED_SCOPES,
  oauthIssuer,
  oauthResourceAudiences,
} from '../oauth';
import * as schema from './schema';
import { surfaceInfrastructureFailures } from './dbAdapterInfra';
import { oauthClientPrivileges } from './oauthClientPrivileges';
import { AUTH_CALLBACK_MAX_CHARS, oversizeCallbackField, sandboxCallbackField, trustedOriginsFor } from './sandboxOrigins';
import { authLogger } from './logger';

// Thrown by the signup gate as an APIError, not a plain Error: better-auth
// replaces a plain Error from a user.create hook with a bare "Failed to create
// user", so the visitor never learned why they were refused.
const SIGNUP_RESTRICTED = 'Signups are currently restricted. Contact the team if you need access.';
const isProd = process.env.PT_PRODUCTION === '1';

// Resolved baseURL: api.platinum.dev in prod, localhost:3000 in dev. Used by
// Better Auth to build absolute callback URLs for OAuth + to set cookie domain.
const BASE_URL = oauthIssuer();

// Shared cookie domain so the dashboard at platinum.dev can read the
// session cookie set by api.platinum.dev. Matches the legacy PT_COOKIE_DOMAIN.
const COOKIE_DOMAIN = process.env.PT_COOKIE_DOMAIN || undefined;

// Cross-origin secrets the SDK needs at sign-up.
// PT_BAUTH_SECRET must be set in prod — Better Auth uses it for JWT signing
// + state encryption. Generate with `openssl rand -hex 32`.
const SECRET = process.env.PT_BAUTH_SECRET
  ?? (isProd
        ? (() => { throw new Error('PT_BAUTH_SECRET unset in production'); })()
        : 'dev_bauth_secret_change_me_in_prod_please_xxxxxxxxxxxxxxxxxxxx');

// Trusted origins: browser apps that may call /api/auth/* and receive the
// session cookie. Local dev servers, PT_AUTH_TRUSTED_ORIGINS, and this control
// plane's own public URLs. No deployment's domain is built in.
//
// A '*' pattern is allowed (Better Auth >=1.6 matches it with wildcardMatch).
// Scope one to an apex you control: trusting a shared hosting domain hands every
// app on it a session. `*` matches across dots, so a wildcard also covers sandbox
// previews on that apex; those serve tenant code and are taken back out per
// request (sandboxOrigins.ts, wired in below as trustedOrigins).
export const TRUSTED_ORIGINS = baseTrustedOrigins();
// A self-hosted control plane's own app and API origins, when not already listed.
TRUSTED_ORIGINS.push(...configuredTrustedOrigins(TRUSTED_ORIGINS));

// Verification-link lifetime. Better Auth defaults to 1h, which is short for a
// link a person clicks out of their inbox the next morning. The token is a
// stateless HS256 JWT with no DB row behind it (createEmailVerificationToken in
// node_modules/better-auth/dist/api/routes/email-verification.mjs), so this
// expiry is the only thing that ever retires it. Replay is harmless: the route
// short-circuits on an already-verified user before afterEmailVerification
// runs, so the milestone credit cannot fire twice off one link.
const EMAIL_VERIFY_TTL_SECONDS = 60 * 60 * 24;   // 24h

// Password-reset link lifetime: Better Auth's 1h default, stated. Unlike the
// verification link this one is a stored, single-use token, and it can take
// over an account, so it stays short.
const RESET_PASSWORD_TTL_SECONDS = 60 * 60;   // 1h

// Resolve the signing-out user from the session cookie. The /sign-out endpoint
// runs no session middleware, so the after-hook has no ctx.context.session; the
// cookie `pt.session_token=<token>.<sig>` still carries the raw token, which is
// the unique bauth_session.token. Best-effort — returns nulls on any miss.
async function resolveSignOutActor(hdrs: Headers | undefined): Promise<{ userId: string | null; orgId: string | null }> {
  try {
    const cookie = hdrs?.get('cookie') ?? '';
    const m = /(?:^|;\s*)pt\.session_token=([^;]+)/.exec(cookie);
    if (!m) return { userId: null, orgId: null };
    const token = decodeURIComponent(m[1]).split('.')[0];
    if (!token) return { userId: null, orgId: null };
    const [row] = await db.select({
      userId: schema.bauthSession.userId,
      orgId: schema.bauthSession.activeOrganizationId,
    }).from(schema.bauthSession).where(eq(schema.bauthSession.token, token)).limit(1);
    return { userId: row?.userId ?? null, orgId: row?.orgId ?? null };
  } catch {
    return { userId: null, orgId: null };
  }
}

// Organization-metadata keys the platform reads WITH AUTHORITY. A tenant must
// never write them; better-auth's /organization/create and /organization/update
// are the only tenant-reachable writers of this column (our own /v1/auth/orgs
// routes never accept metadata).
//   system     — 'admin' names the platform's own admin org (getAdminOrgId in
//                ../auth.ts).
//   internal   — 'true' exempts the org from the prepaid-credit gate, the
//                negative-balance reaper, request metering and finance revenue
//                (billingGate.ts, reconciler.ts, sandboxProxy.ts, directTcp.ts,
//                tierUpgrade.ts, autoTopup.ts, billingNotify.ts, api/admin.ts).
//   gpuEnabled — admits gpus>0 on sandbox create (api/sandboxes.ts).
//   postpaid   — 'true' lets the balance go negative without the credit gate
//                refusing or the reaper stopping anything (billingGate.ts,
//                reconciler.ts, billingNotify.ts). Self-set, it is free compute.
// Only `system` used to be refused (security review H3), so `internal` and
// `gpuEnabled` were held back only by better-auth + drizzle double-encoding the
// value into a jsonb STRING, where metadata->>'internal' reads NULL — measured,
// not assumed: auth.reservedmetadata.int.test.ts. Legit tagging is direct SQL
// (POST /internal/admin/orgs/:id/internal and /gpu-enabled, the 2026-07-23
// admin-org migration, getAdminOrgId's own insert) and never reaches this.
//
// Refused only when the key is in the REQUEST: better-auth hands both hooks the
// payload (ctx.body / ctx.body.data), never the stored row, so an org that
// already carries one of these keys, tenant-set or SQL-tagged, is still renamed
// freely. The test pins that too, so a better-auth upgrade that starts passing
// the merged row would fail CI instead of locking those orgs out.
//
// better-auth 1.6.11 types metadata as record | string, hence the string branch:
// an unparseable string carries no readable key, so it is left alone.
const RESERVED_ORG_METADATA_KEYS = ['system', 'internal', 'gpuEnabled', 'postpaid'] as const;
function assertNoReservedOrgMetadata(md: unknown): void {
  let o: any = md;
  if (typeof o === 'string') {
    try { o = JSON.parse(o); } catch { return; }
  }
  if (!o || typeof o !== 'object') return;
  for (const key of RESERVED_ORG_METADATA_KEYS) {
    if (key in o) {
      throw new APIError('BAD_REQUEST', { message: `organization metadata key "${key}" is reserved` });
    }
  }
}

// Field caps on the better-auth org routes (/organization/create, /update),
// which otherwise stored name, slug, logo and metadata of any size up to the
// 1 MiB /api/auth body cap, and every member's sidebar, /me and invite email
// then carried them. The name cap is the one POST /v1/auth/orgs already uses
// and the dashboard's rename field enforces (maxLength 80). No client sets a
// logo (the dashboard has no org logo upload), so 2048 is a URL's room, not a
// data: image's. Prod (2026-11-15): longest name 36, no logos, metadata 62 B.
export const ORG_FIELD_CAPS = Object.freeze({ name: 80, slug: 80, logo: 2048, metadataBytes: 4096 });
function assertOrgFieldCaps(org: any): void {
  if (!org || typeof org !== 'object') return;
  const C = ORG_FIELD_CAPS;
  for (const field of ['name', 'slug', 'logo'] as const) {
    const v = org[field];
    if (typeof v === 'string' && v.length > C[field]) {
      throw new APIError('BAD_REQUEST', { message: `organization ${field} must be at most ${C[field]} characters` });
    }
  }
  if (org.metadata !== undefined && org.metadata !== null) {
    let bytes = 0;
    try { bytes = Buffer.byteLength(JSON.stringify(org.metadata) ?? '', 'utf8'); } catch { bytes = Infinity; }
    if (bytes > C.metadataBytes) {
      throw new APIError('BAD_REQUEST', { message: `organization metadata must be at most ${C.metadataBytes} bytes as JSON` });
    }
  }
}

// Field caps on bauth_user. better-auth's schema bounds neither field, so
// sign-up (and /update-user) stored a name or image of any size up to the 1 MiB
// /api/auth body cap, and both then ride in the session cookie cache, /me, every
// roster and the invite email. Prod (2026-11-15): longest name 22, longest image
// 100 (a provider avatar URL). The dashboard's avatar upload never comes here:
// /v1/auth/profile stores the bytes aside and a short URL in image (api/auth.ts).
export const USER_FIELD_CAPS = Object.freeze({ name: 80, image: 2048 });

// Where the PROVIDER, not the caller, supplied name and image: an OAuth sign-in
// (redirect callback, or the idToken flow). An over-cap value there is clipped
// (name) or dropped (image) instead of refused, so a long provider display name
// cannot lock a person out of their account.
const PROVIDER_PROFILE_PATHS = new Set(['/callback/:id', '/sign-in/social', '/oauth2/callback/:providerId']);

/** At most `max` UTF-16 units, never ending on half a surrogate pair. */
function clipChars(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/**
 * The patch that brings a user row's name and image within USER_FIELD_CAPS, or
 * a 400 when the caller typed the over-cap value (sign-up, /update-user, admin).
 */
export function userFieldCapsPatch(user: unknown, path: string | undefined): { name?: string; image?: null } {
  const u = (user && typeof user === 'object' ? user : {}) as { name?: unknown; image?: unknown };
  const C = USER_FIELD_CAPS;
  const fromProvider = !!path && PROVIDER_PROFILE_PATHS.has(path);
  const patch: { name?: string; image?: null } = {};
  if (typeof u.name === 'string' && u.name.length > C.name) {
    if (!fromProvider) throw new APIError('BAD_REQUEST', { message: `name must be at most ${C.name} characters` });
    patch.name = clipChars(u.name, C.name);
  }
  if (typeof u.image === 'string' && u.image.length > C.image) {
    if (!fromProvider) throw new APIError('BAD_REQUEST', { message: `image must be at most ${C.image} characters` });
    patch.image = null;
  }
  // A typed image is the platform's own avatar URL or nothing. Any other URL
  // is fetched by every member's browser that shows the roster: a tracking
  // pixel for one member on all the others (IP, user agent, when they look),
  // the reason PATCH /v1/auth/profile takes only an uploaded data: URL. The
  // better-auth routes (/sign-up/email, /update-user) took any https URL up to
  // the length cap (review 2026-11-16). Provider sign-ins keep their avatar
  // (Google, GitHub); prod held only null, '', Google and our own path.
  if (!fromProvider && typeof u.image === 'string' && u.image !== '' && !OWN_AVATAR_URL.test(u.image)) {
    throw new APIError('BAD_REQUEST', { message: 'image must be uploaded with PATCH /v1/auth/profile; a remote URL is not accepted' });
  }
  return patch;
}

/** The avatar URL PATCH /v1/auth/profile writes (api/auth.ts). */
const OWN_AVATAR_URL = /^\/v1\/auth\/users\/[A-Za-z0-9_-]{1,64}\/avatar(?:\?v=\d{1,16})?$/;

// Orgs are never hard-deleted. Every financial table (billing_customers,
// credit_accounts, credit_ledger, billing_orders, topup_attempts,
// billing_notifications) declares org_id ON DELETE NO ACTION — the accounting
// record must outlive an org, on purpose (db/schema.ts, ~line 674) — and
// org_tombstones ITSELF has org_id REFERENCES bauth_organization.id, so the org
// row has to keep existing forever just to be a valid FK target for its own
// tombstone. A hard DELETE of bauth_organization would therefore throw a raw
// 23503 for basically every real org (the signup trial grant alone gives it a
// credit_ledger row) — this writes the soft-delete record instead, matching the
// exemption predicate billingNotify.ts / autoTopup.ts / api/admin.ts already
// gate new work on: `NOT EXISTS (SELECT 1 FROM org_tombstones t WHERE
// t.org_id = o.id)`. Upsert, not insert-only: calling this twice for the same
// org (a retried /organization/delete) must stay a no-op, not a duplicate-key
// error — refreshes deleted_at/deleted_by/reason to the latest call, keeps
// whichever email was captured first.
async function softDeleteOrganization(
  organization: { id: string; name?: string | null },
  actor: { id: string; email?: string | null },
): Promise<void> {
  // org_tombstones is GLOBAL (db/ownership.ts), and /api/auth/organization/delete
  // is served by every control plane, a regional one included: the tombstone
  // goes home through dbGlobal (auth.betterauth.regional.int.test.ts).
  await dbGlobal.execute(sql`
    INSERT INTO org_tombstones (org_id, name, email, deleted_at, deleted_by, reason)
    VALUES (
      ${organization.id},
      ${organization.name ?? null},
      COALESCE((SELECT email FROM billing_customers WHERE org_id = ${organization.id}), ${actor.email ?? null}),
      now(),
      ${actor.id},
      'organization.delete'
    )
    ON CONFLICT (org_id) DO UPDATE SET
      name       = EXCLUDED.name,
      email      = COALESCE(org_tombstones.email, EXCLUDED.email),
      -- DESTROY(org-tombstone-upsert): org_tombstones, not sandboxes.
      -- Double-dash, not slash-slash: this marker sits INSIDE the SQL string,
      -- where a JS comment is a syntax error rather than a comment, and
      -- 500s every POST /organization/delete. Backticks are unusable here too.
      deleted_at = now(),
      deleted_by = EXCLUDED.deleted_by,
      reason     = EXCLUDED.reason
  `);
  // Browser credentials (browsers/credentials.ts) are an org's sealed logins to other sites, not a
  // record its archive keeps: they are erased with the org, here, after the tombstone (a failure
  // fails the call, and a retry, whose upsert above is a no-op, erases them). The org's browsers
  // in this region are detached from them; another region's keep dangling ids no login can use.
  // Profiles, signing keys and org secrets are not touched: archived, like the org.
  await dbGlobal.execute(sql`DELETE FROM browser_credentials WHERE org_id = ${organization.id}`);
  await db.execute(sql`UPDATE browsers SET credential_ids = NULL WHERE org_id = ${organization.id} AND credential_ids IS NOT NULL`);
  // Drop the memo so the write-gate bites on the very next request rather than
  // up to one TTL later. Other processes converge on their own expiry.
  invalidateOrgTombstone(organization.id);
}

// Point the verification round trip back at the DASHBOARD, not at this API.
//
// Better Auth hands sendVerificationEmail a fully built link,
//   `${ctx.context.baseURL}/verify-email?token=…&callbackURL=<uri-encoded>`
// where baseURL already carries the /api/auth base path, so the emailed link is
// e.g. https://api.platinum.dev/api/auth/verify-email?token=…&callbackURL=… .
// On the return leg GET /verify-email finishes with `ctx.redirect(callbackURL)`
// and better-call's redirect is a literal `headers.set('location', url)`
// (node_modules/better-call/dist/context.mjs). A RELATIVE callbackURL is
// therefore resolved by the browser against the API origin: `/dashboard` lands
// the user on api.platinum.dev/dashboard, where nothing is served. Rewriting it
// to the app origin here is what makes a relative callbackURL usable at all.
//
// Absolute callbackURLs are left alone: Better Auth already checked them
// against trustedOrigins on the way in, and re-homing them would break any
// second app host we ever add.
// Where a verification link returns when its caller named nowhere. Sign-up
// mails the link (sendOnSignUp), and better-auth fills a missing callbackURL
// with "/", which is the marketing page: an API, SDK or CLI sign-up verified
// and landed there with no word that it worked. The dashboard sends its own.
const VERIFY_DEFAULT_RETURN = '/dashboard?verified=1&tab=billing';
function verifyLinkWithDefaultReturn(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const cb = u.searchParams.get('callbackURL');
    if (cb === null || cb === '' || cb === '/') u.searchParams.set('callbackURL', VERIFY_DEFAULT_RETURN);
    return u.toString();
  } catch {
    return rawUrl;
  }
}

export function pinCallbackToAppOrigin(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const cb = u.searchParams.get('callbackURL');
    // Single-slash paths only. `//host` and `/\host` are protocol-relative and
    // would re-aim the redirect at a foreign origin; Better Auth's own
    // relative-path check already refuses them, and this never reconstructs an
    // absolute URL out of one either.
    if (!cb || !cb.startsWith('/') || cb.startsWith('//') || cb.startsWith('/\\')) return rawUrl;
    u.searchParams.set('callbackURL', `${appBaseUrl()}${cb}`);
    return u.toString();
  } catch {
    return rawUrl;   // link fixup must never be the reason a send fails
  }
}

async function oauthOrganizationForSession(
  userId: string | undefined,
  session: Record<string, unknown> | undefined,
): Promise<string | undefined> {
  if (!userId) return undefined;
  const active = typeof session?.activeOrganizationId === 'string'
    ? session.activeOrganizationId
    : undefined;
  if (active) {
    const [membership] = await db.select({ id: schema.bauthMember.id })
      .from(schema.bauthMember).where(and(
        eq(schema.bauthMember.userId, userId),
        eq(schema.bauthMember.organizationId, active),
      )).limit(1);
    if (membership) return active;
  }
  const [membership] = await db.select({ organizationId: schema.bauthMember.organizationId })
    .from(schema.bauthMember).where(eq(schema.bauthMember.userId, userId)).limit(1);
  if (!membership) return undefined;
  if (typeof session?.id === 'string') {
    await dbGlobal.update(schema.bauthSession)
      .set({ activeOrganizationId: membership.organizationId, updatedAt: new Date() })
      .where(eq(schema.bauthSession.id, session.id));
  }
  return membership.organizationId;
}

// A password reset on an UNVERIFIED account revokes that user's API keys.
//
// Sign-up needs no proof of the address, so anyone can register
// victim@co.com and mint a pt_live_ key before the address's real owner shows
// up. When the owner then resets the password (the emailed link is the first
// proof of the mailbox), verifies and adds a card, revokeSessionsOnPasswordReset
// ends the squatter's sessions, but its keys kept working on the account the
// owner now pays for. A reset of an unverified account is that takeover
// moment, so its live keys are revoked with the sessions, in one transaction
// with their auth_invalidations rows, as deleteUser.beforeDelete revokes them,
// and each revocation is audited against its key's org. A verified account's
// keys are left alone: its reset is routine.
//
// better-auth passes the user row it read before resetting the password
// (password.mjs, resetPassword), so emailVerified is the value at reset time.
export async function revokeKeysAfterUnverifiedReset(
  user: { id: string; emailVerified?: boolean | null },
  request?: Request,
): Promise<number> {
  if (user.emailVerified) return 0;
  const revoked = await dbGlobal.transaction(async (tx) => {
    const rows = await tx.update(apiKeys).set({ revokedAt: new Date() })
      .where(and(eq(apiKeys.userId, user.id), isNull(apiKeys.revokedAt)))
      .returning({ id: apiKeys.id, orgId: apiKeys.orgId, prefix: apiKeys.prefix });
    if (rows.length) await recordAuthInvalidations(tx, rows.map((r) => authCacheKey.apiKey(r.prefix)));
    return rows;
  });
  // After commit, as everywhere else: an evict inside the transaction could be
  // refilled from the pre-commit row.
  for (const r of revoked) evict(authCacheKey.apiKey(r.prefix));
  const ip = request ? clientIp(request.headers) : null;
  for (const r of revoked) {
    await auditRaw({
      orgId: r.orgId, action: 'apikey.revoked', resourceType: 'apikey', resourceId: r.id,
      actorUserId: user.id, actorType: 'user', status: 'ok', source: 'web', ip,
      metadata: { reason: 'password_reset_unverified_email' },
    }, { sync: true });
  }
  return revoked.length;
}

// What a failed sign-in's audit row keeps of the address it named. The row is
// org-less and never pruned, and the address is whatever the caller sent (up to
// the 1 MiB body cap, through the 16 KiB audit metadata cap). No address is
// longer than 320 characters (RFC 5321: 64 + 1 + 255), so a longer one is kept
// as its length only, and a non-string not at all.
export const AUDIT_SIGN_IN_EMAIL_MAX = 320;
export function signInFailedEmailMeta(email: unknown): Record<string, unknown> {
  if (typeof email !== 'string') return { email: null };
  return email.length <= AUDIT_SIGN_IN_EMAIL_MAX ? { email } : { email_len: email.length };
}

export const AUTH_DISABLED_PATHS = ['/verify-password'];

export const auth = betterAuth({
  baseURL: BASE_URL,
  secret: SECRET,
  // Its messages carry caller-sent URLs (the origin check logs any untrusted
  // callbackURL verbatim, up to the 1 MiB body cap, newlines included): warn
  // and error only, scrubbed and clipped, extra arguments dropped (auth/logger.ts).
  logger: authLogger,
  // POST /verify-password answers "is this the session user's password" with
  // nothing limiting it: an unthrottled password oracle for anyone holding a
  // session or bearer token. Nothing calls it (apps/web, packages, verify), so
  // the HTTP router answers 404 for it, every URL form the router would match
  // included (better-auth normalizes the path before this check). The in-process
  // auth.api.verifyPassword stays available.
  disabledPaths: AUTH_DISABLED_PATHS,
  // A function, not the array: a request coming FROM a sandbox preview gets
  // the list without its wildcards, so `https://*.platinum.dev` cannot admit
  // tenant code as the dashboard (M4, sandboxOrigins.ts). Every other request
  // gets TRUSTED_ORIGINS unchanged.
  trustedOrigins: (request?: Request) => trustedOriginsFor(request, TRUSTED_ORIGINS),

  // Wrapped so a Postgres outage is still recognisable after Better Auth has
  // handled it. `/api/auth/get-session` replaces any non-APIError with a bare
  // FAILED_TO_GET_SESSION and drops the original — SQLSTATE and all — which
  // reaches auth.ts looking exactly like "no such credential" and signs every
  // dashboard user out for the duration. See dbAdapterInfra.ts.
  //
  // The handle routes by table owner (db/globalWrites.ts): reads on `db`,
  // writes to global tables through `dbGlobal`. The adapter was handed `db`
  // alone, so on us-east every Better Auth write hit the read-only copy — and
  // not only for clients of /api/auth there: authenticate() resolves sessions
  // through getSession, which UPDATEs a day-old session, and a forwarded
  // dashboard request was answered 401 on exactly that (us-east CP journal,
  // 2026-10-10 08:40:58, "permission denied for table bauth_session"). One
  // database: routeGlobalWrites returns `db` itself, so nothing changes.
  database: surfaceInfrastructureFailures(drizzleAdapter(keepPlatformKeys(routeGlobalWrites(db, dbGlobal)), {
    provider: 'pg',
    schema: {
      user:         schema.bauthUser,
      session:      schema.bauthSession,
      account:      schema.bauthAccount,
      verification: schema.bauthVerification,
      organization: schema.bauthOrganization,
      member:       schema.bauthMember,
      invitation:   schema.bauthInvitation,
      oauthClient:       schema.bauthOAuthClient,
      oauthRefreshToken: schema.bauthOAuthRefreshToken,
      oauthAccessToken:  schema.bauthOAuthAccessToken,
      oauthConsent:      schema.bauthOAuthConsent,
      jwks:              schema.bauthJwks,
      oauthResource:        schema.bauthOAuthResource,
      oauthClientResource:  schema.bauthOAuthClientResource,
      oauthClientAssertion: schema.bauthOAuthClientAssertion,
    },
  })),

  // Email/password — argon2id via Bun.password. Wired as a custom hasher so:
  //   (a) freshly migrated legacy users keep their existing $argon2id$… hashes
  //       (the legacy /v1/auth/signup used Bun.password.hash with the same
  //       algorithm + params), and
  //   (b) new signups get hashes in the same format so we never have to mix
  //       hashers within the bauth_account table.
  // NIST 800-63B min-length-8, no complexity requirement.
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 8,
    maxPasswordLength: 256,
    autoSignIn: true,
    requireEmailVerification: false,
    // Password reset by emailed link: POST /request-password-reset sends it
    // (throttled per address and per IP in verifyEmailGate.ts), the link lands
    // on the dashboard with ?token=, and POST /reset-password sets the new
    // password. Every session is revoked with it: a reset after a stolen
    // password must end the thief's session too.
    resetPasswordTokenExpiresIn: RESET_PASSWORD_TTL_SECONDS,
    revokeSessionsOnPasswordReset: true,
    // On an account whose address was never verified, the API keys go too
    // (revokeKeysAfterUnverifiedReset below). Runs after the new password is
    // committed; a failure answers 500 rather than leave keys live, and the
    // next reset link repeats it.
    onPasswordReset: async ({ user }, request) => {
      await revokeKeysAfterUnverifiedReset(user, request);
    },
    sendResetPassword: async ({ user, url }) => {
      try {
        const { subject, html, text } = renderResetPasswordEmail({
          resetUrl: pinCallbackToAppOrigin(url),
          recipientEmail: user.email,
          expiresInHours: RESET_PASSWORD_TTL_SECONDS / 3600,
        });
        const res = await sendEmail({ to: user.email, subject, html, text, category: 'password-reset' });
        if (!res.sent && !res.skipped) {
          console.warn(`[bauth] password reset email not sent to ${user.email}: ${res.error ?? res.status}`);
        }
      } catch (e: any) {
        // Best-effort, like the verification mail: a throw here would 500 the
        // request and tell the caller whether the address has an account.
        console.warn(`[bauth] password reset email render/send failed for ${user.id}: ${e?.message ?? e}`);
      }
    },
    // PT_SIGNUP_MODE=invite-only relies on the user.create.before hook (below)
    // as the sole gate, so an invitee can still sign up. Setting disableSignUp
    // here would refuse the invitee at the framework layer, before the hook
    // ever runs.
    disableSignUp: false,
    password: {
      // @ts-ignore — Bun-only API
      hash:   async (pw: string)            => Bun.password.hash(pw, { algorithm: 'argon2id', timeCost: 2, memoryCost: 19 * 1024 }),
      // @ts-ignore — Bun-only API
      verify: async ({ password, hash }: { password: string; hash: string }) => Bun.password.verify(password, hash),
    },
  },

  // Email verification. Opt-in, never a sign-in gate: a user asks for it from
  // the dashboard, clicks the link, and better-auth flips emailVerified=true,
  // which is one rung of the tier ladder (billing.tier_ladder
  // requires.emailVerified) plus a one-time milestone credit.
  emailVerification: {
    expiresIn: EMAIL_VERIFY_TTL_SECONDS,

    // Deliberately false (also the library default, pinned here because the
    // choice is load-bearing). True mints a full session for whoever opens the
    // link, which turns this mail into a password-less sign-in for anyone who
    // can read the mailbox. The user is already signed in when the dashboard
    // asks for verification, so there is nothing to gain and a whole auth
    // bypass to lose. requireEmailVerification stays false too: verification is
    // a tier-ladder signal, never a sign-in gate.
    autoSignInAfterVerification: false,

    // The link goes out with the sign-up, not only when the user finds the
    // Billing strip's button. With it off, the first outside signup on prod
    // (2026-10-30) never got a link and stayed on Tier 0. One mail per new
    // address (a second sign-up with it fails), behind the sign-up limits in
    // verifyEmailGate.ts. The link returns to callbackURL from the sign-up body.
    sendOnSignUp: true,

    // Sender for POST /api/auth/send-verification-email. Without this key the
    // endpoint 400s with VERIFICATION_EMAIL_NOT_ENABLED and nobody can ever
    // verify. Registered unconditionally rather than behind emailEnabled():
    // the auth instance is built once at import time, so gating on env here
    // would make the endpoint's very existence depend on boot ordering. When
    // Mailtrap is unconfigured sendEmail is already a logged no-op, and the
    // dashboard learns not to promise delivery from emailEnabled() over
    // GET /v1/auth/config.
    sendVerificationEmail: async ({ user, url }) => {
      try {
        const { subject, html, text } = renderVerifyEmail({
          verifyUrl: pinCallbackToAppOrigin(verifyLinkWithDefaultReturn(url)),
          recipientEmail: user.email,
          expiresInHours: EMAIL_VERIFY_TTL_SECONDS / 3600,
        });
        const res = await sendEmail({ to: user.email, subject, html, text, category: 'email-verify' });
        // sendEmail logs the unconfigured skip and any Mailtrap error itself.
        // Only the case it cannot describe is logged here: a configured send
        // that still came back not-sent.
        if (!res.sent && !res.skipped) {
          console.warn(`[bauth] verification email not sent to ${user.email}: ${res.error ?? res.status}`);
        }
      } catch (e: any) {
        // sendVerificationEmailFn awaits this with no guard of its own
        // (email-verification.mjs), so a throw here 500s the caller. Delivery
        // is best-effort, exactly like the org-invite mail in invites.ts.
        console.warn(`[bauth] verification email render/send failed for ${user.id}: ${e?.message ?? e}`);
      }
    },

    // Tier-upgrade event hook. Fires once better-auth flips emailVerified=true.
    // Nudge every org this user OWNS: maybeEvaluateOrg is itself flag-gated and
    // never throws, and the SELECT is wrapped so a query hiccup cannot break
    // the verification itself.
    afterEmailVerification: async (user) => {
      // A listed admin address becomes platform admin once it is proven (see
      // the founder bootstrap in user.create.before).
      await reconcileAdminEmails();
      try {
        const rows = await db.execute(sql`
          SELECT m.organization_id, (o.metadata->>'personal') = 'true' AS personal
            FROM bauth_member m JOIN bauth_organization o ON o.id = m.organization_id
           WHERE m.user_id = ${user.id} AND m.role = 'owner'
        `) as any[];
        for (const row of rows) {
          const orgId = row.organization_id as string;
          // The signup trial waits for this moment (user.create.after). It goes
          // to the personal org only: the one the signup made for this address.
          if (row.personal === true) void grantTrialCredits(orgId, user.email);
          void grantEmailMilestone(orgId, user.id);   // one-time email-verified bonus (new event)
          void maybeEvaluateOrg(orgId);                // email verification unlocks t1
        }
      } catch (e: any) {
        console.warn('[bauth] tier eval on email verification failed:', e?.message);
      }
    },
  },

  // OAuth providers. Only enabled when the corresponding _CLIENT_ID env is set,
  // so dev/CI without secrets configured doesn't choke on missing creds.
  socialProviders: {
    ...(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET ? {
      google: {
        clientId:     process.env.GOOGLE_CLIENT_ID,
        clientSecret: process.env.GOOGLE_CLIENT_SECRET,
      },
    } : {}),
    ...(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET ? {
      github: {
        clientId:     process.env.GITHUB_CLIENT_ID,
        clientSecret: process.env.GITHUB_CLIENT_SECRET,
      },
    } : {}),
  },

  // Auto-create a personal organization + owner membership the moment a user
  // signs up. Without this, fresh users have no activeOrganizationId so every
  // org-scoped route 401s and the dashboard shows "no orgs". The personal
  // org's slug derives from the email local-part (collision-safe via ulid
  // suffix). Idempotent — re-run on existing users is a no-op via member
  // table FK constraint.
  // Auto-create a personal organization + owner membership on signup so a
  // fresh user can spawn sandboxes immediately. The personal org's slug
  // derives from the email local-part (collision-safe via ulid suffix).
  databaseHooks: {
    user: {
      create: {
        // Signup gate — the single source of truth for who may create an
        // account. Runs on EVERY new account (email/password AND OAuth
        // first-sign-in). Existing users sign in unaffected: this fires only on
        // user.create, never on session create.
        before: async (user, ctx) => {
          // Before every return below, the founder's included.
          user = { ...user, ...userFieldCapsPatch(user, ctx?.path) };
          const email = (user.email ?? '').toLowerCase();
          const list = (v?: string) =>
            (v ?? '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);

          // Founder bootstrap — PT_ADMIN_EMAILS may always create an account.
          // This is the ONLY way the first admin comes to exist on a fresh
          // cluster (no manual SQL). Platform admin needs the address PROVEN:
          // granted here only when it arrives verified (Google), else on
          // verification (afterEmailVerification). Granted at creation, it went
          // to whoever registered a listed address first — a typo, or an
          // admin's deleted account, was a platform-admin takeover for anyone
          // who guessed the address. Existing users: reconcileAdminEmails().
          if (list(process.env.PT_ADMIN_EMAILS).includes(email)) {
            return { data: { ...user, ...(user.emailVerified ? { role: 'admin' } : {}) } };
          }

          // Invite gate — an emailed invite for this exact address (pending,
          // unexpired) bypasses the mode gate below. Beta uses this: signups
          // stay closed to the world, but anyone the admin panel invited can
          // create their account (email/password OR OAuth). Case-insensitive.
          const invRows = await db.execute<any>(sql`
            SELECT 1 FROM bauth_invitation
             WHERE lower(email) = ${email}
               AND status = 'pending'
               AND expires_at > now()
             LIMIT 1`);
          if ((invRows as any[]).length > 0) return { data: user };

          // Emergency brake (flags.signups_paused): live within the config
          // refresh, no release. After the founder and invite paths on purpose,
          // so an invited teammate still gets in while strangers are held.
          if (signupsPaused()) throw new APIError('FORBIDDEN', { message: SIGNUP_RESTRICTED });

          // Mode gate — closed/invite-only refuses every signup that wasn't
          // matched above (PT_ADMIN_EMAILS founder or a pending invite). Covers
          // both email/password AND OAuth (Google), since emailAndPassword.
          // disableSignUp is set to false — this hook is the sole gate.
          const mode = (process.env.PT_SIGNUP_MODE ?? 'open').toLowerCase();
          if (mode === 'closed' || mode === 'invite-only') {
            throw new APIError('FORBIDDEN', { message: SIGNUP_RESTRICTED });
          }

          // Open mode — optional email-domain allowlist (comma-separated).
          const allowed = list(process.env.PT_SIGNUP_DOMAIN_ALLOWLIST);
          if (allowed.length && !allowed.includes(email.split('@')[1] ?? '')) {
            throw new APIError('FORBIDDEN', { message: SIGNUP_RESTRICTED });
          }
          return { data: user };
        },
        after: async (user, ctx) => {
          // The referral link's code, read now while the request is in hand: the
          // pt_ref cookie the web proxy set (first touch), else the `ref` field the
          // dashboard sends with the sign-up body. OAuth sign-ups carry the cookie
          // on the provider callback. Attribution runs after the org exists and is
          // not awaited: a referral never blocks or slows a signup (referrals.ts).
          const refHeaders: Headers | undefined = (ctx as any)?.request?.headers ?? (ctx as any)?.headers;
          const refSignal = {
            cookie: refHeaders?.get('cookie') ?? null,
            bodyRef: (ctx as any)?.body?.ref,
            ip: refHeaders ? clientIp(refHeaders) : null,
            userAgent: refHeaders?.get('user-agent') ?? null,
          };
          try {
            const slugBase = (user.email?.split('@')[0] ?? 'user').toLowerCase()
              .replace(/[^a-z0-9-]/g, '-').slice(0, 32) || 'user';
            const slug = `${slugBase}-${ulid().slice(-6).toLowerCase()}`;
            const orgId = `org_${ulid()}`;
            // Clipped to the org name cap (ORG_FIELD_CAPS): this insert skips the
            // org hooks that enforce it, and an 80-character name plus the suffix
            // is over it.
            const orgName = clipChars(user.name ? `${user.name}'s Workspace` : `${slugBase}'s Workspace`, ORG_FIELD_CAPS.name);
            // personal:true is recorded on the ROW, not inferred later. The
            // sidebar used to detect personal orgs by slug shape
            // (`<something>-<6 chars>`), but POST /orgs builds the SAME shape for
            // a hand-made org, so every org a user created was mislabelled
            // PERSONAL. A fact this cheap to store should never be guessed.
            // GLOBAL tables (db/ownership.ts) — through dbGlobal. This hook
            // swallows its own failure, so on a regional control plane a
            // sign-up used to succeed with no org at all.
            await dbGlobal.insert(schema.bauthOrganization).values({
              id: orgId, name: orgName, slug, metadata: { personal: true },
            });
            await dbGlobal.insert(schema.bauthMember).values({
              id: `mem_${ulid()}`,
              organizationId: orgId,
              userId: user.id,
              role: 'owner',
            });
            // Patch the just-created session so its activeOrganizationId
            // points at the new personal org. Better Auth's org plugin
            // resolves activeOrg lazily otherwise; this avoids a null
            // window for the very first request after sign-up.
            await dbGlobal.update(schema.bauthSession)
              .set({ activeOrganizationId: orgId })
              .where(eq(schema.bauthSession.userId, user.id));
            // Referral attribution (referrals.ts attributeSignup): a NEW user only,
            // since this hook fires on user creation and never on a sign-in. Never
            // throws; any failure only logs.
            void attributeSignup({ user: { id: user.id, email: user.email }, orgId, ...refSignal });
            // One-time trial credit, for a VERIFIED address only, once per
            // mailbox. A Google sign-up arrives verified and gets it now; an
            // email/password sign-up gets it from afterEmailVerification below.
            // An unverified address got it here before, and with no captcha or
            // verification that was an unlimited supply of $10 accounts.
            if (user.emailVerified) await grantTrialCredits(orgId, user.email);
            // Enroll the brand-new org into the tier engine. Covers OAuth sign-ins
            // that arrive already email-verified (no later verification event fires):
            // grant the one-time email bonus if verified, and evaluate for t1. Both
            // are flag-gated no-ops and never throw.
            void grantEmailMilestone(orgId, user.id);
            void maybeEvaluateOrg(orgId);
            // This databaseHook is the ONLY real signup path (email/password
            // AND OAuth first-sign-in both land here) — audit account + org
            // creation from it, not from route-path switching.
            void auditRaw({
              orgId, action: 'auth.sign_up', resourceType: 'user', resourceId: user.id,
              actorUserId: user.id, actorType: 'user', status: 'ok', source: 'web',
              metadata: { email: user.email ?? null },
            });
            void auditRaw({
              orgId, action: 'org.create', resourceType: 'org', resourceId: orgId,
              actorUserId: user.id, actorType: 'user', status: 'ok', source: 'web',
              metadata: { name: orgName, personal: true },
            });
          } catch (e: any) {
            console.warn('[bauth] personal-org auto-create failed:', e?.message);
          }
        },
      },
      // The same name/image caps on every update (/update-user, admin
      // update-user, an OAuth sign-in that refreshes the profile). A partial
      // update without either field passes untouched.
      update: {
        before: async (data, ctx) => {
          const patch = userFieldCapsPatch(data, ctx?.path);
          return Object.keys(patch).length ? { data: { ...data, ...patch } } : undefined;
        },
      },
    },
  },

  // Audit tap for auth-lifecycle events. Fires after every better-auth
  // endpoint under /api/auth/* — including FAILED calls: a thrown APIError is
  // caught by the library and stored as ctx.context.returned before after-
  // hooks run. ctx.path is the ROUTE TEMPLATE (e.g. '/callback/:id'), not the
  // concrete URL.
  //
  // Scope note: the dashboard's org lifecycle (invite / member add-remove /
  // role change) does NOT flow through better-auth — those are legacy
  // /v1/auth/orgs/* routes doing direct Drizzle writes, audited in
  // src/api/auth.ts. The /organization/* paths below only matter if a client
  // starts using the better-auth org plugin routes; they're covered so that
  // migration can't silently drop audit coverage. Admin impersonation, on the
  // other hand, ONLY exists here — better-auth emits no event for it, so this
  // tap is the sole capture point.
  hooks: {
    // Sign-out is captured in a BEFORE hook: the endpoint deletes the session
    // row, so by the after-hook the cookie token no longer resolves to a user.
    // Reaching this hook means CSRF/origin already passed, so the sign-out will
    // succeed — emit optimistically.
    before: createAuthMiddleware(async (ctx) => {
      // OAuth dynamic client registration is open to anonymous agents, so it is
      // rate limited here, at the endpoint, per IP and under a process-wide
      // ceiling (oauthRegisterLimit.ts: better-auth's own limiter never runs,
      // NODE_ENV is unset). ctx.request is absent for in-process auth.api.*
      // calls, which are trusted and not counted.
      if (ctx.path === OAUTH_REGISTER_PATH && ctx.request) {
        const verdict = oauthRegisterAdmit(rateIpKey(clientIp(ctx.request.headers)));
        if (!verdict.ok) {
          // Braked like every other in-memory refusal (sheddingBrake.ts); the
          // token is already refused, nothing is held.
          await brakeShed('ratelimit');
          throw new APIError('TOO_MANY_REQUESTS', {
            error: 'rate_limited',
            error_description: 'too many client registrations, try again shortly',
            code: 'rate_limited',
            message: 'too many client registrations, try again shortly',
          }, { 'retry-after': String(spreadRetryAfterSeconds(verdict.retryAfterS)) });
        }
      }
      // Size caps on client metadata (oauthRegisterLimit.ts): better-auth's
      // schema bounds no field, so a registration could store up to the 1 MiB
      // body cap for every consent screen to render. After the limiter, so an
      // oversized flood still spends its IP's tokens. In-process calls too.
      if (OAUTH_CLIENT_WRITE_PATHS.has(ctx.path)) {
        const declared = Number(ctx.request?.headers.get('content-length') ?? NaN);
        const refusal = oauthClientMetadataRefusal(ctx.body, Number.isFinite(declared) ? declared : undefined);
        if (refusal?.status === 413) {
          // The shape of the /api/auth body cap (auth/bodyLimit.ts), at a lower line.
          throw new APIError('PAYLOAD_TOO_LARGE', {
            error: 'request body too large',
            code: 'payload_too_large',
            max_bytes: OAUTH_CLIENT_CAPS.bodyBytes,
            message: refusal.description,
          });
        }
        if (refusal) {
          // RFC 7591 §3.2.2, the shape of the wildcard refusal below.
          throw new APIError('BAD_REQUEST', {
            error: 'invalid_client_metadata',
            error_description: refusal.description,
            message: refusal.description,
          });
        }
      }
      // better-auth's SafeUrlSchema already refuses javascript:/data:/vbscript:,
      // fragments and http off loopback; a wildcard host is the one shape it
      // stores (oauthRegisterLimit.ts). RFC 7591 §3.2.2 names the error.
      if (ctx.path.includes('/oauth2/')) {
        const wildcard = wildcardRedirectUri(ctx.body);
        if (wildcard) {
          throw new APIError('BAD_REQUEST', {
            error: 'invalid_redirect_uri',
            error_description: 'a redirect URI host must be an exact host name, not a wildcard',
            message: 'a redirect URI host must be an exact host name, not a wildcard',
          });
        }
      }
      // A callback URL is a URL, not storage: a social sign-in keeps its
      // callbackURL, errorCallbackURL and newUserCallbackURL in a verification
      // row, and each was bounded only by the 1 MiB body cap.
      const longField = oversizeCallbackField(ctx.body, ctx.query);
      if (longField) {
        throw new APIError('BAD_REQUEST', {
          code: 'CALLBACK_URL_TOO_LONG',
          message: `${longField} must be at most ${AUTH_CALLBACK_MAX_CHARS} characters`,
        });
      }
      // A sandbox preview is never a callback target (M4). The trustedOrigins
      // function cannot see the body these arrive in, and better-auth would
      // otherwise accept them through `https://*.platinum.dev`. Refused before
      // the endpoint runs, with the code better-auth itself uses.
      const badField = sandboxCallbackField(ctx.body, ctx.query);
      if (badField) {
        console.warn(`[bauth] refused a sandbox preview URL in ${badField} on ${ctx.path}`);
        throw APIError.from('FORBIDDEN', badField === 'redirectTo'
          ? BASE_ERROR_CODES.INVALID_REDIRECT_URL
          : badField === 'errorCallbackURL' ? BASE_ERROR_CODES.INVALID_ERROR_CALLBACK_URL
          : badField === 'newUserCallbackURL' ? BASE_ERROR_CODES.INVALID_NEW_USER_CALLBACK_URL
          : BASE_ERROR_CODES.INVALID_CALLBACK_URL);
      }
      if (ctx.path !== '/sign-out') return;
      try {
        const hdrs: Headers | undefined = ctx.headers ?? (ctx.request as any)?.headers;
        const so = await resolveSignOutActor(hdrs);
        if (so.userId) {
          await auditRaw({
            orgId: so.orgId, action: 'auth.sign_out', resourceType: 'auth',
            actorUserId: so.userId, actorType: 'user', status: 'ok', source: 'web',
            ip: hdrs ? clientIp(hdrs) : null,
          }, { sync: true });
        }
      } catch (e: any) {
        console.warn('[bauth] sign-out audit failed:', e?.message);
      }
    }),
    after: createAuthMiddleware(async (ctx) => {
      // Last-owner guard for /organization/leave, which offers no hook before
      // its delete: if two owners left at once and the org has no owner now,
      // the leaver is put back and the leave answers 409 last_owner, the /v1
      // text (auth/ownerGuard.ts). Before the credential follow-up, so a
      // restored member keeps their keys. Thrown at the end of this hook, after
      // the audit tap below.
      let lastOwnerRefusal: APIError | null = null;
      if (ctx.path === '/organization/leave' && !(ctx.context.returned instanceof APIError)) {
        try {
          if (await restoreLeaverIfOrphaned(ctx.context.returned)) lastOwnerRefusal = lastOwnerError('leave');
        } catch (e: any) {
          console.error(`[bauth] last-owner check after /organization/leave failed: ${e?.message ?? e}`);
        }
      }
      // Credential follow-ups for the two routes that offer no organization
      // hook (leave) or no hook at all (ban). See auth/departedMember.ts.
      if (!lastOwnerRefusal && !(ctx.context.returned instanceof APIError)) {
        try {
          if (ctx.path === '/organization/leave') {
            const m = ctx.context.returned as any;
            if (m?.organizationId && m?.userId) await revokeDepartedMember(String(m.organizationId), String(m.userId));
          } else if (ctx.path === '/admin/ban-user' || ctx.path === '/admin/unban-user') {
            const userId = (ctx.body as any)?.userId;
            if (userId) await invalidateUserBan(String(userId));
          }
        } catch (e: any) {
          // Logged loudly, not thrown: the membership or ban already committed,
          // and authenticate() still refuses a non-member or a banned user on
          // its own once the cached row expires.
          console.error(`[bauth] credential follow-up for ${ctx.path} failed: ${e?.message ?? e}`);
        }
      }
      try {
        const failed = ctx.context.returned instanceof APIError;
        const newSession = ctx.context.newSession as any;
        const sessUserId: string | undefined =
          newSession?.user?.id ?? (ctx.context.session as any)?.user?.id;
        const hdrs: Headers | undefined = ctx.headers ?? (ctx.request as any)?.headers;
        const ip = hdrs ? clientIp(hdrs) : null;
        // Org attribution: the acting session's active org (new OR pre-existing),
        // else the user's first membership.
        const orgFor = async (userId: string | undefined): Promise<string | null> => {
          if (!userId) return null;
          const active = (newSession?.session?.activeOrganizationId
            ?? (ctx.context.session as any)?.session?.activeOrganizationId) as string | undefined;
          if (active) return active;
          const [m] = await db.select({ organizationId: schema.bauthMember.organizationId })
            .from(schema.bauthMember).where(eq(schema.bauthMember.userId, userId)).limit(1);
          return m?.organizationId ?? null;
        };
        // Auth-lifecycle events are security records: commit synchronously
        // (sync:true) so they never sit in the lossy buffer — this hook is the
        // SOLE capture point for sign-ins, impersonation and bans.
        const emit = async (action: string, o: {
          userId?: string; orgId?: string | null; resourceType?: string; resourceId?: string | null;
          status?: 'ok' | 'denied' | 'error'; metadata?: Record<string, unknown>;
        } = {}) => {
          await auditRaw({
            orgId: o.orgId !== undefined ? o.orgId : await orgFor(o.userId ?? sessUserId),
            action,
            resourceType: o.resourceType ?? 'auth',
            resourceId: o.resourceId ?? null,
            actorUserId: o.userId ?? sessUserId ?? null,
            actorType: 'user',
            status: o.status ?? (failed ? 'error' : 'ok'),
            source: 'web',
            ip,
            metadata: o.metadata,
          }, { sync: true });
        };

        switch (ctx.path) {
          case '/sign-in/email': {
            if (failed) {
              // Failed sign-ins have no session → no org to attribute; they
              // land org-less and are visible in the super-admin view only.
              await emit('auth.sign_in_failed', {
                orgId: null, status: 'denied',
                metadata: signInFailedEmailMeta((ctx.body as any)?.email),
              });
            } else {
              await emit('auth.sign_in', { metadata: { method: 'password' } });
            }
            break;
          }
          case '/sign-in/social': {
            // The idToken flow mints a full session here (no /callback hop);
            // the redirect flow returns an authorize URL with no session. Emit
            // only when a session was actually created.
            if (newSession?.user?.id) {
              await emit('auth.sign_in', {
                userId: newSession.user.id,
                metadata: { method: 'oauth', provider: (ctx.body as any)?.provider ?? null },
              });
            }
            break;
          }
          case '/callback/:id': {
            // Social sign-in completes here. Success throws a redirect (an
            // APIError!) so decide by newSession, not by `failed`.
            if (newSession?.user?.id) {
              await emit('auth.sign_in', {
                userId: newSession.user.id,
                metadata: { method: 'oauth', provider: (ctx.params as any)?.id ?? null },
              });
            }
            break;
          }
          case '/oauth2/token': {
            if (failed) break;
            const accessToken = (ctx.context.returned as any)?.access_token as string | undefined;
            if (!accessToken || accessToken.split('.').length !== 3) break;
            // JWTs are signed by the provider before this audit hook. Decode
            // only to attribute the already-issued event; request auth performs
            // the actual signature/issuer/audience validation.
            let payload: Record<string, unknown> = {};
            try { payload = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString('utf8')); }
            catch { break; }
            const userId = typeof payload.sub === 'string' ? payload.sub : undefined;
            const orgId = typeof payload.org_id === 'string' ? payload.org_id : null;
            const clientId = typeof payload.azp === 'string'
              ? payload.azp
              : ((ctx.body as any)?.client_id ?? null);
            await emit('auth.oauth_token_issued', {
              userId,
              orgId,
              resourceType: 'oauth_client',
              resourceId: clientId,
              metadata: {
                resource: (ctx.body as any)?.resource ?? null,
                scopes: typeof payload.scope === 'string' ? payload.scope.split(/\s+/).filter(Boolean) : [],
              },
            });
            break;
          }
          // sign-out is handled in the BEFORE hook (session is gone by now).
          case '/change-password':
            await emit('auth.password_changed', { status: failed ? 'denied' : 'ok' });
            break;
          case '/revoke-session':
          case '/revoke-sessions':
          case '/revoke-other-sessions':
            await emit('auth.session_revoked', { metadata: { scope: ctx.path.slice(1) } });
            break;
          case '/delete-user':
            await emit('user.account_deleted', { status: failed ? 'denied' : 'ok' });
            break;
          case '/admin/impersonate-user': {
            // better-auth mints the session FOR the victim, so newSession is the
            // victim — the ADMIN is newSession.session.impersonatedBy (or the
            // pre-impersonation session's user). Platform forensics → orgId null
            // (super-admin view only, exempt from org retention), victim in
            // metadata + resourceId.
            const adminId = (newSession?.session?.impersonatedBy
              ?? (ctx.context.session as any)?.user?.id) as string | undefined;
            const victim = (ctx.body as any)?.userId ?? null;
            await emit('admin.impersonation_start', {
              userId: adminId, orgId: null,
              resourceType: 'user', resourceId: victim,
              status: failed ? 'denied' : 'ok',
              metadata: { impersonated_user: victim },
            });
            break;
          }
          case '/admin/stop-impersonating':
            await emit('admin.impersonation_stop', { orgId: null });
            break;
          case '/admin/ban-user':
          case '/admin/unban-user':
            await emit(ctx.path === '/admin/ban-user' ? 'admin.user_banned' : 'admin.user_unbanned', {
              orgId: null, resourceType: 'user', resourceId: (ctx.body as any)?.userId ?? null,
              status: failed ? 'denied' : 'ok',
            });
            break;
          // better-auth org plugin routes — unused by the dashboard today
          // (see scope note above) but covered so future clients keep parity.
          case '/organization/create':
            if (!failed) {
              const org = (ctx.context.returned as any)?.id ? ctx.context.returned as any : null;
              await emit('org.create', {
                orgId: org?.id ?? null, resourceType: 'org', resourceId: org?.id ?? null,
                metadata: { name: (ctx.body as any)?.name ?? null },
              });
            }
            break;
          case '/organization/invite-member':
            await emit('org.member_invited', {
              resourceType: 'org',
              metadata: { email: (ctx.body as any)?.email ?? null, role: (ctx.body as any)?.role ?? null },
            });
            break;
          case '/organization/accept-invitation':
            await emit('org.invite_accepted', { resourceType: 'org' });
            break;
          case '/organization/remove-member':
            await emit('org.member_removed', {
              resourceType: 'org',
              metadata: { member: (ctx.body as any)?.memberIdOrEmail ?? null },
            });
            break;
          case '/organization/update-member-role':
            await emit('org.member_role_updated', {
              resourceType: 'org',
              metadata: { member: (ctx.body as any)?.memberId ?? null, role: (ctx.body as any)?.role ?? null },
            });
            break;
          case '/organization/delete': {
            // Most destructive org action — audit it against the org being
            // deleted so its trail records its own end.
            //
            // beforeDeleteOrganization (organizationHooks above) ALWAYS throws:
            // it never lets the underlying row delete run, so a genuinely
            // successful call surfaces as APIError('OK', { archived: true })
            // rather than the route's normal 200. `failed` alone (true for ANY
            // thrown APIError) would therefore misfile every soft-delete as
            // 'denied' — tell the two apart by the thrown status/body instead,
            // the same way the /callback/:id case above ignores `failed` and
            // decides success from newSession.
            const orgId = (ctx.body as any)?.organizationId ?? null;
            const returned = ctx.context.returned as any;
            const archived = failed && returned?.statusCode === 200 && returned?.body?.archived === true;
            await emit(archived ? 'org.soft_delete' : 'org.delete', {
              orgId, resourceType: 'org', resourceId: orgId,
              status: archived ? 'ok' : (failed ? 'denied' : 'ok'),
              metadata: archived ? { message: returned?.body?.message ?? null } : undefined,
            });
            break;
          }
        }
      } catch (e: any) {
        // The tap must never break an auth flow.
        console.warn('[bauth] audit hook failed:', e?.message);
      }
      if (lastOwnerRefusal) throw lastOwnerRefusal;
    }),
  },

  // Session config — 30-day cookie, sliding refresh when half-elapsed. Same
  // posture as our legacy session.
  session: {
    expiresIn: 60 * 60 * 24 * 30,         // 30 days
    updateAge: 60 * 60 * 24,              // refresh expiresAt at most 1×/day
    cookieCache: {
      enabled: true,
      // 30 s — short enough that an org-switch reflects in /v1/me within a
      // half-minute, long enough to cut steady /exec traffic from hammering
      // the DB. (5 min meant active-org changes were eventually consistent
      // over 5 min — confusing UX. The cookie cache is per-cookie signed
      // payload that Better Auth otherwise can't proactively invalidate when
      // our /v1/auth/orgs/switch handler updates activeOrganizationId.)
      maxAge: 30,
    },
  },

  // Enable POST /api/auth/delete-user — Better Auth's built-in account
  // deletion. Requires the user to confirm with their current password (the
  // dashboard's DangerZone collects that). Cascades to bauth_session,
  // bauth_account, bauth_member via the FK ON DELETE CASCADE we declared in
  // src/auth/schema.ts. Cap at 1 deletion / 5 min / user (rate-limit) so a
  // hijacked session can't atomic-delete.
  user: {
    deleteUser: {
      enabled: true,
      // A deleted account's API keys die with it. api_keys.user_id is ON DELETE
      // SET NULL, and a key with no user skips the membership check (auth.ts),
      // so they kept authenticating as ownerless org keys — compute on an org
      // nobody can sign in to. Revoked in one transaction with the cache
      // invalidations, as member removal does (api/auth.ts). A failure here
      // fails the deletion rather than leave live keys behind.
      //
      // Last-owner guard, the same one leave/remove/demote enforce (api/auth.ts):
      // without it, the only owner of a team org could delete their account and
      // leave the members with zero owners, which nothing in the product can
      // undo (the dashboard's DangerZone already promised this refusal). The
      // owner rows are locked and the user's memberships removed in this
      // transaction, so two owners deleting their accounts at once cannot both
      // pass on seeing the other: the second re-reads after the first commits.
      // An org whose only member is this user (the personal org) is not
      // stranded; an archived org (org_tombstones) is not either.
      beforeDelete: async (user) => {
        await dbGlobal.transaction(async (tx) => {
          const owned = await tx.execute(sql`
            SELECT m.organization_id AS org_id, o.name
              FROM bauth_member m JOIN bauth_organization o ON o.id = m.organization_id
             WHERE m.user_id = ${user.id} AND m.role = 'owner'
               AND NOT EXISTS (SELECT 1 FROM org_tombstones t WHERE t.org_id = m.organization_id)
             ORDER BY m.organization_id`) as unknown as { org_id: string; name: string }[];
          for (const org of owned) {
            const owners = await tx.execute(sql`
              SELECT user_id FROM bauth_member
               WHERE organization_id = ${org.org_id} AND role = 'owner'
               FOR UPDATE`) as unknown as { user_id: string }[];
            if (owners.some((o) => o.user_id !== user.id)) continue;
            const [others] = await tx.execute(sql`
              SELECT count(*)::int AS n FROM bauth_member
               WHERE organization_id = ${org.org_id} AND user_id <> ${user.id}`) as unknown as { n: number }[];
            if (others.n > 0) {
              throw new APIError('CONFLICT', {
                message: `You are the last owner of "${org.name}". Transfer ownership or delete the organization first.`,
                code: 'last_owner',
              });
            }
          }
          const left = await tx.execute(sql`
            DELETE FROM bauth_member WHERE user_id = ${user.id}
            RETURNING organization_id`) as unknown as { organization_id: string }[];
          const revoked = await tx.update(apiKeys).set({ revokedAt: new Date() })
            .where(and(eq(apiKeys.userId, user.id), isNull(apiKeys.revokedAt)))
            .returning({ prefix: apiKeys.prefix });
          const stale = [
            ...revoked.map((r) => authCacheKey.apiKey(r.prefix)),
            ...left.map((m) => authCacheKey.member(m.organization_id, user.id)),
          ];
          if (stale.length) await recordAuthInvalidations(tx, stale);
        });
      },
    },
  },

  // Shared cookie across api.* and web.* on platinum.dev. Without Domain= the
  // dashboard at platinum.dev can't see the cookie set by api.platinum.dev.
  advanced: {
    cookiePrefix: 'pt',                  // cookies: pt.session_token, pt.session_data
    crossSubDomainCookies: COOKIE_DOMAIN ? {
      enabled: true,
      domain:  COOKIE_DOMAIN,             // e.g. ".platinum.dev"
    } : { enabled: false },
    defaultCookieAttributes: {
      sameSite: 'lax',
      // A browser drops a Secure cookie it gets over plain HTTP, so on an
      // http:// install (a private network) sign-in would answer 200 and not stick.
      secure:   isProd && !BASE_URL.startsWith('http://'),
      httpOnly: true,
    },
  },

  plugins: [
    // Asymmetric ID-token signing + public JWKS. ES256 is widely supported,
    // rotates every 30 days, and keeps retired keys verifiable for 30 days.
    jwt({
      disableSettingJwtHeader: true,
      jwt: { issuer: BASE_URL },
      jwks: {
        keyPairConfig: { alg: 'ES256' },
        rotationInterval: 60 * 60 * 24 * 30,
        gracePeriod: 60 * 60 * 24 * 30,
      },
    }),

    // Better Auth's current OAuth 2.1 provider. Agents can register public
    // clients, but every authorization requires PKCE S256 and explicit user
    // consent. Passing resource=https://api.platinum.dev produces a short-lived
    // JWT access token; opaque tokens are deliberately not accepted by our API.
    oauthProvider({
      loginPage: `${BASE_URL}/oauth/login`,
      consentPage: `${BASE_URL}/oauth/consent`,
      scopes: [...OAUTH_SUPPORTED_SCOPES],
      // The audiences a token may name (oauth.ts: oauthResourceAudiences). Seeded into bauth_oauth_resource
      // at boot (insert-only). Every client may request either, as before:
      // per-client resource links are not kept, so enforcement stays off.
      resources: oauthResourceAudiences(),
      enforcePerClientResources: false,
      grantTypes: ['authorization_code', 'refresh_token'],
      accessTokenExpiresIn: 15 * 60,
      refreshTokenExpiresIn: 30 * 24 * 60 * 60,
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      // Agents register without application_type and with a loopback http or
      // custom-scheme callback (RFC 8252). The provider's default reads a
      // missing type as `web`, which accepts only https and refuses them;
      // `infer` registers those as `native`. A type the client sends is kept.
      clientRegistrationDefaultApplicationType: 'infer',
      clientRegistrationDefaultScopes: ['openid', 'profile', 'email'],
      clientRegistrationAllowedScopes: [...OAUTH_SUPPORTED_SCOPES],
      storeClientSecret: 'hashed',
      storeTokens: 'hashed',
      prefix: {
        opaqueAccessToken: 'pt_oauth_',
        refreshToken: 'pt_refresh_',
        clientSecret: 'pt_client_',
      },
      clientReference: ({ user, session }) => oauthOrganizationForSession(
        user?.id,
        session as unknown as Record<string, unknown> | undefined,
      ),
      // An org-owned client (the reference above) is updated, rotated or
      // deleted only by that org's owner or admin, not by every member whose
      // active org matches (auth/oauthClientPrivileges.ts).
      clientPrivileges: oauthClientPrivileges,
      postLogin: {
        page: `${BASE_URL}/oauth/consent`,
        shouldRedirect: () => false,
        consentReferenceId: async ({ user, session, scopes }) => {
          const orgId = await oauthOrganizationForSession(
            user.id,
            session as unknown as Record<string, unknown>,
          );
          const requestsApi = scopes.some((scope) => !['openid', 'profile', 'email', 'offline_access'].includes(scope));
          if (!orgId) {
            if (requestsApi) throw new APIError('FORBIDDEN', { message: 'Select an organization before granting API access.' });
            return undefined;
          }
          return orgId;
        },
      },
      customAccessTokenClaims: async ({ user, referenceId, resources }) => {
        if (!resources?.length) return {};
        if (!user?.id || !referenceId) {
          throw new APIError('FORBIDDEN', { message: 'API access requires an active organization.' });
        }
        const [membership] = await db.select({ id: schema.bauthMember.id })
          .from(schema.bauthMember)
          .where(and(
            eq(schema.bauthMember.organizationId, referenceId),
            eq(schema.bauthMember.userId, user.id),
          )).limit(1);
        if (!membership) throw new APIError('FORBIDDEN', { message: 'Organization membership is no longer active.' });
        return { org_id: referenceId };
      },
      advertisedMetadata: {
        scopes_supported: [...OAUTH_SUPPORTED_SCOPES],
        claims_supported: ['sub', 'iss', 'aud', 'exp', 'iat', 'sid', 'scope', 'azp', 'org_id'],
      },
    }),

    // Multi-org with roles. Maps 1:1 onto our legacy orgs/org_members concept,
    // but with Better Auth handling the active-org switch + invite flow.
    organization({
      allowUserToCreateOrganization: true,
      // (An `organizationCreation.afterCreate` block used to sit here — dead
      // config: better-auth 1.6.11's org plugin never reads that key. Org
      // creation is audited in databaseHooks.user.create.after for the signup
      // personal org, and in /v1/auth POST /orgs for the rest.)
      // Cap a free user at one extra org until billing exists. Lift later
      // via per-plan limits.
      organizationLimit: 5,
      // POST /api/auth/organization/invite-member writes the same bauth_invitation
      // row as POST /v1/auth/orgs/members/invite (invites.ts), and both are read
      // by the same accept/preview routes and the dashboard's ?invite= link. So
      // the same lifetime (better-auth's default is 48 h, ours 7 days) and, in
      // beforeCreateInvitation below, the same `inv_<ulid>` id: the dashboard
      // only opens an invite link whose code matches /^inv_[A-Za-z0-9]+$/, and
      // a better-auth default id (32 random chars, no prefix) never would.
      invitationExpiresIn: INVITE_TTL_MS / 1000,
      // Accepting (or rejecting) an invitation needs a verified address, as
      // POST /v1/auth/orgs/invites/accept does: sign-up gives a session before
      // verification, so the email match alone let whoever held an invite code
      // register the invited address and take the seat. better-auth's default
      // for our id scheme is false. Only when this deployment sends mail.
      requireEmailVerificationOnInvitation: emailEnabled(),
      // metadata.system / .internal / .gpuEnabled / .postpaid carry platform authority
      // (see RESERVED_ORG_METADATA_KEYS above). Refuse them on any user-driven
      // org create/update. Defence in depth: metadata coming through these
      // routes is double-encoded before it reaches jsonb, so metadata->>'…'
      // reads NULL for it anyway, and for `system` the partial unique index
      // from migrations/2026-07-23-admin-org-system-tag.sql refuses a second
      // tagged row.
      organizationHooks: {
        // The parameter is `organization` on BOTH hooks (better-auth 1.6.11,
        // plugins/organization/routes/crud-org.mjs). A wrong destructure is
        // undefined and fails OPEN. Never return { data } from here either:
        // crud-org re-merges ctx.body over it, re-adding fields the route
        // deliberately stripped. Throw.
        beforeCreateOrganization: async ({ organization }) => {
          assertOrgFieldCaps(organization);
          assertNoReservedOrgMetadata(organization?.metadata);
        },
        beforeUpdateOrganization: async ({ organization, member }: any) => {
          assertOrgFieldCaps(organization);
          assertNoReservedOrgMetadata(organization?.metadata);
          // A soft-deleted org may not be renamed or re-tagged. /api/auth/* is
          // mounted before the /v1 middleware that carries the write gate, so
          // this surface is not covered by it — without this check the org
          // rename endpoint stayed open on a tenant that answers 410 everywhere
          // else. Resolve the id defensively: the update payload may not carry
          // it, but the acting member's row always does.
          const orgId = organization?.id ?? member?.organizationId;
          if (orgId && await isOrgTombstoned(String(orgId))) {
            throw new APIError('GONE', { message: 'this organization has been deleted' });
          }
        },
        // The invitation id (see invitationExpiresIn above for why `inv_`).
        // crud-invites.mjs merges `data` over the invitation it is about to
        // create and the org adapter creates it with forceAllowId, so this id
        // is the row's id. Nothing else is returned, so nothing else changes.
        //
        // The send budgets too (invites.ts takeInviteSend): this route never
        // passes createInvite, so per mailbox, per inviter and per org were
        // unbounded here while /v1 held them. Same 429 code as the /v1 route.
        // Only a NEW invitation reaches this hook (a duplicate is refused and a
        // `resend` returns before it), as on /v1, and /v1 never calls into
        // better-auth (createInvite inserts the row itself), so nothing is
        // charged twice.
        //
        // An inviter whose own address is unverified is refused first, as on
        // /v1 (invites.ts INVITE_EMAIL_UNVERIFIED), so they spend no budget.
        beforeCreateInvitation: async ({ invitation, inviter, organization }: any) => {
          // Inviting an admin (or an owner) is making one: an owner's call, as
          // a role change is (beforeUpdateMemberRole) and as /v1 invites are.
          const invRoles = String(invitation?.role ?? '').split(',').map((r: string) => r.trim());
          if (invRoles.includes('admin') || invRoles.includes('owner')) await assertActingOwner(String(organization?.id));
          if (!await inviterEmailVerified(String(inviter?.id ?? ''))) {
            throw new APIError('FORBIDDEN', {
              message: INVITE_EMAIL_UNVERIFIED.error,
              code: INVITE_EMAIL_UNVERIFIED.code,
            });
          }
          const sent = takeInviteSend(String(organization?.id), String(inviter?.id), String(invitation?.email ?? ''));
          if (!sent.ok) {
            throw new APIError('TOO_MANY_REQUESTS', {
              message: 'too many invitations sent, try again later',
              code: 'invite_rate_limited',
            }, { 'retry-after': String(sent.retryAfterS) });
          }
          return { data: { id: `inv_${ulid()}` } };
        },
        // Removing an owner: the delete is committed here under the owner row
        // lock, so two owners removing each other at once cannot leave the org
        // with none (409 last_owner, the /v1 text). The library's own delete
        // that follows finds no row (auth/ownerGuard.ts).
        beforeRemoveMember: async ({ member }: any) => {
          // Removing an admin is the demotion beforeUpdateMemberRole keeps for
          // owners; removing yourself is not (that is leaving).
          const memberRoles = String(member?.role ?? '').split(',').map((r: string) => r.trim());
          if (memberRoles.includes('admin') && actingUserId() !== String(member.userId)) {
            await assertActingOwner(String(member.organizationId));
          }
          await removeUnderOwnerLock(member);
        },
        // Revoke the removed member's keys and sessions in this org and tell
        // every process, as DELETE /v1/auth/orgs/members/:userId does
        // (auth/departedMember.ts). /organization/leave has no hook; the after
        // middleware above covers it.
        afterRemoveMember: async ({ member }: any) => {
          await revokeDepartedMember(String(member.organizationId), String(member.userId));
        },
        // A role change is an OWNER's to make, as on PATCH /v1/auth/orgs/members/
        // :userId. better-auth gates it on `member:update`, which its default
        // `admin` role holds, so an admin could promote members to admin and
        // demote other admins. A demotion that takes an owner away is written
        // here under the owner row lock, so two owners demoting each other at
        // once cannot leave the org with none (auth/ownerGuard.ts). better-auth
        // passes the member being changed, not the acting user; the acting user
        // comes from the request's endpoint context.
        beforeUpdateMemberRole: async ({ member, newRole }: any) => {
          await assertActingOwner(String(member.organizationId));
          await changeRoleUnderOwnerLock(member, String(newRole));
        },
        // The cached member row carries the role; drop it everywhere.
        afterUpdateMemberRole: async ({ member }: any) => {
          await invalidateMember(String(member.organizationId), String(member.userId));
        },
        // crud-org.mjs (node_modules/better-auth/dist/plugins/organization/routes/
        // crud-org.mjs, `const deleteOrganization = …`) runs this BEFORE calling
        // adapter.deleteOrganization(organizationId), passed { organization, user }
        // (no `member`, unlike beforeUpdateOrganization) plus a GenericEndpointContext.
        // Unlike beforeCreate/beforeUpdate, there is no `{ data }` return contract
        // to alter or cancel the operation — the ONLY way to stop the row delete is
        // to throw before returning, which is what this does, always: soft-delete
        // and never let the hard DELETE run (see softDeleteOrganization above for
        // why "always" rather than "only when the org has billing rows" — the org
        // row must survive forever regardless, or org_tombstones' own FK to it
        // breaks the day this org DOES accrue a financial row).
        //
        // Throwing APIError('OK', …) ends the request with 200 + this exact JSON
        // body instead of the normal `ctx.json(org)` — the same "APIError as a
        // successful terminal response" idiom the /callback/:id case in the audit
        // tap below already relies on for OAuth redirects. This is a deliberate,
        // documented result, not a caller error, so it must not read as one; the
        // `/organization/delete` audit case below tells the two apart by status.
        beforeDeleteOrganization: async ({ organization, user }) => {
          await softDeleteOrganization(organization, user);
          throw new APIError('OK', {
            message: 'Organization archived: deactivated, excluded from billing, and no longer usable. Its financial and audit records are retained, so the underlying record is not erased.',
            organizationId: organization.id,
            archived: true,
            deleted: false,
          });
        },
      },
    }),

    // Super-admin role + ban/impersonate flows. Maps to our legacy
    // `users.is_super_admin` flag — same semantics via `user.role = 'admin'`.
    admin({
      defaultRole: 'user',
      adminRoles:  ['admin'],
    }),

    // Bearer-token auth (Authorization: Bearer <session-token>) so SDKs +
    // CLIs can authenticate without browser cookies. Falls through to our
    // legacy pt_live_* API-key path for programmatic clients.
    bearer(),
    // Every endpoint but /get-session acts on the DATABASE session, not on the
    // PT_BAUTH_SECRET-signed cookie cache (cookieCacheGuard.ts). LAST on
    // purpose: plugin before-hooks run in this order, and it must not run
    // ahead of bearer's Cookie rewrite.
    cookieCacheGuard(),
  ],
});

// Promote any VERIFIED PT_ADMIN_EMAILS users that already exist to platform admin, on
// boot. Idempotent + config-driven so admin bootstrap is reproducible and never
// needs a manual SQL poke: the create hook handles brand-new founder signups,
// this catches accounts that predate the env being set (e.g. the first founder
// who signed up before PT_ADMIN_EMAILS was configured).
export async function reconcileAdminEmails(): Promise<void> {
  const admins = (process.env.PT_ADMIN_EMAILS ?? '')
    .toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
  if (!admins.length) return;
  try {
    const promoted = await dbGlobal   // bauth_user is a global table (db/ownership.ts)
      .update(schema.bauthUser)
      .set({ role: 'admin' })
      .where(and(
        inArray(sql`lower(${schema.bauthUser.email})`, admins),
        or(isNull(schema.bauthUser.role), ne(schema.bauthUser.role, 'admin')),
        // Only a proven address. Promotes, never demotes: an admin from before
        // this rule keeps the role.
        eq(schema.bauthUser.emailVerified, true),
      ))
      .returning({ email: schema.bauthUser.email });
    if (promoted.length) {
      console.log(`[bauth] platform-admin bootstrap: promoted ${promoted.map((r) => r.email).join(', ')}`);
    }
  } catch (e: any) {
    console.warn('[bauth] reconcileAdminEmails failed:', e?.message);
  }
}

type ConfirmAdminResult =
  | { ok: true; email: string; userId: string }
  | { ok: false; code: 'not_listed' | 'no_account' | 'password_mismatch' };

// Operator path to a proven admin address when no mail can prove it: an install
// with no email provider and no Google sign-in has no verification link to
// follow, so its listed address could never become admin.
//
// The caller (POST /internal/admin/admin-emails/confirm) already holds operator
// credentials. Listing alone is not enough: anyone may register a listed
// address, so whoever signed up first would win. The account's own password is
// what ties it to the operator: a squatter's account was made with another
// password and is refused. Only PT_ADMIN_EMAILS addresses qualify, so this can
// never mint an admin the env did not name. The role itself still comes from
// reconcileAdminEmails, the same rule every other path uses.
export async function confirmAdminEmail(rawEmail: string, password: string): Promise<ConfirmAdminResult> {
  const email = rawEmail.trim().toLowerCase();
  const listed = (process.env.PT_ADMIN_EMAILS ?? '')
    .toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
  if (!email || !listed.includes(email)) return { ok: false, code: 'not_listed' };
  const [user] = await dbGlobal.select({ id: schema.bauthUser.id }).from(schema.bauthUser)
    .where(eq(sql`lower(${schema.bauthUser.email})`, email)).limit(1);
  if (!user) return { ok: false, code: 'no_account' };
  const [acct] = await dbGlobal.select({ password: schema.bauthAccount.password }).from(schema.bauthAccount)
    .where(and(eq(schema.bauthAccount.userId, user.id), eq(schema.bauthAccount.providerId, 'credential')))
    .limit(1);
  // @ts-ignore — Bun-only API
  const match = !!acct?.password && await Bun.password.verify(password, acct.password).catch(() => false);
  if (!match) return { ok: false, code: 'password_mismatch' };
  await dbGlobal.update(schema.bauthUser).set({ emailVerified: true }).where(eq(schema.bauthUser.id, user.id));
  await reconcileAdminEmails();
  return { ok: true, email, userId: user.id };
}

