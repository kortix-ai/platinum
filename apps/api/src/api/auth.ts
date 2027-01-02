// /v1/auth/* — thin shim over Better Auth + our api_keys table.
//
// Better Auth owns sign-in / sign-up / sign-out / OAuth / password reset at
// /api/auth/*. This route tree exposes the org-management + api-key + identity
// surface the dashboard expects in the legacy shape. All reads/writes hit
// bauth_* tables; nothing here touches a legacy users/orgs/etc. table.

import { publicAppOrigin } from '../publicUrl';
import { Hono } from 'hono';
import { evict, authCacheKey } from '../authCache';
import { recordAuthInvalidations } from '../authInvalidation';
import { revokeKeyChain } from '../sandboxKeys';
import { isOidcMintedKey } from '../oidc/service';
import { isOrgTombstoned } from '../orgTombstone';
import { z } from 'zod';
import { db } from '../db/client';
// Every table this router writes (bauth_* and api_keys) is GLOBAL
// (db/ownership.ts): writes and the last-owner row lock go through dbGlobal,
// reads stay on db. On a regional control plane db is a read-only copy, and
// member removal, leave, role change, org create, invites, avatar and key
// mint/revoke all died there with 42501 (security review M7,
// api/auth.regional.int.test.ts).
import { dbGlobal } from '../db/global';
import { moveInvitation } from '../inviteState';
import { apiKeys, orgSuspensions, orgTombstones } from '../db/schema';
import { audit, auditRaw, ctxActor } from '../audit';
import { bauthMember, bauthOrganization, bauthUser, bauthInvitation, bauthSession, bauthUserAvatar } from '../auth/schema';
import { eq, and, desc, isNull, sql, getTableColumns } from 'drizzle-orm';
import { ulid } from 'ulid';
import { sha256Hex, b32 } from '../crypto';
import { idemKeyInvalid, IDEM_KEY_MAX, IDEM_KEY_MIN, sha256hex } from '../idempotency';
import type { AuthCtx } from '../auth';
import { refuseOAuth, refuseScopedKey } from './_helpers';
import { normalizeScopes, SCOPE_RESOURCES, SCOPE_PRESETS } from '../scopes';
import { resolveVolumeScopes } from '../volumeScope';
import { emailEnabled } from '../email/client';
import { renderInviteEmail } from '../email/templates/invite';
import { createInvite, receivedInvitesPredicate, INVITE_TTL_MS, INVITE_EMAIL_UNVERIFIED, inviterEmailVerified } from '../invites';
import { getOrgSuspension, invalidateOrgSuspension, suspendedResponse } from '../orgSuspension';
import { runnerAppConfigured } from '../runners/github';
import { agentProfilesEnabled, orgLimits, orgSpecLimits, orgPoolLimits, orgMaxSandboxes, rootDiskCapGb, cellRuntimeEnabled, cfgBool, cfgJson, cfgNumber, K, appsEnabled, browsersEnabled, browserProxySaver, browserProxySaverAds, orgVolumesEnabled, inferenceEnabled, namedInferenceAllowed, ptxpEnabled, runnersOn, signupsPaused } from '../config';
import { orgGpusHeld } from '../orgPool';
import { COUNTS_IN_TEMPLATE_LIMIT } from '../contractRebuild';
import { residentialProxyConfigured } from '../residentialProxy';
import { residentialTargetingEnabled } from '../residentialGrants';
import { rateAllow, clientIp, rateIpKey } from '../rateLimit';
import { telemetryOn } from '../telemetry/store';
import { previewsOffered } from '../apps/previewSwitch';
// Count an org's owners behind a row lock on every owner row, inside the
// caller's transaction. Shared with better-auth's own organization routes
// (auth/ownerGuard.ts), so both surfaces hold the last owner the same way.
import { lockOwnersAndCount } from '../auth/ownerGuard';


/**
 * True when this caller may only see and revoke API keys they minted: an
 * org member (a session, or a key minted by a member). Owners, admins,
 * platform admins and legacy unattributed org keys manage every org key.
 */
export function onlyOwnKeys(auth: { role?: string; orgRole?: string; userId?: string | null }): boolean {
  return auth.role !== 'admin' && auth.orgRole === 'member' && !!auth.userId;
}

export const TEMPLATE_QUOTA_CAPABILITIES = Object.freeze({
  atomicAdmission: true as const,
});

/**
 * How many LIVE organizations this user OWNS, and the ceiling that applies.
 *
 * ONE definition of "owned", used by both the enforcement in POST /orgs and the
 * `orgLimit` block on GET /me that the sidebar disables its button from. If the
 * two ever counted differently the UI would either block a legal create or offer
 * one the server refuses, and the second is the worse failure: the user types a
 * name, hits Create, and eats a 409.
 *
 * Tombstoned orgs are excluded, so deleting an org frees a slot. Orgs the user
 * merely belongs to never count — a member invited into ten teams still gets
 * their full allowance of their own.
 */
async function ownedOrgCount(userId: string, ex: { execute: (q: any) => Promise<any> } = db): Promise<number> {
  const rows = await ex.execute(sql`
    SELECT count(*)::int AS n
      FROM bauth_member m
      LEFT JOIN org_tombstones t ON t.org_id = m.organization_id
     WHERE m.user_id = ${userId} AND m.role = 'owner' AND t.org_id IS NULL`);
  return Number((rows as any[])[0]?.n ?? 0);
}

/**
 * Is this the org auto-created for the user at signup?
 *
 * Recorded as metadata.personal at signup, so normally this is a lookup, not a
 * judgement. The fallback exists only for rows created before that was stored.
 *
 * The old test was `/^[a-z0-9-]+-[a-z0-9]{6}$/` on the slug — but POST /orgs
 * builds its slug the same way (`<name>-<6 chars>` for uniqueness), so EVERY
 * org a user created by hand came back tagged PERSONAL in the switcher.
 *
 * The fallback is anchored on what actually makes an org personal: signup
 * derives the slug from the EMAIL LOCAL-PART. Requiring that match means a
 * hand-made org is only ever mislabelled if the user happens to name it after
 * their own email prefix — instead of always.
 */
export function isPersonalOrg(
  row: { slug?: string | null; metadata?: unknown },
  email: string | null,
): boolean {
  const meta = row.metadata as Record<string, unknown> | null | undefined;
  if (meta && typeof meta.personal === 'boolean') return meta.personal;
  const slug = row.slug ?? '';
  const local = (email ?? '').split('@')[0]?.toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-').slice(0, 32);
  if (!local) return false;
  return new RegExp(`^${local.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-[a-z0-9]{6}$`).test(slug);
}

// API key mint bounds (POST /api-keys). Prod (2026-11-15): at most 28 live keys
// in any org and 3 scopes on any key, so these never meet real use; they bound
// what one caller can make every authenticate() and key listing carry.
export const API_KEY_SCOPES_MAX = 64;
export const API_KEY_SCOPE_CHARS_MAX = 128;
// The raw request list, before deduplication: generous, only so canonicalizing
// never walks an arbitrarily long array.
const API_KEY_SCOPES_RAW_MAX = 1024;
export const API_KEYS_PER_ORG_DEFAULT = 200;

/** Live (not revoked, not expired) keys one org may hold. PT_API_KEYS_PER_ORG_MAX
 *  overrides; a junk, zero or negative value falls back to the default. */
export function apiKeysPerOrgMax(): number {
  const v = Math.floor(Number(process.env.PT_API_KEYS_PER_ORG_MAX ?? ''));
  return Number.isFinite(v) && v > 0 ? v : API_KEYS_PER_ORG_DEFAULT;
}

/**
 * The shape of an invitation id. Both mint paths make `inv_<ulid>` (invites.ts
 * createInvite since the 2026-05-22 cutover; the better-auth
 * beforeCreateInvitation hook since #1888, before which that route could not
 * create a row), and the dashboard opens only codes matching
 * /^inv_[A-Za-z0-9]+$/. This is that dashboard rule with the length capped at
 * 128, so it is looser than the ulid shape and no id the dashboard can open is
 * ever turned away by it.
 */
export const INVITE_ID_SHAPE = /^inv_[A-Za-z0-9]{1,124}$/;

/** A better-auth role string ('admin', or a comma list) names `role`. */
const hasRole = (roles: unknown, role: string) => String(roles ?? '').split(',').map((r) => r.trim()).includes(role);

/** The response refusing this caller any new API key, or null. Every route that mints one asks here. */
async function mintRefusal(c: any): Promise<Response | null> {
  { const no = refuseOAuth(c, 'minting an API key'); if (no) return no; }
  const auth: AuthCtx = c.get('auth');
  // An impersonation is a bounded look at a user's account, never a way to
  // leave a lasting credential behind as them (review 2026-11-16).
  if (auth.impersonatedBy) {
    return c.json({ error: 'an impersonation session cannot mint API keys', code: 'impersonated_session' }, 403);
  }
  // A short-lived key from a CI token must not mint a key that outlives it.
  if (await isOidcMintedKey(auth.apiKeyId)) {
    return c.json({ error: 'a key minted by an OIDC exchange cannot mint API keys', code: 'oidc_key_forbidden' }, 403);
  }
  return null;
}

/** Optional expiry of a key — ISO 8601 date/datetime, or null for "never". */
const KEY_EXPIRES_AT = z.string().datetime({ offset: true }).nullable().optional();

/** `expires_at` as a Date (null: never), or the 400. Must be in the future (a past date would mint a dead key). */
function parseKeyExpiry(raw: string | null | undefined): Date | null | { error: string; code: string } {
  if (!raw) return null;
  const at = new Date(raw);
  if (isNaN(at.getTime())) return { error: 'expires_at is not a valid date', code: 'bad_request' };
  if (at.getTime() <= Date.now()) return { error: 'expires_at must be in the future', code: 'bad_request' };
  return at;
}

/**
 * The ids an `Idempotency-Key` gives the org a user makes and that org's key: a hash of the user and the key, so a
 * repeat finds the first create by primary key. Nothing is stored for it, so there is no record to expire either.
 * A user's ids are their own: nobody else can name them, or learn from one that it is taken.
 */
function repeatableIds(userId: string, key: string): { org: string; apiKey: string } {
  const digest = sha256hex(`org-create\0${userId}\0${key}`).slice(0, 32);
  return { org: `org_${digest}`, apiKey: `key_${digest}` };
}

type NewApiKey = { id?: string; orgId: string; userId: string | null; name: string; scopes: string[]; expiresAt: Date | null };

/** Make a key inside the caller's transaction, and the body that hands it over. Only its hash is
 *  stored, so the token in this body is the one copy: it is returned exactly once. */
async function insertApiKey(tx: any, k: NewApiKey) {
  // Token shape: pt_live_<8-char-prefix>_<32-char-secret>
  const id = k.id ?? `key_${ulid()}`;
  const prefix = `pt_live_${b32(8).toLowerCase()}`;
  const token = `${prefix}_${b32(32).toLowerCase()}`;
  await tx.insert(apiKeys).values({
    id, orgId: k.orgId, userId: k.userId,
    prefix, hash: await sha256Hex(token), scopes: k.scopes, name: k.name, expiresAt: k.expiresAt,
  });
  return { id, name: k.name, prefix, token, scopes: k.scopes, expiresAt: k.expiresAt?.toISOString() ?? null };
}

