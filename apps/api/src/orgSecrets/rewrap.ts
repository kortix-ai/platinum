// Re-encrypt stored secret values under the active keyring kid.
//
// ── Why this file has to exist ──────────────────────────────────────────────
// Setting PT_SECRETS_ACTIVE_KID to a new kid only protects ciphertext written
// AFTER the change. Everything already stored still names the old kid, and
// openSecret resolves the kid it is given with no fallback — so the moment the
// old key leaves the keyring, every secret sealed under it stops opening. The
// lease path turns that into a dropped binding and a sandbox that 503s on every
// credentialed request. Without a walker, "rotate the root key" means "keep the
// compromised key loaded forever", which is not a rotation.
//
// ── Fenced ──────────────────────────────────────────────────────────────────
// Each row is written back under `WHERE secret_id AND gen AND value_enc->>'c'
// = <the ciphertext we opened>`. That is an optimistic compare-and-set: a
// rotation, a routing edit or another rewrap that touched the row between our
// read and our write changes `c`, the UPDATE matches nothing, and we count a
// conflict instead of clobbering it. Nothing here takes a row lock, so a rewrap
// of a large table never blocks a tenant's write.
//
// ── Resumable ───────────────────────────────────────────────────────────────
// The walk is ordered by (secret_id, gen) and driven by a cursor the caller
// passes back in, so an interrupted run continues rather than restarting. It is
// also idempotent: a row already at the active kid is skipped, so re-running
// after a crash costs a scan and changes nothing.
//
// ── What it deliberately does NOT do ────────────────────────────────────────
// It does not bump `current_gen`, touch `retired_at`, or bump `secrets_epoch`.
// A rewrap changes the bytes at rest and nothing a host can observe: same
// plaintext, same generation, same routing, same placeholder. A host holding a
// lease issued before the rewrap stays correct, which is why this can run
// against a live fleet.
import { and, asc, eq, gt, isNull, or, sql as sqlExpr } from 'drizzle-orm';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { orgSecrets, orgSecretVersions } from './schema';
import { loadKeyring, openSecret, sealSecret, type SecretCtx, type SecretEnvelopeV2 } from './crypto';

/** The kid the delete path writes over erased ciphertext. Never re-wrappable. */
const ERASED_KID = 'ERASED';

type RewrapCursor = { secretId: string; gen: number } | null;

type RewrapResult = {
  scanned: number;
  rewrapped: number;
  /** Already at the active kid, or erased by a delete. */
  skipped: number;
  /** The row changed under us; the fence refused. Safe — re-run picks it up. */
  conflicts: number;
  /** Could not open. The old key is missing from the keyring, or the row is corrupt. */
  failed: number;
  /** Pass back in to continue. Null when the walk is complete. */
  cursor: RewrapCursor;
  /** Secret ids that failed, for an operator to look at. Never values. */
  failedSecretIds: string[];
};

/**
 * Walk one batch of stored versions and re-seal any that are not on the active
 * kid.
 *
 * `dryRun` reports what would change without writing, which is the only safe
 * way to answer "can I remove the old key yet" before committing to it.
 */
