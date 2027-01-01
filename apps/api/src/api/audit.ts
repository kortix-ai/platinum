// Org-facing audit log — GET /v1/audit.
//
// Read-only view over audit_events scoped to the caller's org. Gated to org
// owner/admin (platform super-admin passes too): audit rows expose member
// emails, IPs and admin actions on the org — not for every member.
//
// NULL semantics for readers: rows written before the actor/status/source
// columns existed (and rows from context-free producers like the Stripe
// webhook) have those fields NULL. Render NULL actor as system/legacy and
// treat NULL status as 'ok'. The status filter honors that — 'ok' also
// matches NULL rows (they display as ok), so filtering never hides a row the
// user sees as green. 'denied'/'error' match the literal value.
//
// Pagination is offset-based with the house envelope
// { rows, total, offset, limit, has_more } — same as every sibling list
// endpoint. has_more comes from reading one row past the page, not from the
// count, and `total` is exact only up to AUDIT_COUNT_CAP (total_exact says
// which) — see "WHY A PAGE OF THE AUDIT LOG HAS ITS OWN CONNECTION" below.

import { Hono } from 'hono';
import { db } from '../db/client';
import { auditEvents } from '../db/schema';
import { bauthUser } from '../auth/schema';
import { and, eq, desc, sql, gte, lte, like, or, isNull } from 'drizzle-orm';
import type { AuthCtx } from '../auth';

// WHY A PAGE OF THE AUDIT LOG HAS ITS OWN CONNECTION, A DEADLINE AND A CAP.
//
// Prod 2026-11-05 12:32-12:34Z. One org paged its audit log 114 times in ten
// minutes with an action filter. Each page's count(*) read the org's whole
// history — 50k rows, 14k heap pages, 5.7 s cold (EXPLAIN on prod) — and it
// ran on the shared request pool, where postgres.js pipelines the next query
// onto a BUSY connection when none is idle. Other tenants' reads queued behind
// it: nine Kortix GET /v1/sandboxes/:id took exactly 5.03 s (the [db.hedge]
// re-send firing at 5000 ms) and [db.silent] caught the count 5.5-6.2 s in.
//
// So one page now:
//   - runs in a READ ONLY transaction, which reserves a connection: nothing
//     else is pipelined behind an audit scan;
//   - carries a statement_timeout, so it cannot hold that connection long;
//   - counts at most AUDIT_COUNT_CAP + 1 matching rows, under its own shorter
//     deadline, and falls back to a lower bound rather than failing the page;
//   - may have at most AUDIT_INFLIGHT_PER_ORG reads in flight per org on this
//     control plane, so one script cannot reserve the pool out from under
//     everyone else.
export const auditLimits = {
  statementTimeoutMs: 8_000,
  countTimeoutMs: 2_000,
  countCap: 10_000,
  inflightPerOrg: 2,
};

const inflight = new Map<string, number>();

function isStatementTimeout(err: unknown): boolean {
  let e: any = err;
  for (let i = 0; i < 8 && e; i++, e = e.cause) if (e.code === '57014') return true;
  return false;
}

/**
 * The page's `total`. `counted` is the capped count (null when it ran past its
 * deadline); the page itself proves a floor: everything before it, its rows,
 * and one more if has_more. Exact only when the count finished under the cap.
 */
export function auditTotal(a: { counted: number | null; cap: number; offset: number; rows: number; hasMore: boolean }): { total: number; exact: boolean } {
  const floor = a.offset + a.rows + (a.hasMore ? 1 : 0);
  if (a.counted === null) return { total: floor, exact: false };
  const exact = a.counted <= a.cap;
  return { total: Math.max(exact ? a.counted : a.cap, floor), exact };
}

// Platform super-admin, or org owner/admin. NOTE: auth.role is the COARSE
// platform role ('admin' = ADMIN_TOKEN/host keys, 'org' = everyone else);
// the per-org role lives in orgRole. Same predicate as billing's
// canManageBilling. Userless pt_live_ keys (orgRole undefined) are denied —
// mint a key as an owner/admin user to read audit via the API.
export function canReadAudit(auth: AuthCtx): boolean {
  // Host-bound API keys carry role='admin' so they can drain internal command
  // queues — but they are userless machine credentials stored in host.env and
  // must NOT be able to read an org's audit log (member emails, IPs, admin
  // actions). Exclude them explicitly; real platform admins have no hostId.
  if (auth.hostId) return false;
  return auth.role === 'admin' || auth.orgRole === 'owner' || auth.orgRole === 'admin';
}

// Audit metadata keys that are operator-only. `excluded_hosts` (a create's
// no-capacity diagnosis) names fleet hosts and carries their allocation
// counters, which sum every tenant's usage; operators read it through the
// admin routes, and an org's own log keeps the rest of the row.
const OPERATOR_ONLY_METADATA = ['excluded_hosts'] as const;

export function orgVisibleMetadata(metadata: unknown): unknown {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return metadata;
  if (!OPERATOR_ONLY_METADATA.some((k) => k in metadata)) return metadata;
  const out: Record<string, unknown> = { ...(metadata as Record<string, unknown>) };
  for (const k of OPERATOR_ONLY_METADATA) delete out[k];
  return out;
}

// parseInt that rejects NaN/negatives → fallback. Bare parseInt('abc') is NaN,
// and Drizzle emits no LIMIT clause for a NaN limit, dumping the whole table.
function intParam(raw: string | undefined, def: number, lo: number, hi: number): number {
  const n = parseInt(raw ?? '', 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, lo), hi) : def;
}

