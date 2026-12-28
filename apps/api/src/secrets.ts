// AES-256-GCM encrypt/decrypt for secrets we have to store at rest in Postgres
// (right now: cloud-provider credentials per cloud_providers row). The key
// lives outside the DB so that a DB compromise alone doesn't disclose creds.
//
// PT_SECRETS_KEY format: 64 hex chars (32 bytes). If unset on boot we
// generate one and fail loud — operator must commit it to /etc/platinum.env so
// it survives restarts.
//
// ROTATION. PT_SECRETS_PREVIOUS_KEY (optional, same format) is the key being
// rotated away from. Every new seal uses PT_SECRETS_KEY; a ciphertext that
// PT_SECRETS_KEY does not open is tried once under the previous key, so rows
// sealed before the switch keep opening while they are re-sealed:
//   1. PT_SECRETS_PREVIOUS_KEY = the old key, PT_SECRETS_KEY = a new one. Deploy.
//   2. Re-seal the stored rows. webhooks.secret_enc:
//      scripts/backfill-webhook-enc.ts (it re-keys every row the old key opens).
//      app_log_targets.secret_enc: scripts/rekey-log-targets.ts.
//   3. Remove PT_SECRETS_PREVIOUS_KEY once nothing opens only under it. Deploy.
// The name is not PT_SECRETS_KEY_<x>: that prefix is the v2 org-secret keyring's
// (orgSecrets/crypto.ts parseKeyring), which would load it as a kid.
//
// Wire format (per row): { n: base64(12-byte nonce), c: base64(ciphertext || 16-byte tag) }
// — Node/Bun's createCipheriv('aes-256-gcm') puts the auth tag in a separate
// getAuthTag() so we append it to the ciphertext for storage; decrypt splits
// the last 16 bytes back off and calls setAuthTag().

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const HEX_KEY = /^[0-9a-f]{64}$/i;

export type SecretKeys = { current: Buffer; previous: Buffer | null };

/** Read PT_SECRETS_KEY and PT_SECRETS_PREVIOUS_KEY out of an env bag. Pure; throws on anything wrong. */
export function parseSecretKeys(env: Record<string, string | undefined> = process.env): SecretKeys {
  const raw = env.PT_SECRETS_KEY;
  if (!raw) {
    // Fail loud with a generated example so the operator can paste it in.
    const sample = randomBytes(32).toString('hex');
    throw new Error(
      `PT_SECRETS_KEY is required for stored-secret encryption. Add to /etc/platinum.env:\n` +
      `  PT_SECRETS_KEY=${sample}\n` +
      `and restart the control plane. Changing it without PT_SECRETS_PREVIOUS_KEY set to the old value ` +
      `leaves every stored row unreadable (see the ROTATION note in secrets.ts).`
    );
  }
  if (!HEX_KEY.test(raw)) {
    throw new Error('PT_SECRETS_KEY must be 64 hex chars (32 bytes). Generate with: openssl rand -hex 32');
  }
  const current = Buffer.from(raw, 'hex');
  const prevRaw = env.PT_SECRETS_PREVIOUS_KEY;
  if (!prevRaw) return { current, previous: null };
  if (!HEX_KEY.test(prevRaw)) throw new Error('PT_SECRETS_PREVIOUS_KEY must be 64 hex chars (32 bytes), the key being rotated away from');
  const previous = Buffer.from(prevRaw, 'hex');
  // Same trap as duplicate kid bytes in the v2 keyring: you believe you have
  // rotated, and the exposed key is still the one sealing new rows.
  if (previous.equals(current)) {
    throw new Error('PT_SECRETS_PREVIOUS_KEY equals PT_SECRETS_KEY, so nothing is rotated. Set PT_SECRETS_KEY to the new key.');
  }
  return { current, previous };
}

let cachedKeys: SecretKeys | null = null;
function keys(): SecretKeys { return cachedKeys ??= parseSecretKeys(); }

/** True when PT_SECRETS_PREVIOUS_KEY is set: a rotation is in progress. */
export function secretsRotating(): boolean { return keys().previous !== null; }

export type EncryptedSecret = { n: string; c: string };

function seal(plaintext: string, aad: Buffer | null, key: Buffer): { n: string; c: string } {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  if (aad) cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();              // always 16 bytes for GCM
  return { n: nonce.toString('base64'), c: Buffer.concat([ct, tag]).toString('base64') };
}

function open(enc: { n: string; c: string }, aad: Buffer | null, key: Buffer): string {
  const nonce = Buffer.from(enc.n, 'base64');
  const buf   = Buffer.from(enc.c, 'base64');
  if (buf.length < 16) throw new Error('ciphertext shorter than its tag');
  const tag   = buf.subarray(buf.length - 16);
  const ct    = buf.subarray(0, buf.length - 16);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

/**
 * Open under `k.current`, then once under `k.previous` when there is one.
 * A failure under both rethrows the current key's error: the message an
 * operator sees is the same as before rotation existed.
 */
export function openSealed(enc: { n: string; c: string }, aad: Buffer | null, k: SecretKeys): string {
  try {
    return open(enc, aad, k.current);
  } catch (e) {
    if (!k.previous) throw e;
    try { return open(enc, aad, k.previous); } catch { throw e; }
  }
}

/** Which key opens this ciphertext: 'current', 'previous', or null for neither. */
export function sealedUnder(enc: { n: string; c: string }, aad: Buffer | null, k: SecretKeys = keys()): 'current' | 'previous' | null {
  try { open(enc, aad, k.current); return 'current'; } catch { /* try the previous key */ }
  if (!k.previous) return null;
  try { open(enc, aad, k.previous); return 'previous'; } catch { return null; }
}

export function encrypt(plaintext: string): EncryptedSecret {
  return seal(plaintext, null, keys().current);
}

export function decrypt(enc: EncryptedSecret): string {
  return openSealed(enc, null, keys());
}

// Wire format v2: { v: 2, n, c }, the same nonce and ciphertext||tag layout,
// sealed with caller-supplied associated data. The AAD is not stored: the
// reader rebuilds it from the row the ciphertext sits in, so a ciphertext
// copied into another row fails the tag. encrypt()/decrypt() above stay
// context-free and their output byte-for-byte the same shape; they are what a
// control plane built before v2 reads with, and what every other column still
// uses. The one caller today is webhookSecret.ts, which owns the AAD layout.
export type EncryptedSecretV2 = { v: 2; n: string; c: string };

export function encryptWithAad(plaintext: string, aad: Buffer): EncryptedSecretV2 {
  return { v: 2, ...seal(plaintext, aad, keys().current) };
}

export function decryptWithAad(enc: { n: string; c: string }, aad: Buffer): string {
  return openSealed(enc, aad, keys());
}

/** A short name for the key that seals new values: 16 hex of SHA-256 over a label and the key.
 *  Stored beside a sealed value (`kid`) it says which key sealed it without revealing the key, so
 *  a rotation can find what still has to be re-sealed. */
export function secretsKeyId(k: SecretKeys = keys()): string {
  return createHash('sha256').update('pt.secrets.kid.v1').update(k.current).digest('hex').slice(0, 16);
}

// Convenience for JSON-shaped credentials (most callers).
export function encryptJson(obj: unknown): EncryptedSecret { return encrypt(JSON.stringify(obj)); }
export function decryptJson<T = unknown>(enc: EncryptedSecret): T { return JSON.parse(decrypt(enc)) as T; }
