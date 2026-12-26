// Ed25519 signing for snapshot manifests.
//
// Why: snapshots persist across host moves + S3 round-trips. Without a
// signature on the manifest, a tampered DB row (or a swapped on-disk blob)
// could trick /restore into booting attacker-controlled state. We sign
// (sandbox_id, snapshot_id, manifest_hash, size_bytes, ts) — host-agent
// computes the manifest hash by sha256-ing the snapshot dir's files, and
// the CP signs that tuple at create time.
//
// On restore, the CP fetches the stored signature, verifies it (plus
// optional rehash via host-agent), and refuses if invalid. Behaviour gated
// by PT_SIG_REQUIRED:
//   1 (default in prod) → reject unsigned + invalid
//   0                   → warn-only (dev convenience; logs to journal)
//
// Key material: PT_SIG_PRIVATE_KEY env (32-byte Ed25519 seed, base64url).
// If absent, an EPHEMERAL key is generated at boot — every CP restart
// invalidates prior signatures. Production must pin the seed.
//
// Rotation: KID is sha256(publicKey)[:16] — old signatures can be
// recognised post-rotation by adding the retired pubkey to
// PT_SIG_RETIRED_KEYS (comma-separated base64url pubkeys, kid auto-derived).

import { createHash, sign as nodeSign, verify as nodeVerify, generateKeyPairSync, KeyObject, createPrivateKey, createPublicKey } from 'node:crypto';

type SignatureEnvelope = {
  alg: 'ed25519';
  kid: string;
  sig: string;        // base64url
  payload_v: 1;
  // Full signed payload — stored so verify() can reconstruct byte-identical
  // canonical input regardless of which fields the consumer passes through
  // separately. Putting it in the envelope removes any "did the caller
  // remember to plumb ts" foot-gun.
  ts: number;
  manifest_hash: string;
};

type ManifestPayload = {
  v: 1;
  sandbox_id: string;
  snapshot_id: string;
  manifest_hash: string;     // sha256 hex of (config.json || state.json || memory-ranges)
  size_bytes: number;
  ts: number;                // unix seconds
};

let activePriv: KeyObject | null = null;
let activePub:  KeyObject | null = null;
let activeKid:  string = '';
const knownPubs = new Map<string, KeyObject>();   // kid → pubkey for verify()

function b64url(buf: Uint8Array | Buffer): string {
  return Buffer.from(buf).toString('base64url');
}
function unb64url(s: string): Buffer { return Buffer.from(s, 'base64url'); }

