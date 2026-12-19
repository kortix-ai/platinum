// The domain app URLs live under: <slug>.<PT_APPS_DOMAIN>.
//
// One setting, read here only, by the URL the API shows, the proxy that answers
// it and the hostname an app is told it has. Unset, it is `apps.` under the
// sandbox preview domain, as it always was. It is its own setting because the
// two are served by different DNS records and certificates: an installation can
// answer *.apps.example.com while its previews are *.sbx.example.com.

const clean = (d: string | undefined) => (d ?? '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');

/** '' = app URLs are off (neither this nor a preview domain is set). */
export function appsDomain(env: Record<string, string | undefined> = process.env): string {
  const own = clean(env.PT_APPS_DOMAIN);
  if (own) return own;
  const previews = clean(env.PT_SBX_DOMAIN);
  return previews ? `apps.${previews}` : '';
}

/** The hostname of the app with this slug. */
export const appHost = (slug: string): string => `${slug}.${appsDomain() || 'apps.invalid'}`;
