import type { NextConfig } from "next";
import { createMDX } from "fumadocs-mdx/next";
import { AGENT_LINK_HEADER } from "./lib/agent-discovery";

// All API traffic proxies to the control-plane (api.platinum.dev) on the same
// origin so Better Auth's `pt.session_token` cookie (Domain=.platinum.dev) is
// sent automatically. Mirrors the existing apps/web/vercel.json rewrites 1:1.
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

  async rewrites() {
    return [
      // /_admin/* → /admin/* — Next's filesystem router treats _-prefixed
      // folders as private (non-routable), so the public URL stays /_admin
      // while the file lives at app/admin/page.tsx.
      { source: "/_admin", destination: "/admin" },
      { source: "/_admin/", destination: "/admin" },
      { source: "/_admin/:path*", destination: "/admin/:path*" },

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
