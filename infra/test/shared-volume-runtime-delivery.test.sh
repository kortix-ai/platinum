#!/usr/bin/env bash
# Cross-path contract test for the root-only Shared Volume runtime reconciler.
# The behavioural FUSE/AppArmor smoke lives in the reconciler itself; this test
# pins the ordering so a future installer refactor cannot silently bypass it.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
RUNTIME="$ROOT/infra/scripts/reconcile-shared-volume-runtime.sh"
MANUAL="$ROOT/infra/scripts/host-install.sh"
DEPLOY="$ROOT/infra/deploy-hosts.sh"
INSTALLER="$ROOT/apps/api/src/server.ts"
WORKFLOW="$ROOT/.github/workflows/deploy-hosts.yml"

bash -n "$RUNTIME"
bash -n "$MANUAL"
bash -n "$DEPLOY"

grep -Fqx 'RCLONE_VERSION="1.75.0"' "$RUNTIME"
grep -Fq '266598b5c66a42b821571332013cc85a88ffcff8939cf0643861c8d033dd3a4a' "$RUNTIME"
grep -Fq '081c605cbf47ade3114e78db2130766a23281a12b79cdd5774b11dad6c6c0931' "$RUNTIME"
grep -Fq -- '--vfs-handle-caching' "$RUNTIME"
grep -Fq -- '--rc-addr' "$RUNTIME"
grep -Fq 'shared-volume-runtime: unavailable:' "$RUNTIME"
grep -Fq 'operator-owned local rules are preserved' "$RUNTIME"
grep -Fq 'rclone mount :memory:' "$RUNTIME"
grep -Fq 'fusermount3 -u' "$RUNTIME"
grep -Fq 'shared-volumes/attachments/.runtime-smoke.XXXXXX' "$RUNTIME"
! grep -Fq '"$DATA_ROOT/.sv-runtime-fuse.XXXXXX"' "$RUNTIME"
grep -Fq 'data-root-root-forbidden' "$RUNTIME"
grep -Fq 'active-attachment-runtime-mutation-refused' "$RUNTIME"
grep -Fq 'if [ "$MODE" = smoke ]; then' "$RUNTIME"
grep -Fq 'verify_runtime' "$RUNTIME"
grep -Fq 'losetup' "$RUNTIME"
grep -Fq 'mkfs.ext4' "$RUNTIME"
grep -Fq 'install -d -o root -g root -m 0700 "$DATA_ROOT/shared-volumes/attachments"' "$RUNTIME"
grep -Fq 'PT_SHARED_VOLUME_WRITE_GATEWAY_ADVERTISE_V1' "$INSTALLER"
grep -Fq 'sourceVersion: SOURCE_VERSION' "$INSTALLER"
grep -Fq 'configuredVolumeHostValues.length !== volumeHostKeys.length' "$INSTALLER"
grep -Fq 'sharedVolumeS3Cfg(process.env)' "$INSTALLER"
grep -Fq 'X-Platinum-Expected-Version: $EXPECTED_SOURCE_VERSION' "$INSTALLER"
grep -Fq 'INSTALL_BUNDLE_SNAPSHOT.path' "$INSTALLER"
grep -Fq 'PT_VOLUME_S3_* must be supplied as a complete six-value set' "$MANUAL"
grep -Fq 'if [ "$volume_s3_set" -gt 0 ]; then' "$MANUAL"
grep -Fq 'valid_volume_bucket "$PT_VOLUME_S3_BUCKET"' "$MANUAL"

line_of() { grep -nF "$1" "$2" | head -1 | cut -d: -f1; }
manual_runtime="$(line_of 'reconcile-shared-volume-runtime.sh' "$MANUAL")"
manual_build="$(line_of 'go build -o /usr/local/bin/host-agent' "$MANUAL")"
[ "$manual_runtime" -lt "$manual_build" ]

installer_runtime="$(line_of 'reconcile-shared-volume-runtime.sh' "$INSTALLER")"
installer_env="$(line_of 'chmod 0600 /etc/platinum/host.env' "$INSTALLER")"
installer_enable="$(line_of 'systemctl enable platinum-host-agent' "$INSTALLER")"
[ "$installer_env" -lt "$installer_runtime" ]
[ "$installer_runtime" -lt "$installer_enable" ]

deploy_runtime="$(line_of 'reconcile-shared-volume-runtime.sh' "$DEPLOY")"
deploy_restart="$(line_of 'sudo systemctl restart platinum-host-agent' "$DEPLOY")"
[ "$deploy_runtime" -lt "$deploy_restart" ]
grep -Fq 'host-agent binary version mismatch' "$DEPLOY"
grep -Fq 'control plane did not accept the exact fresh Shared Volume capability' "$DEPLOY"
grep -Fq 'gatewayFingerprint=null' "$DEPLOY"
grep -Fq 'PT_EXPECT_SHARED_VOLUME_FINGERPRINT' "$WORKFLOW"
grep -Fq 'PT_EXPECT_SHARED_VOLUME_GATEWAY_V: '\''0'\''' "$WORKFLOW"
grep -Fq 'reconcile-shared-volume-runtime.sh' "$WORKFLOW"
grep -Fq 'verify-control-plane-manifest.sh' "$WORKFLOW"
grep -Fq 'verify-shared-volume-capability-readback.sh' "$WORKFLOW"
grep -Fq 'Roll one host at a time and read back core health' "$WORKFLOW"
grep -Fq 'if [ \"\$volume_mode\" = configure ]; then' "$DEPLOY"

printf 'shared-volume-runtime-delivery: pass\n'
