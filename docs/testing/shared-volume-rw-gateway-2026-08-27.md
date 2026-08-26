# Shared Volume mounted-RW protocol evidence — 2026-08-27

Source base: `88514dc56448018f80351c7d4470f7dbcb2f97f0`.

No production system, feature flag, or provider bucket was changed. Protocol
experiments used the designated Tailscale-connected Linux test host, loopback
listeners, synthetic credentials, and temporary local objects.

## Result

Mounted RW remains disabled. A transparent S3 proxy cannot safely derive a
durable logical mutation identity from normal rclone v1.75 requests. Enabling
the prototype would make two same-path, same-size writes indistinguishable from
a retry after a lost response, so quota could be double-committed or bypassed.

## Observed rclone request shapes

The test mounted rclone through a loopback S3 recorder and exercised create,
copy, rename, delete, a 20 MiB upload, and a forced 300 MiB multipart upload.
The recorder observed:

- HEAD, GET/list-v2, PutObject, CopyObject, DeleteObject;
- normal PutObject with known Content-Length but `UNSIGNED-PAYLOAD`;
- CreateMultipartUpload, signed UploadPart requests, and bounded completion XML;
- no stable request ID or idempotency key supplied by rclone.

The 300 MiB path produced thirty-seven 8 MiB parts plus one 4 MiB part and a
3,700-byte completion document. Final HEAD reported 314,572,800 bytes.

Forcing signed PutObject payloads was not a solution: with VFS cache disabled,
rclone failed the non-seekable upload body (`failed to seek body`) and the guest
observed EIO. Forcing multipart with `--s3-upload-cutoff 0`, one transfer, and
one upload worker converted both 21-byte and zero-byte files into create + one
signed part + complete, but CreateMultipartUpload still lacked a CP-issued
logical operation identity and restart-safe virtual upload ID.

## Filesystem failure behavior

A loopback S3 endpoint rejected every mutation with an S3-compatible quota
error before reading the request body.

- `--vfs-cache-mode writes --vfs-write-back 0s`: write, sync, and close returned
  success while rejected dirty data remained in the host cache. This fails the
  required deterministic quota error.
- `--vfs-cache-mode off`: close returned EIO and the recorder observed no
  accepted mutation body. This is deterministic, but does not solve mutation
  identity or general rclone write compatibility.

## Safe next protocol

Do not turn the existing proxy into v1. A future design needs a host-owned,
root-only virtual multipart spool with CP-issued operation and upload IDs,
durable part reservations, fsync-before-success, per-target serialization,
provider-evidence recovery, and bounded per-attachment plus per-host resources.
Copy, delete, abort, completion, retry, host crash, and lost-response behavior
must be proven before the host advertises a nonzero capability.

Until then:

- the config validator and runtime limits keep RW off;
- control-plane attachment admission rejects RW;
- the host reports write-gateway v0/null, rejects RW commands, and drains legacy
  RW recovery state;
- direct file APIs and read-only mounts remain the supported paths.

## Branch validation

The final capability-only branch was validated with these commands:

| Command | Result |
| --- | --- |
| `cd apps/api && bun run env:check` | pass; encrypted profiles decrypt and remain isolated; no plaintext env file is tracked |
| `cd apps/api && bunx tsc --noEmit -p tsconfig.json` | pass |
| `cd apps/api && bun test src/config.validate.test.ts src/sharedVolumeLimits.test.ts src/sharedVolumeHostCapability.test.ts src/sharedVolumeHostCapability.gate.test.ts` | 54 pass, 0 fail |
| each Shared Volume/volume lifecycle test file run in its own Bun process | 148 pass, 0 fail across 20 files |
| fresh PostgreSQL 16 database followed by `bun run db:migrate` twice | pass; all 65 migrations apply, rerun is idempotent, capability constraint is present |
| `env DATABASE_URL=<local PostgreSQL 16> bun test src/db/regional-cache-migration.int.test.ts` | 1 pass, 0 fail; three fresh/upgrade scenarios and 0064 schema assertions |
| `cd apps/web && bun run typecheck` | pass, including docs synchronization and MDX generation |
| `cd apps/web && bun test test` | 67 pass, 0 fail |
| Linux container: `go test -race -count=1 ./...` | pass for host-agent and every internal package |
| Linux container: `go vet ./... && go build ./...` | pass |
| Codex Security working-tree diff scan | complete; 12 changed source files reviewed, 0 reportable findings |

The repository-wide isolated API harness was also attempted and was not green:
4,766 passed and 24 failed. The three named per-file failures were in
`autoTopup.int.test.ts` and `refunds.dispute.int.test.ts`; the harness reports
the remaining 21 only as aggregate group-A failures. This result is not claimed
as a pass. Every Shared Volume and volume lifecycle test listed by the focused
inventory passed independently.

No RW sandbox gold test or real-bucket write was run: doing so would require
advertising a capability the current host deliberately reports as v0/null. The
absence of that E2E is the safety result, not evidence that mounted RW works.
