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
import { dbGlobal } from './db/global';
import { apiKeys, hostBootstrapTokens, cacheNodeBootstrapTokens, storageNodeBootstrapTokens, auditEvents } from './db/schema';
import { bauthMember, bauthOAuthClient, bauthSession } from './auth/schema';
import { eq, and, isNull, asc, sql, gt } from 'drizzle-orm';
import { oauthProviderResourceClient } from '@better-auth/oauth-provider/resource-client';
import { sha256Hex } from './crypto';
import { cached, cachedPositive, evict, evictPrefix, authCacheKey, TTL_SESSION_MS, SESSION_CACHE_ENABLED } from './authCache';
import { ulid } from 'ulid';
import { timingSafeEqual } from 'node:crypto';
import { withAuthSlot, AuthUnavailableError, type AuthLane } from './authSemaphore';
import { isInfrastructureDbError } from './dbErrors';
import { oauthIssuer, oauthResource, platinumScopesFromOAuth } from './oauth';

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

// The admin org owns the host-agent's api key (hosts.ts mints it there),
// every ADMIN_TOKEN-created resource, and the admin-token audit trail — so
// which bauth_organization row wins is a security decision, not a detail.
//
// Resolution order, highest priority first:
//   1. PT_ADMIN_ORG_ID — explicit operator pin. A value naming no row throws
//      loudly rather than silently falling through to a heuristic.
//   2. metadata->>'system' = 'admin' — the authoritative tag, applied by
//      apps/api/migrations/2026-07-23-admin-org-system-tag.sql (which also adds
//      a partial unique index so a second tagged row cannot exist).
//   3. name = 'admin', oldest row first — legacy fallback, READ ONLY. `name`
//      is user-writable and has no unique constraint, so it is never trusted
//      beyond a deterministic ordering, and this path never writes the tag.
//   4. Nothing matched at all: create one, tagged at birth, serialized behind
//      a transaction-scoped advisory lock.
//
// The answer is cached for the life of the process (and never cached on error),
// so a change to the tag needs a CP restart to take effect.
let cachedAdminOrgId: string | null = null;
let warnedLegacyAdminOrg = false;

type BauthOrgTable = (typeof import('./auth/schema'))['bauthOrganization'];
// `runner` is either `db` or a transaction handle — both expose .select().
type Runner = Pick<typeof db, 'select'>;

async function selectTaggedAdminOrg(runner: Runner, t: BauthOrgTable): Promise<string | null> {
  const [row] = await runner.select({ id: t.id }).from(t)
    .where(sql`${t.metadata}->>'system' = 'admin'`)
    // id ASC is load-bearing: created_at defaults to now() and can collide.
    .orderBy(asc(t.createdAt), asc(t.id)).limit(1);
  return row?.id ?? null;
}

async function selectLegacyAdminOrg(runner: Runner, t: BauthOrgTable): Promise<string | null> {
  const [row] = await runner.select({ id: t.id }).from(t)
    .where(eq(t.name, 'admin'))
    .orderBy(asc(t.createdAt), asc(t.id)).limit(1);
  return row?.id ?? null;
}

