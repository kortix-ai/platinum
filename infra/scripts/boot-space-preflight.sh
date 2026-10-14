#!/usr/bin/env bash
# /boot space preflight — run BEFORE the installer's first apt-get.
#
# A full /boot turns the first `apt-get install` into a dpkg error mid-install:
# apt finishes whatever configure is pending, that runs mkinitramfs, mkinitramfs
# dies "No space left on device", dpkg errors and set -e aborts the installer at
# stage "1/10 apt" with nothing to say why. Seen enrolling a spare Ubuntu 24.04
# box (2026-10-14): a 469 MB /boot (md0) at 100% with four kernels — 6.8.0-139
# running and GRUB-pinned, plus three held, never-booted 7.0.0-* kernels. What
# fixed it by hand was purging the three spare kernels and `dpkg --configure -a`.
# This is that remedy, made conservative and automatic:
#
#   * a kernel is a removal CANDIDATE only if it is NOT the running kernel, NOT
#     the GRUB default, and NOT the fleet-pinned kernel (PIN_KVER, the same
#     default pin-host-kernel.sh holds). If the GRUB default cannot be resolved
#     to a kernel version, nothing is removed — there is no safe guess.
#   * candidates go oldest first, and only until /boot has PT_BOOT_MIN_FREE_MB.
#   * each kernel's packages are dry-run first (`dpkg --dry-run --purge`), so a
#     kernel that anything still depends on (e.g. the linux-image-generic meta
#     points at it) is skipped instead of half-removed. No apt resolver: nothing
#     but packages built for that exact kernel can be pulled into the removal.
#   * every removed package is logged.
#   * then `dpkg --configure -a` if dpkg has unfinished work. If that still fails,
#     or /boot stays below PT_BOOT_FAIL_FREE_MB, exit non-zero with the numbers
#     and the next step, instead of a dpkg error three stages later.
#
# A healthy host (enough /boot, nothing pending in dpkg) is a read-only no-op.
#
# Env:
#   PIN_KVER                fleet-pinned kernel (default = pin-host-kernel.sh's)
#   PT_BOOT_MIN_FREE_MB     free MB the cleanup aims for              (200)
#   PT_BOOT_FAIL_FREE_MB    free MB below which the install stops     (100)
#     One 24.04 kernel in /boot is ~100-115 MB (rig: initrd 78-86 MB + vmlinuz
#     15-17 MB + System.map 9-11 MB); regenerating one initrd needs its size free.
#   PT_BOOT_PREFLIGHT=0     skip entirely
#   PT_BOOT_PREFLIGHT_DRY_RUN=1   report what would be removed; change nothing
#   PT_BOOT_DIR / PT_GRUB_DEFAULT_FILE   test seams (/boot, /etc/default/grub)
set -euo pipefail

BOOT_DIR="${PT_BOOT_DIR:-/boot}"
GRUB_DEFAULT_FILE="${PT_GRUB_DEFAULT_FILE:-/etc/default/grub}"
# Keep in sync with the default in pin-host-kernel.sh / 01-bootstrap.sh.
PIN_KVER="${PIN_KVER:-6.8.0-88-generic}"
MIN_FREE_MB="${PT_BOOT_MIN_FREE_MB:-200}"
FAIL_FREE_MB="${PT_BOOT_FAIL_FREE_MB:-100}"
DRY_RUN="${PT_BOOT_PREFLIGHT_DRY_RUN:-0}"
export DEBIAN_FRONTEND=noninteractive

log() { echo "[boot-preflight] $*"; }

if [ "${PT_BOOT_PREFLIGHT:-1}" = "0" ]; then log "PT_BOOT_PREFLIGHT=0 — skipped"; exit 0; fi
[ "$(id -u)" = 0 ] || [ "$DRY_RUN" = 1 ] || { echo "[boot-preflight] must run as root"; exit 1; }
command -v dpkg-query >/dev/null 2>&1 || { log "no dpkg on this host — skipped"; exit 0; }

