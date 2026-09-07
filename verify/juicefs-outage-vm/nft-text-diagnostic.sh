#!/usr/bin/env bash
# Requires caller-provided owned_tables_readback and nft; emits only owned tables.
fixture_diagnose_textual_owned_tables() {
  local state_dir=$1 listing line table_keyword family name text
  listing=$(owned_tables_readback) || return 2
  while IFS= read -r line; do
    [[ -n $line ]] || continue
    read -r table_keyword family name <<<"$line"
    [[ $table_keyword = table && $family = inet && $name =~ ^platinum_jfs_outage_[a-f0-9]{24}$ ]] || {
      echo 'fixture diagnostic: malformed owned-table inventory' >&2; return 2;
    }
    text="$state_dir/arm-failure-${name}.nft"
    if nft -nn list table inet "$name" >"$text"; then
      printf 'fixture diagnostic: exact textual owned table %s:\n' "$name" >&2
      cat "$text" >&2
    else
      echo "fixture diagnostic: textual owned-table readback failed for $name" >&2
    fi
  done <<<"$listing"
}
