#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEPLOY="$ROOT/infra/deploy-hosts.sh"
WORKFLOW="$ROOT/.github/workflows/deploy-hosts.yml"
INSTALL="$ROOT/infra/scripts/host-install.sh"

bash -n "$DEPLOY" "$INSTALL"
grep -Fq 'JuiceFS carrier environment/release branch mismatch' "$DEPLOY"
grep -Fq 'PT_HOST_DEPLOY_ENVIRONMENT: ${{ github.event_name == '\''push'\'' && '\''Development'\'' || inputs.environment }}' "$WORKFLOW"
grep -Fq 'JuiceFS environment/release branch mismatch' "$WORKFLOW"
grep -Fq 'infra/env.sh host-juicefs "$profile"' "$WORKFLOW"
grep -Fq "'infra/scripts/juicefs-safe-log.sh'" "$WORKFLOW"

# The optional capability follows the Shared Volume mode contract. Rendering,
# transferring and applying a credential carrier is a deliberate `configure`
# operation; an ordinary binary roll (including every `push`) must reach the
# host without a carrier and change no JuiceFS unit, credential or mount.
juicefs_step_gate=$(sed -n '/id: juicefs-config/,/^      - name: /p' "$WORKFLOW" | grep -m1 '^        if:')
printf '%s\n' "$juicefs_step_gate" | grep -Fq "inputs.shared_volume_mode == 'configure'" || {
  echo 'the JuiceFS render step is not gated on an explicit configure roll' >&2; exit 1;
}
grep -Fq 'PT_HOST_JUICEFS_ENV_FILE is valid only in configure mode' "$DEPLOY"
grep -Fq 'a configure carrier must enable JuiceFS; retraction belongs to disable mode' "$DEPLOY"
grep -Fq 'JuiceFS config: preserved (optional capability is outside this roll)' "$DEPLOY"
grep -Fq 'if [ \"\$volume_mode\" = configure ] && [ -n \"\$juicefs_deployment_roll\" ] && [ \"\$juicefs_enabled\" = 1 ]; then' "$DEPLOY"

# The whole remote script is one double-quoted argument to ssh, so an inner
# quote must be escaped or it closes that argument locally and the remote
# receives an unquoted `[ $var = Development ]` -- which prints
# "unary operator expected" on every host outside the Development lane.
if grep -n 'juicefs_deployment_roll' "$DEPLOY" | grep -v "juicefs_deployment_roll='" | grep -qv '\\"\\$juicefs_deployment_roll\\"'; then
  echo 'a Development roll gate is not quote-escaped for the remote shell' >&2
  exit 1
fi
enabled_install_line=$(grep -n 'sudo bash /opt/platinum/infra/scripts/install-juicefs.sh' "$DEPLOY" | head -1 | cut -d: -f1)
bootstrap_gate_line=$(grep -n 'sudo test -s /var/lib/platinum/juicefs/bootstrap.json' "$DEPLOY" | head -1 | cut -d: -f1)
[ -n "$enabled_install_line" ] && [ -n "$bootstrap_gate_line" ] && [ "$enabled_install_line" -lt "$bootstrap_gate_line" ] || {
  echo 'enabled Development roll must install JuiceFS before the bootstrap identity gate' >&2; exit 1;
}
# A first-enable prerequisite failure must happen before either agent binary is
# replaced, leaving the running process and its on-disk executable known-good.
binary_line=$(grep -n 'dist/host-agent /usr/local/bin/host-agent' "$DEPLOY" | tail -1 | cut -d: -f1)
last_install_line=$(grep -n 'install-juicefs.sh' "$DEPLOY" | tail -1 | cut -d: -f1)
[ "$last_install_line" -lt "$binary_line" ] || {
  echo 'JuiceFS prerequisites must converge before the host-agent binary swap' >&2; exit 1;
}
# `install` cannot refresh a file with itself: GNU install fails the roll with
# "are the same file". The synced helpers are made executable in place instead.
if grep -Fq 'install -m 0755 /opt/platinum/infra/scripts/juicefs' "$DEPLOY"; then
  echo 'a synced JuiceFS helper is being installed onto itself' >&2; exit 1
