// A deadlock or a lock timeout during migrate rolls the whole batch back, so the
// deploy retries it instead of failing.
//
// Prod 2026-10-18: "[migrate] FAILED: deadlock detected" on EU. Migrations
// 0138-0140 lock volume_drive_log and volume_mounts plus an FK on volumes while
// the live control plane writes those tables. drizzle runs every pending
// migration in ONE transaction, so Postgres rolled all of it back, the ledger
// was unchanged, and the deploy failed before the swap. Re-running it by hand
// succeeded. Both codes mean "nothing was applied, try again":
//   40P01 deadlock_detected   Postgres chose this transaction as the victim
//   55P03 lock_not_available  lock_timeout (PT_MIGRATE_LOCK_TIMEOUT) expired
export const RETRYABLE_MIGRATE_CODES = new Set(['40P01', '55P03']);
export const MIGRATE_RETRY_DELAYS_MS = [3_000, 10_000];

function codeOf(e: any): string {
  return String(e?.code ?? e?.cause?.code ?? '');
}

export async function migrateRetrying<T>(
  run: () => Promise<T>,
  delays: number[] = MIGRATE_RETRY_DELAYS_MS,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (e: any) {
      const code = codeOf(e);
      if (!RETRYABLE_MIGRATE_CODES.has(code) || attempt > delays.length) throw e;
      console.warn(
        `[migrate] ${code} (${String(e?.message ?? e).slice(0, 80)}): the batch rolled back and nothing was applied; ` +
        `retry ${attempt}/${delays.length} in ${delays[attempt - 1] / 1000}s`,
      );
      await sleep(delays[attempt - 1]);
    }
  }
}
