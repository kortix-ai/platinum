#!/usr/bin/env bash
# Control-plane root-disk maintenance: what fills /, and the reclaimable part of it.
#
# Runs ON a control-plane node, as root, fed over ssh by
#   .github/workflows/cp-maintenance.yml   (operator dispatch: report / dry-run / apply)
#   .github/workflows/deploy-cp.yml        (every deploy, before it writes a byte: predeploy)
#
#   PT_MAINT_MODE=report    sizes only, changes nothing
#   PT_MAINT_MODE=dry-run   sizes, plus what apply WOULD remove
#   PT_MAINT_MODE=apply     sizes, then removes the reclaimable set below
#   PT_MAINT_MODE=predeploy apply, then FAIL when / still has less than
#                           PT_MAINT_MIN_FREE_MB free (default 1536)
#
# Why it exists: 2026-10-27 pt-cp's 17 GB root reached 98% (394 MB free). The
# upload spool refuses below 1 GiB free, so every PUT /v1/sandboxes/:id/files
# answered 503 disk-short, and a deploy writing onto that disk could have taken
# the API down with it.
#
# The reclaimable set is FIXED and only ever covers bytes nothing running needs:
#   - journald beyond PT_MAINT_JOURNAL_MAX (default 500M), plus a persistent cap
#   - the apt package cache
#   - rotated logs (*.gz, *.1 .. *.9, *.old) under /var/log
#   - pt-install-bundle-* / pt-version-* / pt-vol-sweep-* temp dirs in /tmp
#     (and pt-vol-sweep-* in /var/lib/platinum) left by a control plane
#     process that no longer exists (each live process builds its bundle at boot and a volume sweep spills gigabytes there; a
#     swapped-out, SIGKILLed or OOM-killed one never runs its cleanup). On
#     2026-10-27 three leaked sweep spills were 7 GB of pt-cp's 17 GB disk.
#   - upload spool files older than 48 h (the API's own orphan age is 24 h and
#     the longest a receive may run is 15 min; nothing live is that old)
#   - crash dumps in /var/crash and /var/lib/systemd/coredump
#   - dangling docker images and docker build cache older than 7 days, if docker exists
#   - the Bun install cache, ONLY in predeploy/apply when / is still under the
#     floor (the next bun install re-downloads what it needs)
# Never touched: /opt/platinum (the live tree: deploys sync it in place, there
# are no release directories), node_modules, dist/, the database, volumes,
# /etc, docker containers or volumes, an upload a live process may still own.
set -uo pipefail

MODE="${PT_MAINT_MODE:-report}"
MIN_FREE_MB="${PT_MAINT_MIN_FREE_MB:-1536}"
JOURNAL_MAX="${PT_MAINT_JOURNAL_MAX:-500M}"
SPOOL_DIR="${PT_FILE_UPLOAD_SPOOL_DIR:-/var/lib/platinum/file-upload-spool}"
case "$MODE" in report|dry-run|apply|predeploy) ;; *) echo "unknown PT_MAINT_MODE=$MODE" >&2; exit 2 ;; esac
case "$MIN_FREE_MB" in ''|*[!0-9]*) echo "PT_MAINT_MIN_FREE_MB must be an integer" >&2; exit 2 ;; esac
case "$JOURNAL_MAX" in [0-9]*[KMG]) ;; *) echo "PT_MAINT_JOURNAL_MAX must look like 500M" >&2; exit 2 ;; esac
[ "$(id -u)" = 0 ] || { echo "must run as root" >&2; exit 2; }

act() { [ "$MODE" = apply ] || [ "$MODE" = predeploy ]; }
free_mb() { df -Pm / | awk 'NR==2 {print $4}'; }
say() { printf '%s\n' "$*"; }
# du never crosses into another filesystem and never hangs the run on a dead mount.
sz() { timeout 60 du -xsh "$@" 2>/dev/null | sort -h; }

BEFORE_MB=$(free_mb)
say "== $(hostname) mode=$MODE free_before=${BEFORE_MB}MB"
df -hP / /boot 2>/dev/null
df -iP / | tail -1 | awk '{print "inodes / used="$5}'

