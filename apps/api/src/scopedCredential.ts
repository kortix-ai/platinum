// SCOPED S3 CREDENTIALS: the one design both S3 endpoints the control plane
// answers itself use to hand out a credential that names its own scope.
//
// Stateless: the access key id CARRIES the grant (a JSON object, Crockford
// base32 after a fixed prefix), and the secret is an HMAC of that id under a
// key derived, per purpose, from the CP's own secret (sigv4.ts credentialKey).
// Nothing is stored and nothing can be forged: changing one byte of the grant
// changes the secret a signature must be made with. What revokes one is the
// caller's to check: its expiry, the API key that minted it, the resource it
// names.
//
// Users: Worker storage (workerStorage.ts, prefix PTW1) and the volume S3 API's
// scoped credentials (vol/s3Credentials.ts, prefix PTV1).
import { createHmac } from 'node:crypto';
import { credentialKey } from './sigv4';

const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function b32encode(bytes: Uint8Array): string {
  let out = '', bits = 0, acc = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(acc >> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(acc << (5 - bits)) & 31];
  return out;
}

export function b32decode(s: string): Uint8Array | null {
  const out: number[] = [];
  let bits = 0, acc = 0;
  for (const ch of s) {
    const v = B32.indexOf(ch);
    if (v < 0) return null;
    acc = (acc << 5) | v; bits += 5;
    if (bits >= 8) { out.push((acc >> (bits - 8)) & 255); bits -= 8; }
  }
  return new Uint8Array(out);
}

export type ScopedCredentialKind = {
  /** What every access key id of this kind starts with. */
  prefix: string;
  /** The credentialKey purpose its secrets are derived under. */
  purpose: string;
};

/** The secret of an access key id of `kind`. */
export function scopedSecret(kind: ScopedCredentialKind, accessKeyId: string): string {
  return createHmac('sha256', credentialKey(kind.purpose)).update(accessKeyId).digest('hex');
}

/** A credential carrying `grant` (serialized as given: its key order is the id's). */
export function mintScoped(kind: ScopedCredentialKind, grant: Record<string, unknown>): { accessKeyId: string; secretAccessKey: string } {
  const accessKeyId = kind.prefix + b32encode(new TextEncoder().encode(JSON.stringify(grant)));
  return { accessKeyId, secretAccessKey: scopedSecret(kind, accessKeyId) };
}

/** The grant object an access key id of `kind` carries, or null. Checks nothing about it. */
export function scopedGrantOf(kind: ScopedCredentialKind, accessKeyId: string): Record<string, unknown> | null {
  if (!accessKeyId.startsWith(kind.prefix)) return null;
  const raw = b32decode(accessKeyId.slice(kind.prefix.length));
  if (!raw) return null;
  try {
    const p = JSON.parse(new TextDecoder().decode(raw));
    return p && typeof p === 'object' && !Array.isArray(p) ? p : null;
  } catch {
    return null;
  }
}
