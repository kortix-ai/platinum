#!/usr/bin/env bash
# Install the pinned Cloud Hypervisor binary on this host. Run as root by
# infra/deploy-hosts.sh before the host-agent restart:
#
#   roll-ch.sh <staged-binary> <ch.pin>
#
# Running VMs are not touched. Each live CH process keeps the inode it was
# exec'd from; the new binary is renamed over the path, so only VMs launched
# after this (new VMs, starts, restores) run it.
#
# Refuses (non-zero exit, nothing changed) when:
#   - the staged binary does not match the pinned SHA-256,
#   - this host records a HIGHER build than the pin (a downgrade),
#   - the binary does not run, or reports a different upstream version than
#     the pin declares.
#
# The last line printed is the post-roll report deploy-hosts.sh echoes:
#   CH: build=<n> sha256=<12> version=<x.y.z> (<installed|already current>)
set -euo pipefail

staged="${1:?usage: roll-ch.sh <staged-binary> <ch.pin>}"
pin="${2:?usage: roll-ch.sh <staged-binary> <ch.pin>}"
dest="${PT_CH_DEST:-/usr/local/bin/cloud-hypervisor}"
record="${PT_CH_RECORD:-/var/platinum/data/builds/ch.installed}"
cache="${PT_CH_CACHE:-/var/platinum/data/builds/cloud-hypervisor-patched}"

fail() { echo "CH GATE FAIL: $*" >&2; exit 1; }

CH_BUILD="" CH_SHA256="" CH_UPSTREAM=""
# shellcheck disable=SC1090
. "$pin"
case "$CH_BUILD" in ''|*[!0-9]*) fail "pin has no numeric CH_BUILD" ;; esac
[ "${#CH_SHA256}" = 64 ] || fail "pin has no CH_SHA256"
[ -n "$CH_UPSTREAM" ] || fail "pin has no CH_UPSTREAM"

[ -s "$staged" ] || fail "staged binary $staged is missing"
got="$(sha256sum "$staged" | cut -d' ' -f1)"
[ "$got" = "$CH_SHA256" ] || fail "staged binary sha256 $got does not match the pin $CH_SHA256"

# What runs now. Hosts rolled before this script have no record; their CH was
# built on the host at install time and is treated as build 0 (anything pinned
# is newer). A recorded build is compared, never guessed.
cur_build=0 cur_sha=""
if [ -s "$dest" ]; then cur_sha="$(sha256sum "$dest" | cut -d' ' -f1)"; fi
if [ -s "$record" ]; then
  rec_build="$(sed -n 's/^CH_BUILD=//p' "$record" | tail -1)"
  rec_sha="$(sed -n 's/^CH_SHA256=//p' "$record" | tail -1)"
  case "$rec_build" in ''|*[!0-9]*) fail "unreadable install record $record" ;; esac
  # A record that no longer describes the binary on disk means someone copied a
  # CH by hand since the last roll. Its build is unknown, so do not trust the
  # record for the downgrade decision; treat it like an unrecorded host.
  if [ "$rec_sha" = "$cur_sha" ]; then cur_build="$rec_build"; fi
fi

version_of() { "$1" --version 2>/dev/null | awk '{ v=$NF; sub(/^v/, "", v); print v; exit }'; }

if [ "$cur_sha" = "$CH_SHA256" ]; then
  state="already current"
else
  if [ "$cur_build" -gt "$CH_BUILD" ]; then
    fail "host runs CH build $cur_build (sha256 ${cur_sha:0:12}); the pin is build $CH_BUILD. Refusing to downgrade. To roll back, re-pin the older binary under a new, higher CH_BUILD."
  fi
  tmp="$(dirname "$dest")/.cloud-hypervisor.new.$$"
  trap 'rm -f "$tmp"' EXIT
  install -m 0755 "$staged" "$tmp"
  v="$(version_of "$tmp")"
  [ "$v" = "$CH_UPSTREAM" ] || fail "staged binary reports version '${v:-none}', pin declares $CH_UPSTREAM"
  # Parity with infra/ch/install.sh. CH runs as root today, so this only
  # matters if it ever runs unprivileged; it is kept so the two paths agree.
  setcap cap_net_admin+ep "$tmp" 2>/dev/null || true
  # Keep the previous binary for a manual rollback, then rename over the path.
  # rename(2) is atomic: a VM launched during the roll execs either the old or
  # the new file, never a partial one.
  if [ -s "$dest" ]; then cp -p "$dest" "$dest.prev"; fi
  mv -f "$tmp" "$dest"
  trap - EXIT
  state="installed, was sha256 ${cur_sha:0:12} build $cur_build"
fi

# The install-time cache infra/ch/install.sh falls back to must not resurrect
# an older build on a re-install.
mkdir -p "$(dirname "$cache")" "$(dirname "$record")"
if [ "$(sha256sum "$cache" 2>/dev/null | cut -d' ' -f1)" != "$CH_SHA256" ]; then
  install -m 0755 "$dest" "$cache.tmp.$$" && mv -f "$cache.tmp.$$" "$cache"
fi
printf 'CH_BUILD=%s\nCH_SHA256=%s\nCH_UPSTREAM=%s\n' "$CH_BUILD" "$CH_SHA256" "$CH_UPSTREAM" > "$record.tmp.$$"
mv -f "$record.tmp.$$" "$record"

# Read back what is actually on the path now.
final_sha="$(sha256sum "$dest" | cut -d' ' -f1)"
[ "$final_sha" = "$CH_SHA256" ] || fail "read-back sha256 $final_sha is not the pin"
final_v="$(version_of "$dest")"
[ "$final_v" = "$CH_UPSTREAM" ] || fail "installed binary reports version '${final_v:-none}'"
echo "CH: build=$CH_BUILD sha256=${final_sha:0:12} version=$final_v ($state)"
