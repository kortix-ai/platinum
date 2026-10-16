// Preview-token extraction for the edge proxy. Kept in its own module so the
// header-precedence contract is unit-testable without booting Bun.serve + the
// DB connection that src/server.ts opens on import.
//
// Accepted forms, all carrying the same HMAC token, same verify path:
//   ?t=<token>                    query  — what platinum mints into expose URLs
//   x-pt-token: <token>           header — platinum SDK / dashboard
//   x-pt-preview-token: <token>   header — platinum's preview header
//   x-daytona-preview-token: <token>  header — what the Daytona SDKs send with
//                                 the token our Daytona-compat getPreviewLink
//                                 returns (compat/daytona/router.ts)
//
// `?t=` is highest precedence; `x-pt-preview-token` is the preferred header for
// callers that must carry the token out-of-band (can't append it to the URL).
//
// The Daytona header was dropped in #78, a rename with no security reason
// behind it, while Platinum shipped no Daytona surface. It now does, and a
// Daytona SDK client of a private preview was refused like one with no token
// at all (giga compat.daytona_preview_token, 2026-10-16). It is the same token
// on the same verify path, only another carrier, so it is read last.
export function extractPreviewToken(headers: Headers, url: URL): string | null {
  return url.searchParams.get('t')
    ?? headers.get('x-pt-token')
    ?? headers.get('x-pt-preview-token')
    ?? headers.get('x-daytona-preview-token');
}
