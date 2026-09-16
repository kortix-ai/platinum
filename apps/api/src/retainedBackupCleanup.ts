import { reconcileRetainedBackupDeletions } from './retainedBackupReconciler';

let started = false;
// Started under the global leader's worker scope. Keep object-store latency
// outside the billing loop so a slow deletion cannot delay usage settlement.
export function startRetainedBackupCleanup(): void {
  if (started) return;
  started = true;
  void (async () => {
    while (true) {
      try { await reconcileRetainedBackupDeletions(); }
      catch { console.warn('[retained-backups] cleanup deferred; will retry'); }
      await Bun.sleep(60_000);
    }
  })();
}
