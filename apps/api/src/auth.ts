// Auth middleware. Three credential paths, in priority order:
//
//   1. Better Auth session  (cookie `pt.session_token` OR Authorization:
//                            Bearer <session-token>) — set by /api/auth/sign-in/*
//   2. API key header       (`Authorization: Bearer pt_live_…`) — minted
//                            via the api-keys route (programmatic clients)
//   3. ADMIN_TOKEN env      — ops super-admin bypass; refuses to use the
//                            dev default in PT_PRODUCTION mode.
//   4. Host bootstrap token (`htok_…`) — single-use, short-lived, lets a
//                            fresh sandbox host self-register without
//                            SSH-pasting ADMIN_TOKEN into systemd.
//
// AuthCtx flows into every Hono handler via `c.get('auth')`. It carries the
// active org id (so list/create endpoints can scope), the user id (when
// present), and a coarse role — `admin` for super-admin, `org` for everyone
// else. Per-org role (owner/admin/member) lives in `orgRole`.

import { db } from './db/client';
import { apiKeys, hostBootstrapTokens, auditEvents } from './db/schema';
import { bauthMember, bauthSession } from './auth/schema';
import { eq, and, isNull } from 'drizzle-orm';
import { sha256Hex } from './crypto';
import { ulid } from 'ulid';
import { timingSafeEqual } from 'node:crypto';

