// The caller's own metadata, as a vendor shows it back.
//
// `sandboxes.metadata` holds two things in one jsonb: what the caller set at
// create (Daytona labels, E2B metadata, native metadata) and the platform's own
// bookkeeping, written by the heartbeat, expose, egress, fork and disk paths.
// Daytona `labels` and E2B `metadata` are both typed Dict[str, str] by their
// SDKs and both mean "what you set". Echoing the bookkeeping there (agent, res,
// vmDisk, exposures, network, …) leaked internals into user data, and its
// object values broke the str→str contract (giga C5, 2026-10-16).
//
// This reads only; the stored row keeps every key, and filters that match on
// metadata (E2B ?metadata=, Daytona ?labels=) still see the full row.

/** Keys the platform writes into a sandbox's metadata for itself. A caller key
 *  of the same name is hidden from vendor responses too; native create already
 *  strips the most dangerous of them (pool, maintenance, vmDisk). */
const PLATFORM_METADATA_KEYS: ReadonlySet<string> = new Set([
  'agent',               // in-VM agent heartbeat (api/sandboxes.ts)
  'res',                 // host cgroup cpu/mem sample
  'vmDisk',              // in-VM disk usage sample
  'exposures',           // expose state: tokens, generations
  'revoked_generations', // expose token revocations
  'network',             // egress policy as enforced
  'egress',              // legacy egress policy
  'pool',                // warm-pool marker
  'maintenance',         // drain / force-stop marker
  'diskGrow',            // live disk grow state (diskGrow.ts)
  'liveResize',          // open live-resize claim (liveResize.ts)
  'liveResizeRange',     // what the host says the VM can be resized to (heartbeat)
  'last_start',          // restore record behind a start (startRestore.ts)
  'last_stop',           // stop record behind memory_saved (startRestore.ts)
  'envUnset',            // keys PATCH /env removed (sandboxEnvExec.ts)
  'migratingSince',      // migration.ts
  'autoRestoredAt',      // reconciler.ts
  'gpuLimitEndedFor',    // a recovery ended at the org's GPU limit (reconciler.ts)
  'restoreFailedHosts',  // a restore from backup being retried (reconciler.ts reconcileRestoringFailures)
  'restoreFailedSince',
  'snapshotBuilder',     // seed baker VMs
  'snapshotName',
  'snapshotId',          // fork / clone provenance
  'forkedFrom',
  'clonedFrom',
  'residentialProvider', // the residential provider a grant came from (residentialGrants.ts)
  'residentialProviderMovedAt',
  'residentialSession',  // which exit of its residential session a sandbox has (residentialGrants.ts)
  'platinum_app_id',     // the app a sandbox is a VM of (apps/charges.ts)
  'platinum_app_pull_request',
  'platinum_sealed_folders', // folders a volume's conversion closed (vol/sealedFolders.ts)
]);

/** The caller's metadata as Dict[str, str]: platform keys dropped, any
 *  non-string value the caller stored natively rendered as JSON. */
export function callerMetadata(metadata: Record<string, unknown> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(metadata ?? {})) {
    if (PLATFORM_METADATA_KEYS.has(k)) continue;
    out[k] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  return out;
}
