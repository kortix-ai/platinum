// PTXP internal beta: which organizations have it, and the one switch per org.
// Platform-admin only (mounted under /internal/admin/*, which the server gates
// on auth.role === 'admin'; every handler re-checks). Never in the public
// OpenAPI: the generated spec lists /internal/admin routes, so server.ts hides
// PTXP_ADMIN_PATH from it unconditionally (ptxpAdmin.openapi.test.ts).
//
//   GET    /internal/admin/ptxp/orgs              the orgs with PTXP on
//   GET    /internal/admin/ptxp/orgs/search?q=    find an org (id, slug, name, member email)
//   PUT    /internal/admin/ptxp/orgs/:ref         enable  {external?: true}
//   DELETE /internal/admin/ptxp/orgs/:ref         disable
//
// :ref is an org id, an org slug or a member's email. The switch writes only the
// `ptxp` field of that org's limits.org_overrides entry, through the same
// locked per-org patch as PATCH /internal/admin/org-overrides/:orgId
// (config.ts patchOrgOverride), so every other org's entry and every other
// field of this one are untouched. Every change is audited.
//
// PTXP is an INTERNAL beta: an org is internal when it is marked so
// (bauth_organization.metadata.internal, the Admin "orgs · flags" billable /
// internal toggle). Enabling any other org is refused unless the request says
// {external: true}, which the audit row records as an external beta.

import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { auditRaw } from '../audit';
import { cfgBool, cfgJson, K, patchOrgOverride, ptxpEnabled } from '../config';
import type { AuthCtx } from '../auth';

/** Where server.ts mounts this route, and the prefix it hides from /openapi.json. */
export const PTXP_ADMIN_PATH = '/internal/admin/ptxp';

export type PtxpOrg = {
  id: string;
  name: string | null;
  slug: string | null;
  created_at: string | null;
  members: number;
  internal: boolean;
  ptxp: boolean;
};

const ORG_COLUMNS = sql`
  o.id, o.name, o.slug, o.created_at,
  (COALESCE(o.metadata->>'internal', '') = 'true') AS internal,
  (SELECT count(*)::int FROM bauth_member m WHERE m.organization_id = o.id) AS members`;

function present(r: any): PtxpOrg {
  return {
    id: r.id,
    name: r.name ?? null,
    slug: r.slug ?? null,
    created_at: r.created_at ? new Date(r.created_at).toISOString() : null,
    members: Number(r.members ?? 0),
    internal: r.internal === true,
    ptxp: ptxpEnabled(r.id),
  };
}

/** Org ids whose override turns PTXP on. */
function enabledIds(): string[] {
  const all = cfgJson<Record<string, { ptxp?: unknown }>>(K.ORG_OVERRIDES) || {};
  return Object.keys(all).filter((id) => all[id]?.ptxp === true).sort();
}

/** The orgs an id, slug or member email names (several only for an email). */
export async function resolvePtxpOrgs(ref: string): Promise<PtxpOrg[]> {
  const q = ref.trim();
  if (!q) return [];
  const rows = q.includes('@')
    ? await db.execute(sql`
        SELECT ${ORG_COLUMNS}
          FROM bauth_organization o
         WHERE o.id IN (SELECT m.organization_id FROM bauth_member m
                          JOIN bauth_user u ON u.id = m.user_id
                         WHERE lower(u.email) = lower(${q}))
         ORDER BY o.created_at`)
    : await db.execute(sql`
        SELECT ${ORG_COLUMNS} FROM bauth_organization o
         WHERE o.id = ${q} OR o.slug = ${q}
         ORDER BY (o.id = ${q}) DESC
         LIMIT 1`);
  return (rows as any[]).map(present);
}

type Resolved = { org: PtxpOrg } | { status: 404 | 409; body: Record<string, unknown> };

async function resolveOne(ref: string): Promise<Resolved> {
  const orgs = await resolvePtxpOrgs(ref);
  if (orgs.length === 1) return { org: orgs[0] };
  if (!orgs.length) return { status: 404, body: { error: `no organization matches ${JSON.stringify(ref)} (an org id, slug or member email)`, code: 'org_not_found' } };
  return { status: 409, body: { error: `${ref} belongs to ${orgs.length} organizations; name one by its id`, code: 'ambiguous', orgs } };
}

