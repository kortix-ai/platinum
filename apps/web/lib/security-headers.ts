// Response headers every route of the web app carries (next.config.ts applies
// them to `/:path*`). Security review 2026-10-22, M3 + LM3: the dashboard,
// /_admin and /cli-auth answered with no anti-framing header at all, so any
// site could load them in an invisible iframe and steer a signed-in user's
// clicks. /cli-auth's Authorize button mints a `scopes: ['*']` org key, so one
// stolen click is a full-org credential.
//
// What is deliberately here, and what is not:
//
// - X-Frame-Options DENY + CSP `frame-ancestors 'none'`. Nothing frames these
//   pages: the docs are part of this app, the OAuth login/consent screens are
//   served by the control plane (api.*, already DENY via Caddy), and Platinum
//   Tabs frames sandbox PREVIEWS (other origins) — it is never framed itself.
//   These two headers govern who may frame US; they do not touch the preview
//   iframes we embed. For that reason the CSP below must never grow
//   `default-src`, `frame-src` or `child-src`: those WOULD block the previews.
//
// - The rest of the CSP is the baseline that cannot break a page: no `<base>`
//   hijack, no plugins, forms only submit back to this origin. Every form in
//   the app is a JS onSubmit (fetch, then a scripted navigation), and a
//   scripted navigation is not a form submission, so `form-action` does not
//   reach the better-auth social sign-in, Stripe checkout or the CLI loopback
//   callback. No `script-src`: the inline scripts in app/layout.tsx and
//   app/page.tsx, Next's own inline bootstrap and the xterm loads from
//   cdn.jsdelivr.net would all need a nonce pipeline first, and an unproven
//   enforcing script policy is an outage.
//
// - No Strict-Transport-Security: Vercel already sends
//   `max-age=63072000` on every response of the custom domain (checked
//   2026-10-22 on www.platinum.dev and the apex). A second copy from here would
//   only add a header that can disagree with the platform's. `includeSubDomains`
//   is NOT added either: it would bind every *.platinum.dev name, including
//   ones this repo does not serve.
export const CONTENT_SECURITY_POLICY = [
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "object-src 'none'",
  "form-action 'self'",
].join('; ');

export const SECURITY_HEADERS: ReadonlyArray<{ key: string; value: string }> = [
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Content-Security-Policy', value: CONTENT_SECURITY_POLICY },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
];

// The live view (/live, app/live) answers with these instead, for the keys they share: any site
// may frame it, because its link rides in the URL fragment and is the only access to the browser
// (docs/browsers.md, "Live view"). The rest of the baseline CSP stays. X-Frame-Options has no
// "allow" value, so it is set to one browsers ignore (Chrome logs it and goes on); with a
// frame-ancestors directive present, CSP3 also has browsers ignore X-Frame-Options.
export const LIVE_CONTENT_SECURITY_POLICY = CONTENT_SECURITY_POLICY.replace("frame-ancestors 'none'", 'frame-ancestors *');
export const LIVE_HEADERS: ReadonlyArray<{ key: string; value: string }> = [
  { key: 'Content-Security-Policy', value: LIVE_CONTENT_SECURITY_POLICY },
  { key: 'X-Frame-Options', value: 'ALLOWALL' },
  { key: 'Referrer-Policy', value: 'no-referrer' },
];
