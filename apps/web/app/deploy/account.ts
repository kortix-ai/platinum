// Who is deploying, and to which organization, from GET /v1/auth/me. Everything the page creates (the secrets, the
// sandbox, the link) lands in the session's active organization, so the page names it before the click and lets a
// member of several pick another (the same session switch /cli-auth and the dashboard make: cli-auth/org-select.ts).

import { activeOrgId, type OrgRow } from '../cli-auth/org-select';

export type Account = { email: string; orgId: string | null; orgName: string; orgs: OrgRow[] };

/** The signed-in person and their active organization, or null when /v1/auth/me has no user. */
export function accountOf(me: any): Account | null {
  if (!me?.user) return null;
  const orgs: OrgRow[] = Array.isArray(me.orgs) ? me.orgs.filter((o: any) => o && typeof o.id === 'string') : [];
  const orgId = activeOrgId(me);
  const row = orgs.find((o) => o.id === orgId);
  return { email: String(me.user.email ?? ''), orgId, orgName: orgLabel(me.activeOrg ?? row ?? null), orgs };
}

/** An organization as a person reads it: its name, else its slug, else a plain word (never a bare id). */
export const orgLabel = (o: Pick<OrgRow, 'name' | 'slug'> | null | undefined) => o?.name?.trim() || o?.slug?.trim() || 'your organization';
