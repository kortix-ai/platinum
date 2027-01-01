#!/usr/bin/env bash
# Print a new FoundationDB cluster file line for the three boxes' private
# addresses: <description>:<random id>@ip1:4500,ip2:4500,ip3:4500. Run once per
# cluster, copy the line to every box (install-fdb-box.sh --cluster-file), and
# keep it with the runbook's inventory. Each address is a coordinator (the
# stateless process on port 4500 of each box), so one box down keeps a
# majority of coordinators.
#
#   infra/fdb/make-cluster-file.sh [--description platinum_sfs_eu] 10.0.0.1 10.0.0.2 10.0.0.3
set -euo pipefail
desc=platinum_sfs_eu
if [ "${1:-}" = --description ]; then desc=$2; shift 2; fi
[[ "$desc" =~ ^[A-Za-z0-9_]+$ ]] || { echo "description must be letters, digits, underscore" >&2; exit 2; }
if [ "$#" -lt 3 ] || [ $(( $# % 2 )) != 1 ]; then
  echo "usage: $0 [--description D] ip1 ip2 ip3 [ip4 ip5]  (an odd count, at least 3)" >&2; exit 2
fi
addrs=()
for ip in "$@"; do
  [[ "$ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || { echo "not an IPv4 address: $ip" >&2; exit 2; }
  addrs+=("$ip:4500")
done
id=$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')
( IFS=,; printf '%s:%s@%s\n' "$desc" "$id" "${addrs[*]}" )
