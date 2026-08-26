# Shared Volume mounted-RW unblock runbook

Mounted read/write Shared Volumes are unavailable. There is no rollout or
operator override for the current build. Keep the Admin flag off and use direct
file APIs plus read-only mounts.

## Why it is blocked

Normal rclone S3 PutObject requests use `UNSIGNED-PAYLOAD` and do not carry a
stable logical-operation identifier. A transparent proxy cannot distinguish a
new same-path, same-size write from a retry after a lost response. Releasing the
reservation risks quota bypass; committing it again risks double accounting.

## Required implementation before gateway v1

1. Give every logical mutation and multipart upload a CP-issued, durable ID
   bound to host, org, volume, attachment, sandbox, and capability generation.
2. Use a root-only host spool or equivalent protocol boundary that persists the
   operation before acknowledging it and never gives rclone direct provider
   write credentials.
3. Reserve growth and object count atomically before provider dispatch; keep an
   ambiguous reservation until provider evidence resolves it.
4. Persist multipart part replacement, retry, abort, completion, and crash
   recovery centrally without double counting.
5. Bound spool/cache bytes, dirty bytes, requests, upload concurrency, memory,
   file descriptors, and logs per attachment and host.
6. Prove prefix, bucket, credential, stale-generation, replay, direct-S3 bypass,
   CP-outage, S3-outage, and lost-response behavior on Linux.
7. Run the two-sandbox role-swap gold test and all existing RO/direct API,
   snapshot, detach, restart, and cleanup suites.

Only after those gates pass may a fresh host advertise
`shared_volume_write_gateway_v=1` with an exact non-secret fingerprint. The
control plane must still require the global Admin switch, per-org/tier policy,
the one-RW-attachment hard ceiling, and the exact fresh host capability.

## Emergency and rollback behavior for a future implementation

The emergency write lock must reject subsequent growth immediately while reads,
deletes, aborts, detach, recovery, and reconciliation continue. Rollback order
is: disable admission, drain or preserve every operation, prove no live gateway
or RW rclone remains, roll hosts back, then roll the control plane back. Never
drop durable accounting state merely to complete rollback.
