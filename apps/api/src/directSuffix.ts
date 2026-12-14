// THE DOMAIN DIRECT NAMES LIVE UNDER, AND THE ONE RULE IT MUST KEEP (apps/edge/src/directRouting.ts).
//
// A direct name (`<port>-<sandbox>.<host label>.<suffix>`) is served by a host's own edge, which
// terminates its TLS. A host runs tenants' guests, so it is the least trusted machine in the path:
// under the dashboard's domain it would receive every lured user's platform session cookie (it is
// scoped to the parent domain, PT_COOKIE_DOMAIN), and the DNS token that writes its records would
// edit the API's and the dashboard's records too. So the suffix is a SEPARATE registrable domain,
// with its own Cloudflare zone and a token scoped to that zone only (PT_CLOUDFLARE_DNS_TOKEN).
//
// PT_DIRECT_SUFFIX names it (e.g. `h.example-direct.net`). Unset, or inside the registrable domain of
// the cookie domain, the public API, the dashboard or the sandbox previews, it is refused, and with
// it every direct admission (directRouting.ts), certificate (directCert.ts) and direct URL
// (directUrl.ts): fail closed, with the reason.

import { getDomain } from 'tldts';
import { HOSTED_API_URL, HOSTED_APP_ORIGIN } from './publicUrl';

export type DirectSuffix = { suffix: string; problem: null } | { suffix: string | null; problem: string };

const hostOf = (url: string | undefined): string | null => {
  try { return url ? new URL(url).hostname.toLowerCase() : null; } catch { return null; }
};

export function directSuffixConfig(env: Record<string, string | undefined> = process.env): DirectSuffix {
  const suffix = (env.PT_DIRECT_SUFFIX ?? '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!suffix) return { suffix: null, problem: 'PT_DIRECT_SUFFIX is unset: direct routing needs its own domain' };
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(suffix) || suffix.includes('..')) return { suffix, problem: `PT_DIRECT_SUFFIX ${JSON.stringify(suffix)} is not a domain` };
  const own = getDomain(suffix);
  if (!own) return { suffix, problem: `PT_DIRECT_SUFFIX ${suffix} is not under a registrable domain` };
  const guarded: [string, string | null][] = [
    ['the dashboard session cookie\'s domain (PT_COOKIE_DOMAIN)', (env.PT_COOKIE_DOMAIN ?? '').trim().replace(/^\.+/, '') || null],
    ['the public API\'s domain (PT_PUBLIC_API_URL)', hostOf(env.PT_PUBLIC_API_URL ?? HOSTED_API_URL)],
    ['the dashboard\'s domain (PT_PUBLIC_APP_ORIGIN)', hostOf(env.PT_PUBLIC_APP_ORIGIN ?? HOSTED_APP_ORIGIN)],
    ['the sandbox previews\' domain (PT_SBX_DOMAIN)', (env.PT_SBX_DOMAIN ?? '').trim().replace(/^\.+|\.+$/g, '') || null],
  ];
  for (const [what, name] of guarded) {
    const theirs = name ? getDomain(name) : null;
    if (theirs && theirs === own) {
      return {
        suffix,
        problem: `PT_DIRECT_SUFFIX ${suffix} is inside ${theirs}, ${what}: a host terminating TLS there would receive users' platform cookies `
          + 'and its DNS token would reach the API\'s records. Use a separate registrable domain with its own Cloudflare zone.',
      };
    }
  }
  return { suffix, problem: null };
}
