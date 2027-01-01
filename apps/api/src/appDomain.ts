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

/** The app's hostname as a visitor types it: with the port when it is not the scheme's own. */
export function appAuthority(slug: string, env: Record<string, string | undefined> = process.env): string {
  const port = parseInt(env.PT_SBX_PUBLIC_PORT ?? '443');
  return port === 443 || port === 80 ? appHost(slug) : `${appHost(slug)}:${port}`;
}

/** The hostname of the app with this slug. */
export const appHost = (slug: string): string => `${slug}.${appsDomain() || 'apps.invalid'}`;

/** http on port 80, and on *.localhost, which browsers treat as loopback and nothing terminates TLS for. */
export function appScheme(env: Record<string, string | undefined> = process.env): 'http' | 'https' {
  const domain = appsDomain(env);
  return env.PT_SBX_PUBLIC_PORT === '80' || domain === 'localhost' || domain.endsWith('.localhost') ? 'http' : 'https';
}

/** The app's address; '' while app URLs are off. */
export const appUrl = (slug: string): string => (appsDomain() ? `${appScheme()}://${appAuthority(slug)}/` : '');