export async function rewrapBatch(opts: {
  batchSize?: number;
  cursor?: RewrapCursor;
  dryRun?: boolean;
} = {}): Promise<RewrapResult> {
  const batchSize = Math.max(1, Math.min(1000, opts.batchSize ?? 200));
  const cursor = opts.cursor ?? null;
  const dryRun = opts.dryRun ?? false;
  const { activeKid } = loadKeyring();

  const res: RewrapResult = {
    scanned: 0, rewrapped: 0, skipped: 0, conflicts: 0, failed: 0,
    cursor: null, failedSecretIds: [],
  };

  // Joined so the AAD context can be rebuilt: the tag covers the routing, so a
  // row cannot be opened from the version alone. Deleted secrets are excluded —
  // their ciphertext is already erased and there is nothing to carry forward.
  const rows = await db.select({
    secretId: orgSecretVersions.secretId,
    gen: orgSecretVersions.gen,
    valueEnc: orgSecretVersions.valueEnc,
    orgId: orgSecrets.orgId,
    allow: orgSecrets.allow,
    headers: orgSecrets.headers,
    onEcho: orgSecrets.onEcho,
    mode: orgSecrets.mode,
  })
    .from(orgSecretVersions)
    .innerJoin(orgSecrets, eq(orgSecrets.id, orgSecretVersions.secretId))
    .where(and(
      isNull(orgSecrets.deletedAt),
      cursor
        ? or(
            gt(orgSecretVersions.secretId, cursor.secretId),
            and(eq(orgSecretVersions.secretId, cursor.secretId), gt(orgSecretVersions.gen, cursor.gen)),
          )
        : undefined,
    ))
    .orderBy(asc(orgSecretVersions.secretId), asc(orgSecretVersions.gen))
    .limit(batchSize);

  for (const r of rows) {
    res.scanned++;
    res.cursor = { secretId: r.secretId, gen: r.gen };
    const env = r.valueEnc as SecretEnvelopeV2;

    if (!env?.kid || env.kid === activeKid || env.kid === ERASED_KID) {
      res.skipped++;
      continue;
    }

    const ctx: SecretCtx = {
      purpose: 'org_secret.value',
      orgId: r.orgId,
      secretId: r.secretId,
      gen: r.gen,
      allow: (r.allow ?? []) as string[],
      headers: (r.headers ?? []) as string[],
      onEcho: r.onEcho,
      mode: r.mode,
    };

    let next: SecretEnvelopeV2;
    try {
      // Not rewrapSecret(): that re-derives the keyring per row and returns null
      // for the already-active case this loop has already handled. The open and
      // the seal are the whole operation.
      next = sealSecret(openSecret(env, ctx), ctx);
    } catch {
      // NEVER log the error body. openSecret's message is uniform by design and
      // carries nothing, but the surrounding context here would name the row —
      // the id is enough for an operator and is not sensitive.
      res.failed++;
      if (!res.failedSecretIds.includes(r.secretId)) res.failedSecretIds.push(r.secretId);
      continue;
    }

    if (dryRun) { res.rewrapped++; continue; }

    // THE FENCE. `c` is the ciphertext we opened; if anything rewrote the row
    // since the read it differs and this matches zero rows. Counted, not
    // retried — the next pass sees the new bytes and does the right thing.
    // org_secret_versions is GLOBAL (db/ownership.ts).
    const updated = await dbGlobal.update(orgSecretVersions)
      .set({ valueEnc: next })
      .where(and(
        eq(orgSecretVersions.secretId, r.secretId),
        eq(orgSecretVersions.gen, r.gen),
        sqlExpr`${orgSecretVersions.valueEnc}->>'c' = ${env.c}`,
      ))
      .returning({ gen: orgSecretVersions.gen });

    if (updated.length === 0) res.conflicts++; else res.rewrapped++;
  }

  // A short batch means the table is exhausted; report completion rather than
  // leaving a caller to loop forever on an empty tail.
  if (rows.length < batchSize) res.cursor = null;
  return res;
}

/**
 * Drive `rewrapBatch` to completion.
 *
 * Bounded by `maxBatches` so an operator running this by hand cannot start
 * something unbounded against a table they have not sized first.
 */
export async function rewrapAll(opts: {
  batchSize?: number;
  maxBatches?: number;
  dryRun?: boolean;
  onBatch?: (r: RewrapResult, batch: number) => void;
} = {}): Promise<Omit<RewrapResult, 'cursor'> & { batches: number; complete: boolean }> {
  const maxBatches = Math.max(1, opts.maxBatches ?? 10_000);
  const total = { scanned: 0, rewrapped: 0, skipped: 0, conflicts: 0, failed: 0, failedSecretIds: [] as string[] };
  let cursor: RewrapCursor = null;
  let batches = 0;

  for (; batches < maxBatches; batches++) {
    const r = await rewrapBatch({ batchSize: opts.batchSize, cursor, dryRun: opts.dryRun });
    total.scanned += r.scanned; total.rewrapped += r.rewrapped; total.skipped += r.skipped;
    total.conflicts += r.conflicts; total.failed += r.failed;
    for (const id of r.failedSecretIds) if (!total.failedSecretIds.includes(id)) total.failedSecretIds.push(id);
    opts.onBatch?.(r, batches + 1);
    cursor = r.cursor;
    if (!cursor) { batches++; break; }
  }

  return { ...total, batches, complete: cursor === null };
}

/**
 * How many stored versions are NOT on the active kid.
 *
 * This is the number an operator needs before removing an old key: while it is
 * above zero, dropping that key breaks exactly that many secrets.
 */
export async function countStale(): Promise<{ activeKid: string; stale: number; byKid: Record<string, number> }> {
  const { activeKid } = loadKeyring();
  const rows = await db.select({
    kid: sqlExpr<string>`${orgSecretVersions.valueEnc}->>'kid'`,
    n: sqlExpr<number>`count(*)::int`,
  })
    .from(orgSecretVersions)
    .innerJoin(orgSecrets, eq(orgSecrets.id, orgSecretVersions.secretId))
    .where(isNull(orgSecrets.deletedAt))
    .groupBy(sqlExpr`${orgSecretVersions.valueEnc}->>'kid'`);

  const byKid: Record<string, number> = {};
  let stale = 0;
  for (const r of rows) {
    const kid = r.kid ?? 'unknown';
    byKid[kid] = Number(r.n);
    if (kid !== activeKid && kid !== ERASED_KID) stale += Number(r.n);
  }
  return { activeKid, stale, byKid };
}
