// `pt login --org`: pick which of your organizations the CLI key belongs to.
//
// The dashboard's /cli-auth page mints the key in the session's ACTIVE org.
// `--org <id|slug|name>` is passed to that page as `?org=`, which switches the
// session to that org (only if you are a member) before you authorize. After
// login the key's own org is checked against what was asked for, so a key for
// the wrong org is refused instead of silently stored.

/** The /cli-auth URL the browser login opens. `org` is optional and passed verbatim. */
export function cliAuthUrl(dash: string, callback: string, state: string, host: string, org?: string): string {
  const q = new URLSearchParams({ callback, state, name: host });
  const wanted = (org ?? '').trim();
  if (wanted) q.set('org', wanted);
  return `${dash.replace(/\/+$/, '')}/cli-auth?${q.toString()}`;
}

/**
 * Whether the org a key belongs to (its /v1/auth/me payload) is the one asked
 * for: the same order the page resolves in — exact id, then exact slug, then
 * case-insensitive name.
 */
export function orgMatches(me: any, wanted: string): boolean {
  const q = wanted.trim();
  if (!q) return true;
  const id = me?.activeOrg?.id ?? me?.orgId ?? '';
  if (id && id === q) return true;
  const slug = me?.activeOrg?.slug ?? '';
  if (slug && slug === q) return true;
  const name = me?.activeOrg?.name ?? '';
  return !!name && name.toLowerCase() === q.toLowerCase();
}

/** How to name whoever is signed in. A key that nobody's account goes with is one: of an organization, or bound to an app. */
export const signedInAs = (me: any): string => me?.user?.email ?? me?.userId ?? 'an API key';

/** How to name the key's org in messages. */
export function orgLabel(me: any): string {
  const name = me?.activeOrg?.name;
  const id = me?.activeOrg?.id ?? me?.orgId;
  return name && id ? `${name} (${id})` : (name ?? id ?? 'an unknown org');
}
