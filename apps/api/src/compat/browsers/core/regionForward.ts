// A vendor create naming a region another control plane serves is sent there whole, as the
// vendor request it is, with the caller's own credential (as crossRegionProxy.ts forwards a native
// create). The owning region's compat layer makes it in-process there: the native API takes
// `pt.compat.` metadata only from the compat layer's in-process requests (api/browsers.ts), so a
// native create forwarded between regions could not carry the session's bookkeeping.

import { BrowserCompatError } from './errors';

/** The loop guard the native forward uses (crossRegionProxy.ts PROXY_HEADER). */
export const PROXIED = 'x-pt-proxied';

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'host', 'content-length', 'content-encoding',
]);

export type RegionHop = {
  /** Whether this control plane serves the Platinum region. */
  served: (region: string) => boolean;
  /** The API origin of the region's control plane, or null when none is known. */
  origin: (region: string) => string | null;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
};

export async function forwardVendorCreate(req: Request, region: string, body: string, hop: RegionHop): Promise<Response | null> {
  if (hop.served(region)) return null;
  if (req.headers.get(PROXIED) === '1') {
    throw new BrowserCompatError(502, `region "${region}" is not served by the control plane this create was forwarded to`, { code: 'region_loop' });
  }
  const origin = hop.origin(region);
  if (!origin) return null;
  const url = new URL(req.url);
  const headers = new Headers();
  req.headers.forEach((v, k) => { if (!HOP_BY_HOP.has(k.toLowerCase())) headers.set(k, v); });
  headers.set(PROXIED, '1');
  headers.set('content-type', 'application/json');
  const up = await hop.fetch(`${origin.replace(/\/+$/, '')}${url.pathname}${url.search}`, { method: req.method, headers, body, redirect: 'manual' });
  // Read whole: the runtime has already decoded any Content-Encoding, so it is not passed on.
  const bytes = await up.arrayBuffer();
  const out = new Headers();
  up.headers.forEach((v, k) => { if (!HOP_BY_HOP.has(k.toLowerCase())) out.set(k, v); });
  out.set('x-pt-served-by', origin);
  return new Response(bytes, { status: up.status, headers: out });
}
