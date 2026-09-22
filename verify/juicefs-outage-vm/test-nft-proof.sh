#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
cat >"$tmp/nft" <<'EOF'
#!/usr/bin/env bash
case ${FIXTURE_NFT_CASE:-empty} in
  empty) exit 0 ;;
  matching) printf 'table inet platinum_jfs_outage_aaaaaaaaaaaaaaaaaaaaaaaa\n' ;;
  foreign) printf 'table inet other\n' ;;
  owned) printf 'table inet platinum_jfs_outage_bbbbbbbbbbbbbbbbbbbbbbbb\n' ;;
  short-owned) printf 'table inet platinum_jfs_outage_ccccccccccccccccccccccc\n' ;;
  error) exit 77 ;;
esac
EOF
chmod 700 "$tmp/nft"
PATH="$tmp:$PATH"
die() { return 2; }
# shellcheck disable=SC1091
source "$root/nft-proof.sh"
FIXTURE_NFT_CASE=empty fixture_table_absent platinum_jfs_outage_aaaaaaaaaaaaaaaaaaaaaaaa
if FIXTURE_NFT_CASE=matching fixture_table_absent platinum_jfs_outage_aaaaaaaaaaaaaaaaaaaaaaaa; then exit 1; fi
FIXTURE_NFT_CASE=foreign fixture_table_absent platinum_jfs_outage_aaaaaaaaaaaaaaaaaaaaaaaa
FIXTURE_NFT_CASE=matching fixture_table_present platinum_jfs_outage_aaaaaaaaaaaaaaaaaaaaaaaa
if FIXTURE_NFT_CASE=empty fixture_table_present platinum_jfs_outage_aaaaaaaaaaaaaaaaaaaaaaaa; then exit 1; fi
FIXTURE_NFT_CASE=empty fixture_all_owned_absent
if FIXTURE_NFT_CASE=owned fixture_all_owned_absent; then exit 1; fi
FIXTURE_NFT_CASE=short-owned fixture_all_owned_absent
if FIXTURE_NFT_CASE=error fixture_table_absent platinum_jfs_outage_aaaaaaaaaaaaaaaaaaaaaaaa; then exit 1; fi
echo 'PASS: nft positive-absence source tests'