fi
# ...by the one helper that owns the list, shared with the fresh-host installer
# so the two provisioning paths cannot drift. It chmods AND chowns: the closure
# inventory refuses a root-executed helper it does not own, and rsync leaves
# every synced file owned by the deploy user. juicefs-root-owned-scripts.test.sh
# holds the helper's own contract.
grep -Fq 'own-root-juicefs-scripts.sh' "$DEPLOY"
grep -Fq 'chmod 0755' "$ROOT/infra/scripts/own-root-juicefs-scripts.sh"
grep -Fq 'juicefs-bootstrap.sh' "$ROOT/infra/scripts/own-root-juicefs-scripts.sh"
if grep -Fq 'systemctl disable --now platinum-juicefs' "$DEPLOY" || grep -Fq 'systemctl disable --now platinum-juicefs' "$INSTALL"; then
  echo 'non-Development host path must not mutate JuiceFS units' >&2
  exit 1
fi
grep -Fq 'if [ "$JUICEFS_DEVELOPMENT_ENABLED" = 1 ]; then' "$INSTALL"
grep -Fq 'juicefs-safe-log.sh' "$INSTALL"
# The rolling deploy reaches the safe-log helper through the ownership list
# rather than naming it inline, so assert it is IN that list. This is the one
# the transport-closure inventory refuses when it is not root-owned, which is
# how a Development host ended up unable to prove a closure.
grep -Fq 'juicefs-safe-log.sh' "$ROOT/infra/scripts/own-root-juicefs-scripts.sh"
grep -Fq 'configure-fusermount-apparmor.sh' "$INSTALL"
grep -Fq 'configure-fusermount-apparmor.sh' "$DEPLOY"
grep -Fq 'PT_JUICEFS_VOLUMES_ENABLED=1 PT_JUICEFS_ENVIRONMENT=${juicefs_expected_environment:-}' "$DEPLOY"
grep -Fq 'desired_juicefs_enabled' "$DEPLOY"

# Retraction is `disable` mode's job, and it is fail-closed: no attachment
# receipt, no scoped virtiofsd and no bind export may survive it, and the units
# stop while their old EnvironmentFile is still in place.
grep -Fq 'systemctl stop platinum-juicefs-mount.service' "$DEPLOY"
grep -Fq 'systemctl disable platinum-juicefs-mount.service' "$DEPLOY"
grep -Fq 'systemctl disable platinum-juicefs-health.timer' "$DEPLOY"
grep -Fq 'rm -f /etc/platinum/juicefs-meta-password' "$DEPLOY"
grep -Fq 'JuiceFS attachment evidence remains; refusing disable and credential removal' "$DEPLOY"
grep -Fq "pt-svjfs-*" "$DEPLOY"
grep -Fq 'findmnt -R -n -o TARGET' "$DEPLOY"
disable_branch_line=$(grep -n 'volume_mode\\\" = disable \] && sudo test -f /etc/platinum/juicefs.env' "$DEPLOY" | head -1 | cut -d: -f1)
[ -n "$disable_branch_line" ] && [ "$disable_branch_line" -lt "$binary_line" ] || {
  echo 'JuiceFS disable must run before the host-agent binary swap' >&2; exit 1;
}
grep -Fq 'juicefs_enabled=\$(sudo sed' "$DEPLOY"
if grep -Fq 'juicefs_enabled=$(sudo sed' "$DEPLOY"; then
  echo 'JuiceFS enabled gate is evaluated on the deploy runner, not the remote host' >&2; exit 1
fi
grep -Fq 'existing root client retained without restart' "$DEPLOY"
if grep -Fq 'systemctl restart platinum-juicefs-mount' "$DEPLOY"; then
  echo 'host roll must not bypass the host-agent mount-generation recovery fence' >&2
  exit 1
fi
grep -Fq 'cleanup_active_remote_carriers()' "$DEPLOY"
grep -Fq 'cleanup_active_remote_carriers; abort "$H JuiceFS config transfer FAILED"' "$DEPLOY"
grep -Fq 'sudo test ! -e \"\$juicefs_carrier\"' "$DEPLOY"
grep -Fq 'sudo test ! -e \"\$volume_carrier\"' "$DEPLOY"
ruby -e 'require "yaml"; YAML.load_file(ARGV.fetch(0))' "$WORKFLOW"

