import type { Metadata, Viewport } from "next";
import { JetBrains_Mono, Inter } from "next/font/google";
import { Analytics } from "@vercel/analytics/next";
import "./globals.css";

const jetbrains = JetBrains_Mono({
  subsets: ["latin"],
  weight: ["300", "400", "500", "600"],
  variable: "--font-jetbrains",
  display: "swap",
});

const inter = Inter({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  variable: "--font-inter",
  display: "swap",
});

export const metadata: Metadata = {
  // Absolute base for resolving relative OG/Twitter image URLs (the per-page
  // docs cards use relative paths). Overridable at deploy; defaults to the
  // domain the docs use throughout.
  metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL ?? "https://platinum.dev"),
  title: "Platinum: the sandbox cloud for AI agents",
  description:
    "Every sandbox is a real VM. A clear API, SDK, CLI, and MCP surface for AI agents.",
  icons: {
    icon:
      "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Crect x='5' y='5' width='14' height='14' fill='%23fafafb'/%3E%3C/svg%3E",
    apple:
      "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Crect width='24' height='24' fill='%230a0a0a'/%3E%3Crect x='5' y='5' width='14' height='14' fill='%23fafafb'/%3E%3C/svg%3E",
  },
  openGraph: {
    title: "Platinum: the sandbox cloud for AI agents",
    description:
      "One KVM microVM per sandbox, with explicit TypeScript, Python, CLI, and MCP clients.",
    type: "website",
    url: "https://platinum.dev/",
    images: ["/aec-cover.png"],
  },
  twitter: {
    card: "summary_large_image",
    title: "Platinum: the sandbox cloud for AI agents",
    description: "One VM per sandbox · simple API · verified SDKs",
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
        {children}
        <Analytics />
      </body>
    </html>
  );
}
