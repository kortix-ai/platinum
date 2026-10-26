import type { Metadata, Viewport } from "next";
import { JetBrains_Mono } from "next/font/google";
import localFont from "next/font/local";
import { Analytics } from "@vercel/analytics/next";
import WebMcpTools from "./_agent/webmcp-tools";
import { SITE_ORIGIN } from "@/lib/site";
import "./globals.css";

const jetbrains = JetBrains_Mono({
  subsets: ["latin"],
  weight: ["300", "400", "500", "600"],
  variable: "--font-jetbrains",
  display: "swap",
});

const inter = localFont({
  src: "./fonts/inter/Inter.woff2",
  weight: "400 600",
  style: "normal",
  variable: "--font-inter",
  display: "swap",
});

export const metadata: Metadata = {
  // Absolute base for resolving relative OG/Twitter image URLs (the per-page
  // docs cards use relative paths). Overridable at deploy; defaults to the
  // domain the docs use throughout.
  metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL ?? SITE_ORIGIN),
  title: {
    default: "Platinum: the sandbox cloud for AI agents",
    template: "%s — Platinum",
  },
  description:
    "The AI agent cloud: sandboxes, volumes and inference for AI agents. Stop and resume any time, snapshot and fork, billed by the second.",
  keywords: [
    "AI agent sandbox", "code execution sandbox", "microVM sandbox", "code interpreter API",
    "AI sandbox cloud", "run AI-generated code", "agent infrastructure", "E2B alternative",
  ],
  alternates: { canonical: "/" },
  icons: {
    icon:
      "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Crect x='5' y='5' width='14' height='14' fill='%23fafafb'/%3E%3C/svg%3E",
    apple:
      "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Crect width='24' height='24' fill='%230a0a0a'/%3E%3Crect x='5' y='5' width='14' height='14' fill='%23fafafb'/%3E%3C/svg%3E",
  },
  openGraph: {
    title: "Platinum: the sandbox cloud for AI agents",
    description:
      "Sandboxes on demand: stop/resume, snapshot & fork — a third cheaper than other sandbox clouds.",
    type: "website",
    url: `${SITE_ORIGIN}/`,
    images: ["/aec-cover.png"],
  },
  twitter: {
    card: "summary_large_image",
    title: "Platinum: the sandbox cloud for AI agents",
    description: "Sandboxes on demand: stop/resume, snapshot & fork — a third cheaper than other sandbox clouds.",
    images: ["/aec-cover.png"],
  },
};

export const viewport: Viewport = {
  themeColor: "#0a0a0a",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    // next-themes (via Fumadocs' RootProvider) sets the theme class/style on
    // <html> before React hydrates, so the server markup can't match — suppress
    // the expected one-level warning on this element only.
    <html lang="en" className={`${jetbrains.variable} ${inter.variable}`} suppressHydrationWarning>
      <body className="min-h-screen">
        {/* No-flash theme boot — runs before first paint. For a light-theme
            dashboard/admin refresh it makes <html> light so the body paints
            white instead of the default dark (the SPA only adds its inner
            .pt-light after React mounts). Route-scoped so landing/docs stay
            dark; the SPA keeps .pt-boot-light in sync at runtime. */}
        <script
          dangerouslySetInnerHTML={{
            __html:
              "(function(){try{var s=localStorage.getItem('pt-theme');if(s==='light')document.documentElement.setAttribute('data-pt-theme','light');var p=location.pathname;if(p.indexOf('/dashboard')!==0&&p.indexOf('/admin')!==0&&p.indexOf('/_admin')!==0)return;var admin=p.indexOf('/admin')===0||p.indexOf('/_admin')===0;var light=s==='light'?true:s==='dark'?false:(admin&&window.matchMedia&&!window.matchMedia('(prefers-color-scheme: dark)').matches);if(light)document.documentElement.classList.add('pt-boot-light');}catch(e){}})();",
          }}
        />
        {/* Logo/type Tweaks (app/brand/_kit/tweaks.tsx), applied before paint on
            every route so the logo matches everywhere, docs and dashboard included. */}
        <script
          dangerouslySetInnerHTML={{
            __html:
              "(function(){try{var t=JSON.parse(localStorage.getItem('pt-tweaks')||'{}'),d={logo:'unbounded',font:'geist'},e=document.documentElement;for(var k in d){if(t[k]&&t[k]!==d[k])e.setAttribute('data-tw-'+k,t[k]);}}catch(e){}})();",
          }}
        />
        <WebMcpTools />
        {children}
        <Analytics />
      </body>
    </html>
  );
}
