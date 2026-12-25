#!/usr/bin/env bash
# deploy-ch.sh — put a Cloud Hypervisor binary on ONE host, or take it back.
#
#   infra/deploy-ch.sh patched <host> <binary>   install <binary> (built by infra/ch/build-patched-ch.sh)
#   infra/deploy-ch.sh prev    <host>            roll back to the binary the last install replaced
#   infra/deploy-ch.sh verify  <host>            print what the host runs (read-only)
#
# Why this exists: deploy-hosts.sh rolls the host-agent and never touches
# /usr/local/bin/cloud-hypervisor, so a CH fix had no path to a running fleet.
# Prod 2026-10-16: the uffd unregister-before-close fix (patches/0005) had to
# reach five hosts that were installed between June and September, each on a
# different CH build (two sha256s, one host still on an August binary).
#
# Safe on a host with live VMs:
#   - the swap is a rename(2) of a fully written, verified file onto the path.
#     Running VMMs keep executing the old inode; only the next launch or restore
#     uses the new binary. Overwriting in place would fail with ETXTBSY, or
#     worse, tear a binary a launch is reading.
#   - the replaced binary is kept as cloud-hypervisor.prev, so `prev` is one
#     rename back. A re-run with the binary already installed changes nothing,
#     so it never overwrites .prev with the new binary.
#   - file capabilities (cap_net_admin on some hosts) carry over from the binary
#     being replaced, whatever they are.
#   - the binary is refused unless it reports v52 and carries every required
#     patch marker (PT_CH_REQUIRE, '|'-separated byte strings; the same probes
#     the host-agent runs at start, pause.go chHasPrefaultLog /
#     chHasHoleAwarePrefault, uffd_livelock.go chUffdUnregisterMark).
#
# The host-agent probes its CH once per process, so run this BEFORE the agent
# restart (deploy-hosts.yml does: deploy-ch.sh, then deploy-hosts.sh).
set -euo pipefail

MODE="${1:-}"; HOST="${2:-}"; BIN="${3:-}"
# Patch 0016's marker ('io_uring transfer moved ') is NOT required here yet: the pre-prod gate's lane roll
# (research_notes/autoeng-loop/lane-roll.sh) checks PROD's installed CH against this list, and prod gets 0016 only
# from the release that carries it, so requiring it refused every gate (70aa685cb, 1178ac605, 2026-12-24 "CH
# d50411522d11 lacks patch marker"). build-patched-ch.sh still refuses any patched build without 0016 (fn
# full_or_eio). Add the marker back once every prod host runs a CH with 0016; until then a roll can require it with
# PT_CH_REQUIRE='prefault done|no SEEK_HOLE|UFFD handler: unregister |checksum offload is unsafe|io_uring transfer moved '.
REQUIRE="${PT_CH_REQUIRE:-prefault done|no SEEK_HOLE|UFFD handler: unregister |checksum offload is unsafe}"
SSH="${PT_SSH:-ssh -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=8}"
SCP="${PT_SCP:-scp -q -o ConnectTimeout=15}"
ROOT="${PT_CH_ROOT:-}"   # test seam: prefix for every remote path

die() { echo "deploy-ch: $*" >&2; exit 1; }
case "$MODE" in patched|prev|verify) ;; *) die "usage: deploy-ch.sh patched|prev|verify <host> [binary]";; esac
[ -n "$HOST" ] || die "no host"

