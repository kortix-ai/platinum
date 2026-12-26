#!/usr/bin/env bash
# Operator-driven cleanup of state that the reconciler doesn't (yet) handle:
#   - on-disk /var/platinum/data/templates/<name>/rootfs.ext4 files whose template
#     row has been deleted from the DB (auto-purged by the deprecated-template
#     reconciler step or hard-deleted manually). The reconciler intentionally
#     does NOT rm these — the wrong delete is unrecoverable, and a misfire on
#     an active template wedges every sandbox bound to it.
# It NO LONGER deletes S3 objects — see the note where that stage used to be.
#
# Run from the operator's laptop:
#   infra/scripts/cleanup-orphans.sh           # dry-run (default)
#   infra/scripts/cleanup-orphans.sh --apply   # actually delete
#
# Idempotent. Re-running on an already-clean fleet is a fast no-op.

set -euo pipefail

APPLY=0
[ "${1:-}" = "--apply" ] && APPLY=1

log() { printf "\033[36m▶ %s\033[0m\n" "$*"; }
ok()  { printf "\033[32m✓ %s\033[0m\n" "$*"; }
warn(){ printf "\033[33m! %s\033[0m\n" "$*"; }

# Resolve hosts from ~/.ssh/config (same pattern as deploy-hosts.sh).
HOSTS=()
while IFS= read -r alias; do HOSTS+=("$alias"); done < <(grep -E '^Host pt-h[0-9]+' ~/.ssh/config 2>/dev/null | awk '{print $2}' | sort -u)
[ "${#HOSTS[@]}" -gt 0 ] || { echo "no pt-h* hosts in ~/.ssh/config"; exit 1; }

# The CP has no local postgres — `sudo -u postgres psql -d platinum` fails there
# with "sudo: unknown user postgres" (measured on pt-cp, 2026-08-13), which is
# how this script came to build an EMPTY keep-list and treat every live object
# as an orphan. The DB is reached through DATABASE_URL in /etc/platinum.env.
# Query arrives on stdin so it never has to survive two layers of shell quoting.
cpsql() { ssh pt-cp "sudo bash -c 'set -a; . /etc/platinum.env; set +a; exec psql \"\$DATABASE_URL\" -tAc \"\$(cat)\"'"; }

# --- 1. orphan rootfs.ext4 files (DB row gone, file remains) ---
log "scanning each host for orphan /templates/<name>/rootfs.ext4"
LIVE_NAMES=$(echo "SELECT DISTINCT regexp_replace(rootfs_path, '^/var/platinum/data/templates/([^/]+)/rootfs\\.ext4\$', '\\1') FROM templates WHERE state IN ('ready','building')" | cpsql | grep -v '^$' | sort -u || true)
# An empty keep-list means the query FAILED, not that the fleet has no live
# templates — and acting on it would rm -rf every template dir on every host.
[ -n "$LIVE_NAMES" ] || { echo "refusing: the live-template query returned nothing (DB unreachable?)"; exit 1; }
# Always keep _kernel; never an actual template.
LIVE_NAMES=$(printf "%s\n_kernel" "$LIVE_NAMES" | sort -u)
# Fail closed if any template name contains unexpected characters (prevents
# heredoc breakout or grep flag injection on fleet hosts).
if printf '%s\n' "$LIVE_NAMES" | grep -vqE '^[A-Za-z0-9._-]+$'; then
  echo "refusing: live template list contains an invalid directory name"
  exit 1
fi
LIVE_TMP=$(mktemp)
trap 'rm -f "$LIVE_TMP"' EXIT
printf '%s\n' "$LIVE_NAMES" > "$LIVE_TMP"
echo "  $(wc -l < "$LIVE_TMP" | tr -d ' ') live template dirs to keep"

TOTAL_FREED=0
for H in "${HOSTS[@]}"; do
  echo "  --- $H ---"
  OUTPUT=$(ssh "$H" "sudo APPLY=${APPLY:-0} bash -s" <<BASH
set -u
APPLY="\${APPLY:-0}"
KEEP_FILE=\$(mktemp /run/pt-live-templates.XXXXXX)
trap 'rm -f "\$KEEP_FILE"' EXIT
cat > "\$KEEP_FILE" <<'KEEP_EOF'
$LIVE_NAMES
KEEP_EOF
freed=0
count=0
for d in /var/platinum/data/templates/*/; do
  name=\$(basename "\$d")
  if grep -qxF -- "\$name" "\$KEEP_FILE"; then continue; fi
  sz=\$(du -sb "\$d" 2>/dev/null | cut -f1 || echo 0)
  count=\$((count + 1))
  freed=\$((freed + sz))
  if [ "\$APPLY" = "1" ]; then rm -rf "\$d"; fi
done
echo "\$count \$freed"
BASH
)
  read -r count freed <<<"$OUTPUT"
  TOTAL_FREED=$((TOTAL_FREED + freed))
  if [ "$APPLY" = "1" ]; then
    ok "$H: removed $count orphan template dirs, freed $((freed / 1024 / 1024)) MB"
  else
    warn "$H: would remove $count orphan template dirs ($((freed / 1024 / 1024)) MB) — run with --apply"
  fi
done

# --- 2. orphan S3 objects — REMOVED, deliberately ---
#
# This stage used to list prod/archives/ + prod/backups/ and `s3 rm` every key
# whose basename was missing from `SELECT id FROM sandboxes`. Three problems,
# all measured on prod 2026-08-13:
#   - its live set came from `sudo -u postgres psql -d platinum`, which fails on
#     the CP ("sudo: unknown user postgres"), so the set was EMPTY and every one
#     of the 2321 backups + 2333 archives (~10.4 TB) matched the delete branch;
#   - the bucket has no versioning and no object lock, so that is unrecoverable;
#   - an object it deleted correctly was still someone's only copy: there is no
#     retention, no record of what went, and no way to adopt it back.
# The objects it targeted are the real thing — 99 backups, 230.28 GiB, with no
# sandboxes row at all — but they now have an inventory that dates them, proves
# their owner from billing_events, and holds them 30 days before any delete:
#
#   GET  /internal/admin/orphan-backups?scan=1          # enumerate + record
#   POST /internal/admin/orphan-backups/:id/adopt       # rebuild the row
#   POST /internal/admin/orphan-backups/reap            # dry-run by default
warn "S3 orphan cleanup is not done here — use GET /internal/admin/orphan-backups?scan=1"

if [ "$APPLY" = "1" ]; then
  ok "applied — total $((TOTAL_FREED / 1024 / 1024)) MB freed on hosts"
  log "running fstrim to release loopback blocks"
  for H in "${HOSTS[@]}"; do
    ssh "$H" 'sudo fstrim /var/platinum/data 2>&1' | head -1
  done
else
  warn "dry-run complete. Re-run with --apply to actually delete."
fi