// Constant-time string compare — avoids leaking how many leading bytes matched
// via response timing (relevant for the static ADMIN_TOKEN, which is compared
// directly against attacker-supplied input). The length check is not itself
// constant-time, but token lengths are not secret.
function ctEq(a: string, b: string): boolean {
  const ba = Buffer.from(a), bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

const DEFAULT_ADMIN_TOKEN = 'dev_admin_token_change_me';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? DEFAULT_ADMIN_TOKEN;
if (process.env.PT_PRODUCTION === '1' && ADMIN_TOKEN === DEFAULT_ADMIN_TOKEN) {
  throw new Error('refusing to start: ADMIN_TOKEN is the dev default but PT_PRODUCTION=1 — generate a real token (openssl rand -hex 32) and set it in the systemd unit');
}

// admin org id is resolved from bauth_organization. We pick the row tagged
// metadata.system='admin' if present, else first by created_at (legacy admin
// org migrated from the old `orgs` table keeps its name='admin'). One cached
// lookup per process boot.
let cachedAdminOrgId: string | null = null;
export async function getAdminOrgId(): Promise<string> {
  if (cachedAdminOrgId) return cachedAdminOrgId;
  const { bauthOrganization } = await import('./auth/schema');
  const [org] = await db.select({ id: bauthOrganization.id }).from(bauthOrganization)
    .where(eq(bauthOrganization.name, 'admin')).limit(1);
  if (!org) {
    // No admin org yet — every fresh deployment needs one. The host-agent
    // registers using a bootstrap token but its actions go into the admin
    // org's audit_events / billing_events rows. Create on demand.
    const { ulid } = await import('ulid');
    const id = `org_${ulid()}`;
    await db.insert(bauthOrganization).values({ id, name: 'admin', slug: `admin-${ulid().slice(-6).toLowerCase()}` });
    cachedAdminOrgId = id;
    return id;
  }
  cachedAdminOrgId = org.id;
  return org.id;
}

// Throttle for the "touch a timestamp" UPDATEs that fire on every authed
// request. apiKey.lastUsedAt is a UX hint — accurate to the minute is plenty.
// Without throttle, a hot key (e.g. an SDK hitting /v1/sandboxes 100×/sec)
// generates 100 UPDATEs/sec on the same row; we showed up in pg_stat_statements
// top-10 before.
//
// Eviction: keys that haven't been seen in 30 min are dropped. Without this,
// the map grew monotonically at ~10k keys per active rotation cycle. The
// sweep is cheap (single Map iteration every 5 min) and .unref() so it
// doesn't keep the process alive during a graceful shutdown.
const lastTouched = new Map<string, number>();
const LAST_TOUCH_TTL_MS = 60_000;
const LAST_TOUCH_IDLE_EVICT_MS = 30 * 60_000;
setInterval(() => {
  const cutoff = Date.now() - LAST_TOUCH_IDLE_EVICT_MS;
  for (const [k, v] of lastTouched) if (v < cutoff) lastTouched.delete(k);
}, 5 * 60_000).unref();
function shouldTouch(key: string): boolean {
  const now = Date.now();
  const prev = lastTouched.get(key) ?? 0;
  if (now - prev < LAST_TOUCH_TTL_MS) return false;
  lastTouched.set(key, now);
  return true;
}

export type AuthCtx = {
  orgId: string;
  apiKeyId: string | null;
  userId?: string;
  sessionId?: string;
  role: 'admin' | 'org';
  orgRole?: 'owner' | 'admin' | 'member';
  // API-key permission scopes (see scopes.ts). Set ONLY for user-minted
  // pt_live_ keys; undefined for sessions / ADMIN_TOKEN / host keys, which are
  // unscoped (full access). '*' also means full access. The scope gate in
  // server.ts enforces these on the resource route groups.
  scopes?: string[];
  // For host-bound keys (name `host:<id>`): the host this credential belongs to.
  // The /internal/hosts/:id/* handlers assert this matches the URL :id so one
  // host's key can't act as another host. Undefined for ADMIN_TOKEN / non-host
  // keys (they bypass the check). Parsed fail-OPEN: if the name doesn't match
  // the `host:<id>` shape we leave it undefined rather than risk a false 403.
  hostId?: string;
  // Set when a platform admin is impersonating this session's user (better-auth
  // admin plugin stamps bauth_session.impersonated_by). Audit rows written
  // during impersonation carry it in metadata so "who really did this" is
  // answerable per-row, not just by bracketing start/stop events.
  impersonatedBy?: string;
};

export async function authenticate(token: string | undefined): Promise<AuthCtx | null> {
  if (!token) return null;
  // Host bootstrap tokens (`htok_…`). Single-use, short-lived, minted by an
  // admin so a new sandbox host can self-register without the operator
  // SSHing in to paste ADMIN_TOKEN into systemd.
  if (token.startsWith('htok_')) {
    const tokenHash = await sha256Hex(token);
    const [row] = await db.select().from(hostBootstrapTokens).where(eq(hostBootstrapTokens.tokenHash, tokenHash)).limit(1);
    if (!row || row.usedAt || row.expiresAt.getTime() < Date.now()) return null;
    return { orgId: await getAdminOrgId(), apiKeyId: `bootstrap:${row.id}`, role: 'admin' };
  }
  if (ctEq(token, ADMIN_TOKEN)) {
    return { orgId: await getAdminOrgId(), apiKeyId: null, role: 'admin' };
  }
  // Token shape: `pt_live_<base32-public>_<base32-secret>`. Prefix is the
  // public part — split on the SECOND underscore to handle variable widths.
  const u2 = token.indexOf('_', token.indexOf('_') + 1);
  const u3 = u2 > 0 ? token.indexOf('_', u2 + 1) : -1;
  const prefix = u3 > 0 ? token.substring(0, u3) : '';
  if (prefix.startsWith('pt_live_')) {
    const [key] = await db.select().from(apiKeys).where(and(eq(apiKeys.prefix, prefix), isNull(apiKeys.revokedAt))).limit(1);
    if (!key) return null;
    const hash = await sha256Hex(token);
    if (!ctEq(hash, key.hash)) return null;
    // Expiry: an expired key authenticates as nobody (401), same as revoked.
    // NULL expires_at = never expires (every legacy key).
    if (key.expiresAt && key.expiresAt.getTime() <= Date.now()) return null;
    if (shouldTouch('key:' + key.id)) {
      db.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, key.id))
        .execute().catch(() => {});  // UX hint, not load-bearing
    }
    // If this key was minted by a user, surface their org-role.
    let orgRole: AuthCtx['orgRole'];
    if (key.userId) {
      const [m] = await db.select().from(bauthMember).where(and(
        eq(bauthMember.organizationId, key.orgId),
        eq(bauthMember.userId, key.userId),
      )).limit(1);
      orgRole = m?.role as AuthCtx['orgRole'];
    }
    // Host-bound keys (minted by /register when authed by a bootstrap token,
    // scoped to ['host:*']) carry admin role — they hit the same internal
    // /commands/poll, /heartbeat, /complete handlers the CP-local host-agent
    // does. Without admin role those endpoints return 403 and the host
    // can't drain its command queue.
    const scopes = (key.scopes ?? []) as string[];
    const isHostKey = scopes.includes('host:*') || scopes.includes('host');
    // Host keys are minted with name `host:<id>` (hosts.ts /register). Derive
    // the bound host id so the /internal/hosts/:id/* handlers can pin it.
    // Fail-open: only set when the name parses cleanly to a host id.
    const hostId = isHostKey ? (/^host:(.+)$/.exec(key.name ?? '')?.[1] || undefined) : undefined;
    return {
      orgId: key.orgId,
      apiKeyId: key.id,
      userId: key.userId ?? undefined,
      role: isHostKey ? 'admin' : 'org',
      orgRole,
      hostId,
      // Only non-host org keys carry an enforceable scope set. Host keys are
      // admin (bypass the gate); default missing scopes to '*' for safety.
      scopes: isHostKey ? undefined : (scopes.length ? scopes : ['*']),
    };
  }
  return null;
}