free_mb() { df -Pm "$BOOT_DIR" 2>/dev/null | awk 'NR==2 {print $4}'; }
dpkg_pending() { [ -n "$(dpkg --audit 2>/dev/null || true)" ]; }

# Kernel versions with a linux-image package actually on disk (any state but
# not-installed / config-files: a half-configured kernel is exactly the one that
# can be wedging dpkg).
installed_kvers() {
  dpkg-query -W -f='${Package} ${db:Status-Abbrev}\n' 'linux-image-*' 2>/dev/null \
    | awk '$2 ~ /^.[HUFWti]/ { print $1 }' \
    | sed -nE 's/^linux-image-(unsigned-)?([0-9]+\.[0-9]+\.[0-9]+-[0-9]+-[a-z0-9]+)$/\2/p' \
    | sort -uV
}

# The kernel GRUB boots by default, as a version string. Empty = could not tell.
grub_default_kver() {
  local d="" f entry k
  for f in "$GRUB_DEFAULT_FILE" "$GRUB_DEFAULT_FILE".d/*.cfg; do
    [ -r "$f" ] || continue
    entry=$(sed -nE 's/^[[:space:]]*GRUB_DEFAULT=//p' "$f" | tail -1)
    [ -n "$entry" ] && d="$entry"
  done
  d="${d#\"}"; d="${d%\"}"; d="${d#\'}"; d="${d%\'}"
  if [ "$d" = saved ]; then
    d=$(grub-editenv list 2>/dev/null | sed -n 's/^saved_entry=//p' | tail -1)
  fi
  case "$d" in
    ""|0) installed_kvers | tail -1; return ;;   # first menu entry = newest kernel
  esac
  # "Advanced options for Ubuntu>Ubuntu, with Linux 6.8.0-139-generic" (title form,
  # what pin-host-kernel.sh writes) or "gnulinux-advanced-<uuid>>gnulinux-6.8.0-139-generic-advanced-<uuid>" (id form).
  if [[ "$d" == *"with Linux "* ]]; then
    k="${d##*with Linux }"; echo "${k%% (*}"; return
  fi
  if [[ "$d" =~ gnulinux-([0-9]+\.[0-9]+\.[0-9]+-[0-9]+-[a-z0-9]+)-(advanced|recovery)- ]]; then
    echo "${BASH_REMATCH[1]}"; return
  fi
  echo ""
}

# Every installed package built for exactly kernel $1: the ABI-flavour suffix
# ("-7.0.0-38-generic") is unique to that kernel, so this is image, modules,
# modules-extra, and the extras newer kernels split out (linux-main-modules-zfs-*
# on 7.0, which also depends on the image — leaving it would make dpkg refuse),
# plus that kernel's headers/tools. Nothing another kernel uses can match.
kernel_pkgs() {
  dpkg-query -W -f='${Package} ${db:Status-Abbrev}\n' "linux-*-$1" 2>/dev/null \
    | awk -v sfx="-$1" '$2 ~ /^.[HUFWti]/ && substr($1, length($1) - length(sfx) + 1) == sfx { print $1 }'
  return 0
}

RUNNING="$(uname -r)"
FREE="$(free_mb)"
if ! [[ "$FREE" =~ ^[0-9]+$ ]]; then log "could not read free space on $BOOT_DIR — skipped"; exit 0; fi
PENDING=0; dpkg_pending && PENDING=1

if [ "$FREE" -ge "$MIN_FREE_MB" ] && [ "$PENDING" = 0 ]; then
  log "$BOOT_DIR free ${FREE} MB (>= ${MIN_FREE_MB}), dpkg clean — nothing to do"
  exit 0
fi

GRUB_KVER="$(grub_default_kver)"
log "$BOOT_DIR free ${FREE} MB (want >= ${MIN_FREE_MB}); dpkg pending work: $([ "$PENDING" = 1 ] && echo yes || echo no)"
log "kernels installed: $(installed_kvers | tr '\n' ' ')"
log "protected: running=$RUNNING grub-default=${GRUB_KVER:-<unresolved>} pinned=$PIN_KVER"

CANDIDATES=()
if [ -z "$GRUB_KVER" ]; then
  log "GRUB default does not name a kernel version — removing NOTHING (cannot prove what would still boot)"
else
  while read -r k; do
    [ -n "$k" ] || continue
    case "$k" in "$RUNNING"|"$GRUB_KVER"|"$PIN_KVER") continue ;; esac
    CANDIDATES+=("$k")
  done < <(installed_kvers)
fi
log "removal candidates (oldest first): $([ "${#CANDIDATES[@]}" -gt 0 ] && echo "${CANDIDATES[*]}" || echo none)"

REMOVED=0
purge_kernel() {
  local k="$1" p why pkgs=()
  while read -r p; do [ -n "$p" ] && pkgs+=("$p"); done < <(kernel_pkgs "$k")
  [ "${#pkgs[@]}" -gt 0 ] || return 1
  # --force-hold: the operator may have held these (the rig's spare kernels were);
  # it only lifts the hold on the packages named here, never dependency checks.
  if ! why=$(dpkg --dry-run --force-hold --purge "${pkgs[@]}" 2>&1 >/dev/null); then
    log "skip $k: dpkg would refuse to purge ${pkgs[*]}: $(printf '%s\n' "$why" | grep -m1 ' depends on ' | sed 's/^ *//')"
    return 1
  fi
  if [ "$DRY_RUN" = 1 ]; then
    log "DRY-RUN would purge kernel $k: ${pkgs[*]}"
    return 0
  fi
  for p in "${pkgs[@]}"; do log "purging $p (kernel $k: not running, not GRUB default, not pinned)"; done
  if dpkg --force-hold --purge "${pkgs[@]}"; then
    REMOVED=$((REMOVED + ${#pkgs[@]}))
    log "purged kernel $k — $BOOT_DIR free now $(free_mb) MB"
    return 0
  fi
  log "WARN dpkg --purge failed for kernel $k"
  return 1
}

# $1 = target free MB ("all" = every candidate).
cleanup() {
  local target="$1" k
  for k in "${CANDIDATES[@]+"${CANDIDATES[@]}"}"; do
    if [ "$target" != all ] && [ "$(free_mb)" -ge "$target" ]; then break; fi
    [ -n "$k" ] || continue
    purge_kernel "$k" || true
  done
  return 0
}

cleanup "$MIN_FREE_MB"
if [ "$DRY_RUN" = 1 ]; then log "DRY-RUN — no package changed"; exit 0; fi

fatal() {
  echo "[boot-preflight] FATAL: $*" >&2
  echo "[boot-preflight]   df $BOOT_DIR: $(df -Ph "$BOOT_DIR" 2>/dev/null | awk 'NR==2 {print $3" used, "$4" free of "$2}')" >&2
  echo "[boot-preflight]   kernels: $(installed_kvers | tr '\n' ' ')(running $RUNNING, GRUB default ${GRUB_KVER:-<unresolved>}, pinned $PIN_KVER)" >&2
  echo "[boot-preflight]   free space on $BOOT_DIR by hand (e.g. purge a kernel that is none of those, or remove stale /boot/*.old-dkms files), run 'dpkg --configure -a', then re-run the installer." >&2
  exit 20
}

if dpkg_pending; then
  log "dpkg has unfinished work — dpkg --configure -a"
  if ! dpkg --configure -a; then
    log "dpkg --configure -a failed — removing the remaining candidates and retrying once"
    cleanup all
    dpkg --configure -a || fatal "dpkg --configure -a still fails after freeing what could safely be freed"
  fi
fi

FREE="$(free_mb)"
if [ "$FREE" -lt "$FAIL_FREE_MB" ]; then
  fatal "$BOOT_DIR has ${FREE} MB free (< ${FAIL_FREE_MB}); a kernel or initramfs update during the install would fail mid-dpkg"
fi
[ "$FREE" -ge "$MIN_FREE_MB" ] || log "WARN $BOOT_DIR has ${FREE} MB free (< ${MIN_FREE_MB}) and nothing more is safe to remove — continuing"
log "ok: $BOOT_DIR free ${FREE} MB, ${REMOVED} package(s) purged"
