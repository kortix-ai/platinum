#!/usr/bin/env bash

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/ensure-host-netfilter.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$TMP/bin"
cat > "$TMP/bin/uname" <<'SH'
#!/usr/bin/env bash
printf '6.8.0-test-generic\n'
SH
cat > "$TMP/bin/nft" <<'SH'
#!/usr/bin/env bash
[ -f "$PT_FAKE_NETFILTER_READY" ] || { echo 'Protocol not supported' >&2; exit 95; }
printf 'table inet platinum_filter {}\n'
SH
cat > "$TMP/bin/apt-get" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$PT_FAKE_APT_LOG"
if [ "${1:-}" = 'install' ]; then touch "$PT_FAKE_PACKAGES_INSTALLED"; fi
SH
cat > "$TMP/bin/depmod" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
[ -f "$PT_FAKE_PACKAGES_INSTALLED" ]
printf '%s\n' "$*" > "$PT_FAKE_DEPMOD_LOG"
SH
cat > "$TMP/bin/modprobe" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
[ -f "$PT_FAKE_PACKAGES_INSTALLED" ]
printf '%s\n' "$1" >> "$PT_FAKE_MODPROBE_LOG"
if [ "$1" = 'nf_tables' ]; then touch "$PT_FAKE_NETFILTER_READY"; fi
SH
chmod +x "$TMP/bin/"*

export PT_NFT_BIN="$TMP/bin/nft"
export PT_UNAME_BIN="$TMP/bin/uname"
export PT_APT_GET_BIN="$TMP/bin/apt-get"
export PT_DEPMOD_BIN="$TMP/bin/depmod"
export PT_MODPROBE_BIN="$TMP/bin/modprobe"
export PT_FAKE_NETFILTER_READY="$TMP/netfilter-ready"
export PT_FAKE_PACKAGES_INSTALLED="$TMP/packages-installed"
export PT_FAKE_APT_LOG="$TMP/apt.log"
export PT_FAKE_DEPMOD_LOG="$TMP/depmod.log"
export PT_FAKE_MODPROBE_LOG="$TMP/modprobe.log"

"$SCRIPT"
grep -Fq 'install -y -q --reinstall linux-modules-6.8.0-test-generic linux-modules-extra-6.8.0-test-generic' "$TMP/apt.log"
grep -Fxq -- '-a 6.8.0-test-generic' "$TMP/depmod.log"
grep -Fxq 'nfnetlink' "$TMP/modprobe.log"
grep -Fxq 'nf_tables' "$TMP/modprobe.log"
if grep -Fxq 'nf_tables_bridge' "$TMP/modprobe.log"; then
  echo 'Ubuntu 6.8 does not provide a separate nf_tables_bridge module' >&2
  exit 1
fi

before="$(wc -l < "$TMP/apt.log")"
"$SCRIPT"
after="$(wc -l < "$TMP/apt.log")"
[ "$before" -eq "$after" ] || { echo 'healthy rerun must not call apt' >&2; exit 1; }

printf 'ensure-host-netfilter: pass\n'
