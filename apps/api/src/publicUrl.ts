// The public URLs this control plane is reached at, read in ONE place.
//
//   PT_PUBLIC_API_URL     the API origin clients and hosts call
//   PT_PUBLIC_APP_ORIGIN  the dashboard origin links and redirects point at
//
// Every reader goes through here so a self-hosted control plane names its own
// domain once instead of being sent back to the hosted one from a dozen
// scattered literals. Each helper returns the value exactly as configured and,
// unset, exactly the fallback its caller passed, so an unset environment
// produces the same strings as before these helpers existed.

export const HOSTED_API_URL = 'https://api.platinum.dev';
export const HOSTED_APP_ORIGIN = 'https://platinum.dev';

/** PT_PUBLIC_API_URL exactly as set; undefined when unset. */
export function configuredPublicApiUrl(): string | undefined {
  return process.env.PT_PUBLIC_API_URL;
}

/** PT_PUBLIC_APP_ORIGIN exactly as set; undefined when unset. */
export function configuredPublicAppOrigin(): string | undefined {
  return process.env.PT_PUBLIC_APP_ORIGIN;
}

/** PT_PUBLIC_API_URL, else `fallback`. */
export function publicApiUrl(fallback: string = HOSTED_API_URL): string {
  return configuredPublicApiUrl() ?? fallback;
}

/** PT_PUBLIC_API_URL, else https://<the request's Host>, else the hosted API. */
export function publicApiUrlForHost(host: string | undefined): string {
  return publicApiUrl(`https://${host ?? 'api.platinum.dev'}`);
}

/** PT_PUBLIC_APP_ORIGIN, else `fallback`. */
export function publicAppOrigin(fallback: string = HOSTED_APP_ORIGIN): string {
  return configuredPublicAppOrigin() ?? fallback;
}

/**
 * The API origin published in OAuth / MCP discovery documents and in the
 * WWW-Authenticate challenge.
 *
 * The platinum.dev fleet publishes ONE canonical resource, the apex
 * https://api.platinum.dev, even from a regional or pre-production control
 * plane whose own PT_PUBLIC_API_URL is a different platinum.dev hostname, so a
 * configured URL on that domain keeps the apex. Any other configured domain is
 * a self-hosted control plane and publishes its own origin.
 */
export function discoveryApiUrl(): string {
  return selfHostedApiOrigin() ?? HOSTED_API_URL;
}

/**
 * The origin of PT_PUBLIC_API_URL when it names a domain other than
 * platinum.dev, i.e. a self-hosted control plane; undefined when it is unset,
 * unparseable, or on the platinum.dev fleet.
 */
export function selfHostedApiOrigin(): string | undefined {
  const raw = configuredPublicApiUrl()?.trim();
  if (!raw) return undefined;
  let u: URL;
  try { u = new URL(raw); } catch { return undefined; }
  const h = u.hostname.toLowerCase();
  if (h === 'platinum.dev' || h.endsWith('.platinum.dev')) return undefined;
  return u.origin;
}

/**
 * Whether this is one of the platinum.dev control planes, rather than a self-hosted one or a developer's: its public
 * API URL is on platinum.dev or cannot be read, or it has none and runs in production. In doubt, yes.
 */
export function onHostedFleet(env: NodeJS.ProcessEnv = process.env): boolean {
  if (selfHostedApiOrigin()) return false;
  return !!configuredPublicApiUrl()?.trim() || env.PT_PRODUCTION === '1';
}

/** The origins every control plane trusts: local dev servers and PT_AUTH_TRUSTED_ORIGINS. */
export function baseTrustedOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  return [
    'http://localhost:3000',
    'http://localhost:5173',
    ...(env.PT_AUTH_TRUSTED_ORIGINS?.split(',').map((s) => s.trim()).filter(Boolean) ?? []),
  ];
}

/** The configured public origins Better Auth should trust, minus any already in `existing`. */
export function configuredTrustedOrigins(existing: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of [configuredPublicAppOrigin(), configuredPublicApiUrl()]) {
    const v = raw?.trim();
    if (!v) continue;
    let origin: string;
    try { origin = new URL(v).origin; } catch { continue; }
    if (origin === 'null' || existing.includes(origin) || out.includes(origin)) continue;
    out.push(origin);
  }
  return out;
}
