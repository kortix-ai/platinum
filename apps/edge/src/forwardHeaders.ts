// The header contract between the edge and a guest app.
//
// WHY THIS IS ITS OWN MODULE
// This used to be four inline `fwHeaders.set(...)` lines in the middle of the
// request handler, which meant nothing could test it — and one of them was
// wrong for as long as the edge has existed: `x-forwarded-proto` was hardcoded
// to `'http'`, describing the LAST HOP (CP → edge is plain HTTP inside the
// private network) rather than the request the user made. Every preview URL is
// served over HTTPS via Caddy, so every guest app on the fleet was told its
// HTTPS request was plain HTTP.
//
// That is invisible from inside: the request succeeds, and the app simply builds
// an `http://` OAuth callback, or redirect-loops because it forces HTTPS, or
// drops a `Secure` cookie. It looks like the app's bug. It was ours, and it
// survived because the value was a literal in a code path with no unit test —
// measured on prod 2026-08-04 by putting a byte-exact echo server behind a real
// preview URL and reading what actually arrived.
//
// So the contract now lives in one pure function with the properties pinned in
// forwardHeaders.test.ts. Anything that changes what a guest sees has to change
// a test that says why.

export type ForwardTarget = { port: number; shortId: string };

const EDGE_ONLY_HEADERS = new Set([
  'x-pt-token',
  'x-pt-preview-token',
  'x-pt-route',
  'x-pt-route-sig',
]);

/**
 * Build the headers the edge sends upstream to the guest.
 *
 * `incoming` is the client's request headers, `host` the public Host it used.
 * Returns a NEW Headers object; the input is never mutated.
 */
export function buildForwardHeaders(
  incoming: Headers,
  host: string,
  target: ForwardTarget,
  clientIp: string,
): Headers {
  const out = new Headers(incoming);
  for (const header of EDGE_ONLY_HEADERS) out.delete(header);

  // The guest's own router keys off `<port>-<shortId>`, so the Host is rewritten
  // to an internal name it can parse. The PUBLIC hostname is preserved in
  // x-forwarded-host — an app that needs to build absolute URLs must read that,
  // not Host.
  out.set('host', `${target.port}-${target.shortId}.aec.local`);
  out.set('x-forwarded-host', host);
  out.set('x-forwarded-for', clientIp);

  // Preserve the scheme the CLIENT used. The CP derives this from the incoming
  // URL and passes it down; honour it, and only fall back when there is nothing
  // to honour. Never hardcode — see the module comment.
  out.set('x-forwarded-proto', incoming.get('x-forwarded-proto') ?? 'http');

  return out;
}

/**
 * The WebSocket path can only carry a plain object, and historically carried a
 * SMALLER set of headers than the HTTP path — it never sent x-forwarded-proto at
 * all. Same contract, same source of truth.
 */
export function buildForwardHeadersWs(
  incoming: Headers,
  host: string,
  clientIp: string,
  carry: readonly string[] = ['cookie', 'sec-websocket-protocol', 'origin', 'user-agent'],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of carry) {
    if (EDGE_ONLY_HEADERS.has(h.toLowerCase())) continue;
    const v = incoming.get(h);
    if (v) out[h] = v;
  }
  out['x-forwarded-for'] = clientIp;
  out['x-forwarded-host'] = host;
  out['x-forwarded-proto'] = incoming.get('x-forwarded-proto') ?? 'http';
  return out;
}