// Search input. `q` is a substring match over every action and resource id the
// org has, so its length is bounded; `action` is a prefix. Both are LIKE
// patterns built from caller text, so `%`, `_` and the escape character itself
// are escaped (Postgres' default LIKE escape is the backslash, as in
// vol/service.ts): `?action=%` no longer matches every row, and `?q=key_1`
// still finds the literal key id key_1.
export const AUDIT_Q_MAX = 100;
export function likeEscape(s: string): string {
  return s.replace(/[\\%_]/g, (m) => `\\${m}`);
}

export const auditRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  .get('/', async (c) => {
    const auth = c.get('auth');
    if (!canReadAudit(auth)) {
      return c.json({ error: 'audit log is owner/admin only', code: 'forbidden' }, 403);
    }
    const limit  = intParam(c.req.query('limit'), 50, 1, 200);
    const offset = intParam(c.req.query('offset'), 0, 0, 2_000_000_000);
    const q      = (c.req.query('q') ?? '').trim().toLowerCase();
    const action = (c.req.query('action') ?? '').trim();
    const actor  = (c.req.query('actor') ?? '').trim();
    const status = (c.req.query('status') ?? '').trim();
    const since  = c.req.query('since');
    const until  = c.req.query('until');
    if (q.length > AUDIT_Q_MAX) {
      return c.json({ error: `q must be at most ${AUDIT_Q_MAX} characters`, code: 'bad_request' }, 400);
    }

    const conds = [eq(auditEvents.orgId, auth.orgId)];
    if (action) conds.push(like(auditEvents.action, `${likeEscape(action)}%`));
    if (actor)  conds.push(eq(auditEvents.actorUserId, actor));
    // Status filter. Legacy + system rows have status NULL but render as 'ok'
    // (see the dashboard's `r.status || 'ok'`), so filtering 'ok' must ALSO
    // match NULL — otherwise a user picking 'ok' loses every green-OK row that
    // predates the column. denied/error match the value exactly.
    if (status === 'ok') {
      conds.push(or(eq(auditEvents.status, 'ok'), isNull(auditEvents.status))!);
    } else if (status === 'denied' || status === 'error') {
      conds.push(eq(auditEvents.status, status));
    }
    if (since) {
      const d = new Date(since);
      if (!Number.isNaN(d.getTime())) conds.push(gte(auditEvents.createdAt, d));
    }
    if (until) {
      const d = new Date(until);
      if (!Number.isNaN(d.getTime())) conds.push(lte(auditEvents.createdAt, d));
    }
    if (q) {
      const contains = `%${likeEscape(q)}%`;
      conds.push(or(
        sql`lower(${auditEvents.action}) LIKE ${contains}`,
        sql`lower(coalesce(${auditEvents.resourceId}, '')) LIKE ${contains}`,
      )!);
    }
    const where = and(...conds);

    const org = auth.orgId;
    const busy = inflight.get(org) ?? 0;
    if (busy >= auditLimits.inflightPerOrg) {
      return c.json({ error: 'too many audit log reads in flight for this organization; retry when one finishes', code: 'rate_limited' }, 429);
    }
    inflight.set(org, busy + 1);
    try {
      const page = await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL statement_timeout = ${sql.raw(String(auditLimits.statementTimeoutMs))}`);
        const rows = await tx.select({
          id:           auditEvents.id,
          action:       auditEvents.action,
          resourceType: auditEvents.resourceType,
          resourceId:   auditEvents.resourceId,
          actorUserId:  auditEvents.actorUserId,
          actorEmail:   bauthUser.email,     // null for deleted users / non-user actors
          actorName:    bauthUser.name,
          actorType:    auditEvents.actorType,
          status:       auditEvents.status,
          source:       auditEvents.source,
          apiKeyId:     auditEvents.apiKeyId,
          ip:           auditEvents.ip,
          metadata:     auditEvents.metadata,
          createdAt:    auditEvents.createdAt,
        })
          .from(auditEvents)
          .leftJoin(bauthUser, eq(auditEvents.actorUserId, bauthUser.id))
          .where(where)
          .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
          .limit(limit + 1)
          .offset(offset);
        const hasMore = rows.length > limit;
        if (hasMore) rows.length = limit;

        // A savepoint, so a count that runs past its own deadline costs the
        // count and not the page.
        let counted: number | null = null;
        try {
          counted = await tx.transaction(async (sp) => {
            await sp.execute(sql`SET LOCAL statement_timeout = ${sql.raw(String(auditLimits.countTimeoutMs))}`);
            const matching = sp.select({ one: sql`1` }).from(auditEvents).where(where).limit(auditLimits.countCap + 1).as('matching');
            const [cnt] = await sp.select({ n: sql<number>`count(*)::int` }).from(matching);
            return Number(cnt?.n ?? 0);
          });
        } catch (e) {
          if (!isStatementTimeout(e)) throw e;
        }
        return { rows, hasMore, counted };
      }, { accessMode: 'read only' });

      const { total, exact } = auditTotal({ counted: page.counted, cap: auditLimits.countCap, offset, rows: page.rows.length, hasMore: page.hasMore });
      const rows = page.rows.map((r) => ({ ...r, metadata: orgVisibleMetadata(r.metadata) }));
      return c.json({ rows, total, total_exact: exact, offset, limit, has_more: page.hasMore });
    } catch (e) {
      if (!isStatementTimeout(e)) throw e;
      return c.json({
        error: `the audit query ran past ${auditLimits.statementTimeoutMs / 1000} s; narrow it with since/until, action or status`,
        code: 'audit_query_timeout',
      }, 503);
    } finally {
      const n = (inflight.get(org) ?? 1) - 1;
      if (n > 0) inflight.set(org, n); else inflight.delete(org);
    }
  });
