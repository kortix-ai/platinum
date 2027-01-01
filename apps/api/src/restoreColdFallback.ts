// A failed stateful-template restore falls back to ONE cold boot of the same
// sandbox on the same host, instead of ending in failed-start.
//
// Development 2026-10-18: a 256-sandbox swarm from a stateful template left
// 1-1.5% of creates in failed-start. The host said, every time,
//
//   sandbox.restore_clone failed: guest unreachable post-restore: guest vsock
//   .../vsock.sock :18047 unreachable after 20s
//
// Those restored guests are broken, not slow (#1730 already raised the wait to
// 20 s). docs/stateful-fork-snapshots.md promises "cold-boot is always the
// fallback"; this is where that promise is kept for a restore that the host
// has already tried and torn down.
//
// HOW. POST /v1/sandboxes builds BOTH payloads when it chooses the warm path:
// the restore_clone payload, plus the cold-only fields under `coldFallback`.
// The host-agent ignores the extra key. When the host reports the restore
// failed, the completion handler (api/hosts.ts) reuses its auto-retry
// rotation: the same command row gets a fresh id, op = sandbox.create and the
// cold payload. Same row, so the reconciler always sees a live command for the
// provisioning sandbox; the row keeps max_attempts 1, so a cold boot that also
// fails is final and the sandbox goes failed-start.

/** Payload key, on a restore_clone command, holding the cold-only create fields. */
export const COLD_FALLBACK_KEY = 'coldFallback';

/** sandboxes.metadata key recording that this sandbox fell back to a cold boot. */
export const RESTORE_FALLBACK_META_KEY = 'restore_fallback';

/** Prefix on the command row's error_message once the fallback is taken. */
export const RESTORE_FALLBACK_MARK = '[restore_clone → cold-boot fallback]';

// restoreClone (host-agent snapshot.go) failures that happen AFTER the clone
// was launched, each followed by stopVM — which kills CH and removes the jail,
// so a cold create for the same id starts from nothing. All of them happen
// before the sandbox is reported running: no user code has seen this guest.
// Failures without that teardown (clone, IP pool, policy parse, CH failing to
// spawn) are left alone: they can leave a jail behind for the cold create to trip
// over, and most are deterministic. The one exception is below.
const FALLBACK_FAILURES = [
  // The snapshot template is gone from the host under this restore: dropped for a
  // re-bake (seedBaker.ts invalidateStatefulSnapshot, pageCacheRebakeStep) or
  // replaced by one (snapshotTemplate empties the dir first). Not deterministic,
  // and a cold boot does not need the snapshot. Each fails before restoreClone
  // makes a jail, or removes the jail it made (the reflink), so the cold create
  // starts from nothing. Only these exact messages, and only for a path under
  // snapshot-templates/ (a stop snapshot's clone, memclone.go, is not covered).
  //  - host-agent restoreClone: meta.json, then every file the restore opens, checked before the jail;
  /^snapshot-template [\w.-]+ missing (?:meta|config\.json|state\.json|memory-ranges|rootfs-template\.ext4): (?:open|stat) \S*\/snapshot-templates\/[\w.-]+\/(?:meta\.json|config\.json|state\.json|memory-ranges|rootfs-template\.ext4): no such file or directory$/,
  //  - restoreCloneFrom's config read, if the dir went between that check and it;
  /^read snap config: open \S*\/snapshot-templates\/[\w.-]+\/config\.json: no such file or directory$/,
  //  - cloneForkRootfs, if the rootfs went between the check and the reflink.
  /^fork reflink rootfs: reflink unavailable for \S*\/snapshot-templates\/[\w.-]+\/rootfs-template\.ext4 \(exit status 1: cp: cannot stat ['‘]\S*\/snapshot-templates\/[\w.-]+\/rootfs-template\.ext4['’]: No such file or directory\)/,
  /guest unreachable post-restore/i,
  /reconfigure_net/i,
  /restoreClone IP verify/i,
  /attach tap to bridge/i,
  // The host refused to serve a clone it could not reseed (host-agent
  // clone_hygiene.go): every clone of the image would share CRNG output. A cold
  // boot of the same sandbox has its own CRNG, so it is the right fallback.
  /clone hygiene: CRNG reseed refused/i,
];

export function isRestoreColdFallbackFailure(errorMessage: string | null | undefined): boolean {
  const msg = String(errorMessage ?? '');
  return FALLBACK_FAILURES.some((re) => re.test(msg));
}

/**
 * The sandbox.create payload a failed restore_clone falls back to, or null when
 * the restore payload carries no fallback (enqueued before this shipped).
 *
 * The shared fields (sandboxId, cpu, ramMb, envVars, runtime, orgId, worker,
 * egress) come from the restore payload as enqueued — including the egress the
 * enqueue replay put there — and the cold-only fields from `coldFallback`.
 */
export function coldPayloadFromRestore(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const { [COLD_FALLBACK_KEY]: cold, templateName: _templateName, ...shared } = payload as Record<string, unknown>;
  if (!cold || typeof cold !== 'object' || Array.isArray(cold)) return null;
  return { ...shared, ...(cold as Record<string, unknown>) };
}
