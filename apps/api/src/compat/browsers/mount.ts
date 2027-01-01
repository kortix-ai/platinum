// Mounts every cloud-browser vendor at /compat/<vendor> on the control plane's app, each behind
// its own flag (config.ts flags.compat_<vendor>_enabled; off = 404 before anything runs).
//
// Production dependencies: the shared compat authentication (compat/core/auth.ts), the native
// backend sending every call through the app's own /v1/browsers stack (core/native.ts), one
// write-budget charge per mutating vendor call, and the connection held open through a create.
//
// A new vendor: its folder (see core/types.ts) and one entry in VENDORS.

import type { Hono } from 'hono';
import { authenticateCompatToken } from '../core/auth';
import { cfgBool, K } from '../../config';
import { suspendServerIdleTimeout } from '../../responseStream';
import { orgWriteDecision } from '../../writeLimit';
import { servedHere } from '../../crossRegionProxy';
import { apiOriginForRegion, normalizeToPublicRegion } from '../../regions';
import { forwardVendorCreate } from './core/regionForward';
import { nativeBackend, type Dispatch } from './core/native';
import type { VendorApp, VendorDeps } from './core/vendorApp';
import { browserbaseRoutes } from './browserbase/router';
import { steelRoutes } from './steel/router';
import { kernelRoutes } from './kernel/router';
import { browserUseRoutes } from './browseruse/router';
import { hyperbrowserRoutes } from './hyperbrowser/router';
import { anchorRoutes } from './anchor/router';

export const VENDORS: { vendor: string; flag: string; routes: (deps: VendorDeps) => VendorApp }[] = [
  { vendor: 'browserbase', flag: K.COMPAT_BROWSERBASE_ENABLED, routes: browserbaseRoutes },
  { vendor: 'steel', flag: K.COMPAT_STEEL_ENABLED, routes: steelRoutes },
  { vendor: 'kernel', flag: K.COMPAT_KERNEL_ENABLED, routes: kernelRoutes },
  { vendor: 'browser-use', flag: K.COMPAT_BROWSER_USE_ENABLED, routes: browserUseRoutes },
  { vendor: 'hyperbrowser', flag: K.COMPAT_HYPERBROWSER_ENABLED, routes: hyperbrowserRoutes },
  { vendor: 'anchor', flag: K.COMPAT_ANCHOR_ENABLED, routes: anchorRoutes },
];

export function productionDeps(dispatch: Dispatch): VendorDeps {
  return {
    authenticate: authenticateCompatToken,
    backend: (auth, token, req) => nativeBackend({ auth, token, dispatch, from: req }),
    // The /v1 limiter's rule (server.ts), charged once per vendor call (vendorApp admits only
    // organization credentials, so every caller is limited).
    chargeWrite: (auth, method) => {
      const d = orgWriteDecision(auth.orgId, method, '/v1/browsers');
      return d.ok ? null : d.retryAfterS ?? 1;
    },
    hold: (c) => suspendServerIdleTimeout(c.env, c.req.raw),
    regionForward: (req, region, body) => forwardVendorCreate(req, region, body, {
      served: servedHere,
      origin: (r) => { const pub = normalizeToPublicRegion(r); return pub ? apiOriginForRegion(pub) : null; },
      fetch: (url, init) => fetch(url, init),
    }),
  };
}

/** The path prefixes the public OpenAPI leaves out: a vendor's surface is described by its own
 *  API reference, and one switched off is not there at all. */
export function compatBrowserPrefixes(): string[] {
  return VENDORS.map((v) => `/compat/${v.vendor}`);
}

export function mountBrowserCompat(app: Hono<any>, dispatch: Dispatch, deps: VendorDeps = productionDeps(dispatch)): void {
  for (const v of VENDORS) {
    const gate = (c: any, next: () => Promise<void>) =>
      cfgBool(v.flag) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404);
    app.use(`/compat/${v.vendor}`, gate);
    app.use(`/compat/${v.vendor}/*`, gate);
    app.route(`/compat/${v.vendor}`, v.routes(deps));
  }
}