function actor(c: any) {
  const auth = c.get('auth') as AuthCtx;
  // An ADMIN_TOKEN caller has no user; the CLI names its operator (unverified,
  // recorded as a claim beside the credential kind).
  const claimed = (c.req.header('x-pt-operator') ?? '').slice(0, 200) || null;
  return { auth, claimed };
}

async function setPtxp(c: any, enable: boolean) {
  const { auth, claimed } = actor(c);
  if (auth?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
  let external = false;
  if (enable) {
    const body = await c.req.json().catch(() => ({}));
    external = body?.external === true;
  }
  const r = await resolveOne(c.req.param('ref'));
  if (!('org' in r)) return c.json(r.body, r.status);
  const org = r.org;
  if (enable && !org.internal && !external) {
    return c.json({
      error: `${org.name ?? org.id} is not an internal organization. PTXP is an internal beta; enable it for this org only as an external beta ({"external": true}, pt admin ptxp enable --external)`,
      code: 'external_org', org,
    }, 409);
  }
  const before = enabledIds().includes(org.id);
  // Disable removes the grant. Only while PTXP is on for everyone by default
  // does it take an explicit false to keep this one org off.
  const patch = enable ? { set: { ptxp: true } }
    : cfgBool(K.PTXP) ? { set: { ptxp: false } } : { unset: ['ptxp'] };
  const wasOn = ptxpEnabled(org.id);
  const changed = enable ? !before : wasOn || before;
  if (changed) {
    await patchOrgOverride(org.id, patch, auth?.apiKeyId ?? auth?.userId ?? 'admin');
    await auditRaw({
      orgId: org.id, apiKeyId: auth?.apiKeyId ?? null,
      action: enable ? 'ptxp.org_enabled' : 'ptxp.org_disabled',
      resourceType: 'org', resourceId: org.id,
      actorUserId: auth?.userId ?? null, actorType: 'admin_token', status: 'ok',
      metadata: {
        enabled: enable, org_name: org.name, internal: org.internal,
        ...(enable ? { beta: org.internal ? 'internal' : 'external' } : {}),
        actor_role: auth?.role ?? 'unknown', credential: auth?.userId ? 'session' : 'admin_token',
        ...(claimed ? { claimed_operator: claimed } : {}),
      },
    }, { sync: true });
  }
  return c.json({ ok: true, changed, org: { ...org, ptxp: ptxpEnabled(org.id) } });
}

export const ptxpAdminRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  .get('/orgs', async (c) => {
    if (c.get('auth')?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const ids = enabledIds();
    const rows = ids.length
      ? await db.execute(sql`SELECT ${ORG_COLUMNS} FROM bauth_organization o WHERE o.id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`) as any[]
      : [];
    const found = new Map<string, PtxpOrg>(rows.map((r) => [r.id, present(r)]));
    return c.json({
      default_enabled: cfgBool(K.PTXP),
      // An override for an org that no longer exists is listed too, so it can be removed.
      orgs: ids.map((id) => found.get(id) ?? { id, name: null, slug: null, created_at: null, members: 0, internal: false, ptxp: true }),
    });
  })

  .get('/orgs/search', async (c) => {
    if (c.get('auth')?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const q = (c.req.query('q') ?? '').trim();
    if (!q) return c.json({ orgs: [] });
    const like = '%' + q.toLowerCase().replace(/[\\%_]/g, (ch) => '\\' + ch) + '%';
    const rows = await db.execute(sql`
      SELECT ${ORG_COLUMNS} FROM bauth_organization o
       WHERE o.id != 'org_pool_warm_internal'
         AND (o.id = ${q} OR lower(o.slug) LIKE ${like} OR lower(o.name) LIKE ${like}
              OR o.id IN (SELECT m.organization_id FROM bauth_member m JOIN bauth_user u ON u.id = m.user_id
                           WHERE lower(u.email) LIKE ${like}))
       ORDER BY (o.id = ${q}) DESC, o.created_at DESC
       LIMIT 20`);
    return c.json({ orgs: (rows as any[]).map(present) });
  })

  .put('/orgs/:ref', (c) => setPtxp(c, true))
  .delete('/orgs/:ref', (c) => setPtxp(c, false));
