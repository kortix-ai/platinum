import type { NextConfig } from "next";
import { createMDX } from "fumadocs-mdx/next";
import { AGENT_LINK_HEADER, AUTOMATION_POLICY_HEADER } from "./lib/agent-discovery";
import { LIVE_HEADERS, SECURITY_HEADERS } from "./lib/security-headers";
import { apiRewrites } from "./lib/api-proxy";
import { BLOG_MD_REWRITE } from "./lib/blog-routes";

// Every Vercel branch supplies its matching control-plane origin. Browser HTTP
// stays same-origin while dev, staging, and production remain isolated.
const API_ORIGIN =
  process.env.NEXT_PUBLIC_API_ORIGIN ?? "https://api.platinum.dev";

const nextConfig: NextConfig = {
  // The dev-only Next.js badge sits bottom-right: bottom-left is the dashboard rail's organization switcher.
  devIndicators: { position: 'bottom-right' },

  // Pin Turbopack's workspace root to this app — the repo also has a stray
  // bun.lock at /Users/vukasinkubet/dev/platinum-dev/ which makes Turbopack
  // log a "multiple lockfiles" warning and walk a much larger tree. On Vercel
  // we let outputFileTracingRoot win automatically (it's set to /vercel/path0)
  // so we only override the turbopack root in local dev.
  ...(process.env.VERCEL ? {} : { turbopack: { root: __dirname } }),

  // Skew Protection on Vercel. CI builds this app and uploads the output
  // (infra/scripts/vercel-deploy-prebuilt.sh); Vercel supplies a deployment ID
  // only to builds it runs, so that script sets a unique one. Unset elsewhere.
  deploymentId: process.env.PLATINUM_VERCEL_DEPLOYMENT_ID || undefined,

  // The dashboard + admin pages are 1:1 ports from apps/web/*.html and are
  // marked @ts-nocheck on purpose — strict types come in the redesign pass.
  // We typecheck the rest of the app via `bun run typecheck` separately, so
  // skip Next's build-time TS/lint gate to avoid blocking deploys on the
  // lifted code.
  typescript: { ignoreBuildErrors: true },
  // (Next 16 dropped `next lint` so there's no eslint config field here —
  // we run eslint as its own check via `bun run lint`.)

  async headers() {
    return [{
      // Anti-framing + baseline CSP/nosniff/Referrer-Policy on EVERY route
      // (security review M3/LM3). Why each one, and why there is no
      // script-src or HSTS here: lib/security-headers.ts.
      source: "/:path*",
      headers: [...SECURITY_HEADERS, { key: "X-Automation-Policy", value: AUTOMATION_POLICY_HEADER }],
    }, {
      // The live view (app/live) is made to sit in another site's iframe. Its link rides in the
      // URL fragment and is the only access, so whoever can frame the page already holds the
      // link: framing it gives nothing away. The later rule wins for the keys both set.
      source: "/live",
      headers: [...LIVE_HEADERS],
    }, {
      source: "/",
      headers: [
        { key: "Link", value: AGENT_LINK_HEADER },
        {
          key: "Vary",
          value: "Accept, RSC, Next-Router-State-Tree, Next-Router-Prefetch, Next-Router-Segment-Prefetch",
        },
      ],
    }];
  },

  async redirects() {
    return [
      // The brand and design system live on one page (app/design-system). /brand was the logo page from
      // 2026-10-21 (#1837) and is linked from outside; /designsystem is how people type it.
      { source: "/brand", destination: "/design-system", permanent: true },
      { source: "/designsystem", destination: "/design-system", permanent: true },
      // The Referrals page is a dashboard view (app/dashboard/ReferralsTab.tsx); a
      // readable path to it for links and emails.
      { source: "/dashboard/referrals", destination: "/dashboard#referrals", permanent: false },
      // Bare /api has no control-plane handler (/api/* proxies /api/auth/* etc.); send visitors to the API reference.
      { source: "/api", destination: "/docs/api", permanent: false },
      // The four example pages were removed from the docs (2026-12-04); posts and outside links still name them.
      { source: "/docs/code-interpreter", destination: "/docs/exec#keep-state-between-calls", permanent: true },
      { source: "/docs/claude-code", destination: "/docs/agents", permanent: true },
      { source: "/docs/codex", destination: "/docs/agents", permanent: true },
      { source: "/docs/dev-sandbox", destination: "/docs/sandboxes", permanent: true },
      { source: "/docs/declarative-builder", destination: "/docs/templates#build-a-template-from-steps", permanent: true },
      { source: "/docs/build-from-steps", destination: "/docs/templates#build-a-template-from-steps", permanent: true },
      // The Docker tutorial was retired; dockerd runs as a managed process.
      { source: "/docs/docker", destination: "/docs/processes", permanent: true },
      // The agent-framework pages moved to their own tab (2026-12-04).
      { source: "/docs/sdk/:fw(adk|browser-use|deepagents|mastra|openai-agents|pydantic-ai)", destination: "/docs/frameworks/:fw", permanent: true },
      // /pricing is a page of its own (app/pricing) since 2026-11-30; the old redirect to /#pricing is gone.
    ];
  },

  async rewrites() {
    return [
      // /_admin/* → /admin/* — Next's filesystem router treats _-prefixed
      // folders as private (non-routable), so the public URL stays /_admin
      // while the file lives at app/admin/page.tsx.
      { source: "/hula", destination: "/hula.html" },
      { source: "/_admin", destination: "/admin" },
      { source: "/_admin/", destination: "/admin" },
      { source: "/_admin/:path*", destination: "/admin/:path*" },

      // /osx → public/osx.html. Deliberately NOT an app/ route: the page is a
      // single hand-written HTML 4.01 document that has to run in browsers
      // older than every framework on this repo, so it must be served verbatim
      // with no React, no hydration script and no bundle attached to it.
      { source: "/osx", destination: "/osx.html" },

      // /blog/<slug>.md → the /md route: a post's Markdown twin, like a nested guide's /docs/<path>.md.
      BLOG_MD_REWRITE,

      ...apiRewrites(API_ORIGIN),
    ];
  },
};

// Fumadocs-MDX compiles the repo's docs/*.md (see source.config.ts) into the
// .source/ collection consumed by lib/source.ts.
const withMDX = createMDX();

export default withMDX(nextConfig);