# A failed stdin transfer can leave a partial root-only carrier before the
# later long-lived remote session (and its trap) exists. The deploy-side EXIT
# cleanup must attempt the exact remote delete and prove absence before abort.
fixture="$(mktemp -d)"
trap 'rm -rf -- "$fixture"' EXIT
mkdir -p "$fixture/repo/infra/scripts" "$fixture/repo/dist" "$fixture/bin"
cp "$DEPLOY" "$fixture/repo/infra/deploy-hosts.sh"
cp "$ROOT/infra/scripts/apply-host-juicefs-env.sh" "$fixture/repo/infra/scripts/apply-host-juicefs-env.sh"
cp "$ROOT/infra/scripts/apply-host-volume-env.sh" "$fixture/repo/infra/scripts/apply-host-volume-env.sh"
touch "$fixture/repo/dist/host-agent" "$fixture/repo/dist/invm-agent" "$fixture/repo/dist/juicefs"
chmod +x "$fixture/repo/dist/host-agent" "$fixture/repo/dist/invm-agent" \
  "$fixture/repo/dist/juicefs" \
  "$fixture/repo/infra/scripts/apply-host-juicefs-env.sh" "$fixture/repo/infra/scripts/apply-host-volume-env.sh"
sha256sum "$fixture/repo/dist/juicefs" >"$fixture/repo/dist/juicefs.sha256"
printf '%s\n' '#!/usr/bin/env bash' 'printf "%s\n" "ELF 64-bit LSB executable, x86-64"' >"$fixture/bin/file"
printf '%s\n' '#!/usr/bin/env bash' 'exit 0' >"$fixture/bin/rsync"
cat >"$fixture/bin/ssh" <<'EOF'
#!/usr/bin/env bash
set -eu
printf '%s\n' "$*" >>"$PT_DEPLOY_TEST_SSH_LOG"
case "${2:-}" in
  *"cat > '/tmp/platinum-host-juicefs-env"*) exit 42 ;;
esac
exit 0
EOF
chmod +x "$fixture/bin/file" "$fixture/bin/rsync" "$fixture/bin/ssh"
carrier="$fixture/juicefs.env"
cat >"$carrier" <<'EOF'
PT_JUICEFS_VOLUMES_ENABLED=1
PT_JUICEFS_ENVIRONMENT=development
PT_JUICEFS_BOOTSTRAP_OWNER=0
PT_JUICEFS_META_URL=postgres://juicefs_role@db/juicefs_dev?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=4&max_idle_conns=1&max_life_time=3600
PT_JUICEFS_META_PASSWORD=fixture
PT_JUICEFS_META_TLS_CA_BASE64=Y2E=
PT_JUICEFS_META_TLS_CA_SHA256=6959097001d10501ac7d54c0bdb8db61420f658f2922cc26e46d536119a31126
PT_JUICEFS_S3_ENDPOINT=https://s3.example.test
PT_JUICEFS_S3_REGION=fr-par
PT_JUICEFS_S3_PROJECT_ID=11111111-1111-1111-1111-111111111111
PT_JUICEFS_S3_BUCKET=pt-dev-jfs
PT_JUICEFS_S3_PREFIX=platinum-dev
PT_JUICEFS_S3_ACCESS_KEY=fixture
PT_JUICEFS_S3_SECRET_KEY=fixture
PT_JUICEFS_MOUNT_ROOT=/var/lib/platinum/juicefs/dev
PT_JUICEFS_CACHE_DIR=/var/lib/platinum/juicefs/cache/dev
PT_JUICEFS_CACHE_SIZE_MIB=4096
PT_JUICEFS_FREE_SPACE_RATIO=0.1
PT_JUICEFS_LOG_DIR=/var/lib/platinum/juicefs/log/dev
PT_JUICEFS_FILESYSTEM_NAME=platinum-dev
EOF
volume_carrier="$fixture/volume.env"
cat >"$volume_carrier" <<'EOF'
PT_VOLUME_S3_ENDPOINT=https://s3.example.test
PT_VOLUME_S3_REGION=fr-par
PT_VOLUME_S3_BUCKET=pt-dev-volumes
PT_VOLUME_S3_PREFIX=volumes/dev
PT_VOLUME_S3_ACCESS_KEY=fixture
PT_VOLUME_S3_SECRET_KEY=fixture
EOF
chmod 0600 "$volume_carrier"

