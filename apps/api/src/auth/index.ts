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

import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { organization, admin, bearer, jwt } from 'better-auth/plugins';
import { oauthProvider } from '@better-auth/oauth-provider';
import { createAuthMiddleware, APIError } from 'better-auth/api';
import { ulid } from 'ulid';
import { eq, and, or, isNull, ne, inArray, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { auditRaw } from '../audit';
import { grantTrialCredits } from '../credits';
import { clientIpFromHeaders } from '../rateLimit';
import {
  OAUTH_SUPPORTED_SCOPES,
  oauthIssuer,
  oauthResource,
} from '../oauth';
import * as schema from './schema';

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

// Trusted origins — browser apps that may call /api/auth/* and receive
// the session cookie. Add new dashboard hosts here.
const TRUSTED_ORIGINS = [
  'https://platinum.dev',
  'https://api.platinum.dev',
  'http://localhost:3000',
  'http://localhost:5173',
  ...(process.env.PT_AUTH_TRUSTED_ORIGINS?.split(',').map(s => s.trim()).filter(Boolean) ?? []),
];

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

// `system` is reserved on organization metadata: metadata.system='admin' is how
// the platform's own admin org is identified (getAdminOrgId in ../auth.ts).
// better-auth 1.6.11 types metadata as record | string, hence the string branch:
// an unparseable string carries no readable key, so it is left alone.
function assertNoSystemTag(md: unknown): void {
  let o: any = md;
  if (typeof o === 'string') {
    try { o = JSON.parse(o); } catch { return; }
  }
  if (o && typeof o === 'object' && 'system' in o) {
    throw new APIError('BAD_REQUEST', { message: 'organization metadata key "system" is reserved' });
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
    await db.update(schema.bauthSession)
      .set({ activeOrganizationId: membership.organizationId, updatedAt: new Date() })
      .where(eq(schema.bauthSession.id, session.id));
  }
  return membership.organizationId;
}

export const auth = betterAuth({
  baseURL: BASE_URL,
  secret: SECRET,
  trustedOrigins: TRUSTED_ORIGINS,

  database: drizzleAdapter(db, {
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
    },
  }),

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
        before: async (user) => {
          const email = (user.email ?? '').toLowerCase();
          const list = (v?: string) =>
            (v ?? '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);

          // Founder bootstrap — PT_ADMIN_EMAILS may always create an account and
          // are granted platform admin at creation. This is the ONLY way the
          // first admin comes to exist on a fresh cluster (no manual SQL).
          // Already-existing admin emails are reconciled in reconcileAdminEmails().
          if (list(process.env.PT_ADMIN_EMAILS).includes(email)) {
            return { data: { ...user, role: 'admin' } };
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

          // Mode gate — closed/invite-only refuses every signup that wasn't
          // matched above (PT_ADMIN_EMAILS founder or a pending invite). Covers
          // both email/password AND OAuth (Google), since emailAndPassword.
          // disableSignUp is set to false — this hook is the sole gate.
          const mode = (process.env.PT_SIGNUP_MODE ?? 'open').toLowerCase();
          if (mode === 'closed' || mode === 'invite-only') {
            throw new Error(`Signups are currently restricted. Contact the team if you need access.`);
          }

          // Open mode — optional email-domain allowlist (comma-separated).
          const allowed = list(process.env.PT_SIGNUP_DOMAIN_ALLOWLIST);
          if (allowed.length && !allowed.includes(email.split('@')[1] ?? '')) {
            throw new Error(`Signups are currently restricted. Contact the team if you need access.`);
          }
          return { data: user };
        },
        after: async (user) => {
          try {
            const slugBase = (user.email?.split('@')[0] ?? 'user').toLowerCase()
              .replace(/[^a-z0-9-]/g, '-').slice(0, 32) || 'user';
            const slug = `${slugBase}-${ulid().slice(-6).toLowerCase()}`;
            const orgId = `org_${ulid()}`;
            const orgName = user.name ? `${user.name}'s Workspace` : `${slugBase}'s Workspace`;
            await db.insert(schema.bauthOrganization).values({ id: orgId, name: orgName, slug });
            await db.insert(schema.bauthMember).values({
              id: `mem_${ulid()}`,
              organizationId: orgId,
              userId: user.id,
              role: 'owner',
            });
            // Patch the just-created session so its activeOrganizationId
            // points at the new personal org. Better Auth's org plugin
            // resolves activeOrg lazily otherwise; this avoids a null
            // window for the very first request after sign-up.
            await db.update(schema.bauthSession)
              .set({ activeOrganizationId: orgId })
              .where(eq(schema.bauthSession.userId, user.id));
            // One-time trial credit so the first spawn isn't 402'd when
            // billing enforcement is on. Idempotent per org; never throws.
            await grantTrialCredits(orgId);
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
      if (ctx.path !== '/sign-out') return;
      try {
        const hdrs: Headers | undefined = ctx.headers ?? (ctx.request as any)?.headers;
        const so = await resolveSignOutActor(hdrs);
        if (so.userId) {
          await auditRaw({
            orgId: so.orgId, action: 'auth.sign_out', resourceType: 'auth',
            actorUserId: so.userId, actorType: 'user', status: 'ok', source: 'web',
            ip: hdrs ? clientIpFromHeaders(hdrs) : null,
          }, { sync: true });
        }
      } catch (e: any) {
        console.warn('[bauth] sign-out audit failed:', e?.message);
      }
    }),
    after: createAuthMiddleware(async (ctx) => {
      try {
        const failed = ctx.context.returned instanceof APIError;
        const newSession = ctx.context.newSession as any;
        const sessUserId: string | undefined =
          newSession?.user?.id ?? (ctx.context.session as any)?.user?.id;
        const hdrs: Headers | undefined = ctx.headers ?? (ctx.request as any)?.headers;
        const ip = hdrs ? clientIpFromHeaders(hdrs) : null;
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
                metadata: { email: (ctx.body as any)?.email ?? null },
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
            const orgId = (ctx.body as any)?.organizationId ?? null;
            await emit('org.delete', {
              orgId, resourceType: 'org', resourceId: orgId,
              status: failed ? 'denied' : 'ok',
            });
            break;
          }
        }
      } catch (e: any) {
        // The tap must never break an auth flow.
        console.warn('[bauth] audit hook failed:', e?.message);
      }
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
      secure:   isProd,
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
      validAudiences: [oauthResource(), `${oauthResource()}/mcp`],
      grantTypes: ['authorization_code', 'refresh_token'],
      accessTokenExpiresIn: 15 * 60,
      refreshTokenExpiresIn: 30 * 24 * 60 * 60,
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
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
      customAccessTokenClaims: async ({ user, referenceId, resource }) => {
        if (!resource) return {};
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
      silenceWarnings: {
        oauthAuthServerConfig: true,
        openidConfig: true,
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
      // metadata.system='admin' identifies the platform's own admin org
      // (see getAdminOrgId in ../auth.ts). Refuse the reserved key on any
      // user-driven org create/update. Defence in depth: metadata coming
      // through these routes is double-encoded before it reaches jsonb, so
      // metadata->>'system' reads NULL for it anyway, and the partial unique
      // index from migrations/2026-07-23-admin-org-system-tag.sql refuses a
      // second tagged row. All three would have to fail for a squat to land.
      organizationHooks: {
        // The parameter is `organization` on BOTH hooks (better-auth 1.6.11,
        // plugins/organization/routes/crud-org.mjs). A wrong destructure is
        // undefined and fails OPEN. Never return { data } from here either:
        // crud-org re-merges ctx.body over it, re-adding fields the route
        // deliberately stripped. Throw.
        beforeCreateOrganization: async ({ organization }) => { assertNoSystemTag(organization?.metadata); },
        beforeUpdateOrganization: async ({ organization }) => { assertNoSystemTag(organization?.metadata); },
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
  ],
});

// Promote any PT_ADMIN_EMAILS users that already exist to platform admin, on
// boot. Idempotent + config-driven so admin bootstrap is reproducible and never
// needs a manual SQL poke: the create hook handles brand-new founder signups,
// this catches accounts that predate the env being set (e.g. the first founder
// who signed up before PT_ADMIN_EMAILS was configured).
export async function reconcileAdminEmails(): Promise<void> {
  const admins = (process.env.PT_ADMIN_EMAILS ?? '')
    .toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
  if (!admins.length) return;
  try {
    const promoted = await db
      .update(schema.bauthUser)
      .set({ role: 'admin' })
      .where(and(
        inArray(sql`lower(${schema.bauthUser.email})`, admins),
        or(isNull(schema.bauthUser.role), ne(schema.bauthUser.role, 'admin')),
      ))
      .returning({ email: schema.bauthUser.email });
    if (promoted.length) {
      console.log(`[bauth] platform-admin bootstrap: promoted ${promoted.map((r) => r.email).join(', ')}`);
    }
  } catch (e: any) {
    console.warn('[bauth] reconcileAdminEmails failed:', e?.message);
  }
}

export type Auth = typeof auth;