// Throttled audit log for ADMIN_TOKEN. Ops automation (chaos tests, warm-pool
// refills, panel polling) hits this path at >1 RPS sustained — one row per
// call would dominate audit_events and bloat the table. Throttle by
// (ip, route-prefix) so each ops script logs once a minute per route group,
// which is plenty for incident forensics ("which IPs used ADMIN_TOKEN today
// against which surface?") without burying the signal.
//
// Eviction strategy: a periodic sweep clears entries older than the TTL.
// We do NOT inline-evict on insert — the prior `[...entries].sort()` was
// O(n log n) inside the auth hot path; the same key gets re-touched every
// minute so the sweep keeps the table at steady-state automatically. Map
// is capped at 256 keys as a belt-and-suspenders guard against a flood of
// unique (ip, route) pairs in a single tick — eviction then picks ONE
// arbitrary stale entry to free a slot (single iteration, O(n)).
const adminTokenAuditTouch = new Map<string, number>();
const ADMIN_TOKEN_AUDIT_TTL_MS = 60_000;
setInterval(() => {
  const cutoff = Date.now() - ADMIN_TOKEN_AUDIT_TTL_MS;
  for (const [k, v] of adminTokenAuditTouch) if (v < cutoff) adminTokenAuditTouch.delete(k);
}, ADMIN_TOKEN_AUDIT_TTL_MS).unref();
function logAdminTokenUse(req: Request | undefined): void {
  if (!req) return;
  const ip = req.headers.get('x-pt-peer-ip')
    ?? req.headers.get('cf-connecting-ip')
    ?? req.headers.get('x-real-ip')
    ?? 'unknown';
  // Route prefix only — `/v1/sandboxes/sbx_…/exec` collapses to
  // `/v1/sandboxes` so the audit bucket doesn't explode per sandbox id.
  let routePrefix = 'unknown';
  try {
    const path = new URL(req.url).pathname;
    const segs = path.split('/').filter(Boolean);
    routePrefix = '/' + segs.slice(0, 2).join('/');
  } catch { /* leave as 'unknown' */ }
  const key = `${ip}|${routePrefix}`;
  const now = Date.now();
  const last = adminTokenAuditTouch.get(key) ?? 0;
  if (now - last < ADMIN_TOKEN_AUDIT_TTL_MS) return;
  adminTokenAuditTouch.set(key, now);
  // Belt-and-suspenders cap. O(n) single-pass to find one stale or oldest
  // entry — no sort, no array materialization. Fires only when a burst of
  // unique callers outpaces the periodic sweep.
  if (adminTokenAuditTouch.size > 256) {
    const cutoff = now - ADMIN_TOKEN_AUDIT_TTL_MS;
    let oldestKey: string | undefined;
    let oldestTs = Infinity;
    for (const [k, v] of adminTokenAuditTouch) {
      if (v < cutoff) { oldestKey = k; break; }
      if (v < oldestTs) { oldestTs = v; oldestKey = k; }
    }
    if (oldestKey) adminTokenAuditTouch.delete(oldestKey);
  }
  // Fire-and-forget; we can't (and shouldn't) block auth on an audit row.
  getAdminOrgId().then((orgId) =>
    db.insert(auditEvents).values({
      id: `aud_${ulid()}`,
      orgId,
      apiKeyId: null,
      action: 'auth.admin_token_used',
      resourceType: 'auth',
      resourceId: null,
      metadata: { routePrefix, method: req.method },
      ip,
      actorType: 'admin_token',
      status: 'ok',
    }),
  ).catch(() => {});
}