export async function getAdminOrgId(): Promise<string> {
  if (cachedAdminOrgId) return cachedAdminOrgId;
  const { bauthOrganization } = await import('./auth/schema');

  const pinned = process.env.PT_ADMIN_ORG_ID?.trim();
  if (pinned) {
    const [row] = await db.select({ id: bauthOrganization.id }).from(bauthOrganization)
      .where(eq(bauthOrganization.id, pinned)).limit(1);
    if (!row) {
      throw new Error(`PT_ADMIN_ORG_ID=${pinned} is set but no bauth_organization row has that id — fix the env var in the CP unit or unset it`);
    }
    cachedAdminOrgId = row.id;
    return row.id;
  }

  const tagged = await selectTaggedAdminOrg(db, bauthOrganization);
  if (tagged) { cachedAdminOrgId = tagged; return tagged; }

  const legacy = await selectLegacyAdminOrg(db, bauthOrganization);
  if (legacy) {
    if (!warnedLegacyAdminOrg) {
      warnedLegacyAdminOrg = true;
      console.warn('[auth] admin org resolved by legacy name lookup — apply apps/api/migrations/2026-07-23-admin-org-system-tag.sql to make this deterministic');
    }
    cachedAdminOrgId = legacy;
    return legacy;
  }

  // No candidate at all — every fresh deployment needs one. The host-agent
  // registers with a bootstrap token but its actions land in the admin org's
  // audit_events / billing_events rows. Create on demand, serialized so two
  // CP processes racing the first host registration cannot both insert. The
  // lock must be xact-scoped: a session lock leaks behind the transaction
  // pooler, and a bare execute outside a transaction self-releases at once.
  const created = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('pt:admin_org'))`);
    const t = await selectTaggedAdminOrg(tx as unknown as Runner, bauthOrganization);
    if (t) return t;
    const l = await selectLegacyAdminOrg(tx as unknown as Runner, bauthOrganization);
    if (l) return l;
    const id = `org_${ulid()}`;
    await tx.insert(bauthOrganization).values({
      id,
      name: 'admin',
      slug: `admin-${ulid().slice(-6).toLowerCase()}`,
      // drizzle's jsonb column stringifies once, so this persists as a real
      // jsonb object that metadata->>'system' can read.
      metadata: { system: 'admin' },
    });
    return id;
  });
  cachedAdminOrgId = created;
  return created;
}

/** Test-only: drop the per-process memo so a suite can exercise the resolver more than once. */
export function __resetAdminOrgCacheForTests(): void {
  cachedAdminOrgId = null;
  warnedLegacyAdminOrg = false;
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
  // Coarse platform role.
  //   'admin' — real operator: ADMIN_TOKEN, or a better-auth user with
  //             user.role='admin'. Unlocks every admin gate.
  //   'host'  — a machine credential belonging to ONE data-plane host (a
  //             `host:*`-scoped key, or a single-use `htok_` bootstrap token).
  //             It is NOT an operator: it is confined to the host-agent's own
  //             endpoints by requireHostConfinement (hostConfinement.ts) and
  //             fails every `role === 'admin'` gate in the codebase.
  //   'org'   — everyone else.
  // 'host' exists precisely so the ~68 `role === 'admin'` checks fail CLOSED
  // for a stolen host key without each one needing to remember `&& !hostId`.
  //   'storage' — a machine credential belonging to ONE storage node (a
  //             `storage:*`-scoped key bound to api_keys.storage_node_id, or a
  //             single-use `stok_` enrollment token). Same posture as 'cache':
  //             confined by storageConfinement, fails every admin gate.
  role: 'admin' | 'host' | 'cache' | 'storage' | 'org';
  orgRole?: 'owner' | 'admin' | 'member';
  // API-key permission scopes (see scopes.ts). Set for user-minted pt_live_
  // keys AND for host keys (which carry their literal ['host:*'], matching no
  // /v1 resource, so the scope gate denies them rather than short-circuiting
  // on `undefined`). Undefined only for sessions / ADMIN_TOKEN, which are
  // unscoped (full access). '*' also means full access. The scope gate in
  // server.ts enforces these on the resource route groups.
  scopes?: string[];
  // For host-bound keys (name `host:<id>`): the host this credential belongs to.
  // The /internal/hosts/:id/* handlers assert this matches the URL :id so one
  // host's key can't act as another host. Undefined for ADMIN_TOKEN / non-host
  // keys (they bypass the check). Parsed fail-OPEN: if the name doesn't match
  // the `host:<id>` shape we leave it undefined rather than risk a false 403.
  //
  // NOTE: hostId is NOT the flag to test for "is this a host credential" —
  // it is absent for bootstrap tokens and for a host key whose name failed to
  // parse. Test `role === 'host'`, which is derived fail-CLOSED from scopes.
  hostId?: string;
  // Provenance for hostId. Only 'binding' is a cryptographically authenticated
  // machine identity: api_keys.host_id is stamped at registration and protected
  // by its FK. 'legacy-name' keeps old host routes working for pre-migration
  // rows, but must not be used to narrow a destructive/reclamation decision.
  hostIdSource?: 'binding' | 'legacy-name';
  // Structural identity for a `cache:*` machine credential. Never inferred
  // from a display name; registration stamps api_keys.cache_node_id once.
  cacheNodeId?: string;
  // Structural identity for a `storage:*` machine credential, on the same
  // terms: stamped once by /internal/storage-nodes/register, never derived
  // from `name`, and the thing the heartbeat route pins a beat to so one
  // node's key cannot report as another's.
  storageNodeId?: string;
  // Set when a platform admin is impersonating this session's user (better-auth
  // admin plugin stamps bauth_session.impersonated_by). Audit rows written
  // during impersonation carry it in metadata so "who really did this" is
  // answerable per-row, not just by bracketing start/stop events.
  impersonatedBy?: string;
};

/**
 * Verify a raw credential.
 *
 * The DB work is wrapped in a concurrency lane (authSemaphore.ts). Every
 * unauthenticated request costs at least one indexed lookup here, so without a
 * cap a flood fills the connection pool with auth work and starves everything
 * else. When the lane is saturated this THROWS AuthOverloadedError, which the
 * boundaries map to 503; it never returns null, because "overloaded" and "no
 * such credential" must not be the same answer.
 *
 * `laneHint` picks which lane pays. Bootstrap tokens are always host traffic.
 * Otherwise the caller passes 'internal' for /internal/* so host-agent auth has
 * capacity reserved away from a /v1 flood. Note the hint is derived from an
 * attacker-selectable path, so the reservation bounds accidental starvation
 * (a runaway SDK, a scanner) rather than a targeted attack.
 */
export async function authenticate(token: string | undefined, laneHint: AuthLane = 'user'): Promise<AuthCtx | null> {
  if (!token) return null;
  const lane: AuthLane = (token.startsWith('htok_') || token.startsWith('ctok_') || token.startsWith('stok_'))
    ? 'internal' : laneHint;
  return withAuthSlot(lane, () => authenticateInner(token));
}

/**
 * WHY A BOOTSTRAP TOKEN WAS REFUSED, for the operator staring at a crash-loop.
 *
 * A host bootstrap token is single-use and short-lived, and authenticateInner
 * collapses unknown / already-used / expired into one `null`, which the auth
 * middleware renders as a bare `401 unauthorized`. That is the entire message a
 * host-agent gets, and it prints it once per restart forever:
 *
 *   ALERT where=register err=status=401 body={"error":"unauthorized"}
 *
 * There IS a good message for this — bootstrapClaimDenied's 409 names the
 * revoke-and-reinstall path — but it lives in the /register HANDLER, and a token
 * that cannot authenticate never reaches a handler. Seen on a real host whose
 * api-key file was gone and whose install token had long since been used: an
 * unbounded restart loop with nothing anywhere saying "mint a new token".
 *
 * IT HOLDS AN AUTH SLOT, like every other credential lookup. This is a second
 * database round trip on a path an unauthenticated caller controls, so running
 * it outside withAuthSlot would let refused bootstrap traffic create auth-lane
 * database work the limiter never counted — the limiter exists precisely to stop
 * authentication crowding the shared pool. Bootstrap tokens take the 'internal'
 * lane, matching authenticate().
 *
 * Distinguishing the three answers does not weaken anything: all of them require
 * the caller to already hold the exact token, a 128-bit secret, so knowing it is
 * spent tells an attacker who has it nothing they could not learn by using it.
 * Ordinary api keys are deliberately NOT described — those are guessable in a way
 * this is not, and they keep the generic 401.
 */
export type BootstrapRejection = { reason: 'unknown' | 'used' | 'expired'; hint: string };

export async function classifyBootstrapToken(token: string): Promise<BootstrapRejection | null> {
  if (!token.startsWith('htok_')) return null;
  return withAuthSlot('internal', async () => {
    let row: { usedAt: Date | null; expiresAt: Date } | undefined;
    try {
      const tokenHash = await sha256Hex(token);
      [row] = await db.select({ usedAt: hostBootstrapTokens.usedAt, expiresAt: hostBootstrapTokens.expiresAt })
        .from(hostBootstrapTokens).where(eq(hostBootstrapTokens.tokenHash, tokenHash)).limit(1);
    } catch {
      return null;                     // a lookup failure must not invent a reason
    }
    if (!row) {
      return { reason: 'unknown' as const, hint: 'this bootstrap token is not recognised — mint a fresh one from the admin panel (Hosts → Add host) and re-run the installer' };
    }
    if (row.usedAt) {
      return { reason: 'used' as const, hint: 'this bootstrap token was already used to register a host and is single-use. If this host lost its credential, revoke its api key (or delete the host) and re-run the installer with a NEW token from Hosts → Add host' };
    }
    if (row.expiresAt.getTime() < Date.now()) {
      return { reason: 'expired' as const, hint: `this bootstrap token expired at ${row.expiresAt.toISOString()} — mint a fresh one from Hosts → Add host and re-run the installer` };
    }
    return null;                        // valid; the refusal came from somewhere else
  });
}

async function authenticateInner(token: string): Promise<AuthCtx | null> {
  // Host bootstrap tokens (`htok_…`). Single-use, short-lived, minted by an
  // admin so a new sandbox host can self-register without the operator
  // SSHing in to paste ADMIN_TOKEN into systemd.
  if (token.startsWith('htok_')) {
    const tokenHash = await sha256Hex(token);
    const [row] = await db.select().from(hostBootstrapTokens).where(eq(hostBootstrapTokens.tokenHash, tokenHash)).limit(1);
    if (!row || row.usedAt || row.expiresAt.getTime() < Date.now()) return null;
    // role 'host', NOT 'admin': a bootstrap token only ever needs /register and
    // /vsock-cert. It used to be a full super-admin for its TTL, so a token
    // captured off the install command line (it rides in a curl|bash URL) was
    // an operator credential. Confined by requireHostConfinement like any host.
    return { orgId: await getAdminOrgId(), apiKeyId: `bootstrap:${row.id}`, role: 'host' };
  }
  // Cache-node enrollment credentials are distinct from host bootstrap
  // credentials. They can call only the cache registration route (enforced by
  // cacheConfinement) and carry the pre-allocated node id from the hashed row.
  if (token.startsWith('ctok_')) {
    // Minted tokens are exactly ctok_ + 39 Crockford-base32 characters. Reject
    // malformed/oversized attacker input before hashing or touching Postgres.
    if (!/^ctok_[0-9a-hjkmnp-tv-z]{39}$/i.test(token)) return null;
    const tokenHash = await sha256Hex(token);
    const [row] = await db.select().from(cacheNodeBootstrapTokens)
      .where(eq(cacheNodeBootstrapTokens.tokenHash, tokenHash)).limit(1);
    if (!row || row.usedAt || row.expiresAt.getTime() < Date.now()) return null;
    return {
      orgId: await getAdminOrgId(),
      apiKeyId: `bootstrap-cache:${row.id}`,
      role: 'cache',
      scopes: ['cache:*'],
      cacheNodeId: row.nodeId,
    };
  }
  // Storage-node enrollment credentials. Same construction as `ctok_` above,
  // deliberately duplicated rather than factored into a shared helper: the two
  // fleets have separate tables, separate confinement allow-lists and separate
  // roles precisely so that a change to one cannot silently widen the other,
  // and a shared helper would put them back on one code path.
  if (token.startsWith('stok_')) {
    // Minted tokens are exactly stok_ + 39 Crockford-base32 characters. Reject
    // malformed/oversized attacker input before hashing or touching Postgres.
    if (!/^stok_[0-9a-hjkmnp-tv-z]{39}$/i.test(token)) return null;
    const tokenHash = await sha256Hex(token);
    const [row] = await db.select().from(storageNodeBootstrapTokens)
      .where(eq(storageNodeBootstrapTokens.tokenHash, tokenHash)).limit(1);
    if (!row || row.usedAt || row.expiresAt.getTime() < Date.now()) return null;
    return {
      orgId: await getAdminOrgId(),
      apiKeyId: `bootstrap-storage:${row.id}`,
      role: 'storage',
      scopes: ['storage:*'],
      storageNodeId: row.nodeId,
    };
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
    // Cached on the PREFIX (the public half of the token). The row — hash
    // included — is what is cached, never a verdict: the sha256 + ctEq below
    // still runs on every request, so a hit is a full credential check. See
    // authCache.ts note 1. Revocation evicts this key directly, so the TTL only
    // ever covers a change made by a DIFFERENT process.
    const key = await cached(authCacheKey.apiKey(prefix), async () => {
      const [row] = await db.select().from(apiKeys)
        .where(and(eq(apiKeys.prefix, prefix), isNull(apiKeys.revokedAt))).limit(1);
      return row ?? null;
    });
    if (!key) return null;
    const hash = await sha256Hex(token);
    if (!ctEq(hash, key.hash)) return null;
    // Expiry: an expired key authenticates as nobody (401), same as revoked.
    // NULL expires_at = never expires (every legacy key).
    if (key.expiresAt && key.expiresAt.getTime() <= Date.now()) return null;
    // A user-attributed key is valid only while its creator is still a member
    // of the key's org. Member removal used to leave every key they minted
    // usable indefinitely; the optional orgRole below then failed open.
    let orgRole: AuthCtx['orgRole'];
    if (key.userId) {
      const m = await cached(authCacheKey.member(key.orgId, key.userId), async () => {
        const [row] = await db.select().from(bauthMember).where(and(
          eq(bauthMember.organizationId, key.orgId!),
          eq(bauthMember.userId, key.userId!),
        )).limit(1);
        return row ?? null;
      });
      if (!m) return null;
      orgRole = m.role as AuthCtx['orgRole'];
    }
    if (shouldTouch('key:' + key.id)) {
      dbGlobal.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, key.id))
        .execute().catch(() => {});  // UX hint, not load-bearing
    }
    // Host-bound keys (minted by /register when authed by a bootstrap token,
    // scoped to ['host:*']) carry the dedicated 'host' role — enough to pass
    // the /internal/* gate so the agent can drain its command queue, and
    // nothing more. They previously carried role 'admin', which made a key
    // read off a data-plane box (0600, but one guest→host escape away)
    // operationally equivalent to ADMIN_TOKEN: cross-tenant orgScope, exec
    // into any org's sandbox, drain/delete the fleet, mint bootstrap tokens.
    const scopes = (key.scopes ?? []) as string[];
    const isHostKey = scopes.includes('host:*') || scopes.includes('host');
    const hasCacheScope = scopes.includes('cache:*') || scopes.includes('cache');
    const hasStorageScope = scopes.includes('storage:*') || scopes.includes('storage');
    // A cache or storage role is granted only by BOTH the structural DB binding
    // and its machine scope. A user-created key labelled/scoped "storage"
    // cannot turn itself into a storage node, and a key carrying the binding
    // without the scope is a half-written row rather than a credential.
    const isCacheKey = hasCacheScope && !!key.cacheNodeId;
    const isStorageKey = hasStorageScope && !!key.storageNodeId;
    // AT MOST ONE machine binding, enforced here as well as by the
    // api_keys_one_machine_binding_ck CHECK. The CHECK cannot describe rows
    // written before it existed, and this is the gate that decides what a
    // credential IS — so it fails closed independently rather than trusting a
    // constraint added by an expand-only migration.
    const bindings = [key.hostId, key.cacheNodeId, key.storageNodeId].filter(Boolean).length;
    if (bindings > 1) return null;
    if ((isHostKey && isCacheKey) || (isHostKey && isStorageKey) || (isCacheKey && isStorageKey)) return null;
    if ((!!key.cacheNodeId && !hasCacheScope) || (!!key.storageNodeId && !hasStorageScope)) return null;
    // Bound host id, so the /internal/hosts/:id/* handlers can pin the
    // credential to one host. `api_keys.host_id` is the real binding: it is
    // stamped once at mint time by /internal/hosts/register and nothing
    // renames it. The `name`-regex below is ONLY a fallback for keys minted
    // before that column existed (the 0034 migration backfills the ones it
    // can reach; a key whose name was edited since minting cannot be). `name`
    // is free text a client may set, so the fallback is deliberately last and
    // still gated on the key carrying a host scope.
    // Fail-open on shape: an unparseable name leaves hostId undefined rather
    // than risking a false 403 — role 'host' (derived from scopes, above) is
    // the fail-CLOSED half of this pair.
    const boundHostId = isHostKey ? (key.hostId || undefined) : undefined;
    const legacyHostId = isHostKey && !boundHostId
      ? (/^host:(.+)$/.exec(key.name ?? '')?.[1] || undefined)
      : undefined;
    const hostId = boundHostId ?? legacyHostId;
    return {
      orgId: key.orgId,
      apiKeyId: key.id,
      userId: key.userId ?? undefined,
      role: isHostKey ? 'host' : isCacheKey ? 'cache' : isStorageKey ? 'storage' : 'org',
      orgRole,
      hostId,
      hostIdSource: boundHostId ? 'binding' : legacyHostId ? 'legacy-name' : undefined,
      cacheNodeId: isCacheKey ? key.cacheNodeId! : undefined,
      storageNodeId: isStorageKey ? key.storageNodeId! : undefined,
      // Host keys keep their literal ['host:*'] rather than `undefined`. The
      // scope gate (server.ts) and terminalScopeAllowed/compat dispatch both
      // treat a non-array `scopes` as "unscoped ⇒ full access", so handing a
      // host key `undefined` would re-open the very surfaces the 'host' role
      // closes. 'host:*' matches no /v1 resource, so those gates deny.
      scopes: isHostKey
        ? (scopes.length ? scopes : ['host:*'])
        : isCacheKey
          ? (scopes.length ? scopes : ['cache:*'])
          : isStorageKey
            ? (scopes.length ? scopes : ['storage:*'])
            : (scopes.length ? scopes : ['*']),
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
    dbGlobal.insert(auditEvents).values({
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

// Better Auth OAuth Provider resource-client verification. Only JWT resource
// tokens enter this path; opaque tokens (issued when a client omits `resource`)
// are intentionally refused so an attacker cannot turn every API request into
// an authorization-server introspection call.
async function authenticateOAuthAccessToken(token: string): Promise<AuthCtx | null> {
  if (token.split('.').length !== 3) return null;
  try {
    const { auth } = await import('./auth/index');
    const verify = oauthProviderResourceClient(auth).getActions().verifyAccessToken;
    const resource = oauthResource();
    const payload = await verify(token, {
      jwksUrl: `${oauthIssuer()}/api/auth/jwks`,
      verifyOptions: { audience: [resource, `${resource}/mcp`] },
    });

    const userId = typeof payload.sub === 'string' ? payload.sub : null;
    const orgId = typeof payload.org_id === 'string' ? payload.org_id : null;
    const sessionId = typeof payload.sid === 'string' ? payload.sid : null;
    const clientId = typeof payload.azp === 'string' ? payload.azp : null;
    const scope = typeof payload.scope === 'string' ? payload.scope : '';
    if (!userId || !orgId || !sessionId || !clientId) return null;

    // Signature validation proves the token was issued here. These indexed
    // reads add live authorization state: revoking the session, disabling the
    // client, or removing membership takes effect on the next request.
    const now = new Date();
    const [[session], [client], [membership]] = await Promise.all([
      db.select({ id: bauthSession.id }).from(bauthSession).where(and(
        eq(bauthSession.id, sessionId),
        eq(bauthSession.userId, userId),
        gt(bauthSession.expiresAt, now),
      )).limit(1),
      db.select({ id: bauthOAuthClient.id }).from(bauthOAuthClient).where(and(
        eq(bauthOAuthClient.clientId, clientId),
        eq(bauthOAuthClient.disabled, false),
      )).limit(1),
      db.select({ role: bauthMember.role }).from(bauthMember).where(and(
        eq(bauthMember.organizationId, orgId),
        eq(bauthMember.userId, userId),
      )).limit(1),
    ]);
    if (!session || !client || !membership) return null;

    return {
      orgId,
      apiKeyId: `oauth:${clientId}`,
      userId,
      // Do not expose the backing OAuth `sid` as an interactive Platinum
      // session. Session-only account/password routes must still reject an
      // OAuth bearer even though live-token validation checks that session.
      // OAuth claims never promote a caller to platform-admin or host.
      role: 'org',
      orgRole: membership.role as AuthCtx['orgRole'],
      scopes: platinumScopesFromOAuth(scope),
    };
  } catch (e: any) {
    if (process.env.PT_AUTH_DEBUG === '1') console.warn('[oauth] access token rejected:', e?.message);
    return null;
  }
}

// authenticateRequest is the single entry-point the middleware uses. It tries
// (in priority): API/admin/host bearer → OAuth resource JWT → Better Auth
// session (cookie or bearer) → nothing. Returns null if no path resolves.
export async function authenticateRequest(authHeader: string | undefined, _cookieHeader: string | undefined, rawReq?: Request): Promise<AuthCtx | null> {
  // Host-agent traffic gets its own auth concurrency lane so a flood on /v1
  // cannot stop the fleet from authenticating (a fleet that cannot authenticate
  // stops heartbeating, and hosts then get marked lost).
  let lane: AuthLane = 'user';
  if (rawReq) {
    try { if (new URL(rawReq.url).pathname.startsWith('/internal/')) lane = 'internal'; } catch { /* keep 'user' */ }
  }
  // Bearer first — programmatic clients always set this even when a browser
  // cookie is also present.
  const bearer = authHeader?.startsWith('Bearer ') ? authHeader.substring(7).trim() : undefined;
  if (bearer) {
    const a = await authenticate(bearer, lane);
    if (a) {
      // ADMIN_TOKEN bypasses orgScope and has cross-tenant reach; record
      // its use so an incident responder can answer "which IP did what
      // with ADMIN_TOKEN today?" without scrubbing access logs.
      if (bearer === ADMIN_TOKEN) logAdminTokenUse(rawReq);
      return a;
    }
    if (bearer.split('.').length === 3) {
      const oauth = await withAuthSlot(lane, () => authenticateOAuthAccessToken(bearer));
      if (oauth) return oauth;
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
  // Own lane: the better-auth session path is the heaviest of the three (a
  // session read plus membership lookups) and must not be able to consume the
  // whole cap on its own. The acquire happens OUTSIDE the try/catch below on
  // purpose: that catch turns any error into null (= 401), so an overload
  // raised inside it would be reported as a bad credential.
  return withAuthSlot('session', () => authBetterAuthInner(req));
}

async function authBetterAuthInner(req: Request): Promise<AuthCtx | null> {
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
      // Remembered for TTL_SESSION_MS, positive only (authCache.ts explains why a
      // missing row is never cached). Every write to active_organization_id in
      // api/auth.ts evicts this key, so a switch made HERE is still visible on
      // the very next request; one made on another control plane lands within
      // the TTL. From a US control plane this is the difference between one
      // transatlantic round trip per dashboard request and none.
      const loadSession = async () => {
        const [row] = await db.select({
          activeOrganizationId: bauthSession.activeOrganizationId,
          impersonatedBy: bauthSession.impersonatedBy,
        }).from(bauthSession).where(eq(bauthSession.id, session.id)).limit(1);
        return row ?? null;
      };
      const fresh = SESSION_CACHE_ENABLED
        ? await cachedPositive(authCacheKey.session(session.id), TTL_SESSION_MS, loadSession)
        : await loadSession();
      // A session that names a row we cannot find is a session that has been
      // REVOKED (signed out everywhere, admin-revoked, or deleted alongside a
      // membership) — the cookie cache above will keep serving its signed
      // payload for up to its 30 s TTL after the row is gone, so believing the
      // cookie here is what makes revocation eventually-consistent instead of
      // immediate. Fail closed; there is no legitimate flow that presents a
      // session id with no backing row.
      if (!fresh) return null;
      resolvedOrgId = fresh.activeOrganizationId;
      impersonatedBy = fresh.impersonatedBy ?? undefined;
    }
    let orgRole: AuthCtx['orgRole'] | undefined;
    if (resolvedOrgId) {
      // Same key and same row shape as the API-key path above, so the member
      // removal / role change paths that evict it cover both credential kinds.
      const orgId = resolvedOrgId;
      const m = await cached(authCacheKey.member(orgId, user.id), async () => {
        const [row] = await db.select().from(bauthMember).where(and(
          eq(bauthMember.organizationId, orgId),
          eq(bauthMember.userId, user.id),
        )).limit(1);
        return row ?? null;
      });
      orgRole = m?.role as AuthCtx['orgRole'];
    }
    if (!orgRole) {
      // No active org OR user lost membership in their previously-active
      // org. Fall back to their first remaining membership so they don't
      // 401 the entire dashboard while we figure out which org to scope to.
      const [m] = await db.select().from(bauthMember).where(eq(bauthMember.userId, user.id)).limit(1);
      if (m) { resolvedOrgId = m.organizationId; orgRole = m.role as AuthCtx['orgRole']; }
      else {
        // ZERO memberships anywhere. This used to fall through with
        // resolvedOrgId still holding the STALE bauth_session
        // .active_organization_id, so a member removed from their only org
        // kept a fully-working session scoped to the org that evicted them:
        // cookie sessions carry no `scopes`, and every gate that reads a
        // non-array `scopes` as "unscoped ⇒ full access" then waved them
        // through. orgRole was undefined, which only closed the handful of
        // routes that check it. Membership — not orgRole truthiness — is the
        // thing that has to hold, so resolve it to nothing and 401.
        //
        // One exception, and it is not a loophole: a PLATFORM admin
        // (bauth_user.role = 'admin', set only by the better-auth admin
        // plugin) is authorized by that role and not by any org membership.
        // Operators routinely hold no org at all, and failing them closed
        // here logs them out of the admin dashboard entirely. Scope them to
        // the admin org — exactly where the ADMIN_TOKEN path lands, and the
        // same reach they already had. Everyone else: null.
        if (user.role !== 'admin') return null;
        resolvedOrgId = await getAdminOrgId();
      }
    }
    if (!resolvedOrgId) return null;
    const role: 'admin' | 'org' = user.role === 'admin' ? 'admin' : 'org';
    return { orgId: resolvedOrgId, apiKeyId: null, userId: user.id, sessionId: session.id, role, orgRole, impersonatedBy };
  } catch (e: any) {
    // AN INFRASTRUCTURE FAILURE IS NOT A BAD CREDENTIAL.
    //
    // Returning null here means 401, and a browser handles 401 by logging the
    // user out — so a starved pool, a reaped pooler connection, a failover or a
    // statement_timeout signed every dashboard user out for the duration. The
    // acquire was already moved outside this try for exactly this reason (see
    // authBetterAuth above): an overload raised inside it would have been
    // reported as a bad credential. The database half stayed in.
    //
    // Narrow on purpose. Only the classes the application cannot cause and
    // cannot fix are re-raised — connection, insufficient-resources,
    // operator-intervention and system-error SQLSTATEs, read-only nodes, and
    // dropped pooled connections (dbErrors.ts, the same predicate the request
    // path and the background workers use). Everything else still reads as "no
    // such credential", so a genuinely unauthenticated caller is unaffected.
    //
    // It only reaches here intact because of auth/dbAdapterInfra.ts: Better
    // Auth's get-session catch replaces anything that is not an APIError with a
    // bare FAILED_TO_GET_SESSION and keeps NO reference to what was thrown, so
    // the SQLSTATE would be gone by this line. Read that file before changing
    // either side — including why matching the library's wrapper directly is
    // not the fix.
    if (isInfrastructureDbError(e)) {
      console.warn(`[bauth] session lookup failed on infrastructure (${e?.code ?? e?.message}) — 503, not 401`);
      throw new AuthUnavailableError(e);
    }
    if (process.env.PT_AUTH_DEBUG === '1') console.warn('[bauth] getSession err:', e?.message);
    return null;
  }
}