if [ "$MODE" != predeploy ]; then
  say "-- top-level usage of / (this filesystem only)"
  timeout 120 du -xh --max-depth=1 / 2>/dev/null | sort -h | tail -15
  say "-- /var"
  timeout 120 du -xh --max-depth=1 /var 2>/dev/null | sort -h | tail -12
  say "-- /var/lib"
  timeout 120 du -xh --max-depth=1 /var/lib 2>/dev/null | sort -h | tail -12
  say "-- /var/lib/platinum"
  timeout 60 du -xh --max-depth=1 /var/lib/platinum 2>/dev/null | sort -h | tail -12
  say "-- /var/log"
  timeout 60 du -xh --max-depth=1 /var/log 2>/dev/null | sort -h | tail -10
  say "-- journald"; journalctl --disk-usage 2>/dev/null
  say "-- /opt/platinum (live tree, never pruned)"
  timeout 60 du -xh --max-depth=1 /opt/platinum 2>/dev/null | sort -h | tail -12
  say "-- /tmp"
  timeout 60 du -xh --max-depth=1 --time /tmp 2>/dev/null | sort -h | tail -12
  say "-- /root"
  timeout 60 du -xh --max-depth=2 /root 2>/dev/null | sort -h | tail -12
  [ -d /var/lib/docker ] && { say "-- docker"; timeout 60 docker system df 2>/dev/null; }
  [ -d /var/lib/postgresql ] && { say "-- postgres (never pruned)"; sz /var/lib/postgresql/*/main/pg_wal /var/lib/postgresql/*/main/base; }
  say "-- files >= 200 MB on /"
  timeout 120 find / -xdev -type f -size +200M -printf '%s\t%TY-%Tm-%Td\t%p\n' 2>/dev/null \
    | sort -rn | head -25 | awk -F'\t' '{printf "%8.0fMB  %s  %s\n", $1/1048576, $2, $3}'
  say "-- deleted files still held open"
  timeout 30 find /proc/[0-9]*/fd -lname '*(deleted)' -printf '%p -> %l\n' 2>/dev/null | head -20
fi

# ---- the reclaimable set ----------------------------------------------------
removed() { say "  $([ "$MODE" = dry-run ] && echo would-remove || echo remove) $*"; }

say "-- journald > $JOURNAL_MAX"
if act; then
  journalctl --vacuum-size="$JOURNAL_MAX" 2>&1 | tail -1
  # Persist the cap so the journal never again grows into the root disk.
  install -d -m 0755 /etc/systemd/journald.conf.d
  # ForwardToSyslog=no: rsyslog kept a second, uncapped copy of every line in
  # /var/log/syslog (1.8 GB live plus 2.6 GB rotated on pt-cp, 2026-10-27).
  want=$'[Journal]\nSystemMaxUse='"$JOURNAL_MAX"$'\nSystemKeepFree=1G\nMaxRetentionSec=14day\nForwardToSyslog=no\n'
  if [ "$(cat /etc/systemd/journald.conf.d/platinum-cap.conf 2>/dev/null)" != "${want%$'\n'}" ]; then
    printf '%s' "$want" > /etc/systemd/journald.conf.d/platinum-cap.conf
    systemctl restart systemd-journald && say "  journald cap installed: SystemMaxUse=$JOURNAL_MAX SystemKeepFree=1G"
  fi
else
  say "  journal now: $(journalctl --disk-usage 2>/dev/null | grep -oE '[0-9.]+[KMGT]' | head -1)"
fi

say "-- apt cache"
sz /var/cache/apt/archives
if act; then apt-get clean; fi

say "-- rotated logs"
mapfile -t rotated < <(find /var/log -xdev -type f \( -name '*.gz' -o -regex '.*\.[1-9]' -o -name '*.old' \) 2>/dev/null)
[ "${#rotated[@]}" -gt 0 ] && removed "${#rotated[@]} rotated log file(s), $(du -ch "${rotated[@]}" 2>/dev/null | tail -1 | cut -f1)"
if act && [ "${#rotated[@]}" -gt 0 ]; then rm -f -- "${rotated[@]}"; fi

