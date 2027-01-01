// The two GLOBAL create routes share the existing webhook receipt namespace.
// Their resource + receipt must COMMIT together. An internal, unused regional
// coordinator reserves this same namespace, but never wraps regional work.
import { createHmac } from 'node:crypto';
import { and, eq, or, sql } from 'drizzle-orm';
import { dbGlobal, type DbTx } from './db/global';
import { webhookCreateReceipts } from './db/schema';
import { canonicalJson } from './idempotency';
import { loadKeyring } from './orgSecrets/crypto';

type GlobalDb = DbTx | typeof dbGlobal;

// Keep the deployed webhook lock identity, including during config propagation.
// ponytail: one org lock serializes global keyed creates; per-key locks need a coordinated writer cutover.
export async function lockGlobalCreate(tx: GlobalDb, orgId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`webhook-create:${orgId}`}, 0))`);
}

export async function globalCreateReceipt(tx: GlobalDb, orgId: string, key: string) {
  const [receipt] = await tx.select().from(webhookCreateReceipts).where(and(
    eq(webhookCreateReceipts.orgId, orgId), eq(webhookCreateReceipts.key, key),
    // now() is transaction START time: a lock waiter must use current DB time.
    // A coordinator identity is not a TTL receipt. Existing secret/webhook
    // writers must refuse it until a coordinated replacement has committed.
    or(sql`${webhookCreateReceipts.operationId} IS NOT NULL`,
      sql`${webhookCreateReceipts.createdAt} > clock_timestamp() - interval '24 hours'`),
  ));
  return receipt;
}

/** Response retention and coordinator identity retention are separate. */
export async function purgeGlobalCreateResponses(globalDb: typeof dbGlobal): Promise<void> {
  await globalDb.execute(sql`
    DELETE FROM webhook_create_receipts WHERE ctid IN (
      SELECT ctid FROM webhook_create_receipts
       WHERE operation_id IS NULL AND created_at <= now() - interval '24 hours' LIMIT 5000
    )
  `);
  await globalDb.execute(sql`
    UPDATE webhook_create_receipts SET response = '{}'::jsonb WHERE ctid IN (
      SELECT ctid FROM webhook_create_receipts
       WHERE operation_id IS NOT NULL AND response <> '{}'::jsonb
         AND created_at <= now() - interval '24 hours' LIMIT 5000
    )
  `);
}

// Never persist an unkeyed digest of a low-entropy credential. The existing
// org-secret keyring supplies the server-only key, and retains old kids for
// rotation. The domain separates this standard HMAC from envelope encryption.
export function secretCreateFingerprint(raw: unknown, kid = loadKeyring().activeKid): string {
  const key = loadKeyring().keys.get(kid);
  if (!key) throw new Error('idempotency fingerprint key is unavailable; retain old org-secret keys for at least 24 hours');
  return `hmac-v1:${kid}:${createHmac('sha256', key).update('platinum/global-create/secret/v1\0').update(canonicalJson(raw)).digest('hex')}`;
}

export function matchesSecretCreate(raw: unknown, fingerprint: string): boolean {
  const [version, kid] = fingerprint.split(':');
  if (version !== 'hmac-v1' || !kid) throw new Error('unrecognized secret create fingerprint');
  return secretCreateFingerprint(raw, kid) === fingerprint;
}

export const createKeyReused = { status: 422 as const,
  response: { error: 'Idempotency-Key was used for a different request', code: 'idempotency_key_reused' } };
