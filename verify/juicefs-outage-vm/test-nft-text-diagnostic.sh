#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
token=aaaaaaaaaaaaaaaaaaaaaaaa
cat >"$tmp/nft" <<'EOF'
#!/usr/bin/env bash
test "$1" = -nn && test "$2" = list && test "$3" = table && test "$4" = inet
printf 'table inet %s {\n  chain output { socket cgroupv2 level 2 "system.slice/x" ip daddr 127.0.0.2 tcp dport 5432 counter packets 1 bytes 9 drop comment "pt" }\n}\n' "$5"
EOF
chmod 700 "$tmp/nft"; PATH="$tmp:$PATH"
# shellcheck disable=SC1091
source "$root/nft-text-diagnostic.sh"
owned_tables_readback() { printf 'table inet platinum_jfs_outage_%s\n' "$token"; }
fixture_diagnose_textual_owned_tables "$tmp"
test -s "$tmp/arm-failure-platinum_jfs_outage_$token.nft"
owned_tables_readback() { printf 'unexpected inet platinum_jfs_outage_%s\n' "$token"; }
if fixture_diagnose_textual_owned_tables "$tmp"; then exit 1; fi
printf 'PASS: nft textual diagnostic source tests\n'
