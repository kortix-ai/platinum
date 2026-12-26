// GET /v1/sandboxes/:id/files answered gzip-encoded (flags.files_read_gzip, off).
//
// The host agent sends the read_file payload as one gzip member coded with
// Huffman only, and the route passes it to the client undecoded with
// Content-Encoding: gzip and x-pt-content-length (the decoded length)
// (invmAgent.ts readFileStream `gzip`, host-agent vsockrpc_gzip.go). Only a
// request whose Accept-Encoding takes gzip gets it. Fetch (Node, Bun, browsers),
// the SDKs, Python requests' .content and httpx's .read decode it; a caller that
// sends Accept-Encoding: gzip and saves the raw bytes (requests' r.raw, httpx's
// iter_raw, curl -H 'Accept-Encoding: gzip' without --compressed) saves the gzip
// member, which is what HTTP says it asked for. curl without --compressed sends
// no Accept-Encoding and is answered plain. Behind a proxy that asks the origin
// for gzip on every request (Cloudflare does), the proxy decides: it decodes for
// a client that did not ask.

/**
 * Whether an Accept-Encoding value takes gzip (RFC 9110 §12.5.3): `gzip` or
 * `x-gzip` with a weight above 0, or `*` above 0 when gzip is not refused by
 * name. A missing or empty header takes nothing.
 */
export function acceptsGzip(header: string | null | undefined): boolean {
  if (!header) return false;
  let named: number | null = null;
  let star: number | null = null;
  for (const part of header.split(',')) {
    const [rawName, ...params] = part.split(';');
    const name = rawName.trim().toLowerCase();
    if (!name) continue;
    let q = 1;
    for (const p of params) {
      const m = /^\s*q\s*=\s*(.*?)\s*$/i.exec(p);
      // A weight that is not a qvalue (0 to 1, at most 3 decimals) refuses the coding: never guess "take it".
      if (m) q = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(m[1]) ? Number(m[1]) : 0;
    }
    if (name === 'gzip' || name === 'x-gzip') named = Math.max(named ?? 0, q);
    else if (name === '*') star = Math.max(star ?? 0, q);
  }
  if (named !== null) return named > 0;
  return star !== null && star > 0;
}
