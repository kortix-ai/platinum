// The vendor routers on a local port with the in-memory browser service (fakeBackend.fixture.ts),
// for running a verify/compat driver (browsers_py.py, browsers_ts.mjs) with no control plane:
//
//   PT_STUB_KEY=pt_live_x [PT_STUB_CDP=ws://127.0.0.1:9222/devtools/browser/…] bun stubServer.fixture.ts
//
// Prints `READY <base url>` once listening. PT_STUB_CDP hands every session that Chromium's CDP URL.

import { Hono } from 'hono';
import { FakeBackend } from './fakeBackend.fixture';
import { browserbaseRoutes } from './browserbase/router';
import { steelRoutes } from './steel/router';
import { kernelRoutes } from './kernel/router';
import { browserUseRoutes } from './browseruse/router';
import { hyperbrowserRoutes } from './hyperbrowser/router';
import { anchorRoutes } from './anchor/router';
import type { VendorDeps } from './core/vendorApp';

const key = process.env.PT_STUB_KEY;
if (!key) throw new Error('set PT_STUB_KEY');
const fake = new FakeBackend({ orgId: 'org_stub', cdp: process.env.PT_STUB_CDP, chromium: !!process.env.PT_STUB_CDP, serves: ['viewport'] });
const deps: VendorDeps = {
  authenticate: async (_req, token) => (token === key ? { orgId: 'org_stub', apiKeyId: 'key_stub', role: 'org', orgRole: 'owner' } : null),
  backend: () => fake,
};
const app = new Hono();
app.route('/compat/browserbase', browserbaseRoutes(deps));
app.route('/compat/steel', steelRoutes(deps));
app.route('/compat/kernel', kernelRoutes(deps));
app.route('/compat/browser-use', browserUseRoutes(deps));
app.route('/compat/hyperbrowser', hyperbrowserRoutes(deps));
app.route('/compat/anchor', anchorRoutes(deps));
const server = Bun.serve({ port: Number(process.env.PORT ?? 0), hostname: '127.0.0.1', fetch: app.fetch });
console.log(`READY http://127.0.0.1:${server.port}`);
