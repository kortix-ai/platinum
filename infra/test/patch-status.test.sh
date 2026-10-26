#!/usr/bin/env bash
# patch-status.sh against a fixture box: one valid JSON line with the host id,
# OS, the enabled/disabled verdict, the last unattended-upgrades install (from
# a rotated .gz log too), pending security packages (held ones included, other
# pockets not), held packages and the reboot-required flag.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/patch-status.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
command -v python3 >/dev/null || { echo "  (python3 missing — skipped)"; exit 0; }

FX="$TMP/root"; BIN="$TMP/bin"
mkdir -p "$FX/var/lib/platinum" "$FX/etc/apt/apt.conf.d" "$FX/var/log/unattended-upgrades" \
  "$FX/var/lib/apt/periodic" "$FX/var/run" "$BIN"
echo host_TESTFIXTURE0000000000000 > "$FX/var/lib/platinum/host-id"
printf 'NAME="Ubuntu"\nPRETTY_NAME="Ubuntu 24.04.3 LTS"\n' > "$FX/etc/os-release"
touch "$FX/etc/apt/apt.conf.d/52platinum-security-updates" "$FX/var/lib/apt/periodic/unattended-upgrades-stamp" \
  "$FX/var/lib/apt/periodic/update-success-stamp"
printf '2026-10-19 06:10:00,100 INFO Packages that will be upgraded: libssl3 openssl\n' \
  | gzip > "$FX/var/log/unattended-upgrades/unattended-upgrades.log.1.gz"
printf '2026-10-21 06:12:01,118 INFO Starting unattended upgrades script\n2026-10-21 06:12:09,402 INFO Packages that will be upgraded: libc6 libc-bin\n2026-10-22 06:11:00,001 INFO No packages found that can be upgraded unattended\n' \
  > "$FX/var/log/unattended-upgrades/unattended-upgrades.log"
echo '*** System restart required ***' > "$FX/var/run/reboot-required"
printf 'libc6\nlinux-base\nlibc6\n' > "$FX/var/run/reboot-required.pkgs"

stub() { printf '#!/usr/bin/env bash\n%s\n' "$2" > "$BIN/$1"; chmod +x "$BIN/$1"; }
stub dpkg-query 'printf "install ok installed"'
stub apt-config 'echo "V='"'"'${FAKE_PERIODIC:-1}'"'"'"'
stub systemctl 'echo "${FAKE_TIMER:-enabled}"'
stub apt 'cat <<EOF
Listing...
linux-image-generic/noble-updates,noble-security 6.8.0-147.147 amd64 [upgradable from: 6.8.0-88.89]
nftables/noble-updates,noble-security 1.0.9-1ubuntu0.1 amd64 [upgradable from: 1.0.9-1]
podman/noble-updates 4.9.3-1ubuntu0.2 amd64 [upgradable from: 4.9.3-1]
EOF'
stub apt-mark 'printf "linux-image-generic\nlinux-generic\n"'
stub uname 'echo 6.8.0-88-generic'
stub hostname 'echo pt-test-host'

run() { PATH="$BIN:$PATH" PT_ROOT="$FX" bash "$SCRIPT" "$@"; }
field() { python3 -c 'import json,sys; v=json.loads(sys.argv[1])[sys.argv[2]]; print(json.dumps(v))' "$1" "$2"; }

# 1. A managed, enabled host with pending kernel + nftables security updates.
out="$(run host)"
[ "$(printf '%s\n' "$out" | wc -l | tr -d ' ')" = 1 ] || fail "not one line: $out"
python3 -c 'import json,sys; json.loads(sys.argv[1])' "$out" || fail "not JSON: $out"
[ "$(field "$out" host_id)" = '"host_TESTFIXTURE0000000000000"' ] || fail "host_id: $out"
[ "$(field "$out" role)" = '"host"' ] || fail "role: $out"
[ "$(field "$out" os)" = '"Ubuntu 24.04.3 LTS"' ] || fail "os: $out"
[ "$(field "$out" kernel)" = '"6.8.0-88-generic"' ] || fail "kernel: $out"
[ "$(field "$out" auto_security_updates)" = '"enabled"' ] || fail "auto: $out"
[ "$(field "$out" config_managed)" = true ] || fail "managed: $out"
[ "$(field "$out" last_security_update)" = '"2026-10-21T06:12:09Z"' ] || fail "last update: $out"
[ "$(field "$out" pending_security_updates)" = 2 ] || fail "pending count: $out"
[ "$(field "$out" pending_security_packages)" = '["linux-image-generic", "nftables"]' ] || fail "pending list: $out"
[ "$(field "$out" held_packages)" = '["linux-generic", "linux-image-generic"]' ] || fail "held: $out"
[ "$(field "$out" reboot_required)" = true ] || fail "reboot: $out"
[ "$(field "$out" reboot_required_packages)" = '["libc6", "linux-base"]' ] || fail "reboot pkgs: $out"
[ "$(field "$out" last_unattended_run)" != null ] || fail "last run: $out"

# 2. apt not running it daily, or the timer off: disabled.
[ "$(field "$(FAKE_PERIODIC=0 run host)" auto_security_updates)" = '"disabled"' ] || fail "periodic 0 still enabled"
[ "$(field "$(FAKE_TIMER=masked run host)" auto_security_updates)" = '"disabled"' ] || fail "masked timer still enabled"

# 3. A bare box: no host id, no logs, no reboot flag, nothing pending — still valid JSON.
rm -rf "$FX/var/lib/platinum" "$FX/var/log/unattended-upgrades" "$FX/var/run/reboot-required"* \
  "$FX/etc/apt/apt.conf.d/52platinum-security-updates"
stub apt 'echo Listing...'
out="$(run control-plane)"
python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d["host_id"] is None and d["last_security_update"] is None and d["pending_security_updates"] == 0 and d["pending_security_packages"] == [] and d["reboot_required"] is False and d["config_managed"] is False and d["role"] == "control-plane", d' "$out" \
  || fail "bare box: $out"

echo "PASS patch-status"
