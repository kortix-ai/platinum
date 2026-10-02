// Org choice for the CLI login page (`/cli-auth`). Pure decisions plus one
// injected-fetch switch helper, so node:test can pin them without a browser.
//
// WHY: `pt login` mints a key in the session's ACTIVE org. A user who belongs
// to several orgs (owner of a CI org, working day to day in a personal
// workspace) had no way to pick another org on this page, so every CLI key
// landed in the workspace. The page now lists the user's orgs, and
// `pt login --org <id|slug|name>` preselects one.

export type OrgRow = { id: string; name?: string | null; slug?: string | null; role?: string | null };

/**
 * The user's org that `wanted` names, or null. Resolution order is fixed and
 * strict: exact id, then exact slug, then case-insensitive name. Only orgs in
 * `orgs` (the user's own memberships from /v1/auth/me) can ever match, so a
 * preselect can never point at an org the user does not belong to.
 */
export function resolveOrg(orgs: readonly OrgRow[] | null | undefined, wanted: string | null | undefined): OrgRow | null {
  const q = (wanted ?? '').trim();
  if (!q || !orgs?.length) return null;
  const byId = orgs.find((o) => o.id === q);
  if (byId) return byId;
  const bySlug = orgs.find((o) => (o.slug ?? '') === q);
  if (bySlug) return bySlug;
  const lower = q.toLowerCase();
  const byName = orgs.filter((o) => (o.name ?? '').toLowerCase() === lower);
  // Two orgs sharing a display name is ambiguous: refuse rather than guess.
  return byName.length === 1 ? byName[0] : null;
}

/** The org id the page should show as selected for a /v1/auth/me payload. */
export function activeOrgId(me: any): string | null {
  return me?.activeOrg?.id ?? me?.orgId ?? null;
}

export type SwitchResult =
  | { ok: true; me: any }
  | { ok: false; notMember: boolean; error: string; me: any | null };

/**
 * Switch the cookie session to `orgId` (the same POST the dashboard sidebar
 * uses), then refetch /v1/auth/me so the page shows the org the next key will
 * be minted in. A 403 means the user is no longer a member: the caller shows
 * the error and the refreshed list (the removed org drops out of `me.orgs`).
 */
export async function switchOrg(fetchFn: typeof fetch, orgId: string): Promise<SwitchResult> {
  let error = '';
  let notMember = false;
  try {
    const r = await fetchFn('/v1/auth/orgs/switch', {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orgId }),
    });
    if (!r.ok) {
      notMember = r.status === 403;
      const body = await r.json().catch(() => ({}));
      error = notMember
        ? 'You are not a member of that organization any more.'
        : String((body as any)?.error || `could not switch organization (HTTP ${r.status})`);
    }
  } catch (e: any) {
    error = `could not switch organization: ${String(e?.message || e)}`;
  }
  const me = await fetchFn('/v1/auth/me', { credentials: 'include' })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  if (error) return { ok: false, notMember, error, me };
  if (!me) return { ok: false, notMember: false, error: 'could not reload your account after switching', me: null };
  return { ok: true, me };
}
