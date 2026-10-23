// AES-256-GCM encrypt/decrypt for secrets we have to store at rest in Postgres
// (right now: cloud-provider credentials per cloud_providers row). The key
// lives outside the DB so that a DB compromise alone doesn't disclose creds.
//
// PT_SECRETS_KEY format: 64 hex chars (32 bytes). If unset on boot we
// generate one and fail loud — operator must commit it to /etc/platinum.env so
// it survives restarts (rotating the key means re-encrypting every row,
// handled by a one-off migration if/when needed).
//
// Wire format (per row): { n: base64(12-byte nonce), c: base64(ciphertext || 16-byte tag) }
// — Node/Bun's createCipheriv('aes-256-gcm') puts the auth tag in a separate
// getAuthTag() so we append it to the ciphertext for storage; decrypt splits
// the last 16 bytes back off and calls setAuthTag().

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

function loadKey(): Buffer {
  const raw = process.env.PT_SECRETS_KEY;
  if (!raw) {
    // Fail loud with a generated example so the operator can paste it in.
    const sample = randomBytes(32).toString('hex');
    throw new Error(
      `PT_SECRETS_KEY is required for stored-secret encryption. Add to /etc/platinum.env:\n` +
      `  PT_SECRETS_KEY=${sample}\n` +
      `and restart the control plane. Rotating this key invalidates every existing cloud_providers row.`
    );
  }
  if (!/^[0-9a-f]{64}$/i.test(raw)) {
    throw new Error('PT_SECRETS_KEY must be 64 hex chars (32 bytes). Generate with: openssl rand -hex 32');
  }
  return Buffer.from(raw, 'hex');
}

let cachedKey: Buffer | null = null;
function key(): Buffer { return cachedKey ??= loadKey(); }

export type EncryptedSecret = { n: string; c: string };

export function encrypt(plaintext: string): EncryptedSecret {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), nonce);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();              // always 16 bytes for GCM
  return { n: nonce.toString('base64'), c: Buffer.concat([ct, tag]).toString('base64') };
}

export function decrypt(enc: EncryptedSecret): string {
  const nonce = Buffer.from(enc.n, 'base64');
  const buf   = Buffer.from(enc.c, 'base64');
  const tag   = buf.subarray(buf.length - 16);
  const ct    = buf.subarray(0, buf.length - 16);
  const decipher = createDecipheriv('aes-256-gcm', key(), nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

// Wire format v2: { v: 2, n, c }, the same nonce and ciphertext||tag layout,
// sealed with caller-supplied associated data. The AAD is not stored: the
// reader rebuilds it from the row the ciphertext sits in, so a ciphertext
// copied into another row fails the tag. encrypt()/decrypt() above stay
// context-free and byte-for-byte unchanged; they are what a control plane
// built before v2 reads with, and what every other column still uses. The
// one caller today is webhookSecret.ts, which owns the AAD layout.
export type EncryptedSecretV2 = { v: 2; n: string; c: string };

export function encryptWithAad(plaintext: string, aad: Buffer): EncryptedSecretV2 {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), nonce);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { v: 2, n: nonce.toString('base64'), c: Buffer.concat([ct, tag]).toString('base64') };
}

export function decryptWithAad(enc: { n: string; c: string }, aad: Buffer): string {
  const nonce = Buffer.from(enc.n, 'base64');
  const buf   = Buffer.from(enc.c, 'base64');
  if (buf.length < 16) throw new Error('ciphertext shorter than its tag');
  const tag   = buf.subarray(buf.length - 16);
  const ct    = buf.subarray(0, buf.length - 16);
  const decipher = createDecipheriv('aes-256-gcm', key(), nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

// Convenience for JSON-shaped credentials (most callers).
export function encryptJson(obj: unknown): EncryptedSecret { return encrypt(JSON.stringify(obj)); }
export function decryptJson<T = unknown>(enc: EncryptedSecret): T { return JSON.parse(decrypt(enc)) as T; }
