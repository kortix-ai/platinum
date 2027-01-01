#!/bin/bash
# THE GUEST'S NETWORK ARRIVES AS KERNEL PARAMETERS, AND FIVE FILES MUST AGREE ON
# THEIR NAMES.
#
# The host agent writes `pt_ip= pt_gw= pt_mask=` into the VM's --cmdline; the
# in-VM agent (netconf.go), the pt-init embedded by build-guest-rootfs.sh and the
# one embedded by template-from-docker.sh parse them; the host's recovery reads
# pt_ip back from /proc/<pid>/cmdline. When the names were renamed from dnah_* to
# pt_* (458c9b28, 2026-06-19) a rootfs built before the rename kept parsing the
# old names: on 2026-09-05 dev's global pt-base (built 2026-06-10) booted every
# microVM with eth0 DOWN — exec and files worked, no preview URL, no egress —
# and nothing in the repo could have said so. This guard can: every writer and
# parser must name the same parameters, and no parser may still know dnah_*.
set -u
cd "$(dirname "$0")/.."
fail=0
names() { grep -oE 'pt_(ip|gw|mask)=' "$1" | sort -u | tr -d '=' | tr '\n' ' ' | sed 's/ $//'; }
WRITER=$(names ../hosts/host-agent/cmd/host-agent/main.go)
INVM=$(names ../hosts/invm-agent/cmd/invm-agent/netconf.go)
ROOTFS=$(names scripts/build-guest-rootfs.sh)
DOCKER=$(names scripts/template-from-docker.sh)
RECOVERY=$(names ../hosts/host-agent/internal/recovery/decide.go)
WANT="pt_gw pt_ip pt_mask"
for pair in "host-agent cmdline writer:$WRITER" "invm-agent netconf parser:$INVM" "build-guest-rootfs pt-init:$ROOTFS" "template-from-docker pt-init:$DOCKER"; do
  who="${pair%%:*}"; got="${pair#*:}"
  if [ "$got" = "$WANT" ]; then echo "  PASS $who names exactly: $WANT"; else echo "  FAIL $who names [$got], want [$WANT]"; fail=1; fi
done
if echo "$RECOVERY" | grep -q "pt_ip"; then echo "  PASS host recovery reads pt_ip back from the live cmdline"; else echo "  FAIL host recovery reads [$RECOVERY], pt_ip missing"; fail=1; fi
# No parser may still understand the pre-rename names. build-guest-rootfs.sh keeps
# ONE legacy `dnah-init` symlink (an init path, not a parameter) — allowed.
for f in ../hosts/invm-agent/cmd/invm-agent/netconf.go scripts/build-guest-rootfs.sh scripts/template-from-docker.sh ../hosts/host-agent/cmd/host-agent/main.go; do
  if grep -nE 'dnah_(ip|gw|mask)' "$f" | grep -vE '^\s*[0-9]+:\s*#|^\s*[0-9]+:\s*//' | grep -q .; then
    echo "  FAIL $f still parses or writes a dnah_* network parameter"; grep -nE 'dnah_(ip|gw|mask)' "$f" | head -2; fail=1
  fi
done
[ "$fail" = 0 ] && echo "  PASS no side still knows the dnah_* parameter names"
# Guest IPv6 has one writer (guestip6.go) and one parser (the in-VM agent; pt-init
# never reads it). Same contract, its own pair of names.
names6() { grep -oE 'pt_(ip6|gw6)=' "$1" | sort -u | tr -d '=' | tr '\n' ' ' | sed 's/ $//'; }
W6=$(names6 ../hosts/host-agent/cmd/host-agent/guestip6.go)
P6=$(names6 ../hosts/invm-agent/cmd/invm-agent/netconf.go)
if [ "$W6" = "pt_gw6 pt_ip6" ] && [ "$P6" = "$W6" ]; then echo "  PASS guest IPv6 writer and parser both name: $W6"; else echo "  FAIL guest IPv6 writer [$W6] parser [$P6], want [pt_gw6 pt_ip6]"; fail=1; fi
exit $fail
