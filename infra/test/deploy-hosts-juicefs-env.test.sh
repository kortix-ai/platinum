#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEPLOY="$ROOT/infra/deploy-hosts.sh"
WORKFLOW="$ROOT/.github/workflows/deploy-hosts.yml"
INSTALL="$ROOT/infra/scripts/host-install.sh"

bash -n "$DEPLOY" "$INSTALL"
grep -Fq 'PT_HOST_JUICEFS_ENV_FILE is permitted only for a Development/main host roll' "$DEPLOY"
grep -Fq 'PT_HOST_DEPLOY_ENVIRONMENT: ${{ github.event_name == '\''push'\'' && '\''Development'\'' || inputs.environment }}' "$WORKFLOW"
grep -Fq 'Development JuiceFS host rolls must run from main' "$WORKFLOW"
grep -Fq 'infra/env.sh host-juicefs dev' "$WORKFLOW"
grep -Fq "'infra/scripts/juicefs-safe-log.sh'" "$WORKFLOW"
grep -Fq 'if [ \"\$juicefs_development_roll\" = Development ] && [ \"\$juicefs_enabled\" = 1 ]; then' "$DEPLOY"
# The whole remote script is one double-quoted argument to ssh, so an inner
# quote must be escaped or it closes that argument locally and the remote
# receives an unquoted `[ $var = Development ]` -- which prints
# "unary operator expected" on every host outside the Development lane.
if grep -n 'juicefs_development_roll' "$DEPLOY" | grep -v "juicefs_development_roll='" | grep -qv '\\"\\$juicefs_development_roll\\"'; then
  echo 'a Development roll gate is not quote-escaped for the remote shell' >&2
  exit 1
fi
enabled_install_line=$(grep -n 'sudo bash /opt/platinum/infra/scripts/install-juicefs.sh' "$DEPLOY" | head -1 | cut -d: -f1)
bootstrap_gate_line=$(grep -n 'sudo test -s /var/lib/platinum/juicefs/bootstrap.json' "$DEPLOY" | head -1 | cut -d: -f1)
[ -n "$enabled_install_line" ] && [ -n "$bootstrap_gate_line" ] && [ "$enabled_install_line" -lt "$bootstrap_gate_line" ] || {
  echo 'enabled Development roll must install JuiceFS before the bootstrap identity gate' >&2; exit 1;
}
if grep -Fq 'systemctl disable --now platinum-juicefs' "$DEPLOY" || grep -Fq 'systemctl disable --now platinum-juicefs' "$INSTALL"; then
  echo 'non-Development host path must not mutate JuiceFS units' >&2
  exit 1
fi
grep -Fq 'if [ "$JUICEFS_DEVELOPMENT_ENABLED" = 1 ]; then' "$INSTALL"
grep -Fq 'juicefs-safe-log.sh' "$INSTALL"
grep -Fq 'juicefs-safe-log.sh' "$DEPLOY"
grep -Fq 'configure-fusermount-apparmor.sh' "$INSTALL"
grep -Fq 'configure-fusermount-apparmor.sh' "$DEPLOY"
grep -Fq 'PT_JUICEFS_VOLUMES_ENABLED=1 PT_JUICEFS_ENVIRONMENT=development' "$DEPLOY"
grep -Fq 'desired_juicefs_enabled' "$DEPLOY"
grep -Fq 'systemctl stop platinum-juicefs-mount.service' "$DEPLOY"
grep -Fq 'systemctl disable platinum-juicefs-mount.service' "$DEPLOY"
grep -Fq 'systemctl disable platinum-juicefs-health.timer' "$DEPLOY"
grep -Fq 'rm -f /etc/platinum/juicefs-meta-password' "$DEPLOY"
grep -Fq 'JuiceFS attachment evidence remains; refusing disable and credential removal' "$DEPLOY"
grep -Fq "pt-svjfs-*" "$DEPLOY"
grep -Fq 'findmnt -R -n -o TARGET' "$DEPLOY"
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
grep -Fq 'DEVELOPMENT_HOSTS_KNOWN_HOSTS: ${{ vars.HOSTS_KNOWN_HOSTS }}' "$WORKFLOW"
grep -Fq 'Development HOSTS_KNOWN_HOSTS is required; refusing TOFU host deployment' "$WORKFLOW"
grep -Fq 'ssh-keygen -F "$h" -f ~/.ssh/known_hosts' "$WORKFLOW"
grep -Fq 'if [ "$DEPLOY_ENVIRONMENT" = Development ]; then' "$WORKFLOW"
grep -Fq 'ssh-keyscan -T 10 -t ed25519 "$h"' "$WORKFLOW"
ruby -e 'require "yaml"; YAML.load_file(ARGV.fetch(0))' "$WORKFLOW"

# A failed stdin transfer can leave a partial root-only carrier before the
# later long-lived remote session (and its trap) exists. The deploy-side EXIT
# cleanup must attempt the exact remote delete and prove absence before abort.
fixture="$(mktemp -d)"
trap 'rm -rf -- "$fixture"' EXIT
mkdir -p "$fixture/repo/infra/scripts" "$fixture/repo/dist" "$fixture/bin"
cp "$DEPLOY" "$fixture/repo/infra/deploy-hosts.sh"
cp "$ROOT/infra/scripts/apply-host-juicefs-env.sh" "$fixture/repo/infra/scripts/apply-host-juicefs-env.sh"
touch "$fixture/repo/dist/host-agent" "$fixture/repo/dist/invm-agent"
chmod +x "$fixture/repo/dist/host-agent" "$fixture/repo/dist/invm-agent" "$fixture/repo/infra/scripts/apply-host-juicefs-env.sh"
printf '%s\n' '#!/usr/bin/env bash' 'printf "%s\n" "ELF 64-bit LSB executable, x86-64"' >"$fixture/bin/file"
printf '%s\n' '#!/usr/bin/env bash' 'exit 0' >"$fixture/bin/rsync"
cat >"$fixture/bin/ssh" <<'EOF'
#!/usr/bin/env bash
set -eu
printf '%s\n' "$*" >>"$PT_DEPLOY_TEST_SSH_LOG"
case "${2:-}" in
  *"cat >"*) exit 42 ;;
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
if PT_HOST_JUICEFS_ENV_FILE="$carrier" PT_HOST_DEPLOY_ENVIRONMENT=Development PT_HOST_DEPLOY_BRANCH=main \
  PT_DEPLOY_TEST_SSH_LOG="$fixture/ssh.log" PATH="$fixture/bin:$PATH" \
  "$fixture/repo/infra/deploy-hosts.sh" host-failure >"$fixture/stdout" 2>"$fixture/stderr"; then
  echo 'carrier-transfer failure fixture unexpectedly succeeded' >&2
  exit 1
fi
grep -Eq "sudo rm -f -- '/tmp/platinum-host-juicefs-env-[^']+'; test ! -e '/tmp/platinum-host-juicefs-env-[^']+'" "$fixture/ssh.log" || {
  echo 'failed JuiceFS carrier transfer did not trigger exact remote cleanup proof' >&2; exit 1;
}

printf 'deploy-hosts-juicefs-env: pass\n'
