#!/usr/bin/env bash
# Guest-local positive nft table readback helpers. Requires a caller-provided die.
fixture_nft_tables() {
  local listing
  listing=$(nft list tables) || { die 'cannot enumerate nft tables for proof'; return 2; }
  printf '%s\n' "$listing"
}

fixture_table_absent() {
  local name=$1 listing
  listing=$(fixture_nft_tables) || return $?
  awk -v want="table inet $name" '$0 == want { found=1 } END { exit found ? 1 : 0 }' <<<"$listing"
}

fixture_table_present() {
  local name=$1 listing
  listing=$(fixture_nft_tables) || return $?
  awk -v want="table inet $name" '$0 == want { found=1 } END { exit found ? 0 : 1 }' <<<"$listing"
}

fixture_all_owned_absent() {
  local listing
  listing=$(fixture_nft_tables) || return $?
  awk '$1 == "table" && $2 == "inet" && $3 ~ /^platinum_jfs_outage_[a-f0-9]+$/ && length($3) == length("platinum_jfs_outage_") + 24 { found=1 } END { exit found ? 1 : 0 }' <<<"$listing"
}
