#!/usr/bin/env bash

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/promote-host-secret-carrier.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$TMP/bin"
cat > "$TMP/bin/nft" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
if [ "${PT_FAKE_REQUIRE_MODULE:-0}" = "1" ] && [ ! -f "$PT_FAKE_MODULE_FLAG" ]; then
  echo 'Unable to initialize Netlink socket: Protocol not supported' >&2
  exit 95
fi
counter="${5:-}"
packets="$(awk -F= -v name="$counter" '$1 == name { print $2; exit }' "$PT_FAKE_COUNTERS")"
[ -n "$packets" ] || exit 4
printf 'counter %s { packets %s bytes 0 }\n' "$counter" "$packets"
SH
chmod +x "$TMP/bin/nft"
cat > "$TMP/bin/modprobe" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$1" >> "$PT_FAKE_MODULE_LOG"
touch "$PT_FAKE_MODULE_FLAG"
SH
chmod +x "$TMP/bin/modprobe"

assert_contains() {
  grep -Fq "$2" "$1" || { echo "expected '$2' in $1" >&2; exit 1; }
}

printf 'CONTROL_PLANE_URL=https://example.invalid\nPT_L2_ISOLATION=audit\n' > "$TMP/host.env"
printf 'c_spoof_ip=0\nc_spoof_arp=0\nc_spoof_mac=0\n' > "$TMP/counters"
PT_HOST_ENV_FILE="$TMP/host.env" PT_NFT_BIN="$TMP/bin/nft" PT_FAKE_COUNTERS="$TMP/counters" "$SCRIPT"
assert_contains "$TMP/host.env" 'PT_L2_ISOLATION=enforce'
[ "$(grep -c '^PT_L2_ISOLATION=' "$TMP/host.env")" -eq 1 ]

PT_HOST_ENV_FILE="$TMP/host.env" PT_NFT_BIN="$TMP/bin/nft" PT_FAKE_COUNTERS="$TMP/counters" "$SCRIPT"
[ "$(grep -c '^PT_L2_ISOLATION=' "$TMP/host.env")" -eq 1 ]

printf 'CONTROL_PLANE_URL=https://example.invalid\nPT_L2_ISOLATION=audit\n' > "$TMP/module.env"
PT_HOST_ENV_FILE="$TMP/module.env" \
  PT_NFT_BIN="$TMP/bin/nft" \
  PT_MODPROBE_BIN="$TMP/bin/modprobe" \
  PT_FAKE_COUNTERS="$TMP/counters" \
  PT_FAKE_REQUIRE_MODULE=1 \
  PT_FAKE_MODULE_FLAG="$TMP/module-loaded" \
  PT_FAKE_MODULE_LOG="$TMP/module.log" \
  "$SCRIPT"
assert_contains "$TMP/module.env" 'PT_L2_ISOLATION=enforce'
assert_contains "$TMP/module.log" 'nfnetlink'
assert_contains "$TMP/module.log" 'nf_tables'
if grep -Fxq 'nf_tables_bridge' "$TMP/module.log"; then
  echo 'promotion must not require a nonexistent nf_tables_bridge module' >&2
  exit 1
fi

printf 'CONTROL_PLANE_URL=https://example.invalid\nPT_L2_ISOLATION=audit\n' > "$TMP/refused.env"
printf 'c_spoof_ip=2\nc_spoof_arp=0\nc_spoof_mac=0\n' > "$TMP/nonzero-counters"
if PT_HOST_ENV_FILE="$TMP/refused.env" PT_NFT_BIN="$TMP/bin/nft" PT_FAKE_COUNTERS="$TMP/nonzero-counters" "$SCRIPT" > "$TMP/refused.out" 2>&1; then
  echo 'non-zero spoof counter must refuse promotion' >&2
  exit 1
fi
assert_contains "$TMP/refused.out" 'c_spoof_ip recorded 2 packet(s)'
assert_contains "$TMP/refused.env" 'PT_L2_ISOLATION=audit'

printf 'CONTROL_PLANE_URL=https://example.invalid\n' > "$TMP/missing.env"
printf 'c_spoof_ip=0\nc_spoof_arp=0\n' > "$TMP/missing-counters"
if PT_HOST_ENV_FILE="$TMP/missing.env" PT_NFT_BIN="$TMP/bin/nft" PT_FAKE_COUNTERS="$TMP/missing-counters" "$SCRIPT" > "$TMP/missing.out" 2>&1; then
  echo 'missing spoof counter must refuse promotion' >&2
  exit 1
fi
assert_contains "$TMP/missing.out" 'cannot read c_spoof_mac'
if grep -q '^PT_L2_ISOLATION=' "$TMP/missing.env"; then
  echo 'refused promotion must not mutate host.env' >&2
  exit 1
fi

printf 'promote-host-secret-carrier: pass\n'
