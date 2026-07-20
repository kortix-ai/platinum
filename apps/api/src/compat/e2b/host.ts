// e2b host routing.
//
// The e2b SDK addresses two surfaces off a single `E2B_DOMAIN`:
//   1. control plane  — `api.<E2B_DOMAIN>`            (REST)
//   2. per-sandbox envd — `<port>-<shortId>.<E2B_DOMAIN>`, where the reserved
//      ENVD control port (49983) carries the filesystem/process/pty RPCs and any
//      OTHER port is the user's own service (already handled by sandboxProxy).
//
// We run this on a DEDICATED domain (operator sets PT_E2B_DOMAIN=e2b.<host>),
// separate from PT_SBX_DOMAIN, so nothing about the existing preview surface
// changes. `api.<domain>` + wildcard `*.<domain>` terminate at the CP.

const E2B_DOMAIN = (process.env.PT_E2B_DOMAIN ?? '').toLowerCase().replace(/^\.+|\.+$/g, '');

// e2b's reserved envd control port. The SDK builds `<ENVD_PORT>-<id>.<domain>`
// for filesystem/process/pty traffic. Overridable only if e2b changes it.
export const ENVD_PORT = parseInt(process.env.PT_E2B_ENVD_PORT ?? '49983');

export function e2bDomainConfigured(): string { return E2B_DOMAIN; }

// `api.<PT_E2B_DOMAIN>` — the control plane.
export function matchE2bApiHost(hostHeader: string): boolean {
  if (!E2B_DOMAIN) return false;
  const host = hostHeader.toLowerCase().split(':')[0];
  return host === 'api.' + E2B_DOMAIN;
}

// `<ENVD_PORT>-<shortId>.<PT_E2B_DOMAIN>` — the envd control channel for one
// sandbox. Returns the short id, or null. A NON-envd port (the user's own
// service) returns null here and is left to the existing preview/proxy path.
export function matchEnvdHost(hostHeader: string): { shortId: string } | null {
  if (!E2B_DOMAIN) return null;
  const host = hostHeader.toLowerCase().split(':')[0];
  if (!host.endsWith('.' + E2B_DOMAIN)) return null;
  const first = host.split('.')[0] ?? '';
  const m = first.match(/^(\d+)-([a-z0-9]+)$/);
  if (!m) return null;
  if (parseInt(m[1]) !== ENVD_PORT) return null;
  return { shortId: m[2] };
}

// `<port>-<shortId>.<PT_E2B_DOMAIN>` where <port> is the user's OWN service
// port — the URL the e2b SDK builds from `sandbox.getHost(port)` to reach a
// port the sandbox exposed publicly. Same parse as matchEnvdHost, but requires
// a NON-envd port in 1..65535 (the envd control port routes to the RPC handler
// above; this is real HTTP/WS traffic destined for the guest). Returns
// { port, shortId }, or null for the envd port, `api.<domain>`, a foreign
// domain, or an out-of-range port. server.ts re-hosts a match onto the existing
// sandbox-preview gateway (PT_SBX_DOMAIN).
export function matchE2bServiceHost(hostHeader: string): { port: number; shortId: string } | null {
  if (!E2B_DOMAIN) return null;
  const host = hostHeader.toLowerCase().split(':')[0];
  if (!host.endsWith('.' + E2B_DOMAIN)) return null;
  const first = host.split('.')[0] ?? '';
  const m = first.match(/^(\d+)-([a-z0-9]+)$/);
  if (!m) return null;
  const port = parseInt(m[1]);
  if (port === ENVD_PORT) return null;
  if (port < 1 || port > 65535) return null;
  return { port, shortId: m[2] };
}
