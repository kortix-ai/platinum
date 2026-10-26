#!/usr/bin/env bash
# ensure-security-updates.sh against fake apt/systemd: installs
# unattended-upgrades only when missing, writes a security-only no-reboot apt
# config that apt itself parses that way, keeps needrestart off platinum-*
# units, enables the apt timers, and is byte-identical on a second run.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/ensure-security-updates.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

mkdir -p "$TMP/bin"
LOG="$TMP/calls.log"; : > "$LOG"
for cmd in systemctl apt-get; do
  printf '#!/usr/bin/env bash\necho "%s $*" >> "%s"\n' "$cmd" "$LOG" > "$TMP/bin/$cmd"
done
# dpkg-query answers "installed" once the fake apt-get has installed it.
cat > "$TMP/bin/dpkg-query" <<SH
#!/usr/bin/env bash
grep -q 'install .*unattended-upgrades' "$LOG" && printf 'install ok installed' || exit 1
SH
chmod +x "$TMP/bin/"*

export PT_SYSTEMCTL_BIN="$TMP/bin/systemctl" PT_APT_GET_BIN="$TMP/bin/apt-get" PT_DPKG_QUERY_BIN="$TMP/bin/dpkg-query"
export PT_APT_CONF_DIR="$TMP/apt.conf.d" PT_NEEDRESTART_CONF_DIR="$TMP/needrestart"
APT_FILE="$PT_APT_CONF_DIR/52platinum-security-updates"
NR_FILE="$PT_NEEDRESTART_CONF_DIR/50-platinum.conf"

# 1. Missing package: installed, config written, both timers enabled.
"$SCRIPT" >/dev/null
grep -q 'apt-get .*install -y .*unattended-upgrades' "$LOG" || fail "unattended-upgrades not installed: $(cat "$LOG")"
grep -q 'systemctl enable --now apt-daily.timer apt-daily-upgrade.timer' "$LOG" || fail "timers not enabled"
grep -q 'APT::Periodic::Unattended-Upgrade "1";' "$APT_FILE" || fail "daily unattended-upgrade not on"
grep -q 'Automatic-Reboot "false";' "$APT_FILE" || fail "automatic reboot not off"
grep -q '"\^nftables\$";' "$APT_FILE" || fail "nftables not excluded"
grep -q 'Remove-Unused-Kernel-Packages "false";' "$APT_FILE" || fail "kernel autoremove not off"
grep -v '^\s*//' "$APT_FILE" | grep -q 'updates";' && fail "a non-security pocket is allowed"

# 2. Idempotent, and an installed package is not reinstalled.
a1="$(cat "$APT_FILE" "$NR_FILE")"; : > "$LOG"; echo 'apt-get install unattended-upgrades' > "$LOG"
"$SCRIPT" >/dev/null
[ "$a1" = "$(cat "$APT_FILE" "$NR_FILE")" ] || fail "second run changed the config"
[ "$(grep -c 'apt-get' "$LOG")" = 1 ] || fail "second run called apt-get again: $(cat "$LOG")"

# 3. needrestart (Perl) sees an override that keeps every platinum-* unit.
perl -e 'our %nrconf = (override_rc => { qr(^dbus) => 0 }); do $ARGV[0]; die "load: $@" if $@;
  my @k = grep { "platinum-host-agent.service" =~ $_ } keys %{ $nrconf{override_rc} };
  die "no platinum override\n" unless @k && $nrconf{override_rc}{$k[0]} == 0;
  die "stock override lost\n" unless grep { "dbus.service" =~ $_ } keys %{ $nrconf{override_rc} };' "$NR_FILE" \
  || fail "needrestart override does not match platinum-host-agent.service"

# 4. apt parses it the same way: #clear leaves only the three security origins.
if command -v apt-config >/dev/null 2>&1; then
  stock="$TMP/50stock"
  printf 'Unattended-Upgrade::Allowed-Origins { "${distro_id}:${distro_codename}"; "${distro_id}:${distro_codename}-security"; };\nUnattended-Upgrade::Automatic-Reboot "true";\n' > "$stock"
  dump="$(apt-config -c "$stock" -c "$APT_FILE" dump Unattended-Upgrade)"
  origins="$(grep -c '^Unattended-Upgrade::Allowed-Origins:: ' <<<"$dump")"
  [ "$origins" = 3 ] || fail "apt sees $origins allowed origins, want 3: $dump"
  grep '^Unattended-Upgrade::Allowed-Origins:: ' <<<"$dump" | grep -qv -- '-security' && fail "apt allows a non-security origin: $dump"
  grep -q '^Unattended-Upgrade::Automatic-Reboot "false";' <<<"$dump" || fail "apt does not read Automatic-Reboot false: $dump"
else
  echo "  (apt-config not on PATH — apt parse check skipped)"
fi

echo "PASS ensure-security-updates"
