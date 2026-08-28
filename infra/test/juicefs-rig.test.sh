#!/usr/bin/env bash
set -euo pipefail

repo=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
# shellcheck source=juicefs-rig/lib.sh
source "$repo/infra/test/juicefs-rig/lib.sh"

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
secret="$tmp/secret"
mkdir "$tmp/state"
printf x >"$secret"
chmod 0600 "$secret"
chmod 0700 "$tmp/state"
juicefs_rig_require_mode "$secret" 600
juicefs_rig_require_mode "$tmp/state" 700
chmod 0644 "$secret"
if juicefs_rig_require_mode "$secret" 600; then
  echo 'mode helper accepted a non-0600 secret file' >&2
  exit 1
fi

rig="$repo/infra/test/juicefs-rig"
grep -Fq 'juicefs_rig_require_mode "$STATE" 700' "$rig/start.sh"
grep -Fq 'juicefs_rig_require_mode "$env" 600' "$rig/start.sh"
grep -Fq 'juicefs_rig_require_mode "$key" 600' "$rig/start.sh"
grep -Fq '01ee09a21a9351a465e09906f113845e1c6a19bea70f530e5e2b2125b2dd3b82' "$rig/Dockerfile.juicefs"
grep -Fq '1015ade83a7a93180a29f6c93ee5780a3eda52522331934ef2ef0cc0921995fd' "$rig/Dockerfile.juicefs"
grep -Fq 'quay.io/minio/minio:RELEASE.2025-04-22T22-12-26Z@sha256:a1ea29fa28355559ef137d71fc570e508a214ec84ff8083e39bc5428980b015e' "$rig/compose.yaml"
grep -Fq 'quay.io/minio/mc:RELEASE.2025-04-16T18-13-26Z@sha256:aead63c77f9db9107f1696fb08ecb0faeda23729cde94b0f663edf4fe09728e3' "$rig/compose.yaml"
grep -Fq '127.0.0.1:55476:5432' "$rig/compose.yaml"
grep -Fq '127.0.0.1:59000:9000' "$rig/compose.yaml"
! grep -Fq 'git-host:' "$rig/compose.yaml"
! grep -Fq 'git-host-entrypoint.sh' "$rig/Dockerfile.juicefs"
! grep -Fq 'git://' "$rig/verify.sh"
grep -Fq '/system/git/rig-project.git' "$rig/verify.sh"
grep -Fq 'protocol.file.allow=always' "$rig/verify.sh"
grep -Fq 'rm -rf -- "$STATE"' "$rig/stop.sh"
! grep -Eq 'docker (system )?prune|volume prune|network prune' "$rig/stop.sh"
grep -Fq 'fcntl.lockf' "$rig/fcntl-counter.py"
grep -Fq 'errno.EDQUOT, errno.ENOSPC' "$rig/quota-failure.py"
grep -Fq 'uncached_metadata_object_outage_recovery' "$rig/verify.sh"
grep -Fq "mkdir -p '\$object_dir'; sync; test -d '\$object_dir'" "$rig/verify.sh"
grep -Fq 'dd if=/dev/urandom' "$rig/verify.sh"
grep -Fq 'count=8 conv=fsync' "$rig/verify.sh"
grep -Fq "rm -f '\$outage_path'" "$rig/verify.sh"
grep -Fq 'compose kill -s KILL client-b' "$rig/verify.sh"
grep -Fq -- '--heartbeat 1' "$rig/client-entrypoint.sh"
grep -Fq 'container-substitute-no-kvm' "$rig/start.sh"
grep -Fq 'hidden_git_worktrees_checkpoint_merge_conflict_restore' "$rig/verify.sh"
grep -Fq 'test ! -e' "$rig/verify.sh"
grep -Fq 'git --git-dir=' "$rig/verify.sh"
# The branch-conflict test must seed and track conflict.txt in its baseline.
# The verification command is shell-escaped for the nested client shell, so
# assert that behavior rather than a stale source-literal quoting spelling.
if ! grep -Eq "printf 'baseline.*conflict\\.txt.*git -C .*add README\\.md conflict\\.txt" "$rig/verify.sh"; then
  echo 'rig Git conflict fixture must seed and track conflict.txt' >&2
  exit 1
