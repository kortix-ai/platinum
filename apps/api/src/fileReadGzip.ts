// GET /v1/sandboxes/:id/files answered gzip-encoded (flags.files_read_gzip, off).
//
// The host agent sends the read_file payload as one gzip member coded with
// Huffman only, and the route passes it to the client undecoded with
// Content-Encoding: gzip (invmAgent.ts readFileStream `gzip`, host-agent
// vsockrpc_gzip.go). Only a client that takes gzip gets it: every HTTP client
// that sends Accept-Encoding: gzip (Node and Bun fetch, Python requests, a
// browser) decodes it before the caller sees a byte; curl without --compressed
// sends none and is answered plain.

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
      const m = /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(p);
      if (m) { const v = Number(m[1]); q = Number.isFinite(v) ? v : 0; }
    }
    if (name === 'gzip' || name === 'x-gzip') named = Math.max(named ?? 0, q);
    else if (name === '*') star = Math.max(star ?? 0, q);
  }
  if (named !== null) return named > 0;
  return star !== null && star > 0;
}
