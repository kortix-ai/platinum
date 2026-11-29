#!/usr/bin/env bash
# Shared by the infra/fdb scripts. Sourced, never run.
# shellcheck shell=bash

FDB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=infra/fdb/versions.sh
. "$FDB_DIR/versions.sh"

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
    fdb_die "$name: sha256 $got, pinned $want (infra/fdb/versions.sh); refusing it"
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

# The database `configure new` creates (install-fdb-box.sh --configure-new,
# fdb-reset.sh): two copies on two boxes, the Redwood storage engine, and the
# role counts the lab bench ran with on three EM-I220E boxes (9 processes each).
# The proxies are what FDB recruits there: the lab asked for 3 commit and 2 GRV
# proxies and got 2 and 1 (status json roles, 2026-11-29), as did the first
# production cluster; the 6 stateless processes also carry the cluster
# controller, master, data distributor, ratekeeper and resolver. More proxies
# need more stateless processes (install-fdb-box.sh) and a bench run first.
# shellcheck disable=SC2034 # read by the scripts that source this file
FDB_CONFIGURE_NEW="double ssd-redwood-1 logs=3 commit_proxies=2 grv_proxies=1 resolvers=1"

# The CA bundle FDB's blob store client verifies the object storage endpoint
# against. FDB sets none by default, and without one every HTTPS connection to
# the backup bucket fails certificate verification (first production cluster,
# 2026-11-29). The backup agents take it as `tls-ca-file` in [backup_agent]
# (install-fdb-box.sh, fdb-backup.sh setup); fdbbackup and fdbrestore from the
# environment (fdb_s3_tls).
FDB_S3_CA_FILE=/etc/ssl/certs/ca-certificates.crt
fdb_s3_tls() { export FDB_TLS_CA_FILE="${FDB_TLS_CA_FILE:-$FDB_S3_CA_FILE}"; }

# A systemd CPUAffinity list: CPU numbers and ranges, space or comma separated.
fdb_valid_cpus() { [[ "$1" =~ ^[0-9]+(-[0-9]+)?([ ,][0-9]+(-[0-9]+)?)*$ ]]; }
# The highest CPU a valid list names.
fdb_cpus_max() { tr -s ' ,-' '\n' <<<"$1" | sort -n | tail -1; }