# An ordinary (preserve) roll must refuse to carry the credential at all — the
# coupling this gate exists to prevent is a JuiceFS mutation riding a binary roll.
if PT_HOST_JUICEFS_ENV_FILE="$carrier" PT_HOST_DEPLOY_ENVIRONMENT=Development PT_HOST_DEPLOY_BRANCH=main \
  PT_DEPLOY_TEST_SSH_LOG="$fixture/preserve-ssh.log" PATH="$fixture/bin:$PATH" \
  "$fixture/repo/infra/deploy-hosts.sh" host-preserve >"$fixture/preserve.out" 2>&1; then
  echo 'a preserve-mode roll accepted a JuiceFS credential carrier' >&2
  exit 1
fi
grep -Fq 'PT_HOST_JUICEFS_ENV_FILE is valid only in configure mode' "$fixture/preserve.out"
[ ! -s "$fixture/preserve-ssh.log" ] || {
  echo 'a refused preserve-mode roll still contacted a host' >&2; exit 1;
}

if PT_HOST_JUICEFS_ENV_FILE="$carrier" PT_HOST_DEPLOY_ENVIRONMENT=Development PT_HOST_DEPLOY_BRANCH=main \
  PT_HOST_VOLUME_ENV_MODE=configure PT_HOST_VOLUME_ENV_FILE="$volume_carrier" \
  PT_DEPLOY_TEST_SSH_LOG="$fixture/ssh.log" PATH="$fixture/bin:$PATH" \
  "$fixture/repo/infra/deploy-hosts.sh" host-failure >"$fixture/stdout" 2>"$fixture/stderr"; then
  echo 'carrier-transfer failure fixture unexpectedly succeeded' >&2
  exit 1
fi
grep -Eq "sudo rm -f -- '/tmp/platinum-host-juicefs-env-[^']+'; test ! -e '/tmp/platinum-host-juicefs-env-[^']+'" "$fixture/ssh.log" || {
  echo 'failed JuiceFS carrier transfer did not trigger exact remote cleanup proof' >&2; exit 1;
}

# Each matching release lane reaches the transfer, while crossed markers are
# rejected before ssh. The ssh fixture deliberately fails transfer above.
for spec in 'Staging staging staging' 'Production prod production'; do
  read -r environment branch marker <<< "$spec"
  sed "s/development/$marker/g; s/juicefs_dev/juicefs_$branch/g; s@juicefs/dev@juicefs/$branch@g" "$carrier" >"$fixture/lane.env"
  if PT_HOST_JUICEFS_ENV_FILE="$fixture/lane.env" PT_HOST_DEPLOY_ENVIRONMENT="$environment" PT_HOST_DEPLOY_BRANCH="$branch" \
    PT_HOST_VOLUME_ENV_MODE=configure PT_HOST_VOLUME_ENV_FILE="$volume_carrier" \
    PT_DEPLOY_TEST_SSH_LOG="$fixture/lane-ssh.log" PATH="$fixture/bin:$PATH" \
    "$fixture/repo/infra/deploy-hosts.sh" host-failure >"$fixture/lane.out" 2>&1; then
    echo 'failed transfer unexpectedly succeeded' >&2; exit 1
  fi
  grep -Fq "cat > '/tmp/platinum-host-juicefs-env" "$fixture/lane-ssh.log"
  rm "$fixture/lane-ssh.log"
  if PT_HOST_JUICEFS_ENV_FILE="$carrier" PT_HOST_DEPLOY_ENVIRONMENT="$environment" PT_HOST_DEPLOY_BRANCH="$branch" \
    PT_HOST_VOLUME_ENV_MODE=configure PT_HOST_VOLUME_ENV_FILE="$volume_carrier" \
    PT_DEPLOY_TEST_SSH_LOG="$fixture/crossed-ssh.log" PATH="$fixture/bin:$PATH" \
    "$fixture/repo/infra/deploy-hosts.sh" host-crossed >"$fixture/crossed.out" 2>&1; then
    echo 'cross-lane carrier accepted' >&2; exit 1
  fi
  grep -Fq 'JuiceFS carrier lane mismatch' "$fixture/crossed.out"
  test ! -s "$fixture/crossed-ssh.log"
done
printf 'deploy-hosts-juicefs-env: pass\n'
