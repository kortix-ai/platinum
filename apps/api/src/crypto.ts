// Tiny crypto helpers shared across auth + key-mint code paths.

export async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// Crockford-ish base32 alphabet (no I, L, O, U). 5 bits / char, 8 chars per 5 bytes.
const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export function b32(nBytes: number): string {
  const buf = new Uint8Array(nBytes);
  crypto.getRandomValues(buf);
  let out = '';
  let bits = 0, acc = 0;
  for (const b of buf) {
    acc = (acc << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(acc >> (bits - 5)) & 0x1f]; bits -= 5; }
  }
  if (bits > 0) out += B32[(acc << (5 - bits)) & 0x1f];
  return out;
}

// Opaque session token — URL-safe, ~ length(nBytes * 8 / 6).
function randomToken(nBytes = 32): string {
  const buf = new Uint8Array(nBytes);
  crypto.getRandomValues(buf);
  let s = ''; for (const b of buf) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
