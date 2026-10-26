import type { NextConfig } from "next";
import { createMDX } from "fumadocs-mdx/next";
import { AGENT_LINK_HEADER } from "./lib/agent-discovery";
import { SECURITY_HEADERS } from "./lib/security-headers";

// Every Vercel branch supplies its matching control-plane origin. Browser HTTP
// stays same-origin while dev, staging, and production remain isolated.
const API_ORIGIN =
  process.env.NEXT_PUBLIC_API_ORIGIN ?? "https://api.platinum.dev";

const nextConfig: NextConfig = {
  // Pin Turbopack's workspace root to this app — the repo also has a stray
  // bun.lock at /Users/vukasinkubet/dev/platinum-dev/ which makes Turbopack
  // log a "multiple lockfiles" warning and walk a much larger tree. On Vercel
  // we let outputFileTracingRoot win automatically (it's set to /vercel/path0)
  // so we only override the turbopack root in local dev.
  ...(process.env.VERCEL ? {} : { turbopack: { root: __dirname } }),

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
      headers: [...SECURITY_HEADERS],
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

  // The site moved from /brand/site to the root (2026-10-22): keep old links.
  async redirects() {
    return [
      { source: "/brand/site", destination: "/", permanent: true },
      { source: "/brand/site/split", destination: "/split", permanent: true },
      { source: "/brand/site/blog", destination: "/blog", permanent: true },
      { source: "/brand/site/blog/:slug", destination: "/blog/:slug", permanent: true },
    ];
  },

  async rewrites() {
    return [
      // /_admin/* → /admin/* — Next's filesystem router treats _-prefixed
      // folders as private (non-routable), so the public URL stays /_admin
      // while the file lives at app/admin/page.tsx.
      { source: "/_admin", destination: "/admin" },
      { source: "/_admin/", destination: "/admin" },
      { source: "/_admin/:path*", destination: "/admin/:path*" },

      // /osx → public/osx.html. Deliberately NOT an app/ route: the page is a
      // single hand-written HTML 4.01 document that has to run in browsers
      // older than every framework on this repo, so it must be served verbatim
      // with no React, no hydration script and no bundle attached to it.
      { source: "/osx", destination: "/osx.html" },

      { source: "/api/:path*", destination: `${API_ORIGIN}/api/:path*` },
      { source: "/internal/:path*", destination: `${API_ORIGIN}/internal/:path*` },
      { source: "/v1/:path*", destination: `${API_ORIGIN}/v1/:path*` },
      { source: "/openapi.json", destination: `${API_ORIGIN}/openapi.json` },
      // Authenticated Streamable HTTP MCP transport. Discovery metadata lives
      // at /.well-known/mcp/server-card.json; the transport itself runs on the
      // control plane and is also reachable same-origin for browser agents.
      { source: "/mcp", destination: `${API_ORIGIN}/mcp` },
      // Public status page lives on the control plane (computed from live fleet
      // signals). Proxy it onto the apex so the human-typed URL works.
      { source: "/status", destination: `${API_ORIGIN}/status` },
      { source: "/status.json", destination: `${API_ORIGIN}/status.json` },
      // The regex constraint only matches paths ending in .md; the captured
      // :slug (e.g. "quickstart.md") passes through unchanged to the API.
      { source: "/docs/:slug(.+\\.md)", destination: `${API_ORIGIN}/docs/:slug` },
    ];
  },
};

// Fumadocs-MDX compiles the repo's docs/*.md (see source.config.ts) into the
// .source/ collection consumed by lib/source.ts.
const withMDX = createMDX();

export default withMDX(nextConfig);
