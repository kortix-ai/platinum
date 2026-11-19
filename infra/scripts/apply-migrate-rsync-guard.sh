#!/usr/bin/env bash
# apply-migrate-rsync-guard.sh — install the migration rsync forced-command
# guard and point root's `pt-host-migrate` authorized_keys line at it.
#
# ONE source of truth for the confined forced command, shared by:
#   • infra/scripts/host-install.sh         (fresh install — passes the pubkey)
#   • apps/api/src/server.ts one-command installer heredoc (same)
#   • infra/deploy-hosts.sh roll            (refresh — NO pubkey; reuses the one
#                                            already on the host)
#
# WHY THE ROLL NEEDS THIS. host-install.sh writes root's authorized_keys exactly
# once at bring-up; a roll only rsyncs source + swaps binaries (and, since #26,
# re-installs systemd units). So before this script, a hardened forced command
# shipped in git would NEVER reach an already-installed host — the SAME gap the
# systemd-unit refresh in deploy-hosts.sh was added to close. Wiring this into
# the roll means the confined guard reaches the live fleet on the next host roll,
# not only on a full re-install.
#
# Usage:
#   apply-migrate-rsync-guard.sh [PUBKEY]
#     PUBKEY  "ssh-ed25519 AAAA…"  — install/replace the pt-host-migrate line
#             with this key behind the guard. Omit to REFRESH: rewrite the
#             forced command of the existing pt-host-migrate line in place,
#             reusing its key; no-op when there is no such line (single-box host
#             that never got a migration key).
#
# Tunables (env; defaults are the production host layout):
#   PT_MIGRATE_GUARD_SRC   source guard script   (default: ../pt-migrate-rsync-guard.sh next to this script)
#   PT_MIGRATE_GUARD_DST   installed guard path  (default: /usr/local/sbin/pt-migrate-rsync-guard)
#   PT_MIGRATE_AUTHKEYS    authorized_keys file  (default: /root/.ssh/authorized_keys)
#   PT_MIGRATE_DATA_ROOT   sandbox data root     (default: /var/platinum/data) → guard confines to $DATA_ROOT/vms
#   PT_MIGRATE_FROM_CIDR   optional from="CIDR"  (default: empty = no source-IP restriction)
#                          Defense-in-depth: set to the fleet's host egress CIDR(s)
#                          to also pin WHERE the key may connect from. Left empty
#                          by default because host egress IPs differ per lane/region
#                          and a wrong value silently breaks migration.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
SRC=${PT_MIGRATE_GUARD_SRC:-$HERE/../pt-migrate-rsync-guard.sh}
DST=${PT_MIGRATE_GUARD_DST:-/usr/local/sbin/pt-migrate-rsync-guard}
AK=${PT_MIGRATE_AUTHKEYS:-/root/.ssh/authorized_keys}
HOSTENV=${PT_MIGRATE_HOSTENV:-/etc/platinum/host.env}
FROM_CIDR=${PT_MIGRATE_FROM_CIDR:-}
PUBKEY=${1:-}

# The guard confines to <DATA_ROOT>/vms, which must match the dest the sender
# produces (migration.ts: targetPath=`${tgtRoot}/vms`, tgtRoot = the TARGET
# host's DATA_ROOT, default /var/platinum/data). Honour an explicit override,
# else a DATA_ROOT set in host.env (the host-agent's own knob — grepped, never
# sourced, so host.env can't execute), else the fleet default. Getting this
# wrong would refuse a legitimate migration, so we track the real data root.
if [ -n "${PT_MIGRATE_DATA_ROOT:-}" ]; then
  DATA_ROOT=$PT_MIGRATE_DATA_ROOT
else
  DATA_ROOT=/var/platinum/data
  if [ -f "$HOSTENV" ]; then
    _dr=$(grep -E '^DATA_ROOT=' "$HOSTENV" 2>/dev/null | tail -1 | sed -E 's/^DATA_ROOT=//; s/["'\'']//g' || true)
    [ -n "${_dr:-}" ] && DATA_ROOT=$_dr
  fi
fi
DATA_ROOT=${DATA_ROOT%/}

[ -f "$SRC" ] || { echo "apply-migrate-rsync-guard: guard source not found: $SRC" >&2; exit 1; }

# 1. Install the guard itself (always — safe, idempotent, mode-explicit).
install -d -m 0755 "$(dirname "$DST")"
install -m 0755 "$SRC" "$DST"

# 2. Determine the pubkey to wire. A refresh (no arg) reuses the key already on
#    this host; extract the `<type> <base64>` pair from the existing line.
extract_pubkey() {
  [ -f "$AK" ] || return 1
  grep -F 'pt-host-migrate' "$AK" 2>/dev/null \
    | grep -oE '(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp[0-9]+|sk-ssh-ed25519@openssh\.com) [A-Za-z0-9+/=]+' \
    | head -1
}

if [ -z "$PUBKEY" ]; then
  PUBKEY=$(extract_pubkey || true)
  if [ -z "$PUBKEY" ]; then
    echo "apply-migrate-rsync-guard: no pt-host-migrate key on this host — guard installed, nothing to wire"
    exit 0
  fi
fi

# Normalize to `<type> <base64>` (drop any trailing comment the caller passed).
PUBKEY=$(printf '%s\n' "$PUBKEY" \
  | grep -oE '(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp[0-9]+|sk-ssh-ed25519@openssh\.com) [A-Za-z0-9+/=]+' \
  | head -1 || true)
[ -n "$PUBKEY" ] || { echo "apply-migrate-rsync-guard: could not parse a migration public key" >&2; exit 1; }

# 3. Build the confined forced-command line.
#    command="<guard> <data-root>/vms",restrict  (+ optional from="CIDR")
#    `restrict` keeps pty/forwarding off; the guard confines the command itself.
FORCED="command=\"$DST $DATA_ROOT/vms\",restrict"
[ -z "$FROM_CIDR" ] || FORCED="from=\"$FROM_CIDR\",$FORCED"
LINE="$FORCED $PUBKEY pt-host-migrate"

# 4. Replace the pt-host-migrate line atomically; keep every other key intact.
install -d -m 0700 "$(dirname "$AK")"
touch "$AK"
tmp=$(mktemp "${AK}.XXXXXX")
grep -vF 'pt-host-migrate' "$AK" > "$tmp" || true
printf '%s\n' "$LINE" >> "$tmp"

# 5. Sanity before swap: the new file must contain the key behind the guard, and
#    exactly one pt-host-migrate line. Never ship a half-written authorized_keys.
if ! grep -qF "$DST $DATA_ROOT/vms" "$tmp" \
   || [ "$(grep -cF 'pt-host-migrate' "$tmp")" != "1" ]; then
  rm -f "$tmp"
  echo "apply-migrate-rsync-guard: refusing to write a malformed authorized_keys" >&2
  exit 1
fi

chmod 0600 "$tmp"
mv "$tmp" "$AK"
# chown only when we can (root on the host); harmless to skip in tests.
chown root:root "$AK" 2>/dev/null || true
echo "apply-migrate-rsync-guard: pt-host-migrate confined to '$DST $DATA_ROOT/vms'${FROM_CIDR:+ from=$FROM_CIDR}"