fi
# `rmr` is a mounted-path command in JuiceFS CE 1.4.1. Metadata URLs belong
# only to metadata subcommands such as quota; passing one here is parsed as a
# bogus filesystem path and can make a real rig fail before its first proof.
grep -Fq 'juicefs rmr --skip-trash' "$rig/verify.sh"
grep -Fq "juicefs rmr --skip-trash '\$ROOT'" "$rig/verify.sh"
if grep -Eq 'juicefs rmr[^;]*JFS_META_URL' "$rig/verify.sh"; then
  echo 'rig rmr must target an exact mounted path, never JFS_META_URL' >&2
  exit 1
fi
if grep -Fq 'mc du --json' "$rig/verify.sh" && grep -Fq '| sed ' "$rig/verify.sh"; then
  echo 'rig MinIO usage parsing must not depend on sed in the pinned mc image' >&2
  exit 1
fi
grep -Fq 'mc du --json "rig/$JFS_BUCKET/$JFS_FILESYSTEM_NAME"' "$rig/verify.sh"
if grep -Fq -- '--summarize' "$rig/verify.sh"; then
  echo 'rig MinIO usage check uses an unsupported mc --summarize flag' >&2
  exit 1
fi
grep -Fq 'JFS_PREFIX" = "$JFS_FILESYSTEM_NAME' "$rig/verify.sh"
grep -Fq 'rig/$JFS_BUCKET/$JFS_FILESYSTEM_NAME' "$rig/verify.sh"
grep -Fq 'JFS_PREFIX" = "$JFS_FILESYSTEM_NAME' "$rig/format.sh"
grep -Fq 'expected_bucket="${MINIO_ENDPOINT}/${JFS_BUCKET}"' "$rig/format.sh"
if grep -Fq '"${MINIO_ENDPOINT}/${JFS_BUCKET}/${JFS_PREFIX}"' "$rig/format.sh"; then
  echo 'rig still passes a fake prefix as a JuiceFS bucket path' >&2
  exit 1
fi
grep -Fq -- '--capacity 32M' "$rig/verify.sh"
grep -Fq -- '--capacity 16M' "$rig/verify.sh"
grep -Fq 'compose restart client-a' "$rig/verify.sh"
# The quota test removes only an empty generated inode directory before its
# recovery write. Assert that cleanup behavior, not the nested-shell escaping
# of the variable reference.
if ! grep -Eq 'for inode_dir in .*rmdir -- .*inode_dir.*printf recovered' "$rig/verify.sh"; then
  echo 'rig quota recovery must safely remove generated inode directories' >&2
  exit 1
fi
# A clone target must be non-existent; the fixture removes stale checkpoint
# state before the fresh stage rather than pre-creating the restore/live path.
grep -Fq "if [ -e '\$ROOT/checkpoint' ]; then juicefs rmr --skip-trash '\$ROOT/checkpoint'; fi" "$rig/verify.sh"
grep -Fq "\$(dirname '\$restored')" "$rig/verify.sh"
grep -Fq 'platinum_rig' "$rig/postgres-init.sh"
grep -Fq 'CP_DB_USER=platinum_rig' "$rig/start.sh"
grep -Fq 'app-rig.sh' "$rig/app-layer.sh"
grep -Fq 'host-simulator.py' "$rig/app-rig.sh"
grep -Fq 'juicefsGitV": git_v' "$rig/host-simulator.py"
grep -Fq '/internal/admin/config/flags.volumes_enabled' "$rig/app-rig.sh"
grep -Fq 'wait_operation "$bootstrap_id" admin' "$rig/app-rig.sh"
grep -Fq 'juicefsGitWorkspacesEnabled":true' "$rig/app-rig.sh"
grep -Fq '/usage/reconcile' "$rig/app-rig.sh"
grep -Fq 'volume.juicefs_git_project_usage' "$rig/host-simulator.py"
grep -Fq 'app-filesystem-uuid.sh' "$rig/app-rig.sh"
grep -Fq 'discard_stale_host_simulator_auth' "$rig/app-rig.sh"
grep -Fq 'Preserve each exact row/key pair' "$rig/app-rig.sh"
grep -Fq 'exists without its private rig key' "$rig/app-rig.sh"
grep -Fq 'local suffix pidfile pid command' "$rig/app-rig.sh"
grep -Fq 'suffix=$1' "$rig/app-rig.sh"
grep -Fq 'local suffix host ip sandbox config pid' "$rig/app-rig.sh"
if grep -Eq 'local suffix=\$1 .*config=.*\$suffix' "$rig/app-rig.sh"; then
  echo 'app-rig must not expand suffix-dependent paths in the same local declaration' >&2
  exit 1
fi
"$repo/infra/test/juicefs-rig-format-identity.test.sh"
printf 'juicefs-rig-static: pass\n'
