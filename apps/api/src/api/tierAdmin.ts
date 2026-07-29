// Admin visibility into automatic tier upgrades. Platform-admin only (mounted
// under /internal/admin/*, which the server gates on auth.role === 'admin').
//
// Read-only surface over the engine in tierUpgrade.ts, plus one manual trigger:
// the grant audit trail (billing_tier_grants), one org's live status/ladder,
// and a way to re-run the evaluator for a single org (support ticket, or after
// a signal correction). There is no direct "set tier" here — the only mutation
// is evaluateOrg() reconciling an org to whatever it actually qualifies for
// right now, so this surface can never grant a tier the org's signals don't
// support.

import { Hono } from 'hono';
import { db } from '../db/client';
import { sql } from 'drizzle-orm';
import { auditRaw } from '../audit';
import { getTierStatus, evaluateOrgDetailed } from '../tierUpgrade';
import type { AuthCtx } from '../auth';

function adminOnly(auth: AuthCtx): boolean { return auth?.role === 'admin'; }

// One tier-grant row shaped for the admin table, org name resolved via the join.
function presentGrant(g: any) {
  return {
    id: g.id,
    org_id: g.org_id,
    org_name: g.org_name ?? null,
    from_tier: g.from_tier,
    to_tier: g.to_tier,
    rank: g.rank,
    mode: g.mode,
    snapshot: g.snapshot,
    created_at: g.created_at,
  };
}

// `?limit=` — garbage/absent falls back to 50; out-of-range CLAMPS into
// [1, 200] rather than erroring (an operator asking for more than we allow
// wants as much as we allow, not a 400).
function clampLimit(raw: string | undefined | null): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 50;
  const i = Math.trunc(n);
  if (i < 1) return 1;
  if (i > 200) return 200;
  return i;
}

export const tierAdminRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  .get('/', async (c) => {
    if (!adminOnly(c.get('auth'))) return c.json({ error: 'admin only' }, 403);
    const limit = clampLimit(c.req.query('limit'));
    const rows = await db.execute(sql`
      SELECT g.*, o.name AS org_name
        FROM billing_tier_grants g
        LEFT JOIN bauth_organization o ON o.id = g.org_id
       ORDER BY g.created_at DESC
       LIMIT ${limit}
    `) as any[];
    return c.json({ grants: rows.map(presentGrant) });
  })

  .get('/orgs/:id', async (c) => {
    if (!adminOnly(c.get('auth'))) return c.json({ error: 'admin only' }, 403);
    const id = c.req.param('id');
    const status = await getTierStatus(id);
    const [autoRow] = await db.execute(sql`
      SELECT * FROM org_auto_tier WHERE org_id = ${id}
    `) as any[];
    const grants = await db.execute(sql`
      SELECT g.*, o.name AS org_name
        FROM billing_tier_grants g
        LEFT JOIN bauth_organization o ON o.id = g.org_id
       WHERE g.org_id = ${id}
       ORDER BY g.created_at DESC
       LIMIT 20
    `) as any[];
    return c.json({
      status,
      autoRow: autoRow ?? null,
      recentGrants: grants.map(presentGrant),
    });
  })

  .post('/orgs/:id/reevaluate', async (c) => {
    const auth = c.get('auth');
    if (!adminOnly(auth)) return c.json({ error: 'admin only' }, 403);
    const id = c.req.param('id');
    // Structured result: a failure is reported as a real error, not a silent no-op.
    const result = await evaluateOrgDetailed(id);   // { status: changed|unchanged|skipped|failed, reason? }
    const status = await getTierStatus(id);
    await auditRaw({
      orgId: id, action: 'tier.reevaluated', resourceType: 'org', resourceId: id,
      actorType: 'admin_token', actorUserId: auth.userId ?? null,
      status: result.status === 'failed' ? 'error' : 'ok',
      metadata: { result: result.status, reason: result.reason ?? null, current_tier: status.currentTier },
    }, { sync: true });
    // Surface an engine failure as a 500 so the admin sees it (not a green no-op).
    const code = result.status === 'failed' ? 500 : 200;
    return c.json({ result: result.status, reason: result.reason ?? null, changed: result.status === 'changed', status }, code);
  });
