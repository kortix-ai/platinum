#!/usr/bin/env bash
# Shared by the infra/fdb scripts. Sourced, never run.
# shellcheck shell=bash

FDB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=infra/fdb/versions.env
. "$FDB_DIR/versions.env"

fdb_log() { printf '[%s] %s\n' "${FDB_LOG_TAG:-fdb}" "$*"; }
fdb_die() { printf '[%s] ERROR: %s\n' "${FDB_LOG_TAG:-fdb}" "$*" >&2; exit 1; }

fdb_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}

# fdb_fetch NAME SHA256 DIR: download a release asset into DIR (kept across
# runs) and refuse it unless its sha256 is the pinned one. A cached file with
# the wrong sum is fetched again, never used.
fdb_fetch() {
  local name=$1 want=$2 dir=$3 got
  mkdir -p "$dir"
  if [ -s "$dir/$name" ] && [ "$(fdb_sha256 "$dir/$name")" = "$want" ]; then return 0; fi
  rm -f "$dir/$name.part"
  curl -fsSL --retry 3 --retry-delay 5 --connect-timeout 20 --max-time 600 \
    -o "$dir/$name.part" "$FDB_RELEASE_URL/$name" || fdb_die "download of $name failed"
  got=$(fdb_sha256 "$dir/$name.part")
  if [ "$got" != "$want" ]; then
    rm -f "$dir/$name.part"
    fdb_die "$name: sha256 $got, pinned $want (infra/fdb/versions.env); refusing it"
  fi
  mv -f "$dir/$name.part" "$dir/$name"
}

# A cluster file line: description:ID@addr[,addr...]
# (description and ID alphanumeric or underscore).
fdb_valid_cluster_line() {
  local re='^[A-Za-z0-9_]+:[A-Za-z0-9]+@[^,@[:space:]]+:[0-9]+(:tls)?(,[^,@[:space:]]+:[0-9]+(:tls)?)*$'
  [[ "$1" =~ $re ]]
}

# The description:ID part of a cluster file: what identifies the database.
# The coordinator list after the @ is rewritten by FDB itself when
# coordinators change, so it is not compared.
fdb_cluster_id() { sed -n '1{s/@.*//;p;}' "$1" 2>/dev/null; }