function kidOf(pub: KeyObject): string {
  // raw 32-byte Ed25519 pubkey — strip DER framing via JWK.
  const jwk: any = pub.export({ format: 'jwk' });
  const raw = unb64url(jwk.x);
  return createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

function loadPriv(seedB64: string): KeyObject {
  const seed = unb64url(seedB64);
  if (seed.length !== 32) throw new Error(`PT_SIG_PRIVATE_KEY must be a 32-byte base64url seed (got ${seed.length})`);
  // Ed25519 PKCS#8 wrapping for a raw seed — assemble the DER manually.
  const prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
  const der = Buffer.concat([prefix, seed]);
  return createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
}

export function init(): void {
  const seedEnv = process.env.PT_SIG_PRIVATE_KEY;
  if (seedEnv) {
    activePriv = loadPriv(seedEnv);
    activePub  = createPublicKey(activePriv);
  } else {
    if (process.env.PT_PRODUCTION === '1' && process.env.PT_SIG_ALLOW_EPHEMERAL !== '1') {
      throw new Error('[snapshot-sig] PT_SIG_PRIVATE_KEY is required when PT_PRODUCTION=1 (set PT_SIG_ALLOW_EPHEMERAL=1 only for emergency break-glass)');
    }
    // Ephemeral keypair so dev "just works"; log loud warning.
    const kp = generateKeyPairSync('ed25519');
    activePriv = kp.privateKey;
    activePub  = kp.publicKey;
    console.log('[snapshot-sig] dev mode — generated ephemeral signing key');
  }
  activeKid = kidOf(activePub!);
  knownPubs.set(activeKid, activePub!);

  // Retired keys for rotation: still valid for verify, never used to sign.
  const retired = (process.env.PT_SIG_RETIRED_KEYS ?? '').split(',').map(s => s.trim()).filter(Boolean);
  for (const pubB64 of retired) {
    try {
      const raw = unb64url(pubB64);
      if (raw.length !== 32) { console.warn(`[snapshot-sig] skip retired key (bad length ${raw.length})`); continue; }
      // Ed25519 SubjectPublicKeyInfo prefix.
      const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
      const pub = createPublicKey({ key: spki, format: 'der', type: 'spki' });
      const k = kidOf(pub);
      knownPubs.set(k, pub);
      console.log(`[snapshot-sig] loaded retired pubkey kid=${k}`);
    } catch (e: any) {
      console.warn(`[snapshot-sig] bad retired key entry: ${e.message}`);
    }
  }
  console.log(`[snapshot-sig] active kid=${activeKid}, ${knownPubs.size} key(s) trusted`);
}

// Stable JSON: sorted keys, no whitespace. Both sign + verify must produce
// byte-identical input or signatures won't round-trip across CP restarts.
function canonical(p: ManifestPayload): Buffer {
  return Buffer.from(JSON.stringify({
    manifest_hash: p.manifest_hash,
    sandbox_id:    p.sandbox_id,
    size_bytes:    p.size_bytes,
    snapshot_id:   p.snapshot_id,
    ts:            p.ts,
    v:             p.v,
  }));
}

export function sign(payload: ManifestPayload): SignatureEnvelope {
  if (!activePriv) throw new Error('snapshotSig.init() not called');
  const sig = nodeSign(null, canonical(payload), activePriv);
  return {
    alg: 'ed25519', kid: activeKid, sig: b64url(sig), payload_v: 1,
    ts: payload.ts, manifest_hash: payload.manifest_hash,
  };
}

export function verify(payload: ManifestPayload, env: SignatureEnvelope): { ok: boolean; reason?: string } {
  if (env.alg !== 'ed25519') return { ok: false, reason: `unsupported alg: ${env.alg}` };
  if (env.payload_v !== 1)   return { ok: false, reason: `unsupported payload version: ${env.payload_v}` };
  const pub = knownPubs.get(env.kid);
  if (!pub) return { ok: false, reason: `unknown kid: ${env.kid} (rotated? add to PT_SIG_RETIRED_KEYS)` };
  try {
    const ok = nodeVerify(null, canonical(payload), pub, unb64url(env.sig));
    return ok ? { ok: true } : { ok: false, reason: 'signature mismatch (tampered or wrong key)' };
  } catch (e: any) {
    return { ok: false, reason: `verify threw: ${e.message}` };
  }
}

// Exported for /.well-known endpoint.
export function publicKeyJwk(): { kid: string; alg: 'ed25519'; jwk: any; trusted_kids: string[] } {
  if (!activePub) throw new Error('not initialised');
  const jwk = activePub.export({ format: 'jwk' });
  return { kid: activeKid, alg: 'ed25519', jwk, trusted_kids: Array.from(knownPubs.keys()) };
}

export function isRequired(): boolean {
  // Default to required in prod, lenient in dev. Operators can override.
  if (process.env.PT_SIG_REQUIRED === '1') return true;
  if (process.env.PT_SIG_REQUIRED === '0') return false;
  return process.env.PT_PRODUCTION === '1';
}

export type SnapshotSigRow = {
  id: string;
  sandboxId: string | null;
  sizeBytes?: number | null;
  manifestSignature?: string | null;
};

/**
 * Centralized verification gate for every snapshot restore/clone/promote path.
 * Uses only the already-loaded snapshot row (0 extra DB round-trips, ~50 us).
 */
export function verifySnapshotRow(
  snap: SnapshotSigRow,
  expectedSandboxId?: string,
  context = 'restore',
): { ok: true; manifestHash?: string } | { ok: false; error: string; detail?: string } {
  const required = isRequired();
  const sig = String(snap.manifestSignature ?? '');
  if (!sig || sig === 'unsigned-v1') {
    if (required) return { ok: false, error: 'snapshot is unsigned and PT_SIG_REQUIRED=1' };
    console.warn(`[${context}] snapshot ${snap.id} has no signature (PT_SIG_REQUIRED=0); proceeding anyway`);
    return { ok: true };
  }
  try {
    const env = JSON.parse(sig) as SignatureEnvelope;
    const sandboxId = expectedSandboxId ?? snap.sandboxId ?? '';
    const v = verify({
      v: 1,
      sandbox_id: sandboxId,
      snapshot_id: snap.id,
      manifest_hash: env.manifest_hash,
      size_bytes: snap.sizeBytes ?? 0,
      ts: env.ts,
    }, env);
    if (!v.ok) {
      if (required) return { ok: false, error: 'snapshot signature invalid', detail: v.reason };
      console.warn(`[${context}] snapshot ${snap.id} signature invalid (${v.reason}); proceeding anyway`);
      return { ok: true };
    }
    return { ok: true, manifestHash: env.manifest_hash };
  } catch (e: any) {
    if (required) return { ok: false, error: 'snapshot signature unparseable', detail: e?.message };
    console.warn(`[${context}] snapshot ${snap.id} signature unparseable: ${e?.message}`);
    return { ok: true };
  }
}
