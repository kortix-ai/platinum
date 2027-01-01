// Which server-supplied `api_url` a sandbox handle may pin itself (and the
// bearer token) to.
//
// Every sandbox object carries `api_url`, the origin of the control plane that
// owns it (apps/api/src/regions.ts apiOriginForRegion), and the handle sends
// every call, token included, there (Platinum.forOrigin). Security review
// 2026-10-22: the SDK took that value verbatim, so one bad value meant the
// user's org token went somewhere the user never configured, for example a
// `http://` origin (the token in cleartext on the wire) or any host at all.
// apiOriginForRegion's own comment records the real version of this: a lane
// that fell back to Production sent Development/Staging bearers to the wrong
// environment.
//
// The documented regional layout only ever needs names under the configured
// API host's parent domain:
//   api.platinum.dev  <->  us-east.api.platinum.dev   (explicit api_origin, prod)
//   www.platinum.dev  ->   api.platinum.dev           (client pointed at the web proxy)
//   <region>.<PT_API_HOST>                            (the derived default)
// So a pin is honoured only when:
//   - the scheme is https, or http when the target is loopback or the user
//     already configured a plaintext http API (local dev / an explicit choice);
//   - the URL carries no userinfo;
//   - the host is the configured host, or a name under the configured host's
//     parent domain (the parent of `api.platinum.dev` is `platinum.dev`; a
//     two-label host is its own parent), or both are loopback.
// Anything else returns null and the handle stays on the configured origin.
// That is a working fallback, not an outage: the configured control plane
// proxies sandbox HTTP calls to the owning region server-side
// (apps/api/src/crossRegionProxy.ts). Only the terminal WebSocket needs the
// pin, and it only loses it for an api_url this rule refuses.
//
// The bound is the operator's domain, not "API hosts only". On the hosted
// service platinum.dev also holds tenant preview hosts (*.sbx.platinum.dev).
// api_url is computed by the control plane from its region map and is never
// tenant input, so this rule closes off-domain and cleartext pins. It does not
// replace the server's own correctness.
const isLoopback = (host: string): boolean =>
  host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);

const isIp = (host: string): boolean => host.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host);

/** The normalized `candidate` (trimmed, no trailing slash) when a client
 *  configured for `configured` may send its bearer there; otherwise null. */
export function pinnableOrigin(configured: string, candidate: string): string | null {
  const o = candidate.trim().replace(/\/+$/, '');
  let home: URL, target: URL;
  try {
    home = new URL(configured);
    target = new URL(o);
  } catch {
    return null;
  }
  if (target.username || target.password) return null;
  const host = target.hostname.toLowerCase();
  const homeHost = home.hostname.toLowerCase();

  if (target.protocol === 'http:') {
    if (!isLoopback(host) && home.protocol !== 'http:') return null;
  } else if (target.protocol !== 'https:') {
    return null;
  }

  if (host === homeHost) return o;
  if (isLoopback(host) && isLoopback(homeHost)) return o;
  if (isIp(host) || isIp(homeHost)) return null;
  const labels = homeHost.split('.');
  const parent = labels.length > 2 ? labels.slice(1).join('.') : homeHost;
  return host === parent || host.endsWith('.' + parent) ? o : null;
}
