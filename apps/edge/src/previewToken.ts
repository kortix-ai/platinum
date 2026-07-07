// Preview-token extraction for the edge proxy. Kept in its own module so the
// header-precedence contract is unit-testable without booting Bun.serve + the
// DB connection that src/server.ts opens on import.
//
// Accepted forms, all carrying the same HMAC token, same verify path:
//   ?t=<token>                    query  — what platinum mints into expose URLs
//   x-pt-token: <token>           header — platinum SDK / dashboard
//   x-pt-preview-token: <token>   header — platinum's preview header
//
// `?t=` is highest precedence; `x-pt-preview-token` is the preferred header for
// callers that must carry the token out-of-band (can't append it to the URL).
export function extractPreviewToken(headers: Headers, url: URL): string | null {
  return url.searchParams.get('t')
    ?? headers.get('x-pt-token')
    ?? headers.get('x-pt-preview-token');
}
