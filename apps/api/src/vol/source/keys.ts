// A connected bucket's access key pair (and the session token of temporary
// credentials, when given) at rest: volume_sources.keys_enc.
//
// Sealed with the org-secrets keyring (orgSecrets/crypto.ts: AES-256-GCM,
// PT_SECRETS_ACTIVE_KID / PT_SECRETS_KEY_<KID>) under its own purpose, with
// an AAD that binds the org, the source row and the endpoint host. A
// ciphertext pasted into another org's or another source's row fails its tag,
// and so does one whose row was edited to point at a different endpoint: a
// database writer cannot redirect the keys to a host of their choosing.
//
// Why a column and not an org_secrets row: an org secret is listed, renamed
// and deleted in the secrets API, can be bound to sandboxes and leased to
// hosts for header injection, and lives in the global database. These keys
// are used only by the control plane to sign requests to one endpoint, live
// and die with the source row (cleared on disconnect), and sit in the same
// regional database as the volume.

import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { db } from '../../db/client';
import { volumeSources } from '../../db/schema';
import { loadKeyring, openSecret, rewrapSecret, sealSecret, type SecretCtx, type SecretEnvelopeV2 } from '../../orgSecrets/crypto';
import type { SourceKeys } from './providers';

const ctxFor = (orgId: string, sourceId: string, endpoint: string): SecretCtx => ({
  purpose: 'volume_source.keys', orgId, secretId: sourceId, gen: 1,
  allow: [new URL(endpoint).hostname], headers: ['authorization'], onEcho: 'block',
});

export function sealSourceKeys(orgId: string, sourceId: string, endpoint: string, keys: SourceKeys): SecretEnvelopeV2 {
  return sealSecret(JSON.stringify({ a: keys.accessKeyId, s: keys.secretAccessKey, ...(keys.sessionToken ? { t: keys.sessionToken } : {}) }), ctxFor(orgId, sourceId, endpoint));
}

export function openSourceKeys(row: { orgId: string; id: string; endpoint: string; keysEnc: unknown }): SourceKeys {
  if (!row.keysEnc) throw new Error('the source has no keys (disconnected)');
  const o = JSON.parse(openSecret(row.keysEnc as SecretEnvelopeV2, ctxFor(row.orgId, row.id, row.endpoint)));
  return { accessKeyId: String(o.a), secretAccessKey: String(o.s), ...(typeof o.t === 'string' && o.t ? { sessionToken: o.t } : {}) };
}

/**
 * Re-seal every stored key pair that is not on the active kid, fenced on the
 * ciphertext read (a reconnect in between wins). Run with the org-secret
 * rewrap (scripts/rewrap-secrets.ts) before a kid leaves the keyring.
 */
export async function rewrapSourceKeys(opts: { dryRun?: boolean } = {}): Promise<{ stale: number; rewrapped: number; conflicts: number; failed: number }> {
  const { activeKid } = loadKeyring();
  const rows = await db.select({ id: volumeSources.id, orgId: volumeSources.orgId, endpoint: volumeSources.endpoint, keysEnc: volumeSources.keysEnc })
    .from(volumeSources).where(and(isNotNull(volumeSources.keysEnc), sql`${volumeSources.keysEnc}->>'kid' <> ${activeKid}`));
  const out = { stale: rows.length, rewrapped: 0, conflicts: 0, failed: 0 };
  if (opts.dryRun) return out;
  for (const r of rows) {
    let next: SecretEnvelopeV2 | null;
    try { next = rewrapSecret(r.keysEnc as SecretEnvelopeV2, ctxFor(r.orgId, r.id, r.endpoint)); } catch { out.failed++; continue; }
    if (!next) continue;
    const done = await db.update(volumeSources).set({ keysEnc: next })
      .where(and(eq(volumeSources.id, r.id), sql`${volumeSources.keysEnc}->>'c' = ${(r.keysEnc as SecretEnvelopeV2).c}`))
      .returning({ id: volumeSources.id });
    if (done.length) out.rewrapped++; else out.conflicts++;
  }
  return out;
}