// authenticateRequest is the single entry-point the middleware uses. It tries
// (in priority): Bearer token → Better Auth session (cookie or bearer) →
// nothing. Returns null if no path resolves to a valid AuthCtx.
export async function authenticateRequest(authHeader: string | undefined, _cookieHeader: string | undefined, rawReq?: Request): Promise<AuthCtx | null> {
  // Bearer first — programmatic clients always set this even when a browser
  // cookie is also present.
  const bearer = authHeader?.startsWith('Bearer ') ? authHeader.substring(7).trim() : undefined;
  if (bearer) {
    const a = await authenticate(bearer);
    if (a) {
      // ADMIN_TOKEN bypasses orgScope and has cross-tenant reach; record
      // its use so an incident responder can answer "which IP did what
      // with ADMIN_TOKEN today?" without scrubbing access logs.
      if (bearer === ADMIN_TOKEN) logAdminTokenUse(rawReq);
      return a;
    }
  }
  // Better Auth session (cookie). Falls through to the bearer path if the
  // header doesn't carry one we recognise.
  if (rawReq) {
    const ba = await authBetterAuth(rawReq);
    if (ba) return ba;
  }
  return null;
}

// Better Auth session resolver. Reads the session via auth.api.getSession()
// — same call the library exposes to its own handlers. Maps the Better Auth
// session shape to our AuthCtx so every existing route stays untouched.
async function authBetterAuth(req: Request): Promise<AuthCtx | null> {
  try {
    const { auth } = await import('./auth/index');
    const sess = await auth.api.getSession({ headers: req.headers });
    if (!sess?.user) return null;
    const user = sess.user as any;
    const session = sess.session as any;
    // getSession() can serve a cookie-cached session (cookieCache, 30s TTL in
    // auth/index.ts) whose activeOrganizationId is STALE for up to 30s after an
    // org switch — making the switcher look broken (the dropdown AND every
    // org-scoped read stay on the old org). Read the authoritative active org
    // straight from bauth_session, where /orgs/switch writes it synchronously,
    // so a switch reflects on the very next request. One indexed PK lookup.
    let resolvedOrgId = session.activeOrganizationId as string | null;
    let impersonatedBy: string | undefined = (session.impersonatedBy as string | null) ?? undefined;
    if (session.id) {
      const [fresh] = await db.select({
        activeOrganizationId: bauthSession.activeOrganizationId,
        impersonatedBy: bauthSession.impersonatedBy,
      }).from(bauthSession).where(eq(bauthSession.id, session.id)).limit(1);
      if (fresh) {
        resolvedOrgId = fresh.activeOrganizationId;
        impersonatedBy = fresh.impersonatedBy ?? undefined;
      }
    }
    let orgRole: AuthCtx['orgRole'] | undefined;
    if (resolvedOrgId) {
      const [m] = await db.select().from(bauthMember).where(and(
        eq(bauthMember.organizationId, resolvedOrgId),
        eq(bauthMember.userId, user.id),
      )).limit(1);
      orgRole = m?.role as AuthCtx['orgRole'];
    }
    if (!orgRole) {
      // No active org OR user lost membership in their previously-active
      // org. Fall back to their first remaining membership so they don't
      // 401 the entire dashboard while we figure out which org to scope to.
      const [m] = await db.select().from(bauthMember).where(eq(bauthMember.userId, user.id)).limit(1);
      if (m) { resolvedOrgId = m.organizationId; orgRole = m.role as AuthCtx['orgRole']; }
    }
    if (!resolvedOrgId) return null;
    const role: 'admin' | 'org' = user.role === 'admin' ? 'admin' : 'org';
    return { orgId: resolvedOrgId, apiKeyId: null, userId: user.id, sessionId: session.id, role, orgRole, impersonatedBy };
  } catch (e: any) {
    if (process.env.PT_AUTH_DEBUG === '1') console.warn('[bauth] getSession err:', e?.message);
    return null;
  }
}