export const authRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  // Public — drives the login form's signup gating + OAuth button rendering.
  // Mirrors what apps/api/src/auth/index.ts wires into Better Auth.
  .get('/config', async (c) => {
    const mode = (process.env.PT_SIGNUP_MODE ?? 'open').toLowerCase();
    const oauthProviders: string[] = [];
    if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) oauthProviders.push('google');
    if (process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET) oauthProviders.push('github');
    // The domain allowlist is part of the answer, not a footnote. The signup gate
    // (auth/index.ts user.create.before) throws for ANY address outside
    // PT_SIGNUP_DOMAIN_ALLOWLIST even when the mode is 'open' — so with
    // PT_SIGNUP_MODE=open + PT_SIGNUP_DOMAIN_ALLOWLIST=kortix.ai, which is
    // EXACTLY prod on 2026-07-27, this endpoint was telling every visitor
    // `signupsOpen: true` while the form rejected all of them. The dashboard
    // renders its signup UI off this response, so the lie is what users hit.
    //
    // signupsOpen now means what it says: a stranger can sign up. The allowlisted
    // domains are published alongside it so the form can say who may.
    const signupDomains = (process.env.PT_SIGNUP_DOMAIN_ALLOWLIST ?? '')
      .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    const modeAllows = mode === 'open' || mode === 'allowlist';
    // flags.signups_paused: the live brake (auth/index.ts) refuses every stranger.
    const paused = signupsPaused();
    return c.json({
      signupMode: mode,
      signupsOpen: modeAllows && signupDomains.length === 0 && !paused,
      signupsPaused: paused,
      // Empty = anyone. Non-empty = only these email domains are accepted, and
      // signupsOpen is false because it is not open to the public.
      signupDomains,
      // No SMTP wired → no password reset codes can be delivered. Dashboard
      // hides "Forgot password?" when this is false.
      // Reset mails go through the same provider as every other mail.
      passwordResetEnabled: emailEnabled(),
      // An email provider configured → invites are emailed. When false, the dashboard
      // shows the copy-link fallback instead of promising "we emailed them".
      emailEnabled: emailEnabled(),
      oauthProviders,
      // Who to ask for access when signups are closed. Null = the sign-in page names no one.
      accessEmail: process.env.PT_ACCESS_EMAIL?.trim() || null,
    });
  })

  // DEV-ONLY invite-email preview. Renders the invite email HTML with fake
  // (or query-supplied) data so the operator can iterate on the copy without
  // actually sending a mail. 404s under PT_PRODUCTION=1 so a prod deploy can
  // never surface the template layout / brand assets unauthenticated.
  //
  // Query params (all optional): ?org=Acme&inviter=Jane&email=you@x.com
  //                              &role=admin|member&daysLeft=3
  .get('/invite-email-preview', async (c) => {
    if (process.env.PT_PRODUCTION === '1') return c.notFound();
    const daysLeft = Math.max(0, Math.min(30, parseInt(c.req.query('daysLeft') ?? '7', 10)));
    const { html } = renderInviteEmail({
      orgName: c.req.query('org') ?? 'Kortix',
      inviterName: c.req.query('inviter') ?? 'Allen',
      role: (c.req.query('role') === 'admin' ? 'admin' : 'member'),
      acceptUrl: publicAppOrigin('http://localhost:3011') + '/dashboard?invite=inv_PREVIEW',
      recipientEmail: c.req.query('email') ?? 'friend@gmail.com',
      expiresAt: new Date(Date.now() + daysLeft * 24 * 60 * 60 * 1000),
    });
    return c.html(html);
  })

  // Identity probe — what is the current caller? Used by every dashboard tab
  // to decide which controls to render. Returns auth-ctx + user + active org
  // + ALL the user's orgs + feature flags. The dashboard sidebar's org
  // switcher reads `orgs[]` + `activeOrgId` so missing either field breaks
  // org-switching silently.
  .get('/me', async (c) => {
    const auth = c.get('auth');
    let user: any = null;
    let activeOrg: any = null;
    let orgs: any[] = [];
    let providers: string[] = [];   // linked auth providers: 'google' / 'github' / 'credential'
    let hasPassword = false;         // true iff a credential (password) account exists
    if (auth.userId) {
      const [u] = await db.select().from(bauthUser).where(eq(bauthUser.id, auth.userId)).limit(1);
      if (u) user = { id: u.id, email: u.email, name: u.name, image: u.image, role: u.role, emailVerified: u.emailVerified };
      // Linked accounts → let the account page show "Connected with Google" and
      // only offer "change password" when the user actually has a password.
      const accts = await db.execute<any>(sql`
        SELECT provider_id, (password IS NOT NULL) AS has_pw
          FROM bauth_account WHERE user_id = ${auth.userId}`);
      providers = [...new Set((accts as any[]).map(r => r.provider_id).filter(Boolean))];
      hasPassword = (accts as any[]).some(r => r.provider_id === 'credential' && r.has_pw);
      // Every org the caller is a member of — one round-trip so the sidebar
      // dropdown populates without N+1. Archived orgs are excluded here for the
      // same reason as GET /orgs above: the row outlives the delete on purpose,
      // so it has to be filtered out or it never leaves the switcher.
      const rows = await db.execute<any>(sql`
        SELECT o.id, o.name, o.slug, o.metadata, m.role, u.email AS my_email
          FROM bauth_organization o
          JOIN bauth_member m ON m.organization_id = o.id
          JOIN bauth_user u ON u.id = m.user_id
          LEFT JOIN org_tombstones t ON t.org_id = o.id
         WHERE m.user_id = ${auth.userId} AND t.org_id IS NULL
         ORDER BY o.created_at`);
      orgs = (rows as any[]).map(r => ({
        id: r.id, name: r.name, slug: r.slug, role: r.role,
        personal: isPersonalOrg(r, r.my_email ?? null),
      }));
    }
    // gpuEnabled as create reads it: drizzle decodes an owner's jsonb string too, whose keys say nothing.
    const [org] = await db.select({ ...getTableColumns(bauthOrganization), gpuEnabled: sql<string | null>`${bauthOrganization.metadata}->>'gpuEnabled'` })
      .from(bauthOrganization).where(eq(bauthOrganization.id, auth.orgId)).limit(1);
    if (org) activeOrg = { id: org.id, name: org.name, slug: org.slug };
    // gpu_enabled feature — was an int flag on legacy `orgs`. Now lives in
    // bauth_organization.metadata.gpuEnabled (set via /internal/admin/orgs/:id/gpu-enabled).
    const features = {
      gpuEnabled: org?.gpuEnabled === 'true',
      // EXPERIMENTAL on-demand app deployments. Gates the dashboard Apps tab
      // (flags.apps_enabled). Removable with the feature — delete this line.
      appsEnabled: appsEnabled(auth.orgId),
      // Platinum Browsers (flags.browsers_enabled): the same predicate the
      // /v1/browsers namespace 404s behind, so the tab and the API agree.
      browsersEnabled: browsersEnabled(auth.orgId, auth.role === 'admin'),
      // Runners: switched on (runners.enabled, else every /v1/runners route
      // 404s) and a runner GitHub App configured (else all but the label
      // catalog answer 503). The dashboard shows Runners only when both hold.
      runnersEnabled: runnersOn() && runnerAppConfigured(),
      // Volumes: object storage on this control plane and no volV1: false
      // opt-out for the org. Gates the dashboard Volumes tab; the same
      // predicate every /v1/volumes route answers behind. volV1Enabled is the
      // same value under its earlier name, for dashboards built before it.
      volumes: orgVolumesEnabled(auth.orgId),
      volV1Enabled: orgVolumesEnabled(auth.orgId),
      // The `cell` runtime (flags.cell_runtime_enabled / the org's `cell`
      // override) — gates the dashboard Workers tab. The SAME predicate the
      // create path refuses on and /v1/workers answers 404 behind, so the tab
      // and the API cannot disagree.
      cellRuntimeEnabled: cellRuntimeEnabled(auth.orgId),
      // LLM inference proxy (flags.inference_enabled) — gates the dashboard
      // Inference tab. Same cfgBool the /v1/inference namespace 404s behind, so
      // the tab and the route cannot disagree.
      inferenceEnabled: inferenceEnabled(auth.orgId),
      // Named models are on for every org; false only for an org switched off
      // (override inference: false) or with the global kill switch off.
      namedInferenceEnabled: auth.role === 'admin' || (inferenceEnabled(auth.orgId) && namedInferenceAllowed(auth.orgId)),
      // PTXP, the Platinum Experience (flags.ptxp_enabled / the org's `ptxp`
      // override). The one answer the web's /ptxp pages, installer and releases
      // routes, `ptxp` and `pt box` all check before showing or doing anything.
      ptxpEnabled: ptxpEnabled(auth.orgId),
      // Agent profiles (flags.agent_profiles / the org's `agentProfiles` override): gates the dashboard
      // Agents page. The same predicate /v1/secrets/profiles answers 404 behind. Absent while off:
      // the answer must not name a feature the org does not have.
      ...(agentProfilesEnabled(auth.orgId) ? { agentProfilesEnabled: true } : {}),
      // Logs and metrics of apps are kept here (telemetry/store.ts): the dashboard then reads those, else a VM's own.
      // The same predicate the routes answer 404 telemetry_off behind. Absent while off.
      ...(appsEnabled(auth.orgId) && telemetryOn() ? { appsTelemetry: true } : {}),
      // An app can have previews of its pull requests here: the dashboard then shows them. Absent while none can.
      ...(appsEnabled(auth.orgId) && previewsOffered() ? { appPreviews: true } : {}),
      // Residential proxy (network.residential_proxy): a provider credential is
      // configured and flags.residential_proxy_enabled is on. The create modal
      // offers the exit choice only then, so it never offers what create refuses.
      residentialProxyEnabled: residentialProxyConfigured() && cfgBool(K.RESIDENTIAL_PROXY),
      // The residential bytes saver for this org's managed-proxy browsers (flags.browser_proxy_saver
      // / the org's `proxySaver` override): the same answer a create reads (browsers/service.ts).
      browserProxySaver: browserProxySaver(auth.orgId),
      // Its ad and tracker sub-flag (flags.browser_proxy_saver_ads / `proxySaverAds`).
      browserProxySaverAds: browserProxySaverAds(auth.orgId),
      // Residential targeting (residential.targeting_enabled, or the org's residentialTargeting
      // override): the browser panel offers a state, city, ASN and the mobile pool only then, by the
      // same rule, so it never offers what create refuses.
      residentialTargetingEnabled: residentialProxyConfigured() && cfgBool(K.RESIDENTIAL_PROXY) && residentialTargetingEnabled(auth.orgId),
    };
    // Org-creation allowance, so the sidebar can disable "+ Create organization"
    // BEFORE the click instead of letting the user name an org and then eat a
    // 409. Computed from the same helper POST /orgs enforces with, so the button
    // state and the server's answer cannot drift apart. Admins are exempt there,
    // and report as exempt here. API-key callers (no userId) can't create orgs at
    // all, so they get null rather than a meaningless zero.
    const orgLimit = auth.userId
      ? { owned: await ownedOrgCount(auth.userId), cap: cfgNumber(K.MAX_ORGS_PER_USER), exempt: auth.role === 'admin' }
      : null;
    return c.json({
      userId:       auth.userId ?? null,
      orgId:        auth.orgId,
      activeOrgId:  auth.orgId,         // alias — sidebar reads this name
      role:         auth.role,
      orgRole:      auth.orgRole,
      apiKeyId:     auth.apiKeyId,
      user,
      providers,
      hasPassword,
      activeOrg,
      orgs,
      orgLimit,
      features,
    });
  })

  // Update the caller's OWN avatar.
  //
  // The uploaded bytes go into bauth_user_avatar (a side table); bauth_user.image
  // only ever holds a SHORT reference — our `/v1/auth/users/:id/avatar?v=…` URL
  // here, or a provider https URL for OAuth logins. This split is load-bearing:
  // bauth_user.image is serialised into Better Auth's session-cookie cache, so a
  // fat data: URL there overflows the HTTP header limit and 500s sign-in (see
  // the bauthUserAvatar comment in auth/schema.ts).
  //
  // Body: { image: <data-url> | null }. null clears it back to the placeholder.
  .patch('/profile', async (c) => {
    const auth = c.get('auth');
    // user-scoped sessions only — an API key has no single "owner" to attach a
    // face to, and we don't want a leaked key able to rewrite a human's avatar.
    if (!auth.userId) return c.json({ error: 'user-scoped tokens only' }, 403);
    // Not an OAuth client's to change (review 2026-11-16). A user-scoped key
    // still may: giga's avatar round trip drives it that way, and only an
    // uploaded data: image is accepted here.
    { const no = refuseOAuth(c as any, 'changing the profile'); if (no) return no; }
    const parsed = z.object({
      // data:image/<png|jpeg|webp|gif>;base64,<payload> — nothing else. We
      // deliberately DON'T accept arbitrary remote URLs: a user-supplied
      // external avatar URL gets fetched by every other member's browser
      // (a privacy / tracking-pixel vector) and gives us no size control.
      // Uploads arrive here already resized to a data: URL; null clears it.
      image: z.string()
        .regex(/^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/]+=*$/, 'image must be a base64 data: URL')
        .nullable(),
    }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'invalid request body', issues: parsed.error.issues }, 400);
    }
    const dataUrl = parsed.data.image;
    const now = new Date();

    // Clear → drop the avatar row and null the reference.
    if (!dataUrl) {
      await dbGlobal.delete(bauthUserAvatar).where(eq(bauthUserAvatar.userId, auth.userId));
      await dbGlobal.update(bauthUser).set({ image: null, updatedAt: now }).where(eq(bauthUser.id, auth.userId));
      await audit(c, 'auth.profile_updated', { resourceType: 'user', resourceId: auth.userId,
        metadata: { field: 'image', cleared: true } });
      return c.json({ ok: true, image: null });
    }

    // Size cap on the base64 payload — keeps the stored row + the served
    // response sane. The dashboard downscales to 256px JPEG first (~10–30 KB);
    // 256 KB of base64 (~190 KB binary) is a generous ceiling that still blocks
    // someone POSTing a raw multi-megabyte photo straight at the endpoint.
    if (dataUrl.length > 256 * 1024) {
      return c.json({ error: 'image too large — downscale before upload (max ~190 KB)', code: 'image_too_large' }, 413);
    }
    const m = /^data:(image\/[a-z+]+);base64,(.+)$/i.exec(dataUrl);
    if (!m) return c.json({ error: 'invalid request body' }, 400);  // regex above already guarantees a match
    const [, contentType, base64] = m;
    const bytes = Buffer.from(base64, 'base64');   // stored raw (bytea), not base64

    // Upsert the bytes, then point bauth_user.image at the serving URL with a
    // cache-busting ?v= so a new upload is fetched immediately (the old URL is
    // cached hard). The URL is short → cookie-cache safe.
    await dbGlobal.insert(bauthUserAvatar)
      .values({ userId: auth.userId, contentType, data: bytes, updatedAt: now })
      .onConflictDoUpdate({ target: bauthUserAvatar.userId, set: { contentType, data: bytes, updatedAt: now } });
    const url = `/v1/auth/users/${auth.userId}/avatar?v=${now.getTime()}`;
    await dbGlobal.update(bauthUser).set({ image: url, updatedAt: now }).where(eq(bauthUser.id, auth.userId));
    await audit(c, 'auth.profile_updated', { resourceType: 'user', resourceId: auth.userId,
      metadata: { field: 'image', cleared: false } });
    return c.json({ ok: true, image: url });
  })

  // Serve an uploaded avatar's bytes. bauth_user.image points here (with a ?v=
  // cache-buster) for users who uploaded a picture; OAuth users' image is the
  // provider URL and never hits this route.
  //
  // Visible to exactly the people who can already see this user's name and
  // email in a roster: themselves, members of the caller's org (/orgs/members
  // is `WHERE organization_id = auth.orgId`, and it is the only list that
  // renders other people's avatars), and operators. It used to be ANY
  // authenticated caller — so anyone with an account could pull the photo of
  // any user in any org by id (security review, avatar IDOR). Out of scope
  // answers the same 404 as "no avatar", so it is not a membership oracle.
  // One query (the membership test rides in the WHERE, served by
  // bauth_member_org_user_idx), so a member grid still costs one round trip
  // per tile.
  .get('/users/:userId/avatar', async (c) => {
    const auth = c.get('auth');
    if (!auth.userId && !auth.apiKeyId) return c.json({ error: 'unauthenticated' }, 401);
    const userId = c.req.param('userId');
    const visible = auth.role === 'admin' || (!!auth.userId && auth.userId === userId)
      ? sql`true`
      : sql`exists (select 1 from ${bauthMember}
                     where ${bauthMember.organizationId} = ${auth.orgId}
                       and ${bauthMember.userId} = ${bauthUserAvatar.userId})`;
    const [row] = await db.select().from(bauthUserAvatar)
      .where(and(eq(bauthUserAvatar.userId, userId), visible)).limit(1);
    if (!row) return c.json({ error: 'no avatar' }, 404);

    // ETag derived from updated_at — the same value drives the ?v= cache-buster,
    // so it changes iff the avatar changes. A revalidating client (e.g. a big
    // member grid loading after the browser cache lapsed) gets an empty 304
    // instead of us re-streaming the bytes out of Postgres.
    const etag  = `"${new Date(row.updatedAt).getTime().toString(36)}"`;
    const cache = 'private, max-age=86400';
    if (c.req.header('if-none-match') === etag) {
      return new Response(null, { status: 304, headers: { etag, 'cache-control': cache } });
    }
    // bytea comes back as a Buffer/Uint8Array; normalise for the Response body.
    const bytes = Buffer.from(row.data as unknown as Uint8Array);
    return new Response(bytes, {
      headers: {
        'content-type':   row.contentType,
        'cache-control':  cache,    // versioned URL → safe to cache hard; private (behind auth)
        'content-length': String(bytes.length),
        etag,
      },
    });
  })

  // ── Org management ──────────────────────────────────────────────────────
  .get('/orgs', async (c) => {
    const auth = c.get('auth');
    if (!auth.userId) return c.json([]);  // API-key callers get no org list
    // Archived orgs are filtered out. Deletion is a soft delete (the row must
    // survive for org_tombstones' FK and the retained billing/audit trail), so
    // without this join a deleted org stays in the sidebar forever, still
    // switchable, answering 410 to every write.
    const rows = await db.execute<any>(/* eslint-disable */ /* sql */ require('drizzle-orm').sql`
      SELECT o.id, o.name, o.slug, o.metadata, m.role AS my_role, o.created_at, u.email AS my_email
        FROM bauth_organization o
        JOIN bauth_member m ON m.organization_id = o.id
        JOIN bauth_user u ON u.id = m.user_id
        LEFT JOIN org_tombstones t ON t.org_id = o.id
       WHERE m.user_id = ${auth.userId} AND t.org_id IS NULL
       ORDER BY o.created_at`);
    return c.json(rows as any[]);
  })

  .post('/orgs', async (c) => {
    { const no = refuseOAuth(c as any, 'creating an organization'); if (no) return no; }
    const auth = c.get('auth');
    if (!auth.userId) return c.json({ error: 'user-scoped tokens only' }, 403);
    const body = z.object({
      name: z.string().min(2).max(80),
      // Only when asked for: one full-access key of the new org, for the caller.
      // POST /api-keys mints in the caller's own org, so a caller with no
      // browser could make an org and then not act in it.
      api_key: z.object({ name: z.string().min(1).max(120), expires_at: KEY_EXPIRES_AT }).optional(),
    }).parse(await c.req.json());
    // A create whose answer was lost can be sent again with the same key: it
    // finds the first org instead of making a second one, with a second key.
    const idemKey = c.req.header('idempotency-key')?.trim() || null;
    if (idemKey && idemKeyInvalid(idemKey)) {
      return c.json({ error: `Idempotency-Key must be ${IDEM_KEY_MIN}-${IDEM_KEY_MAX} characters`, code: 'idempotency_key_invalid' }, 400);
    }
    const repeat = idemKey ? repeatableIds(auth.userId, idemKey) : null;
    const wantsKey = body.api_key;
    let keyExpiry: Date | null = null;
    if (wantsKey) {
      const no = await mintRefusal(c) ?? refuseScopedKey(c as any, 'getting a key for a new organization');
      if (no) return no;
      // This path is open to a suspended or deleted org (writeGatePolicy.ts), so
      // its people can move on. Minting a key is not, so it is refused here.
      if (await getOrgSuspension(auth.orgId)) return suspendedResponse(c, auth.orgId);
      if (await isOrgTombstoned(auth.orgId)) {
        return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
      }
      const at = parseKeyExpiry(wantsKey.expires_at);
      if (at && 'error' in at) return c.json(at, 400);
      keyExpiry = at;
    }
    const id = repeat?.org ?? `org_${ulid()}`;
    const slug = body.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 32) + '-' + ulid().slice(-6).toLowerCase();
    // Per-user ceiling on LIVE owned orgs. Platform admins are exempt, matching
    // every other limit gate in the product (spec caps, credit gate, spend gate).
    //
    // Count and insert share ONE transaction under an advisory lock keyed on the
    // USER. Read-then-write on separate connections lets two concurrent creates
    // each observe count = cap - 1, each conclude there is room, and both commit
    // — which is exactly how a cap gets stepped past by a client that fires two
    // requests, never mind a script. The lock key is the user id because the
    // invariant is per-user; it does not contend with the per-ORG spend-cap lock.
    const cap = cfgNumber(K.MAX_ORGS_PER_USER);
    const exempt = auth.role === 'admin';
    const made = await dbGlobal.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'org-create:' + auth.userId}))`);
      // The new key never outlives the key that asked for it. That key is read
      // here, not from the cached auth row, and locked against a revoke: one
      // that committed first is seen, and one that comes later waits.
      if (wantsKey && auth.apiKeyId) {
        const [own] = await tx.select({ expiresAt: apiKeys.expiresAt, revokedAt: apiKeys.revokedAt })
          .from(apiKeys).where(eq(apiKeys.id, auth.apiKeyId)).for('share');
        if (!own || own.revokedAt || (own.expiresAt && own.expiresAt.getTime() <= Date.now())) return { refused: 'caller_gone' as const };
        if (own.expiresAt) {
          if (wantsKey.expires_at === undefined) keyExpiry = own.expiresAt;
          else if (!keyExpiry || keyExpiry.getTime() > own.expiresAt.getTime()) return { refused: own.expiresAt };
        }
      }
      // Before the cap, which the first create may have filled.
      if (repeat) {
        const [org] = await tx.select({ name: bauthOrganization.name, slug: bauthOrganization.slug, role: bauthMember.role, deleted: orgTombstones.orgId })
          .from(bauthOrganization)
          .leftJoin(bauthMember, and(eq(bauthMember.organizationId, bauthOrganization.id), eq(bauthMember.userId, auth.userId!)))
          .leftJoin(orgTombstones, eq(orgTombstones.orgId, bauthOrganization.id))
          .where(eq(bauthOrganization.id, repeat.org)).limit(1);
        if (org) {
          const [key] = await tx.select({ id: apiKeys.id, name: apiKeys.name, prefix: apiKeys.prefix, scopes: apiKeys.scopes, expiresAt: apiKeys.expiresAt })
            .from(apiKeys).where(and(eq(apiKeys.id, repeat.apiKey), eq(apiKeys.orgId, repeat.org)));
          return { repeated: { org, key } };
        }
      }
      if (!exempt) {
        const owned = await ownedOrgCount(auth.userId!, tx as any);
        if (owned >= cap) return { overCap: { owned, cap } };
      }
      await tx.insert(bauthOrganization).values({ id, name: body.name, slug });
      await tx.insert(bauthMember).values({
        id: `mem_${ulid()}`, organizationId: id, userId: auth.userId!, role: 'owner',
      });
      // '*' is what the caller holds too (refuseScopedKey above).
      return {
        key: wantsKey
          ? await insertApiKey(tx, { id: repeat?.apiKey, orgId: id, userId: auth.userId!, name: wantsKey.name, scopes: ['*'], expiresAt: keyExpiry })
          : undefined,
      };
    });
    if (made.repeated) {
      const { org, key } = made.repeated;
      // Renamed since, left, deleted, or asked for differently: not a repeat this can answer.
      if (org.name !== body.name || org.deleted || !org.role || !key !== !wantsKey) {
        return c.json({ error: 'this Idempotency-Key already made an organization; use a new key to make another', code: 'idempotency_key_reused', org_id: id }, 409);
      }
      return c.json({
        id, name: org.name, slug: org.slug, my_role: org.role,
        // Only the token's hash is stored, so a repeat cannot hand it over again.
        ...(key ? { api_key: { ...key, token: null, expiresAt: key.expiresAt?.toISOString() ?? null } } : {}),
      });
    }
    if (made.refused === 'caller_gone') return c.json({ error: 'this API key is revoked or expired', code: 'unauthorized' }, 401);
    if (made.refused) {
      return c.json({
        error: `the new key cannot outlive the key making this call, which expires at ${made.refused.toISOString()}`,
        code: 'expiry_exceeds_caller', max_expires_at: made.refused.toISOString(),
      }, 403);
    }
    const overCap = made.overCap;
    if (overCap) {
      return c.json({
        error: `You can have up to ${overCap.cap} organizations. Delete one to create another.`,
        code: 'org_limit_reached',
        owned: overCap.owned, cap: overCap.cap,
      }, 409);
    }
    // NO trial credit here, deliberately. The trial is granted once per
    // SIGNUP (the personal org, auth/index.ts user.create.after) — granting
    // on every created org would let one account farm $10 × N by looping
    // POST /orgs. A real team org gets funded by its owner buying credits;
    // an admin can hand-grant exceptions.
    // Attribute to the NEW org, not the caller's active org (which is what
    // audit(c,…) would stamp via auth.orgId) — so the org's own trail starts
    // with its creation. (c).set('audited') keeps the safety net from
    // double-logging the POST.
    (c as any).set('audited', true);
    const a = ctxActor(c);
    const by = {
      orgId: id, apiKeyId: a.apiKeyId, actorUserId: a.actorUserId, actorType: a.actorType, status: 'ok' as const,
      source: a.source, ip: a.ip,
    };
    await auditRaw({
      ...by, action: 'org.create', resourceType: 'org', resourceId: id,
      metadata: { name: body.name, ...(a.impersonatedBy ? { impersonated_by: a.impersonatedBy } : {}) },
    }, { sync: true });
    const org = { id, name: body.name, slug, my_role: 'owner' };
    if (!made.key) return c.json(org);
    // The row every other mint writes: committed before the key is handed over.
    await auditRaw({
      ...by, action: 'apikey.created', resourceType: 'apikey', resourceId: made.key.id,
      metadata: { name: made.key.name, scopes: made.key.scopes, expiresAt: made.key.expiresAt },
    }, { sync: true });
    return c.json({ ...org, api_key: made.key });
  })

  // Rename the caller's own org. The dashboard renames through better-auth's
  // /organization/update, which takes a session only; this is the same rule for
  // an API key: an owner or an admin of the org (`organization:update`, which
  // better-auth's member role lacks). Only the name: slug, logo and metadata,
  // with its reserved keys (auth/index.ts), are never read from the body.
  //
  // Not PATCH /orgs: TOMBSTONE_WRITE_ALLOW (writeGatePolicy.ts) opens that exact
  // path to deleted and suspended orgs, whatever the method.
  //
  // Nothing to evict: the auth caches hold no org name. Admin reports do (the
  // top-orgs one, topOrgsQuery.ts), and show the new name when they expire.
  .patch('/orgs/current', async (c) => {
    { const no = refuseOAuth(c as any, 'renaming an organization') ?? refuseScopedKey(c as any, 'renaming an organization'); if (no) return no; }
    const auth = c.get('auth');
    const may = (role: unknown) => hasRole(role, 'owner') || hasRole(role, 'admin');
    const userId = auth.userId;
    if (!userId || !may(auth.orgRole)) return c.json({ error: 'owner/admin only', code: 'forbidden' }, 403);
    const body = z.object({ name: z.string().trim().min(2).max(80) }).parse(await c.req.json());
    // Everything that allows the rename is read again here, from the rows and
    // under locks held to the commit: the /v1 gates and auth.orgRole answer from
    // caches, and the gates let a platform admin through. A failed read throws,
    // and nothing is renamed.
    //
    // The org row comes first. A first suspension or a delete inserts a row whose
    // foreign key takes a KEY SHARE lock on it, so each waits for this rename or
    // is seen by it. A suspension that is edited locks only its own row, hence
    // the lock on that. Member changes lock member rows and never the org's after
    // them, and none of these paths takes two of these locks the other way round.
    const done = await dbGlobal.transaction(async (tx) => {
      const [org] = await tx.select({ name: bauthOrganization.name, slug: bauthOrganization.slug })
        .from(bauthOrganization).where(eq(bauthOrganization.id, auth.orgId)).for('update');
      if (!org) return { no: 'gone' as const };
      const [deleted] = await tx.select({ id: orgTombstones.orgId }).from(orgTombstones).where(eq(orgTombstones.orgId, auth.orgId));
      if (deleted) return { no: 'deleted' as const };
      const [suspension] = await tx.select({ live: sql<boolean>`${orgSuspensions.expiresAt} > clock_timestamp()` }).from(orgSuspensions)
        .where(eq(orgSuspensions.orgId, auth.orgId)).for('share');
      if (suspension?.live) return { no: 'suspended' as const };
      const [member] = await tx.select({ role: bauthMember.role }).from(bauthMember)
        .where(and(eq(bauthMember.organizationId, auth.orgId), eq(bauthMember.userId, userId))).limit(1).for('share');
      if (!may(member?.role)) return { no: 'role' as const };
      await tx.update(bauthOrganization).set({ name: body.name }).where(eq(bauthOrganization.id, auth.orgId));
      return { org, role: member!.role };
    });
    if (done.no === 'gone') return c.json({ error: 'organization not found', code: 'org_not_found' }, 404);
    if (done.no === 'deleted') return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
    if (done.no === 'role') return c.json({ error: 'owner/admin only', code: 'forbidden' }, 403);
    if (done.no === 'suspended') {
      invalidateOrgSuspension(auth.orgId);   // the response reads the reason through the cache
      return suspendedResponse(c, auth.orgId);
    }
    await audit(c, 'org.renamed', {
      resourceType: 'org', resourceId: auth.orgId, sync: true,
      metadata: { from: done.org.name, to: body.name },
    });
    return c.json({ id: auth.orgId, name: body.name, previous_name: done.org.name, slug: done.org.slug, my_role: done.role });
  })

  // Switch the session's active organization. Direct DB UPDATE on
  // bauth_session — server-side state is correct immediately. Better Auth's
  // session-data cookie cache (30 s TTL, set in src/auth/index.ts) serves
  // the OLD activeOrg for up to ~30 s after the switch; that's acceptable
  // eventual consistency and avoids the session-loss footgun routing through
  // Better Auth's setActiveOrganization API directly (which issues a Set-Cookie
  // that, when forwarded via Hono's c.header(), can clobber the existing
  // session cookie).
  .post('/orgs/switch', async (c) => {
    const auth = c.get('auth');
    if (!auth.sessionId) return c.json({ error: 'session-scoped tokens only' }, 403);
    const body = z.object({ orgId: z.string().min(1) }).parse(await c.req.json());
    // Caller must actually be a member of the target org.
    const [m] = await db.select().from(bauthMember).where(and(
      eq(bauthMember.organizationId, body.orgId),
      eq(bauthMember.userId, auth.userId!),
    )).limit(1);
    if (!m) return c.json({ error: 'not a member of that org' }, 403);
    // Membership survives a soft delete, so the check above still passes for an
    // archived org. Refuse it explicitly: landing there parks the session in a
    // tenant that reads fine but 410s every write, with no clear way back.
    if (await isOrgTombstoned(body.orgId)) {
      return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
    }
    await dbGlobal.update(bauthSession).set({ activeOrganizationId: body.orgId })
      .where(eq(bauthSession.id, auth.sessionId));
    // The session row is remembered for a few seconds by authenticate(); drop
    // it so THIS control plane reflects the switch on the very next request.
    evict(authCacheKey.session(auth.sessionId));
    await audit(c, 'auth.org_switched', { resourceType: 'org', resourceId: body.orgId,
      metadata: { from: auth.orgId } });
    return c.json({ ok: true, orgId: body.orgId });
  })

  // Active org's effective caps + current usage — powers the dashboard quota
  // cards. Display-only: it reuses orgLimits() and the SAME count queries the
  // enforcement paths use (sandboxes.ts spawn gate, templates.ts build gate) so
  // "used" always matches what creation will actually allow. No enforcement here.
  .get('/orgs/quota', async (c) => {
    const auth = c.get('auth');
    const caps = orgLimits(auth.orgId);
    // Tier label is purely for display (the resolver works off numbers).
    let tier: string | null = null;
    try {
      const map = cfgJson<Record<string, { tier?: string }>>(K.ORG_OVERRIDES) || {};
      tier = map?.[auth.orgId]?.tier ?? null;
    } catch { /* malformed override map → no tier label */ }

    const count = async (where: ReturnType<typeof sql>): Promise<number> => {
      const rows = await db.execute<any>(where);
      return Number((rows as any[])[0]?.used ?? 0);
    };
    // Aggregate resource pool: current RUNNING total vCPU/RAM (SAME predicate the pool
    // enforcement + per-host cpu_allocated use — stopped/archived free it).
    const poolUsed = (async () => {
      const rows = await db.execute<any>(sql`
        SELECT COALESCE(SUM(cpu),0)::int AS cpu, COALESCE(SUM(GREATEST(ram_mb, COALESCE(burst_ram_mb, 0))),0)::int AS ram_mb, COALESCE(SUM(disk_gb),0)::int AS disk_gb
          FROM sandboxes
         WHERE org_id = ${auth.orgId} AND deleted_at IS NULL
           AND state NOT IN ('failed-start','archived','archiving','stopped','deleted')`);
      const r = (rows as any[])[0] ?? { cpu: 0, ram_mb: 0, disk_gb: 0 };
      return { cpu: Number(r.cpu), ramMb: Number(r.ram_mb), diskGb: Number(r.disk_gb) };
    })();
    // Independent counts — run concurrently (mirrors the enforcement queries in
    // sandboxes.ts cap/inflight gates and contractRebuild.ts, the templates of the limit).
    const [sandboxesUsed, inflightUsed, templatesUsed, gpusUsed] = await Promise.all([
      count(sql`
        SELECT count(*)::int AS used FROM sandboxes
         WHERE org_id = ${auth.orgId} AND deleted_at IS NULL
           AND state NOT IN ('archived','archiving','unarchiving','failed-start')`),
      count(sql`
        SELECT count(*)::int AS used FROM sandboxes
         WHERE org_id = ${auth.orgId} AND deleted_at IS NULL
           AND state IN ('provisioning','starting')`),
      count(sql`
        SELECT count(*)::int AS used FROM templates WHERE org_id = ${auth.orgId} AND ${COUNTS_IN_TEMPLATE_LIMIT}`),
      orgGpusHeld(db, auth.orgId),
    ]);

    // Per-sandbox SIZE ceiling + the AGGREGATE resource pool — display-only. Pool cap
    // 0 = unlimited (enterprise) → sent as null so the UI shows "used · unlimited".
    const spec = orgSpecLimits(auth.orgId);
    const pool = orgPoolLimits(auth.orgId);
    const used = await poolUsed;
    // Suspension state rides along here rather than getting an endpoint of its
    // own: this is already fetched on the org page, it is read-only, and a
    // suspended tenant hitting a 403 on every write deserves to be told why
    // in-product rather than having to read an error body.
    const suspension = await getOrgSuspension(auth.orgId);
    // Sandbox count cap is DERIVED (pool ÷ per-sandbox min), not a standalone knob.
    // null = unlimited (pool unlimited on every dimension, e.g. enterprise).
    return c.json({
      tier,
      suspended: suspension
        ? { reason: suspension.reason, expiresAt: suspension.expiresAt.toISOString() }
        : null,
      sandboxes: { used: sandboxesUsed, cap: orgMaxSandboxes(auth.orgId) },
      inflight:  { used: inflightUsed,  cap: caps.inflight },
      templates: {
        used: templatesUsed,
        cap: caps.templates,
        ...TEMPLATE_QUOTA_CAPABILITIES,
      },
      // maxRootDiskGb: a sandbox whose root disk is a volume (rootDiskCapGb).
      perSandbox: { maxCpu: spec.maxCpu, maxRamMb: spec.maxRamMb, maxDiskGb: spec.maxDiskGb, maxRootDiskGb: rootDiskCapGb(auth.orgId) },
      pool: {
        cpu:    { used: used.cpu,    cap: pool.maxTotalCpu    > 0 ? pool.maxTotalCpu    : null },
        ramMb:  { used: used.ramMb,  cap: pool.maxTotalRamMb  > 0 ? pool.maxTotalRamMb  : null },
        diskGb: { used: used.diskGb, cap: pool.maxTotalDiskGb > 0 ? pool.maxTotalDiskGb : null },
        gpus:   { used: gpusUsed,    cap: pool.maxTotalGpus },
      },
    });
  })

  .get('/orgs/members', async (c) => {
    const auth = c.get('auth');
    const rows = await db.execute<any>(/* sql */ require('drizzle-orm').sql`
      SELECT m.user_id, u.id AS u_id, u.email, u.name, u.image, m.role, m.created_at
        FROM bauth_member m
        JOIN bauth_user u ON u.id = m.user_id
       WHERE m.organization_id = ${auth.orgId}
       ORDER BY m.created_at`);
    return c.json((rows as any[]).map(r => ({
      userId:    r.user_id,
      role:      r.role,
      createdAt: r.created_at,
      user:      { id: r.u_id, email: r.email, name: r.name, image: r.image },
    })));
  })

  // Remove a member from the active org. Caller must be owner/admin AND not
  // be removing the last owner (would orphan the org).
  .delete('/orgs/members/:userId', async (c) => {
    { const no = refuseOAuth(c as any, 'removing a member'); if (no) return no; }
    const auth = c.get('auth');
    if (auth.orgRole !== 'owner' && auth.orgRole !== 'admin') return c.json({ error: 'owner/admin only' }, 403);
    const target = c.req.param('userId');
    const [m] = await db.select().from(bauthMember).where(and(
      eq(bauthMember.organizationId, auth.orgId), eq(bauthMember.userId, target),
    )).limit(1);
    if (!m) return c.json({ error: 'not a member' }, 404);
    if (m.role === 'owner') {
      // Only an owner may remove another owner — an admin must not be able to
      // evict owners (privilege escalation: admin clears owners to seize the org).
      if (auth.orgRole !== 'owner') return c.json({ error: 'only an owner can remove an owner' }, 403);
    }
    // Who is an admin is an owner's call, as a role change is (PATCH
    // /orgs/members/:userId, owner only): an admin removing another admin is
    // the demotion that route refuses them. Leaving is POST /orgs/leave.
    if (hasRole(m.role, 'admin') && auth.orgRole !== 'owner' && target !== auth.userId) {
      return c.json({ error: 'only an owner can remove an admin', code: 'owner_required' }, 403);
    }
    // Revoke every active user-attributed key for this org in the same
    // transaction that removes membership. authenticate() independently
    // fail-closes on missing membership, covering legacy/orphaned rows and
    // races, while this eagerly makes the revocation explicit and auditable.
    //
    // Cookie sessions get the same treatment. Revoking the keys alone left the
    // BROWSER session of a removed member working: better-auth's cookie cache
    // serves a signed session payload for up to 30 s without touching the DB,
    // and the session's active_organization_id still names the org they were
    // just evicted from. Deleting the rows inside the same transaction means
    // "removed" is true at commit for every credential type, not just for
    // API keys. Scoped to sessions actually pointed at THIS org (plus any with
    // no active org, which resolve by falling back to a membership this
    // transaction is deleting) — a member of several orgs keeps the sessions
    // they are using elsewhere.
    //
    // The last-owner count moved INSIDE this transaction, behind the same row
    // lock POST /orgs/leave uses: two owners removing each other concurrently
    // could each read a count of 2 and each commit, orphaning the org.
    const outcome = await dbGlobal.transaction(async (tx) => {
      if (m.role === 'owner' && await lockOwnersAndCount(tx, auth.orgId) <= 1) {
        return { blocked: true as const };
      }
      // RETURNING the PREFIX, not just the id: the auth cache is keyed by
      // prefix (it is what a bearer token carries), so an id tells us nothing
      // we can evict with. Without this a removed member's keys keep
      // authenticating for the cache TTL.
      const revoked = await tx.update(apiKeys).set({ revokedAt: new Date() }).where(and(
        eq(apiKeys.orgId, auth.orgId),
        eq(apiKeys.userId, target),
        isNull(apiKeys.revokedAt),
      )).returning({ id: apiKeys.id, prefix: apiKeys.prefix });
      await tx.delete(bauthMember).where(and(
        eq(bauthMember.organizationId, auth.orgId), eq(bauthMember.userId, target),
      ));
      const killed = await tx.delete(bauthSession).where(and(
        eq(bauthSession.userId, target),
        sql`(${bauthSession.activeOrganizationId} = ${auth.orgId} OR ${bauthSession.activeOrganizationId} IS NULL)`,
      )).returning({ id: bauthSession.id });
      // Every other control-plane process holds its own copy of these rows
      // (authInvalidation.ts). Written in THIS transaction, so no process can
      // see the invalidation without also seeing the removal.
      const cacheKeys = [
        ...revoked.map((r) => authCacheKey.apiKey(r.prefix)),
        authCacheKey.member(auth.orgId, target),
        ...killed.map((k) => authCacheKey.session(k.id)),
      ];
      await recordAuthInvalidations(tx, cacheKeys);
      return { blocked: false as const, revokedKeyCount: revoked.length, killedSessionCount: killed.length,
               cacheKeys };
    });
    if (outcome.blocked) {
      return c.json({ error: "can't remove the last owner — transfer ownership first" }, 409);
    }
    const revokedKeyCount = outcome.revokedKeyCount;
    // AFTER commit, never before: evicting inside the transaction would let a
    // concurrent request re-populate the cache from the pre-commit row and
    // leave a revoked key working for the full TTL. Evicting after a rollback
    // would merely cost a cache miss, so this ordering is safe in both
    // directions. The same set the transaction recorded for other processes.
    for (const k of outcome.cacheKeys) evict(k);
    await audit(c, 'org.member_removed', {
      resourceType: 'user', resourceId: target, sync: true,
      metadata: {
        removed_role: m.role,
        revoked_api_keys: revokedKeyCount,
        killed_sessions: outcome.killedSessionCount,
      },
    });
    return c.json({ ok: true });
  })

  // Change a member's role within the active org.
  .patch('/orgs/members/:userId', async (c) => {
    { const no = refuseOAuth(c as any, 'changing a member role'); if (no) return no; }
    const auth = c.get('auth');
    if (auth.orgRole !== 'owner') return c.json({ error: 'owner only' }, 403);
    const target = c.req.param('userId');
    const body = z.object({ role: z.enum(['owner', 'admin', 'member']) }).parse(await c.req.json());
    // Don't let the last owner demote themselves (or the only other owner) to a
    // non-owner role — that orphans the org with zero owners and no one can
    // ever manage roles/members/billing again. Mirror the DELETE last-owner guard.
    // Count + write in ONE transaction behind the shared owner-row lock, so two
    // owners demoting each other at the same moment can't both pass the guard.
    const outcome = await dbGlobal.transaction(async (tx) => {
      if (body.role !== 'owner') {
        const [cur] = await tx.select({ role: bauthMember.role }).from(bauthMember).where(and(
          eq(bauthMember.organizationId, auth.orgId), eq(bauthMember.userId, target),
        )).limit(1);
        if (cur?.role === 'owner' && await lockOwnersAndCount(tx, auth.orgId) <= 1) return 'last_owner' as const;
      }
      // The member row is cached (it supplies orgRole); a role change must not
      // wait out the TTL.
      const updated = await tx.update(bauthMember).set({ role: body.role }).where(and(
        eq(bauthMember.organizationId, auth.orgId), eq(bauthMember.userId, target),
      )).returning({ userId: bauthMember.userId });
      if (!updated.length) return 'not_member' as const;
      // A demoted admin must not stay admin on another control plane for the TTL.
      await recordAuthInvalidations(tx, [authCacheKey.member(auth.orgId, target)]);
      return 'ok' as const;
    });
    if (outcome === 'last_owner') {
      return c.json({ error: "can't demote the last owner — transfer ownership first" }, 409);
    }
    // Same answer as DELETE /orgs/members/:userId: no row was changed, so there
    // is nothing to report as done and nothing to write to the audit log.
    if (outcome === 'not_member') return c.json({ error: 'not a member', code: 'member_not_found' }, 404);
    evict(authCacheKey.member(auth.orgId, target));
    await audit(c, 'org.member_role_updated', {
      resourceType: 'user', resourceId: target, sync: true,
      metadata: { role: body.role },
    });
    return c.json({ ok: true });
  })

  // Leave the active org under your own steam. The counterpart to DELETE
  // /orgs/members/:userId above: that one is someone else evicting you, this is
  // you walking out. Without it the only way out of an org was to ask an
  // owner/admin to remove you, which is not a thing a departing contractor or a
  // mis-clicked invite acceptance should have to negotiate.
  //
  // Not folded into the DELETE handler as a `userId === me` special case: that
  // route is owner/admin-gated, and threading a self-exemption through a
  // privilege check is exactly how privilege checks acquire holes.
  .post('/orgs/leave', async (c) => {
    // Not an OAuth client acting for its user: leaving also revokes every key
    // the user minted there (review 2026-11-16). A user's own key still may.
    { const no = refuseOAuth(c as any, 'leaving an organization'); if (no) return no; }
    const auth = c.get('auth');
    if (!auth.userId) return c.json({ error: 'user-scoped tokens only' }, 403);
    const me = auth.userId;
    const [m] = await db.select().from(bauthMember).where(and(
      eq(bauthMember.organizationId, auth.orgId), eq(bauthMember.userId, me),
    )).limit(1);
    if (!m) return c.json({ error: 'not a member of this organization' }, 404);
    // Last-owner guard, same 409 as remove/demote above. This is also what stops
    // you leaving your personal org: you are its only owner, so no separate "is
    // this the personal org" heuristic is needed (and the slug-shape heuristic
    // the UI once used for that matched real team orgs too — see the note in
    // OrganizationTab).
    //
    // The count is taken INSIDE the transaction, behind a row lock on the org's
    // owner rows (lockOwners). Read outside it, two owners leaving at the same
    // instant both see a count of 2, both pass, and both delete — orphaning the
    // org with zero owners, which is the exact state the guard exists to
    // prevent and one nobody can undo from inside the product. The lock
    // serializes them: the loser re-reads after the winner commits, sees 1, and
    // gets the 409.
    const outcome = await dbGlobal.transaction(async (tx) => {
      if (m.role === 'owner' && await lockOwnersAndCount(tx, auth.orgId) <= 1) {
        return { blocked: true as const };
      }
      const revoked = await tx.update(apiKeys).set({ revokedAt: new Date() }).where(and(
        eq(apiKeys.orgId, auth.orgId),
        eq(apiKeys.userId, me),
        isNull(apiKeys.revokedAt),
      )).returning({ id: apiKeys.id, prefix: apiKeys.prefix });
      await tx.delete(bauthMember).where(and(
        eq(bauthMember.organizationId, auth.orgId), eq(bauthMember.userId, me),
      ));
      const cacheKeys = [
        ...revoked.map((r) => authCacheKey.apiKey(r.prefix)),
        authCacheKey.member(auth.orgId, me),
      ];
      await recordAuthInvalidations(tx, cacheKeys);
      return { blocked: false as const, revokedKeyCount: revoked.length, cacheKeys };
    });
    if (outcome.blocked) {
      return c.json({
        error: "can't leave as the last owner — transfer ownership or delete the organization first",
        code: 'last_owner',
      }, 409);
    }
    const revokedKeyCount = outcome.revokedKeyCount;
    for (const k of outcome.cacheKeys) evict(k);
    // Repoint the session at some org the user is still in. Leaving this to the
    // resolver in auth/index.ts would also work (it self-heals an active org the
    // user is no longer a member of), but doing it here means the response can
    // tell the client where it landed instead of making it guess and refetch.
    let activeOrgId: string | null = null;
    const [next] = await db.select({ organizationId: bauthMember.organizationId })
      .from(bauthMember).where(eq(bauthMember.userId, me)).limit(1);
    activeOrgId = next?.organizationId ?? null;
    if (auth.sessionId && activeOrgId) {
      await dbGlobal.update(bauthSession).set({ activeOrganizationId: activeOrgId })
        .where(eq(bauthSession.id, auth.sessionId));
      evict(authCacheKey.session(auth.sessionId));
    }
    // Audit against the org being LEFT — audit(c,…) would stamp auth.orgId,
    // which happens to be the same org here, but stating it explicitly keeps
    // this correct if the active-org semantics ever change underneath it.
    (c as any).set('audited', true);
    const a = ctxActor(c);
    await auditRaw({
      orgId: auth.orgId, apiKeyId: a.apiKeyId, action: 'org.member_left',
      resourceType: 'user', resourceId: me,
      actorUserId: a.actorUserId, actorType: a.actorType, status: 'ok',
      source: a.source, ip: a.ip,
      metadata: {
        left_role: m.role, revoked_api_keys: revokedKeyCount,
        ...(a.impersonatedBy ? { impersonated_by: a.impersonatedBy } : {}),
      },
    }, { sync: true });
    return c.json({ ok: true, orgId: auth.orgId, activeOrgId, revokedApiKeys: revokedKeyCount });
  })

  // All invites for the active org (pending AND accepted) so the dashboard can
  // render the "pending / past" list. Revoked ones are deleted, so they drop off.
  //
  // Owner/admin only, like revoke and edit below: an invitation's id IS its
  // accept code, so listing them to any member let a member read a pending
  // admin invite's code, sign up as the invited address (sign-up does not
  // wait for verification) and accept it: an attacker-held admin account.
  // The dashboard only asks for this list as an owner or admin.
  .get('/orgs/invites', async (c) => {
    const auth = c.get('auth');
    if (auth.orgRole !== 'owner' && auth.orgRole !== 'admin') return c.json({ error: 'owner/admin only' }, 403);
    const rows = await db.select().from(bauthInvitation)
      .where(eq(bauthInvitation.organizationId, auth.orgId))
      .orderBy(desc(bauthInvitation.expiresAt));
    return c.json(rows);
  })

  // Invitations addressed to the CURRENT USER (by email), across every org —
  // the inbox side of the invite flow. The org-scoped `/orgs/invites` above lists
  // invites this org sent; this lists invites *I* received and can act on. Joins
  // the org name and inviter identity so the dashboard can show "Acme — invited
  // by Dana". Only live invites: still pending, not expired, and for an org I'm
  // not already a member of (a stale pending row shouldn't nag someone who joined
  // via link). Available to any user-scoped session (no owner/admin gate — these
  // are the caller's own invites).
  //
  // Unverified addresses see nothing. Email/password signup never proves the
  // address, and an invited email is allowed to sign up, so without this anyone
  // could register as an invitee and read the invite id (the accept code) off
  // this list. An unverified invitee joins through the link instead: the id in
  // it only ever reached the addressee.
  .get('/orgs/invites/received', async (c) => {
    const auth = c.get('auth');
    if (!auth.userId) return c.json({ error: 'user-scoped tokens only' }, 403);
    const [u] = await db.select({ email: bauthUser.email, emailVerified: bauthUser.emailVerified })
      .from(bauthUser).where(eq(bauthUser.id, auth.userId)).limit(1);
    if (!u || !u.emailVerified) return c.json([]);
    const rows = await db.execute<any>(sql`
      SELECT i.id,
             i.organization_id AS "orgId",
             i.role,
             i.status,
             i.expires_at      AS "expiresAt",
             o.name            AS "orgName",
             o.slug            AS "orgSlug",
             iu.name           AS "inviterName",
             iu.email          AS "inviterEmail"
        FROM bauth_invitation i
        JOIN bauth_organization o ON o.id = i.organization_id
        LEFT JOIN bauth_user iu   ON iu.id = i.inviter_id
       WHERE ${receivedInvitesPredicate(u.email, auth.userId)}
       ORDER BY i.expires_at DESC`);
    return c.json(rows as any[]);
  })

  // Just the NUMBER of live invitations addressed to me. Same predicate as the
  // list above, shared rather than repeated, so the two can never disagree.
  //
  // Exists because the dashboard badge only ever needed a count, and was paying
  // for the full joined list (org names, inviter identities) on every session
  // refresh to render one integer. Same unverified-email rule as the list.
  .get('/orgs/invites/received/count', async (c) => {
    const auth = c.get('auth');
    if (!auth.userId) return c.json({ error: 'user-scoped tokens only' }, 403);
    const [u] = await db.select({ email: bauthUser.email, emailVerified: bauthUser.emailVerified })
      .from(bauthUser).where(eq(bauthUser.id, auth.userId)).limit(1);
    if (!u || !u.emailVerified) return c.json({ count: 0 });
    const rows = await db.execute<any>(sql`
      SELECT count(*)::int AS n
        FROM bauth_invitation i
       WHERE ${receivedInvitesPredicate(u.email, auth.userId)}`);
    return c.json({ count: Number((rows as any[])[0]?.n ?? 0) });
  })

  .post('/orgs/members/invite', async (c) => {
    { const no = refuseOAuth(c as any, 'inviting a member'); if (no) return no; }
    const auth = c.get('auth');
    if (!auth.userId) return c.json({ error: 'user-scoped tokens only' }, 403);
    if (auth.orgRole !== 'owner' && auth.orgRole !== 'admin') return c.json({ error: 'owner/admin only' }, 403);
    const body = z.object({
      email: z.string().email().transform(s => s.toLowerCase().trim()),
      role:  z.enum(['admin', 'member']).default('member'),
    }).parse(await c.req.json());
    // Inviting someone as an admin is making an admin: an owner's call, as a
    // role change is. An admin can still invite members.
    if (body.role === 'admin' && auth.orgRole !== 'owner') {
      return c.json({ error: 'only an owner can invite an admin', code: 'owner_required' }, 403);
    }
    // After the body check, so a malformed request is still a 400 for anyone.
    if (!await inviterEmailVerified(auth.userId)) return c.json({ ...INVITE_EMAIL_UNVERIFIED }, 403);

    const res = await createInvite(c, {
      orgId: auth.orgId, email: body.email, role: body.role, inviterUserId: auth.userId,
    });
    if (!res.ok) {
      if (res.code === 'already_member') {
        return c.json({ error: `${res.email} is already a member of this org`, code: 'already_member' }, 409);
      }
      if (res.code === 'rate_limited') {
        c.header('retry-after', String(res.retryAfterS));
        return c.json({ error: 'too many invitations sent, try again later', code: 'invite_rate_limited' }, 429);
      }
      // cap_reached
      return c.json({ error: `too many pending invites (max ${res.cap}) — revoke some first`, code: 'invite_cap_reached' }, 429);
    }
    await audit(c, 'org.member_invited', { resourceType: 'invite', resourceId: res.id,
      metadata: { email: res.email, role: res.role, deduped: !!res.deduped, emailed: res.emailed } });
    return c.json({
      id: res.id, email: res.email, role: res.role, expiresAt: res.expiresAt,
      acceptUrl: res.acceptUrl, emailed: res.emailed, emailSkipped: res.emailSkipped,
      ...(res.deduped ? { deduped: true } : {}),
    });
  })

  .delete('/orgs/invites/:id', async (c) => {
    { const no = refuseOAuth(c as any, 'revoking an invite'); if (no) return no; }
    const auth = c.get('auth');
    if (auth.orgRole !== 'owner' && auth.orgRole !== 'admin') return c.json({ error: 'owner/admin only' }, 403);
    const mine = and(
      eq(bauthInvitation.id, c.req.param('id')),
      eq(bauthInvitation.organizationId, auth.orgId),
    );
    // Only a pending invite, in the statement that removes it: an accept that lands first keeps its record, and one
    // that lands second finds no invite. An expired one is still pending, and the dashboard offers to revoke it.
    // Not moveInvitation: a revoked invite leaves the org's list, and 'cancelled' would stay in it.
    const deleted = await dbGlobal.delete(bauthInvitation).where(and(mine, eq(bauthInvitation.status, 'pending')))
      .returning({ id: bauthInvitation.id });
    if (!deleted.length) {
      const [now] = await dbGlobal.select({ status: bauthInvitation.status }).from(bauthInvitation).where(mine).limit(1);
      // Another org's invite id reads as absent, as on PATCH below.
      if (!now) return c.json({ error: 'invite not found', code: 'invite_not_found' }, 404);
      return c.json({ error: `invite already ${now.status}`, code: 'invite_not_pending' }, 409);
    }
    await audit(c, 'org.invite_revoked', { resourceType: 'invite', resourceId: c.req.param('id'), sync: true });
    return c.json({ ok: true });
  })

  // Edit a still-pending invite: change the role it grants, extend (or shorten)
  // its expiry, or both. Previously the only way to fix a wrong role was to
  // revoke and re-send, which invalidates a link the recipient may already have
  // open and re-triggers an email for what is really a correction.
  //
  // The accept URL is unchanged by an edit, so nothing is re-sent here. An admin
  // who does want the recipient re-notified has /internal/admin/invites/:id/resend.
  .patch('/orgs/invites/:id', async (c) => {
    { const no = refuseOAuth(c as any, 'changing an invite'); if (no) return no; }
    const auth = c.get('auth');
    if (auth.orgRole !== 'owner' && auth.orgRole !== 'admin') return c.json({ error: 'owner/admin only' }, 403);
    const id = c.req.param('id');
    const body = z.object({
      role: z.enum(['admin', 'member']).optional(),
      expiresAt: z.string().datetime({ offset: true }).optional(),
    }).parse(await c.req.json());
    if (body.role === undefined && body.expiresAt === undefined) {
      return c.json({ error: 'nothing to update — supply role and/or expiresAt' }, 400);
    }
    // Scoped to the caller's own org: an invite id from another tenant reads as
    // absent rather than forbidden, so this can't be used to probe for ids.
    const [inv] = await db.select().from(bauthInvitation).where(and(
      eq(bauthInvitation.id, id),
      eq(bauthInvitation.organizationId, auth.orgId),
    )).limit(1);
    if (!inv) return c.json({ error: 'invite not found' }, 404);
    // Granting admin through an invite, or editing an admin invite, is an
    // owner's call, as on POST /orgs/members/invite.
    if ((body.role === 'admin' || hasRole(inv.role, 'admin')) && auth.orgRole !== 'owner') {
      return c.json({ error: 'only an owner can change an admin invite', code: 'owner_required' }, 403);
    }
    // Only pending invites are editable. Re-roling an already-ACCEPTED invite
    // would change nothing about the membership it produced, so silently
    // accepting the edit would be a lie; role changes for a member who has
    // already joined go through PATCH /orgs/members/:userId.
    if (inv.status !== 'pending') {
      return c.json({ error: `invite already ${inv.status}`, code: 'invite_not_pending' }, 409);
    }

    let expiresAt: Date | undefined;
    if (body.expiresAt !== undefined) {
      expiresAt = new Date(body.expiresAt);
      const now = Date.now();
      if (expiresAt.getTime() <= now) {
        return c.json({ error: 'expiresAt must be in the future', code: 'invalid_expiry' }, 400);
      }
      // Ceiling is the same TTL a fresh invite gets. Without it this endpoint is
      // a way to mint a permanent org-access link, which is a strictly worse
      // credential than an API key and one nobody would think to go looking for.
      if (expiresAt.getTime() > now + INVITE_TTL_MS) {
        return c.json({
          error: `expiresAt is too far out — at most ${INVITE_TTL_MS / 86_400_000} days from now`,
          code: 'expiry_too_far',
        }, 400);
      }
    }

    // Conditional on status, not just id + org. The SELECT above already
    // rejected a non-pending invite, but between that read and this write the
    // recipient may have accepted: an unconditional UPDATE then rewrites the
    // role of an invite that has already been consumed, leaving a member whose
    // granted role and whose invite record disagree — and the record is what an
    // audit reads. Losing that race is not an error, it just means the edit
    // arrived too late, so it reports the same 409 as an up-front non-pending.
    const updated = await dbGlobal.update(bauthInvitation).set({
      ...(body.role !== undefined ? { role: body.role } : {}),
      ...(expiresAt ? { expiresAt } : {}),
    }).where(and(
      eq(bauthInvitation.id, id),
      eq(bauthInvitation.organizationId, auth.orgId),
      eq(bauthInvitation.status, 'pending'),
    )).returning({ id: bauthInvitation.id });
    if (updated.length === 0) {
      return c.json({ error: 'invite is no longer pending', code: 'invite_not_pending' }, 409);
    }
    await audit(c, 'org.invite_updated', {
      resourceType: 'invite', resourceId: id, sync: true,
      metadata: {
        email: inv.email,
        ...(body.role !== undefined ? { role: body.role, previous_role: inv.role } : {}),
        ...(expiresAt ? { expires_at: expiresAt.toISOString(), previous_expires_at: inv.expiresAt.toISOString() } : {}),
      },
    });
    return c.json({
      id,
      email: inv.email,
      role: body.role ?? inv.role ?? 'member',
      status: inv.status,
      expiresAt: expiresAt ?? inv.expiresAt,
    });
  })

  // Public preview — the login page shows "You were invited to <orgName>. Sign
  // in with the Google account for <email>." above the sign-in form. It hits
  // this BEFORE the visitor authenticates, so the route is unauth (see
  // PUBLIC_AUTH_PATTERNS in server.ts). Only fields the recipient already knows
  // are returned: their own email + the org name they're being invited to.
  // Absent/expired/consumed invites return valid=false with no side data so a
  // stale/leaked link doesn't leak org existence.
  // The claim page's read of a PRINTED promo code (platinum.dev/<code>), before
  // the visitor signs in. Only is_public campaigns answer; any other code is the
  // same 404 as one that does not exist, so a private code stays unfindable.
  // Never the campaign's name, cap or count. Throttled per IP.
  .get('/promotions/:code/preview', async (c) => {
    const ip = rateIpKey(clientIp(c.req.raw.headers)) || 'noip';
    if (!rateAllow(`promo-preview:ip:${ip}`, 1, 20)) return c.json({ error: 'too many requests', code: 'rate_limited' }, 429);
    if (!cfgBool(K.PROMOTIONS)) return c.json({ error: 'not found', code: 'not_found' }, 404);
    const { publicPromotionPreview } = await import('../promotions');
    const p = await publicPromotionPreview(c.req.param('code'));
    if (!p) return c.json({ error: 'not found', code: 'not_found' }, 404);
    c.header('cache-control', 'public, max-age=30');
    return c.json(p);
  })

  // Public, so throttled per IP like the promo preview above: an unauthenticated
  // id probe was otherwise a free primary-key read at any rate. An id that is not
  // an invitation id's shape is answered as not found WITHOUT a query, with the
  // exact body a well-formed unknown id gets, so nothing tells the two apart.
  .get('/orgs/invites/:id/preview', async (c) => {
    const ip = rateIpKey(clientIp(c.req.raw.headers)) || 'noip';
    if (!rateAllow(`invite-preview:ip:${ip}`, 1, 20)) return c.json({ error: 'too many requests', code: 'rate_limited' }, 429);
    const id = c.req.param('id');
    if (!INVITE_ID_SHAPE.test(id)) return c.json({ valid: false, status: 'not_found', expired: false });
    const [inv] = await db.select().from(bauthInvitation).where(eq(bauthInvitation.id, id)).limit(1);
    if (!inv || inv.status !== 'pending' || inv.expiresAt.getTime() < Date.now()) {
      return c.json({
        valid: false,
        status: inv?.status ?? 'not_found',
        expired: !!inv && inv.expiresAt.getTime() < Date.now(),
      });
    }
    const [org] = await db.select({ name: bauthOrganization.name })
      .from(bauthOrganization).where(eq(bauthOrganization.id, inv.organizationId)).limit(1);
    return c.json({
      valid: true,
      email: inv.email,
      orgName: org?.name ?? null,
      role: inv.role ?? 'member',
      expiresAt: inv.expiresAt,
    });
  })

  // Accept an invite. The "code" is the invitation id (`inv_…`) — it's what the
  // dashboard's share link (`/dashboard?invite=<id>`) carries and what the
  // paste-box takes. On success the caller becomes a member and the joined org
  // is made their active org, so it shows up in the sidebar immediately.
  .post('/orgs/invites/accept', async (c) => {
    const auth = c.get('auth');
    if (!auth.userId) return c.json({ error: 'user-scoped tokens only' }, 403);
    // Joining an org is the person's decision, made signed in (prod: never by key).
    if (!auth.sessionId) return c.json({ error: 'session-scoped tokens only', code: 'session_required' }, 403);
    const body = z.object({ code: z.string().min(1) }).parse(await c.req.json());
    const code = body.code.trim();
    const [inv] = await db.select().from(bauthInvitation).where(eq(bauthInvitation.id, code)).limit(1);
    if (!inv) return c.json({ error: 'invite not found — check the link/code' }, 404);
    if (inv.status !== 'pending') return c.json({ error: `invite already ${inv.status}` }, 409);
    if (inv.expiresAt.getTime() < Date.now()) return c.json({ error: 'invite expired — ask for a new one' }, 410);
    // The org this invite grants access to, not the one the accepter is
    // currently in. The write gate keys on the caller's ACTIVE org, which for an
    // outsider accepting an invite is some other tenant entirely — so a pending
    // invite into a soft-deleted org was still acceptable, handing out fresh
    // membership and read access to a tenant that refuses everything else.
    if (await isOrgTombstoned(inv.organizationId)) {
      return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
    }
    // Suspension needs its own check here for the SAME reason as the tombstone
    // above, and the reason is worth restating: the write gate keys on the
    // caller's ACTIVE org, and an outsider accepting an invite is sitting in a
    // different tenant entirely. Without this, a frozen org keeps growing —
    // every invite it sent before the freeze still lets someone in.
    const invSusp = await getOrgSuspension(inv.organizationId);
    if (invSusp) {
      return c.json({
        error: `this organization is suspended: ${invSusp.reason}`,
        code: 'organization_suspended',
        reason: invSusp.reason,
        expiresAt: invSusp.expiresAt.toISOString(),
      }, 403);
    }
    // Invites are email-targeted: only the addressed user may accept, so a
    // leaked link can't walk an arbitrary account into the org. The client
    // uses the `invitedEmail` field to render a helpful "sign out and back in
    // with <email>" prompt instead of a bare error string.
    const [u] = await db.select().from(bauthUser).where(eq(bauthUser.id, auth.userId)).limit(1);
    if (!u || u.email.toLowerCase() !== inv.email.toLowerCase()) {
      return c.json({
        error: `This invite is for ${inv.email}. Please sign out and sign back in with that Google account.`,
        code: 'invite_email_mismatch',
        invitedEmail: inv.email,
        currentEmail: u?.email ?? null,
      }, 403);
    }
    // The match above binds the invite to an ADDRESS, which only means
    // something once the account has proven it owns that address: sign-up
    // hands out a session before verification, so anyone holding an invite
    // code could register the invited address and accept it. Only when this
    // deployment sends mail; otherwise nobody could ever verify.
    if (!u.emailVerified && emailEnabled()) {
      return c.json({
        error: `Verify ${inv.email} first: open the link we emailed to that address, then accept this invite.`,
        code: 'email_unverified',
        invitedEmail: inv.email,
      }, 403);
    }
    // One transaction, two guards. The invite moves pending -> accepted only if
    // it is still pending and unexpired (moveInvitation), so of N concurrent
    // accepts exactly one proceeds and an accept racing a cancel or decline
    // loses instead of overwriting it. The member insert runs behind a lock on
    // (org, user), because bauth_member has no unique key and two DIFFERENT
    // pending invites for the same person would otherwise each insert a row.
    // Idempotent: a user who is already a member just consumes the invite.
    const userId = auth.userId;
    const moved = await dbGlobal.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`member:${inv.organizationId}:${userId}`}))`);
      if (!await moveInvitation(tx, inv.id, 'accepted')) return false;
      const [existing] = await tx.select({ id: bauthMember.id }).from(bauthMember).where(and(
        eq(bauthMember.organizationId, inv.organizationId),
        eq(bauthMember.userId, userId),
      )).limit(1);
      if (!existing) {
        await tx.insert(bauthMember).values({
          id: `mem_${ulid()}`, organizationId: inv.organizationId,
          userId, role: inv.role ?? 'member',
        });
      }
      if (auth.sessionId) {
        await tx.update(bauthSession).set({ activeOrganizationId: inv.organizationId })
          .where(eq(bauthSession.id, auth.sessionId));
      }
      return true;
    });
    if (!moved) {
      const [now] = await dbGlobal.select({ status: bauthInvitation.status, expiresAt: bauthInvitation.expiresAt })
        .from(bauthInvitation).where(eq(bauthInvitation.id, inv.id)).limit(1);
      if (!now) return c.json({ error: 'invite not found — check the link/code' }, 404);
      if (now.status === 'pending') return c.json({ error: 'invite expired — ask for a new one' }, 410);
      return c.json({ error: `invite already ${now.status}` }, 409);
    }
    if (auth.sessionId) evict(authCacheKey.session(auth.sessionId));
    // Attribute to the JOINED org, not the accepter's previously-active org —
    // audit(c,...) would stamp auth.orgId, which is the wrong org here. Derive
    // actor fields (an API-key or impersonated accept must not read as a plain
    // web user).
    (c as any).set('audited', true);
    const a = ctxActor(c);
    await auditRaw({
      orgId: inv.organizationId, apiKeyId: a.apiKeyId, action: 'org.invite_accepted',
      resourceType: 'invite', resourceId: inv.id,
      actorUserId: a.actorUserId, actorType: a.actorType, status: 'ok',
      source: a.source, ip: a.ip,
      metadata: { email: inv.email, role: inv.role ?? 'member', ...(a.impersonatedBy ? { impersonated_by: a.impersonatedBy } : {}) },
    }, { sync: true });
    const [org] = await db.select().from(bauthOrganization).where(eq(bauthOrganization.id, inv.organizationId)).limit(1);
    return c.json({ orgId: inv.organizationId, orgName: org?.name ?? null, role: inv.role ?? 'member' });
  })

  // Decline an invite addressed to me. The recipient-side counterpart to the
  // owner/admin revoke (DELETE /orgs/invites/:id): it flips status to 'rejected'
  // rather than deleting, so the sending org still sees it was declined. Only the
  // addressed user may decline — same email guard as accept, so a leaked link
  // can't let a third party burn someone else's invite.
  .post('/orgs/invites/:id/decline', async (c) => {
    const auth = c.get('auth');
    if (!auth.userId) return c.json({ error: 'user-scoped tokens only' }, 403);
    if (!auth.sessionId) return c.json({ error: 'session-scoped tokens only', code: 'session_required' }, 403);
    const id = c.req.param('id');
    const [inv] = await db.select().from(bauthInvitation).where(eq(bauthInvitation.id, id)).limit(1);
    if (!inv) return c.json({ error: 'invite not found' }, 404);
    if (inv.status !== 'pending') return c.json({ error: `invite already ${inv.status}` }, 409);
    const [u] = await db.select().from(bauthUser).where(eq(bauthUser.id, auth.userId)).limit(1);
    if (!u || u.email.toLowerCase() !== inv.email.toLowerCase()) {
      return c.json({ error: `this invite is for ${inv.email} — sign in as that user to decline` }, 403);
    }
    // Guarded: a decline that lost to an accept (or a cancel) must not rewrite it.
    if (!await dbGlobal.transaction((tx) => moveInvitation(tx, inv.id, 'rejected'))) {
      return c.json({ error: 'invite is no longer pending', code: 'invite_not_pending' }, 409);
    }
    await audit(c, 'org.invite_declined', { resourceType: 'invite', resourceId: inv.id,
      metadata: { email: inv.email, role: inv.role } });
    return c.json({ ok: true });
  })

  // ── API keys (`pt_live_*`) — programmatic SDK credentials ──────────────
  // Kept as our own table because Better Auth doesn't ship a built-in
  // long-lived API-key plugin (its `bearer` plugin reuses session tokens).
  // Hash at rest, plaintext shown ONCE at mint time.
  .get('/api-keys', async (c) => {
    const auth = c.get('auth');
    const rows = await db.select({
      id: apiKeys.id, prefix: apiKeys.prefix, name: apiKeys.name,
      scopes: apiKeys.scopes, createdAt: apiKeys.createdAt,
      lastUsedAt: apiKeys.lastUsedAt, revokedAt: apiKeys.revokedAt,
      expiresAt: apiKeys.expiresAt,
    }).from(apiKeys).where(and(
      eq(apiKeys.orgId, auth.orgId),
      // A member sees the keys they minted; owners and admins see the org's.
      onlyOwnKeys(auth) ? eq(apiKeys.userId, auth.userId!) : undefined,
    ))
      .orderBy(desc(apiKeys.createdAt));
    return c.json(rows);
  })

  // The scope model (resources + presets) so the create-key UI + docs render
  // exactly what the backend enforces — no hardcoded, driftable copy client-side.
  .get('/scopes', async (c) => {
    return c.json({ resources: SCOPE_RESOURCES, presets: SCOPE_PRESETS });
  })

  .post('/api-keys', async (c) => {
    { const no = await mintRefusal(c); if (no) return no; }
    const auth = c.get('auth');
    const body = z.object({
      name:   z.string().min(1).max(120),
      scopes: z.array(z.string()).default(['*']),
      expires_at: KEY_EXPIRES_AT,
    }).parse(await c.req.json());
    const expiresAt = parseKeyExpiry(body.expires_at);
    if (expiresAt && 'error' in expiresAt) return c.json(expiresAt, 400);
    // Validate + canonicalize the resource scopes FIRST, THEN gate on the
    // canonical result. The order is load-bearing: normalizeScopes() lowercases
    // and trims, so gating on the RAW body (e.g. "HOST:*", " host:*", "Host")
    // let a case/whitespace variant slip past the case-sensitive privileged
    // check and then get stored as the canonical "host:*" — a self-service
    // escalation to cluster super-admin (authenticate() promotes host:* →
    // role='admin'). Always gate on `scopes`, never on `body.scopes`.
    // Bounded before AND after canonicalizing: the raw list so normalizeScopes
    // never walks an arbitrarily long array, the canonical one (deduplicated)
    // for what is stored and checked on every request. Prod: at most 3 scopes on
    // any key; a sandbox:<id> scope is ~38 characters.
    if (body.scopes.length > API_KEY_SCOPES_RAW_MAX) {
      return c.json({ error: `at most ${API_KEY_SCOPES_MAX} scopes per key`, code: 'bad_scope' }, 400);
    }
    let scopes: string[];
    try { scopes = await resolveVolumeScopes(auth.orgId, normalizeScopes(body.scopes)); }
    catch (e: any) { return c.json({ error: String(e?.message ?? e), code: 'bad_scope' }, 400); }
    if (scopes.length > API_KEY_SCOPES_MAX) {
      return c.json({ error: `at most ${API_KEY_SCOPES_MAX} scopes per key`, code: 'bad_scope' }, 400);
    }
    if (scopes.some((s) => s.length > API_KEY_SCOPE_CHARS_MAX)) {
      return c.json({ error: `a scope may be at most ${API_KEY_SCOPE_CHARS_MAX} characters`, code: 'bad_scope' }, 400);
    }
    // Privileged scopes ('host', 'host:*') are promoted to role='admin' in
    // authenticate() — they grant cross-tenant reach (orgScope→true) AND pass
    // the /internal/* role gate. Legit host keys are minted ONLY by the host
    // bootstrap path (hosts.ts /register). This self-service endpoint must
    // refuse them, otherwise any org user could mint one and self-escalate to
    // super-admin. Allow only the bare ADMIN_TOKEN super-admin (no session,
    // no api-key) to mint them here; a session-admin or api-key caller cannot.
    const PRIVILEGED_SCOPES = new Set(['host', 'host:*']);
    const wantsPrivileged = scopes.some((s) => PRIVILEGED_SCOPES.has(s));
    const isBareSuperAdmin = auth.role === 'admin' && !auth.sessionId && !auth.apiKeyId;
    if (wantsPrivileged && !isBareSuperAdmin) {
      return c.json({ error: 'privileged scopes (host:*) cannot be minted via this endpoint', code: 'scope_forbidden' }, 403);
    }
    // Per-org ceiling on LIVE keys (not revoked, not expired), counted and
    // inserted in ONE transaction under a per-org advisory lock, as POST /orgs
    // does, so two concurrent mints cannot both see room under the cap.
    const keyCap = apiKeysPerOrgMax();
    const minted = await dbGlobal.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'apikey-create:' + auth.orgId}))`);
      const live = await tx.execute(sql`
        SELECT count(*)::int AS n FROM api_keys
         WHERE org_id = ${auth.orgId} AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > now())
           -- Delegated sandbox keys have their own caps (sandboxKeys.ts), so an
           -- agent tree minting them never uses up the keys its owner mints.
           AND sandbox_id IS NULL
           -- OIDC-minted keys too (oidc/service.ts): one per running CI job.
           AND oidc_trust_id IS NULL`);
      const used = Number((live as any[])[0]?.n ?? 0);
      if (used >= keyCap) return { used };
      return { key: await insertApiKey(tx, { orgId: auth.orgId, userId: auth.userId ?? null, name: body.name, scopes, expiresAt }) };
    });
    if (!minted.key) {
      return c.json({
        error: `This organization has ${minted.used} live API keys, the most it may hold (${keyCap}). Revoke one to mint another.`,
        code: 'api_key_limit',
        limit: keyCap,
        used: minted.used,
      }, 409);
    }
    // Audit credential MINT — who created which key with which scopes. The most
    // sensitive self-service action (a key is a bearer credential); committed
    // before the response (sync) so issuance can never outrun its trail.
    await audit(c, 'apikey.created', {
      resourceType: 'apikey', resourceId: minted.key.id, sync: true,
      metadata: { name: body.name, scopes, expiresAt: expiresAt?.toISOString() ?? null },
    });
    // Returned exactly once — caller must save it.
    return c.json(minted.key);
  })

  .delete('/api-keys/:id', async (c) => {
    { const no = refuseOAuth(c as any, 'revoking an API key'); if (no) return no; }
    const auth = c.get('auth');
    const keyId = c.req.param('id');
    // One transaction with the invalidation row, so every other control-plane
    // process drops its cached copy too (authInvalidation.ts) — and no replica
    // can show them the invalidation before the revoke.
    const revokedRows = await dbGlobal.transaction(async (tx) => {
      const rows = await tx.update(apiKeys).set({ revokedAt: new Date() }).where(and(
        eq(apiKeys.id, keyId),
        eq(apiKeys.orgId, auth.orgId),
        // A member revokes only their own keys: revoking the owner's would lock
        // the org's services out (and a member key reads as "not found" here).
        onlyOwnKeys(auth) ? eq(apiKeys.userId, auth.userId!) : undefined,
      )).returning({ prefix: apiKeys.prefix });
      await recordAuthInvalidations(tx, rows.map((r) => authCacheKey.apiKey(r.prefix)));
      // Every key minted from this one (POST /v1/sandboxes/:id/keys), down the
      // chain, goes with it: a delegated key never outlives the key it came from.
      const minted = rows.length ? await revokeKeyChain(tx, auth.orgId, [keyId]) : [];
      return [...rows, ...minted.map((prefix) => ({ prefix }))];
    });
    // Evict immediately so THIS control plane never serves the revoked row
    // again; the other processes learn it from the row above.
    for (const r of revokedRows) evict(authCacheKey.apiKey(r.prefix));
    // No row: the id is unknown or another org's. Answering 200 here told the
    // caller a typo'd id was revoked, and wrote an audit row claiming this org
    // revoked a key it does not own.
    if (!revokedRows.length) return c.json({ error: 'api key not found', code: 'api_key_not_found' }, 404);
    // Audit credential REVOKE — a revoked key that an attacker re-enabled, or a
    // surprise revocation locking out a service, both need a trail.
    await audit(c, 'apikey.revoked', { resourceType: 'apikey', resourceId: keyId, sync: true });
    return c.json({ ok: true });
  });
