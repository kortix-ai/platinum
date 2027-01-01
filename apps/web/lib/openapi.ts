// OpenAPI server for the docs: fetches the live spec from the control plane,
// trims it to the public API-key surface, and rewrites `servers` so the
// playground's requests ride the same-origin rewrite proxy (next.config.ts)
// — cookies/bearer go straight to the CP with no CORS dance.
import { readFileSync } from 'node:fs';
import { createOpenAPI } from 'fumadocs-openapi/server';
import { fetchJsonWithRetry } from '@/lib/spec-fetch';
import { normalizeMediaTypes } from '@/lib/openapi-media';

const API = process.env.NEXT_PUBLIC_API_ORIGIN ?? 'https://api.platinum.dev';

// Dashboard/operator/internal-callback surfaces don't belong in the public API-key reference.
// gpu/capacity/runtimes are fleet introspection; auth rides the dashboard;
// browser-captcha/browser-recordings/web-bot-auth are per-browser/verifier callbacks;
// public/referrals are website/session-only flows.
const HIDDEN_TAGS = new Set([
  'internal',
  'admin',
  'auth',
  'gpu',
  'capacity',
  'runtimes',
  'browser-captcha',
  'browser-recordings',
  'public',
  'referrals',
  'web-bot-auth',
]);

// Billing mixes dashboard checkout/Stripe endpoints with the public API-key
// endpoints documented in docs/billing.md. Expose only the documented API surface.
const PUBLIC_BILLING_PATHS = new Set([
  '/v1/billing/usage',
  '/v1/billing/events',
  '/v1/billing/volume-usage',
  '/v1/billing/limits',
  '/v1/billing/user-limits',
  '/v1/billing/user-limits/{userId}',
  '/v1/billing/auto-topup',
]);

// Operator-only operations that live under an otherwise-public tag.
// migrate is admin-gated server-side (tenants get 403) — showing it with a
// playground Send button would be misleading.
// PTXP-only (flags.ptxp_enabled): never in the public reference.
const HIDDEN_PATHS = new Set(['/v1/sandboxes/{id}/migrate', '/v1/sandboxes/{id}/layout']);

// Apps are granted to one organization at a time. The control plane leaves them out of its spec (hiddenApiPrefixes in
// apps/api/src/server.ts); the committed spec the console image is built from describes them, for the SDKs' types.
const isHiddenPath = (path: string) => HIDDEN_PATHS.has(path) || /^\/v1\/apps(\/|$)/.test(path);

// Sidebar copy for the tags we keep (falls back to the tag name).
const TAG_TITLES: Record<string, string> = {
  sandboxes: 'Sandboxes',
  files: 'Files',
  volumes: 'Volumes',
  browsers: 'Browsers',
  templates: 'Templates',
  runners: 'Runners',
  inference: 'AI Gateway',
  secrets: 'Secrets',
  webhooks: 'Webhooks',
  billing: 'Billing',
  audit: 'Audit',
  ops: 'Platform',
  regions: 'Platform',
  me: 'Platform',
};

// PT_OPENAPI_SPEC_FILE: read the spec from a file instead of the live control
// plane. The console image sets it, because the build runs where no control
// plane is reachable.
async function fetchSpec() {
  const file = process.env.PT_OPENAPI_SPEC_FILE;
  if (file) return JSON.parse(readFileSync(file, 'utf8'));
  return fetchJsonWithRetry(`${API}/openapi.json`);
}

export async function loadSpec() {
  const spec = await fetchSpec();
  normalizeMediaTypes(spec);

  // The live spec's info.title/description carry positioning + implementation
  // detail we don't surface in the public reference (substrate branding,
  // third-party-SDK-compatibility claims). Replace with neutral copy — this
  // flows through to the API pages and their bundled LLM text.
  spec.info = {
    ...(spec.info ?? {}),
    title: 'Platinum API',
    description: 'Hardware-isolated sandboxes for AI agents. REST API reference.',
  };

  for (const [path, ops] of Object.entries<any>(spec.paths ?? {})) {
    // Public reference = the /v1 surface. Health probes, installer scripts
    // and other root-level plumbing don't belong here.
    if (!path.startsWith('/v1/') || isHiddenPath(path)) {
      delete spec.paths[path];
      continue;
    }
    for (const [method, op] of Object.entries<any>(ops)) {
      const tag = op?.tags?.[0];
      if (tag && HIDDEN_TAGS.has(tag)) {
        delete ops[method];
        continue;
      }
      if (tag === 'billing' && !PUBLIC_BILLING_PATHS.has(path)) {
        delete ops[method];
        continue;
      }
      // A volume operation the API marks deprecated still answers but left the
      // reference: its replacement is a field on one that stays (apps/api/src/vol/publicApi.ts).
      if (op?.deprecated && /\/volumes(\/|$)/.test(path)) {
        delete ops[method];
        continue;
      }
      // Group the long tail of single-op platform tags under one heading.
      if (tag && TAG_TITLES[tag] === 'Platform') op.tags = ['platform'];
    }
    if (Object.keys(ops).length === 0) delete spec.paths[path];
  }

  // groupBy:'tag' page generation resolves tags against the spec-level tag
  // registry — without this, zero pages are generated. Build it from what
  // actually survived the filter.
  const tags = new Set<string>();
  for (const ops of Object.values<any>(spec.paths)) {
    for (const op of Object.values<any>(ops)) for (const t of (op as any).tags ?? []) tags.add(t);
  }
  spec.tags = [...tags].map((t) => ({ name: t }));

  // '/' first → playground defaults to same-origin (proxied to the CP).
  spec.servers = [
    { url: '/', description: 'This origin (proxied)' },
    { url: API, description: 'This environment (direct)' },
  ];
  return spec;
}

export const openapi = createOpenAPI({
  input: { platinum: loadSpec },
});
