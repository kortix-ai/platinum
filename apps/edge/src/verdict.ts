import { isPlatformSetCookie } from './platformCookies';

// THE EDGE'S OWN VERDICTS ARE MARKED.
//
// A response the edge generates itself — no such sandbox, port not exposed,
// token missing or bad, sandbox not running, upstream unreachable — is not a
// response the sandbox served. The control plane meters requests for billing
// and must not bill the customer for traffic the edge turned away: within
// seconds of a certificate appearing in the CT logs, scanners probe the new
// hostname (measured on dev 2026-09-05: 56 rejected probes in 75 s against a
// sandbox that received one real request). This header is the contract that
// lets the control plane tell the two apart. Mirrored by name in
// apps/api/src/sandboxProxy.ts (EDGE_VERDICT_HEADER) — a test there pins it.
export const EDGE_VERDICT_HEADER = 'x-pt-edge-verdict';
/** Positive proof that the edge forwarded this response to a guest. */
export const EDGE_SERVED_HEADER = 'x-pt-edge-served';

/** A response from the edge itself, carrying the reason it was not proxied. */
export function edgeVerdict(body: string, status: number, reason: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { ...headers, [EDGE_VERDICT_HEADER]: reason } });
}

/**
 * A header the sandbox's own response may not carry through the edge. The
 * verdict header means "the edge answered this itself"; an app that set it on
 * its 200s would make every one of its requests free at the control plane's
 * meter. It is the edge's to set, so it is stripped from anything the sandbox
 * sends back.
 */
export function isEdgeOnlyResponseHeader(lowerName: string): boolean {
  return lowerName === EDGE_VERDICT_HEADER || lowerName === EDGE_SERVED_HEADER;
}

/**
 * Copy one guest header only when it cannot impersonate an edge protocol fact,
 * and never a Set-Cookie that names a platform cookie: a guest answering
 * `Set-Cookie: __Secure-pt.session_token=…; Domain=.platinum.dev` would plant
 * (or expire) the dashboard's session from a preview (platformCookies.ts).
 * Every other Set-Cookie passes, so an app's hundreds of cookies still arrive.
 */
export function appendGuestResponseHeader(headers: Headers, name: string, value: string): void {
  const lower = name.toLowerCase();
  if (isEdgeOnlyResponseHeader(lower)) return;
  if (lower === 'set-cookie' && isPlatformSetCookie(value)) return;
  headers.append(name, value);
}

/** Stamp the proof after guest-controlled headers have been removed. */
export function stampGuestResponse(headers: Headers): void {
  headers.set(EDGE_SERVED_HEADER, '1');
}