# The remote side: one program for all modes, run under bash with positional args.
# Single-quoted heredoc: nothing in it is expanded locally.
remote() {
  # shellcheck disable=SC2029
  $SSH "$HOST" "bash -s -- $(printf '%q ' "$@")" <<'REMOTE'
set -euo pipefail
mode=$1; root=$2; require=$3; new=${4:-}; want=${5:-}
cur="$root/usr/local/bin/cloud-hypervisor"
cache="$root/var/platinum/data/builds"
sha() { sha256sum "$1" | cut -c1-64; }
markers_ok() {  # every '|'-separated marker present in the binary
  local f=$1 m rest=$require
  while [ -n "$rest" ]; do
    m=${rest%%|*}; [ "$m" = "$rest" ] && rest="" || rest=${rest#*|}
    [ -z "$m" ] && continue
    grep -aqF -- "$m" "$f" || { echo "missing marker: $m"; return 1; }
  done
}
show() {
  local f=$1
  printf '%s sha=%s caps=%s\n' "$("$f" --version 2>&1 | head -1)" "$(sha "$f" | cut -c1-12)" "$(getcap "$f" 2>/dev/null | awk '{print $2}')"
}
swap_in() {  # $1 = source file: write beside the target, carry caps, rename over it
  local src=$1 caps
  caps=$(getcap "$cur" 2>/dev/null | awk '{print $2}')
  sudo install -m0755 "$src" "$cur.new"
  [ -n "$caps" ] && sudo setcap "$caps" "$cur.new"
  sudo mv -f "$cur.new" "$cur"
}
case "$mode" in
verify)
  show "$cur"
  [ -x "$cur.prev" ] && echo "prev: $(show "$cur.prev")"
  markers_ok "$cur" && echo "markers: all present" || true
  ;;
patched)
  [ -s "$new" ] || { echo "no staged binary at $new"; exit 3; }
  got=$(sha "$new")
  [ "$got" = "$want" ] || { echo "sha mismatch after transfer: $got != $want"; rm -f "$new"; exit 4; }
  "$new" --version 2>&1 | grep -q 'v52' || { echo "refused: $("$new" --version 2>&1 | head -1) is not v52"; rm -f "$new"; exit 5; }
  markers_ok "$new" || { echo "refused: the binary lacks a required patch"; rm -f "$new"; exit 6; }
  if [ -x "$cur" ] && [ "$(sha "$cur")" = "$want" ]; then
    echo "already installed: $(show "$cur")"; rm -f "$new"; exit 0
  fi
  old12=$( [ -x "$cur" ] && sha "$cur" | cut -c1-12 || echo none)
  if [ -x "$cur" ]; then sudo cp -p "$cur" "$cur.prev.tmp" && sudo mv -f "$cur.prev.tmp" "$cur.prev"; fi
  swap_in "$new"
  rm -f "$new"
  [ "$(sha "$cur")" = "$want" ] || { echo "post-install sha mismatch"; exit 7; }
  markers_ok "$cur"
  # install.sh's fallback cache: a host reinstall must not quietly go back to an older build
  sudo mkdir -p "$cache" && sudo install -m0755 "$cur" "$cache/cloud-hypervisor-patched" && sudo touch "$cache/.ch-fork"
  echo "installed: $old12 -> $(show "$cur") (previous kept as cloud-hypervisor.prev)"
  ;;
prev)
  [ -x "$cur.prev" ] || { echo "no cloud-hypervisor.prev on this host: nothing to roll back to"; exit 8; }
  from=$(sha "$cur" | cut -c1-12)
  sudo cp -p "$cur" "$cur.rolledback"
  swap_in "$cur.prev"
  echo "rolled back: $from -> $(show "$cur") (replaced binary kept as cloud-hypervisor.rolledback)"
  ;;
esac
REMOTE
}

case "$MODE" in
verify) remote verify "$ROOT" "$REQUIRE" ;;
prev)   remote prev "$ROOT" "$REQUIRE" ;;
patched)
  [ -f "$BIN" ] || die "binary not found: $BIN"
  # Fail before touching any host when the build itself lacks a patch.
  rest="$REQUIRE"
  while [ -n "$rest" ]; do
    m=${rest%%|*}; [ "$m" = "$rest" ] && rest="" || rest=${rest#*|}
    [ -z "$m" ] && continue
    grep -aqF -- "$m" "$BIN" || die "refusing $BIN: missing patch marker '$m'"
  done
  want=$(sha256sum "$BIN" | cut -c1-64)
  stage="$ROOT/tmp/cloud-hypervisor.$$.new"
  $SCP "$BIN" "$HOST:$stage"
  remote patched "$ROOT" "$REQUIRE" "$stage" "$want"
  ;;
esac