say "-- orphaned install-bundle / sweep-spill temp dirs"
# A sweep spill named for its owner's pid (/tmp/pt-vol-sweep-<pid>-*) is
# removed only when that pid is dead: the block sweep runs in its own unit
# (platinum-vol-sweep.service, scripts/vol-sweep.ts), not in server.ts, and a
# big org's call holds its spill for days, longer than any control plane
# between deploys. The same rule as reapDeadSpills (src/vol/sweep.ts). A spill
# goes to /tmp or the state directory, whichever has more free space.
for d in /tmp/pt-vol-sweep-* /var/lib/platinum/pt-vol-sweep-*; do
  [ -d "$d" ] || continue
  pid=$(basename "$d" | sed -nE 's/^pt-vol-sweep-([0-9]+)-.*/\1/p')
  [ -n "$pid" ] || continue
  [ -d "/proc/$pid" ] && continue
  removed "$d ($(du -sh "$d" 2>/dev/null | cut -f1); owner pid $pid is dead)"
  if act; then rm -rf -- "$d"; fi
done
# The oldest live control-plane process. Every live process built its bundle
# dir after it started, so a dir older than the oldest start belongs to none.
# Sweep spills here are only the legacy ones with no pid in the name.
oldest=""
for pid in $(pgrep -f 'src/server.ts' 2>/dev/null); do
  el=$(ps -o etimes= -p "$pid" 2>/dev/null | tr -d ' ') || continue
  [ -n "$el" ] || continue
  st=$(( $(date +%s) - el ))
  if [ -z "$oldest" ] || [ "$st" -lt "$oldest" ]; then oldest=$st; fi
done
if [ -z "$oldest" ]; then
  say "  no live control-plane process found; leaving install-bundle dirs alone"
else
  for d in /tmp/pt-install-bundle-* /tmp/pt-version-* /tmp/pt-vol-sweep-*; do
    [ -d "$d" ] || continue
    [ -n "$(basename "$d" | sed -nE 's/^pt-vol-sweep-([0-9]+)-.*/\1/p')" ] && continue
    if [ "$(stat -c %Y "$d")" -lt "$((oldest - 60))" ]; then
      removed "$d ($(du -sh "$d" 2>/dev/null | cut -f1))"
      if act; then rm -rf -- "$d"; fi
    fi
  done
fi

say "-- upload spool files older than 48h in $SPOOL_DIR"
if [ -d "$SPOOL_DIR" ]; then
  sz "$SPOOL_DIR"
  mapfile -t stale < <(find "$SPOOL_DIR" -xdev -type f -mmin +2880 2>/dev/null)
  [ "${#stale[@]}" -gt 0 ] && removed "${#stale[@]} spool file(s), $(du -ch "${stale[@]}" 2>/dev/null | tail -1 | cut -f1)"
  if act && [ "${#stale[@]}" -gt 0 ]; then rm -f -- "${stale[@]}"; fi
fi

say "-- crash dumps"
for d in /var/crash /var/lib/systemd/coredump; do
  [ -d "$d" ] || continue
  n=$(find "$d" -xdev -type f 2>/dev/null | wc -l)
  [ "$n" -gt 0 ] && removed "$n file(s) in $d ($(du -sh "$d" | cut -f1))"
  if act && [ "$n" -gt 0 ]; then find "$d" -xdev -type f -delete; fi
done

if command -v docker >/dev/null 2>&1 && [ -d /var/lib/docker ]; then
  say "-- docker dangling images / build cache > 7d"
  if act; then
    timeout 300 docker image prune -f 2>&1 | tail -1
    timeout 300 docker builder prune -f --filter until=168h 2>&1 | tail -1
  fi
fi

if act && [ "$(free_mb)" -lt "$MIN_FREE_MB" ] && [ -d /root/.bun/install/cache ]; then
  say "-- still under ${MIN_FREE_MB}MB free: dropping the Bun install cache ($(du -sh /root/.bun/install/cache | cut -f1))"
  rm -rf /root/.bun/install/cache
fi

AFTER_MB=$(free_mb)
say "== $(hostname) free_before=${BEFORE_MB}MB free_after=${AFTER_MB}MB freed=$((AFTER_MB - BEFORE_MB))MB"
df -hP /
if [ "$MODE" = predeploy ] && [ "$AFTER_MB" -lt "$MIN_FREE_MB" ]; then
  echo "::error::$(hostname): only ${AFTER_MB}MB free on / after cleanup (floor ${MIN_FREE_MB}MB). A deploy writing onto this disk can take the API down; refusing. Run cp-maintenance.yml in report mode to see what fills it."
  exit 1
fi
exit 0
