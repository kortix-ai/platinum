// /v1/auth/* — thin shim over Better Auth + our api_keys table.
//
// Better Auth owns sign-in / sign-up / sign-out / OAuth / password reset at
// /api/auth/*. This route tree exposes the org-management + api-key + identity
// surface the dashboard expects in the legacy shape. All reads/writes hit
// bauth_* tables; nothing here touches a legacy users/orgs/etc. table.

import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client';
import { apiKeys } from '../db/schema';
import { audit, auditRaw, ctxActor } from '../audit';
import { bauthMember, bauthOrganization, bauthUser, bauthInvitation, bauthSession, bauthUserAvatar } from '../auth/schema';
import { eq, and, desc, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { sha256Hex, b32 } from '../crypto';
import type { AuthCtx } from '../auth';
import { normalizeScopes, SCOPE_RESOURCES, SCOPE_PRESETS } from '../scopes';
import { emailEnabled } from '../email/client';
import { renderInviteEmail } from '../email/templates/invite';
import { createInvite } from '../invites';
import { orgLimits, orgSpecLimits, orgPoolLimits, orgMaxSandboxes, cfgJson, K, appsEnabled, volumesEnabled } from '../config';

export const authRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  // Public — drives the login form's signup gating + OAuth button rendering.
  // Mirrors what apps/api/src/auth/index.ts wires into Better Auth.
  .get('/config', async (c) => {
    const mode = (process.env.PT_SIGNUP_MODE ?? 'open').toLowerCase();
    const oauthProviders: string[] = [];
    if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) oauthProviders.push('google');
    if (process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET) oauthProviders.push('github');
    return c.json({
      signupMode: mode,
      signupsOpen: mode === 'open' || mode === 'allowlist',
      // No SMTP wired → no password reset codes can be delivered. Dashboard
      // hides "Forgot password?" when this is false.
      passwordResetEnabled: !!process.env.PT_SMTP_URL,
      // Mailtrap configured → invites are emailed. When false, the dashboard
      // shows the copy-link fallback instead of promising "we emailed them".
      emailEnabled: emailEnabled(),
      oauthProviders,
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
      acceptUrl: (process.env.PT_PUBLIC_APP_ORIGIN ?? 'http://localhost:3011') + '/dashboard?invite=inv_PREVIEW',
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
      // dropdown populates without N+1.
      const rows = await db.execute<any>(sql`
        SELECT o.id, o.name, o.slug, m.role
          FROM bauth_organization o
          JOIN bauth_member m ON m.organization_id = o.id
         WHERE m.user_id = ${auth.userId}
         ORDER BY o.created_at`);
      orgs = (rows as any[]).map(r => ({
        id: r.id, name: r.name, slug: r.slug, role: r.role,
        // Personal orgs are auto-created on signup; the sidebar tags them.
        // Detected via slug pattern `<email-local>-<6-char-ulid-suffix>`.
        personal: /^[a-z0-9-]+-[a-z0-9]{6}$/.test(r.slug ?? ''),
      }));
    }
    const [org] = await db.select().from(bauthOrganization).where(eq(bauthOrganization.id, auth.orgId)).limit(1);
    if (org) activeOrg = { id: org.id, name: org.name, slug: org.slug };
    // gpu_enabled feature — was an int flag on legacy `orgs`. Now lives in
    // bauth_organization.metadata.gpuEnabled (set via /internal/admin/orgs/:id/gpu-enabled).
    const features = {
      gpuEnabled: !!(org?.metadata as any)?.gpuEnabled,
      // EXPERIMENTAL on-demand app deployments. Gates the dashboard Apps tab
      // (flags.apps_enabled). Removable with the feature — delete this line.
      appsEnabled: appsEnabled(auth.orgId, auth.role === 'admin'),
      // Persistent volumes (flags.volumes_enabled) — gates the dashboard Volumes tab.
      volumesEnabled: volumesEnabled(auth.orgId, auth.role === 'admin'),
    };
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
      await db.delete(bauthUserAvatar).where(eq(bauthUserAvatar.userId, auth.userId));
      await db.update(bauthUser).set({ image: null, updatedAt: now }).where(eq(bauthUser.id, auth.userId));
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
    await db.insert(bauthUserAvatar)
      .values({ userId: auth.userId, contentType, data: bytes, updatedAt: now })
      .onConflictDoUpdate({ target: bauthUserAvatar.userId, set: { contentType, data: bytes, updatedAt: now } });
    const url = `/v1/auth/users/${auth.userId}/avatar?v=${now.getTime()}`;
    await db.update(bauthUser).set({ image: url, updatedAt: now }).where(eq(bauthUser.id, auth.userId));
    return c.json({ ok: true, image: url });
  })

  // Serve an uploaded avatar's bytes. bauth_user.image points here (with a ?v=
  // cache-buster) for users who uploaded a picture; OAuth users' image is the
  // provider URL and never hits this route. Any authenticated caller may fetch
  // any user's avatar so member rosters render — the same exposure as the
  // name/email already returned by /orgs/members.
  .get('/users/:userId/avatar', async (c) => {
    const auth = c.get('auth');
    if (!auth.userId && !auth.apiKeyId) return c.json({ error: 'unauthenticated' }, 401);
    const userId = c.req.param('userId');
    const [row] = await db.select().from(bauthUserAvatar).where(eq(bauthUserAvatar.userId, userId)).limit(1);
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
    const rows = await db.execute<any>(/* eslint-disable */ /* sql */ require('drizzle-orm').sql`
      SELECT o.id, o.name, o.slug, m.role AS my_role, o.created_at
        FROM bauth_organization o
        JOIN bauth_member m ON m.organization_id = o.id
       WHERE m.user_id = ${auth.userId}
       ORDER BY o.created_at`);
    return c.json(rows as any[]);
  })

  .post('/orgs', async (c) => {
    const auth = c.get('auth');
    if (!auth.userId) return c.json({ error: 'user-scoped tokens only' }, 403);
    const body = z.object({ name: z.string().min(2).max(80) }).parse(await c.req.json());
    const id = `org_${ulid()}`;
    const slug = body.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 32) + '-' + ulid().slice(-6).toLowerCase();
    await db.insert(bauthOrganization).values({ id, name: body.name, slug });
    await db.insert(bauthMember).values({
      id: `mem_${ulid()}`, organizationId: id, userId: auth.userId, role: 'owner',
    });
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
    await auditRaw({
      orgId: id, apiKeyId: a.apiKeyId, action: 'org.create',
      resourceType: 'org', resourceId: id,
      actorUserId: a.actorUserId, actorType: a.actorType, status: 'ok',
      source: a.source, ip: a.ip,
      metadata: { name: body.name, ...(a.impersonatedBy ? { impersonated_by: a.impersonatedBy } : {}) },
    }, { sync: true });
    return c.json({ id, name: body.name, slug, my_role: 'owner' });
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
    await db.update(bauthSession).set({ activeOrganizationId: body.orgId })
      .where(eq(bauthSession.id, auth.sessionId));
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
        SELECT COALESCE(SUM(cpu),0)::int AS cpu, COALESCE(SUM(ram_mb),0)::int AS ram_mb, COALESCE(SUM(disk_gb),0)::int AS disk_gb
          FROM sandboxes
         WHERE org_id = ${auth.orgId} AND deleted_at IS NULL
           AND state NOT IN ('failed-start','archived','archiving','stopped','deleted')`);
      const r = (rows as any[])[0] ?? { cpu: 0, ram_mb: 0, disk_gb: 0 };
      return { cpu: Number(r.cpu), ramMb: Number(r.ram_mb), diskGb: Number(r.disk_gb) };
    })();
    // Independent counts — run concurrently (mirrors the enforcement queries in
    // sandboxes.ts cap/inflight gates and templates.ts:67 non-derived ready/building).
    const [sandboxesUsed, inflightUsed, templatesUsed] = await Promise.all([
      count(sql`
        SELECT count(*)::int AS used FROM sandboxes
         WHERE org_id = ${auth.orgId} AND deleted_at IS NULL
           AND state NOT IN ('archived','archiving','unarchiving','failed-start')`),
      count(sql`
        SELECT count(*)::int AS used FROM sandboxes
         WHERE org_id = ${auth.orgId} AND deleted_at IS NULL
           AND state IN ('provisioning','starting')`),
      count(sql`
        SELECT count(*)::int AS used FROM templates
         WHERE org_id = ${auth.orgId} AND state IN ('ready','building')
           AND build_spec->>'derived_from' IS NULL`),
    ]);

    // Per-sandbox SIZE ceiling + the AGGREGATE resource pool — display-only. Pool cap
    // 0 = unlimited (enterprise) → sent as null so the UI shows "used · unlimited".
    const spec = orgSpecLimits(auth.orgId);
    const pool = orgPoolLimits(auth.orgId);
    const used = await poolUsed;
    // Sandbox count cap is DERIVED (pool ÷ per-sandbox min), not a standalone knob.
    // null = unlimited (pool unlimited on every dimension, e.g. enterprise).
    return c.json({
      tier,
      sandboxes: { used: sandboxesUsed, cap: orgMaxSandboxes(auth.orgId) },
      inflight:  { used: inflightUsed,  cap: caps.inflight },
      templates: { used: templatesUsed, cap: caps.templates },
      perSandbox: { maxCpu: spec.maxCpu, maxRamMb: spec.maxRamMb, maxDiskGb: spec.maxDiskGb },
      pool: {
        cpu:    { used: used.cpu,    cap: pool.maxTotalCpu    > 0 ? pool.maxTotalCpu    : null },
        ramMb:  { used: used.ramMb,  cap: pool.maxTotalRamMb  > 0 ? pool.maxTotalRamMb  : null },
        diskGb: { used: used.diskGb, cap: pool.maxTotalDiskGb > 0 ? pool.maxTotalDiskGb : null },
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
      const owners = await db.execute<any>(/* sql */ require('drizzle-orm').sql`
        SELECT count(*)::int AS n FROM bauth_member WHERE organization_id = ${auth.orgId} AND role = 'owner'`);
      if (Number((owners as any[])[0]?.n ?? 0) <= 1) {
        return c.json({ error: "can't remove the last owner — transfer ownership first" }, 409);
      }
    }
    await db.delete(bauthMember).where(and(
      eq(bauthMember.organizationId, auth.orgId), eq(bauthMember.userId, target),
    ));
    await audit(c, 'org.member_removed', {
      resourceType: 'user', resourceId: target, sync: true,
      metadata: { removed_role: m.role },
    });
    return c.json({ ok: true });
  })

  // Change a member's role within the active org.
  .patch('/orgs/members/:userId', async (c) => {
    const auth = c.get('auth');
    if (auth.orgRole !== 'owner') return c.json({ error: 'owner only' }, 403);
    const target = c.req.param('userId');
    const body = z.object({ role: z.enum(['owner', 'admin', 'member']) }).parse(await c.req.json());
    // Don't let the last owner demote themselves (or the only other owner) to a
    // non-owner role — that orphans the org with zero owners and no one can
    // ever manage roles/members/billing again. Mirror the DELETE last-owner guard.
    if (body.role !== 'owner') {
      const [cur] = await db.select({ role: bauthMember.role }).from(bauthMember).where(and(
        eq(bauthMember.organizationId, auth.orgId), eq(bauthMember.userId, target),
      )).limit(1);
      if (cur?.role === 'owner') {
        const owners = await db.execute<any>(/* sql */ require('drizzle-orm').sql`
          SELECT count(*)::int AS n FROM bauth_member WHERE organization_id = ${auth.orgId} AND role = 'owner'`);
        if (Number((owners as any[])[0]?.n ?? 0) <= 1) {
          return c.json({ error: "can't demote the last owner — transfer ownership first" }, 409);
        }
      }
    }
    await db.update(bauthMember).set({ role: body.role }).where(and(
      eq(bauthMember.organizationId, auth.orgId), eq(bauthMember.userId, target),
    ));
    await audit(c, 'org.member_role_updated', {
      resourceType: 'user', resourceId: target, sync: true,
      metadata: { role: body.role },
    });
    return c.json({ ok: true });
  })

  // All invites for the active org (pending AND accepted) so the dashboard can
  // render the "pending / past" list. Revoked ones are deleted, so they drop off.
  .get('/orgs/invites', async (c) => {
    const auth = c.get('auth');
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
  .get('/orgs/invites/received', async (c) => {
    const auth = c.get('auth');
    if (!auth.userId) return c.json({ error: 'user-scoped tokens only' }, 403);
    const [u] = await db.select({ email: bauthUser.email })
      .from(bauthUser).where(eq(bauthUser.id, auth.userId)).limit(1);
    if (!u) return c.json([]);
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
       WHERE lower(i.email) = ${u.email.toLowerCase()}
         AND i.status = 'pending'
         AND i.expires_at > now()
         AND NOT EXISTS (
           SELECT 1 FROM bauth_member m
            WHERE m.organization_id = i.organization_id
              AND m.user_id = ${auth.userId})
       ORDER BY i.expires_at DESC`);
    return c.json(rows as any[]);
  })

  .post('/orgs/members/invite', async (c) => {
    const auth = c.get('auth');
    if (!auth.userId) return c.json({ error: 'user-scoped tokens only' }, 403);
    if (auth.orgRole !== 'owner' && auth.orgRole !== 'admin') return c.json({ error: 'owner/admin only' }, 403);
    const body = z.object({
      email: z.string().email().transform(s => s.toLowerCase().trim()),
      role:  z.enum(['admin', 'member']).default('member'),
    }).parse(await c.req.json());

    const res = await createInvite(c, {
      orgId: auth.orgId, email: body.email, role: body.role, inviterUserId: auth.userId,
    });
    if (!res.ok) {
      if (res.code === 'already_member') {
        return c.json({ error: `${res.email} is already a member of this org`, code: 'already_member' }, 409);
      }
      // cap_reached
      return c.json({ error: `too many pending invites (max ${res.cap}) — revoke some first`, code: 'invite_cap_reached' }, 429);
    }
    return c.json({
      id: res.id, email: res.email, role: res.role, expiresAt: res.expiresAt,
      acceptUrl: res.acceptUrl, emailed: res.emailed, emailSkipped: res.emailSkipped,
      ...(res.deduped ? { deduped: true } : {}),
    });
  })

  .delete('/orgs/invites/:id', async (c) => {
    const auth = c.get('auth');
    if (auth.orgRole !== 'owner' && auth.orgRole !== 'admin') return c.json({ error: 'owner/admin only' }, 403);
    await db.delete(bauthInvitation).where(and(
      eq(bauthInvitation.id, c.req.param('id')),
      eq(bauthInvitation.organizationId, auth.orgId),
    ));
    await audit(c, 'org.invite_revoked', { resourceType: 'invite', resourceId: c.req.param('id'), sync: true });
    return c.json({ ok: true });
  })

  // Public preview — the login page shows "You were invited to <orgName>. Sign
  // in with the Google account for <email>." above the sign-in form. It hits
  // this BEFORE the visitor authenticates, so the route is unauth (see
  // PUBLIC_AUTH_PATTERNS in server.ts). Only fields the recipient already knows
  // are returned: their own email + the org name they're being invited to.
  // Absent/expired/consumed invites return valid=false with no side data so a
  // stale/leaked link doesn't leak org existence.
  .get('/orgs/invites/:id/preview', async (c) => {
    const id = c.req.param('id');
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
    const body = z.object({ code: z.string().min(1) }).parse(await c.req.json());
    const code = body.code.trim();
    const [inv] = await db.select().from(bauthInvitation).where(eq(bauthInvitation.id, code)).limit(1);
    if (!inv) return c.json({ error: 'invite not found — check the link/code' }, 404);
    if (inv.status !== 'pending') return c.json({ error: `invite already ${inv.status}` }, 409);
    if (inv.expiresAt.getTime() < Date.now()) return c.json({ error: 'invite expired — ask for a new one' }, 410);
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
    // Idempotent: if already a member, skip the insert and just mark accepted.
    const [existing] = await db.select().from(bauthMember).where(and(
      eq(bauthMember.organizationId, inv.organizationId),
      eq(bauthMember.userId, auth.userId),
    )).limit(1);
    if (!existing) {
      await db.insert(bauthMember).values({
        id: `mem_${ulid()}`, organizationId: inv.organizationId,
        userId: auth.userId, role: inv.role ?? 'member',
      });
    }
    await db.update(bauthInvitation).set({ status: 'accepted' }).where(eq(bauthInvitation.id, inv.id));
    if (auth.sessionId) {
      await db.update(bauthSession).set({ activeOrganizationId: inv.organizationId })
        .where(eq(bauthSession.id, auth.sessionId));
    }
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
    const id = c.req.param('id');
    const [inv] = await db.select().from(bauthInvitation).where(eq(bauthInvitation.id, id)).limit(1);
    if (!inv) return c.json({ error: 'invite not found' }, 404);
    if (inv.status !== 'pending') return c.json({ error: `invite already ${inv.status}` }, 409);
    const [u] = await db.select().from(bauthUser).where(eq(bauthUser.id, auth.userId)).limit(1);
    if (!u || u.email.toLowerCase() !== inv.email.toLowerCase()) {
      return c.json({ error: `this invite is for ${inv.email} — sign in as that user to decline` }, 403);
    }
    await db.update(bauthInvitation).set({ status: 'rejected' }).where(eq(bauthInvitation.id, inv.id));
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
    }).from(apiKeys).where(eq(apiKeys.orgId, auth.orgId))
      .orderBy(desc(apiKeys.createdAt));
    return c.json(rows);
  })

  // The scope model (resources + presets) so the create-key UI + docs render
  // exactly what the backend enforces — no hardcoded, driftable copy client-side.
  .get('/scopes', async (c) => {
    return c.json({ resources: SCOPE_RESOURCES, presets: SCOPE_PRESETS });
  })

  .post('/api-keys', async (c) => {
    const auth = c.get('auth');
    const body = z.object({
      name:   z.string().min(1).max(120),
      scopes: z.array(z.string()).default(['*']),
      // Optional expiry — ISO 8601 date/datetime, or null for "never". Must be
      // in the future (a past date would mint a dead key).
      expires_at: z.string().datetime({ offset: true }).nullable().optional(),
    }).parse(await c.req.json());
    let expiresAt: Date | null = null;
    if (body.expires_at) {
      expiresAt = new Date(body.expires_at);
      if (isNaN(expiresAt.getTime())) return c.json({ error: 'expires_at is not a valid date', code: 'bad_request' }, 400);
      if (expiresAt.getTime() <= Date.now()) return c.json({ error: 'expires_at must be in the future', code: 'bad_request' }, 400);
    }
    // Validate + canonicalize the resource scopes FIRST, THEN gate on the
    // canonical result. The order is load-bearing: normalizeScopes() lowercases
    // and trims, so gating on the RAW body (e.g. "HOST:*", " host:*", "Host")
    // let a case/whitespace variant slip past the case-sensitive privileged
    // check and then get stored as the canonical "host:*" — a self-service
    // escalation to cluster super-admin (authenticate() promotes host:* →
    // role='admin'). Always gate on `scopes`, never on `body.scopes`.
    let scopes: string[];
    try { scopes = normalizeScopes(body.scopes); }
    catch (e: any) { return c.json({ error: String(e?.message ?? e), code: 'bad_scope' }, 400); }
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
    // Token shape: pt_live_<8-char-prefix>_<32-char-secret>
    const id = `key_${ulid()}`;
    const pub = b32(8).toLowerCase();
    const sec = b32(32).toLowerCase();
    const token = `pt_live_${pub}_${sec}`;
    const prefix = `pt_live_${pub}`;
    const hash = await sha256Hex(token);
    await db.insert(apiKeys).values({
      id, orgId: auth.orgId, userId: auth.userId ?? null,
      prefix, hash, scopes, name: body.name, expiresAt,
    });
    // Audit credential MINT — who created which key with which scopes. The most
    // sensitive self-service action (a key is a bearer credential); committed
    // before the response (sync) so issuance can never outrun its trail.
    await audit(c, 'apikey.created', {
      resourceType: 'apikey', resourceId: id, sync: true,
      metadata: { name: body.name, scopes, expiresAt: expiresAt?.toISOString() ?? null },
    });
    // Returned exactly once — caller must save it.
    return c.json({ id, name: body.name, prefix, token, scopes, expiresAt: expiresAt?.toISOString() ?? null });
  })

  .delete('/api-keys/:id', async (c) => {
    const auth = c.get('auth');
    const keyId = c.req.param('id');
    await db.update(apiKeys).set({ revokedAt: new Date() }).where(and(
      eq(apiKeys.id, keyId),
      eq(apiKeys.orgId, auth.orgId),
    ));
    // Audit credential REVOKE — a revoked key that an attacker re-enabled, or a
    // surprise revocation locking out a service, both need a trail.
    await audit(c, 'apikey.revoked', { resourceType: 'apikey', resourceId: keyId, sync: true });
    return c.json({ ok: true });
  });
