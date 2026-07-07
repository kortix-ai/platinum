// Preview-token extraction for the edge proxy. Kept in its own module so the
// header-precedence contract is unit-testable without booting Bun.serve + the
// DB connection that src/server.ts opens on import.
//
// Accepted forms, all carrying the same HMAC token, same verify path:
//   ?t=<token>                        query  — what platinum mints into expose URLs
//   x-pt-token: <token>               header — platinum SDK / dashboard
//   x-pt-preview-token: <token>       header — platinum's own preview header
//   x-daytona-preview-token: <token>  header — daytona-compat alias (kortix currently
//                                     sends this; sits behind the daytona-shaped
//                                     preview gateway in front of platinum sandboxes)
//
// The daytona alias is a pure backward-compat path: it must keep working so no
// existing preview breaks. `x-pt-preview-token` is the preferred platinum-branded
// header going forward.
export function extractPreviewToken(headers: Headers, url: URL): string | null {
  return url.searchParams.get('t')
    ?? headers.get('x-pt-token')
    ?? headers.get('x-pt-preview-token')
    ?? headers.get('x-daytona-preview-token');
}
