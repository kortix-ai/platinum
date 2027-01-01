#!/usr/bin/env bash
# Build + ship the host install bundle to a control plane.
#
# Run from the repo root, on the operator's laptop:
#
#   infra/deploy-bundle.sh pt-cp                # default: rebuild + push
#   PT_NO_BUILD=1 infra/deploy-bundle.sh pt-cp  # reuse existing dist/
#
# What it does:
#   1. Builds host-agent + invm-agent for linux/amd64 via docker (reproducible)
#   2. scp's the binaries + the live source tree to <cp-host>:/opt/platinum/
#   3. Sets PT_SOURCE_VERSION=git:<short-sha> on the CP so /install/source.tar.gz
#      responses (and the VERSION shipped to new hosts) carry a real version
#   4. Zero-downtime blue-green swap of the control plane (infra/cp-swap.sh)
#
# Idempotent. Safe to re-run.

set -euo pipefail

# The control-plane Bun runtime floor (bunRuntime.ts: streamed HTTP responses
# are unbounded when a client stalls below this). One variable, referenced
# everywhere below, so a future bump never drifts between the install call,
# the marker path and the post-install version check.
PT_CP_BUN_VERSION="${PT_CP_BUN_VERSION:-1.4.2}"

if [ "$#" -lt 1 ]; then echo "usage: $0 <cp-ssh-host> [<cp-ssh-host> ...]" >&2; exit 2; fi
CP_HOSTS=("$@")
case "${PT_ALLOW_SWEEP_INTERRUPT:-0}" in
  0|1) ;;
  *) echo "ERROR: PT_ALLOW_SWEEP_INTERRUPT must be 0 or 1" >&2; exit 2 ;;
esac
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

log() { printf "\033[36m▶ %s\033[0m\n" "$*"; }
ok()  { printf "\033[32m✓ %s\033[0m\n" "$*"; }

# Resolve a version string. Prefer the dirty-suffix git description so a
# bundle built from uncommitted changes is identifiable as such.
SHA=$(git rev-parse --short=12 HEAD 2>/dev/null || echo "unknown")
DIRTY=""
if [ -n "$(git status --porcelain 2>/dev/null | head -1)" ]; then DIRTY="-dirty"; fi
VERSION="git:${SHA}${DIRTY}"

# Which agent builds are CURRENT for this source tree.
#
# The admin "update available" badge compares a host's agent_version against what
# the CP serves. Comparing against PT_SOURCE_VERSION alone is wrong: that bumps on
# EVERY CP deploy, including commits touching no host code, so the entire fleet
# instantly looks stale and the badge cries wolf. (It previously took a MAJORITY
# VOTE of fleet versions, which was worse — two stale hosts outvoted the one host
# actually on main and the up-to-date machine got flagged.)
#
# Every commit after the last host-touching one produces byte-identical host
# binaries, so "current" is the SET [last host-touching commit .. HEAD]. The last
# sha is listed explicitly rather than using ${LAST}^..HEAD, because the ^ form
# errors on a repo with no parent commit.
HOST_SRC_LAST=$(git log -1 --format=%H -- hosts/ apps/edge/ 2>/dev/null || true)
if [ -n "$HOST_SRC_LAST" ]; then
  HOST_VERSIONS=$( { git rev-parse --short=12 "$HOST_SRC_LAST"; \
                     git log --format=%h --abbrev=12 "${HOST_SRC_LAST}..HEAD"; } | paste -sd, - )
else
  HOST_VERSIONS=""
fi
log "deploying $VERSION → ${CP_HOSTS[*]}"
log "host builds considered current: ${HOST_VERSIONS:-<none>}"

# 1. Build binaries (skip with PT_NO_BUILD=1 if dist/ is already current).
# Shared with the deploy-hosts GitHub Action via infra/build-host-binaries.sh
# so both build identically (same version stamp, same flags).
if [ "${PT_NO_BUILD:-0}" != "1" ]; then
  VERSION="$VERSION" infra/build-host-binaries.sh
fi

# 1b. The binaries in dist/ must actually BE the version we are about to label
# them with. PT_NO_BUILD ships whatever is already in dist/, while step 3 stamps
# PT_SOURCE_VERSION from the current git sha — so a stale dist/ gets deployed
# wearing a fresh label, and the lie is invisible until a host misbehaves.
#
# That is not hypothetical. On 2026-08-03 prod node-4 was installed FRESH and
# came up on a 2026-07-14 agent: the CP bundle was a Jul-14 build labelled
# git:70d330fe0e02 (Aug 2). Three weeks of host fixes missing — the cas.gc op
# (so its sweeps failed with "unknown op"), the build cgroup EBUSY fix, the /dev
# runtime capability guard. node-1/node-2 were fine only because they are rolled
# by the CI workflow, which always builds from source. Every host INSTALLED from
# the CP inherited the stale binary.
#
# The version is compiled in via -ldflags, so read it back and fail loudly on a
# mismatch. A host bootstrapping from the wrong code is worth stopping a deploy.
#
# An ABSENT binary is the more dangerous half. dist/ is gitignored, so a CI
# checkout starts empty; with PT_NO_BUILD=1 and nothing built, the bundle ships
# no binaries at all and the CP silently keeps the last one it was ever given.
# That is how the prod bundle stayed frozen on a Jul-14 build for three weeks.
# Refuse rather than leave the CP serving an unknown vintage to new hosts.
for bin in host-agent invm-agent pt-ka; do
  if [ ! -f "dist/$bin" ]; then
    echo "ERROR: dist/$bin is missing, so this deploy would ship no host binaries and" >&2
    echo "       leave ${CP_HOSTS[*]} serving whatever /install bundle they already have." >&2
    echo "       Run infra/build-host-binaries.sh first (or drop PT_NO_BUILD=1)." >&2
    exit 1
  fi
done

# Only host-agent carries a compiled-in version (-X main.agentVersion); the
# others are unstamped, so there is nothing to compare for them.
#
# Every substitution below is `|| true`-guarded: under `set -euo pipefail` a
# grep that matches nothing — or a missing `go`/`strings` on the runner — makes
# the assignment non-zero and kills the whole deploy. That is exactly what this
# guard did on its first run against prod (it aborted the CP deploy at
# invm-agent, which has no stamp). Fail-closed is right for a version MISMATCH;
# it is not right for "the version could not be read".
agent_built=""
if command -v go >/dev/null 2>&1; then
  agent_built=$(go version -m dist/host-agent 2>/dev/null | grep -m1 -oE 'main\.agentVersion=[^" ]+' | cut -d= -f2 || true)
fi
if [ -z "$agent_built" ] && command -v strings >/dev/null 2>&1; then
  agent_built=$(strings dist/host-agent 2>/dev/null | grep -m1 -oE 'git:[0-9a-f]{12}(-dirty)?' || true)
fi
if [ -z "$agent_built" ]; then
  echo "WARN: could not read the compiled-in version from dist/host-agent (no go/strings?) — shipping unverified" >&2
elif [ "$agent_built" != "$VERSION" ]; then
  echo "ERROR: dist/host-agent was built at '$agent_built' but this deploy labels the bundle '$VERSION'." >&2
  echo "       Newly installed hosts would bootstrap '$agent_built' while the CP claims '$VERSION'." >&2
  echo "       Rebuild (drop PT_NO_BUILD=1) or check out the matching commit." >&2
  exit 1
else
  ok "host binaries verified: dist/host-agent is $agent_built"
fi

# Seconds elapsed since the epoch second $1. Feeds the per-phase timing lines.
since() { echo $(( $(date +%s) - $1 )); }

# 2+3. Stage + swap each CP node. Nodes of ONE region roll SEQUENTIALLY. Rolling
# node-by-node behind a load balancer is safe because (a) each node's own swap is
# zero-downtime (cp-swap.sh: SO_REUSEPORT blue-green, never unbinds :3000) so the
# node stays healthy in the LB throughout, and (b) the migrations below are
# expand-only + idempotent, so an already-swapped node and a not-yet-swapped node
# both tolerate the schema during the roll (the 2nd+ node's migrate is a no-op).
# One node = the original single-box behaviour, unchanged.
#
# DIFFERENT regions roll in parallel; see "Regions" below this function.
#
# A node runs in three remote sessions — install, migrate, swap — so each phase
# is timed on its own, and so a home node can wait for its subscribers between
# install and migrate. $2/$3 (region, home|subscriber) are set only for a
# parallel roll.
# The sessions split in two: prepare_node (render, stage, install, migrate) and
# swap_node (stamp the version, blue-green swap). Splitting them is what lets
# every region's database migrate before ANY region swaps — see "Phases" below.
# Its timings ride in $STATE_DIR so the swap's summary line, which may run in a
# different subshell, can report them.
node_state() { printf '%s/%s.timing' "$STATE_DIR" "$(printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '_')"; }

prepare_node() {
CP_HOST="$1"
NODE_REGION="${2:-}"
NODE_ROLE="${3:-}"
T_RENDER=0; T_WAIT=""
node_t0=$(date +%s)
log "── $CP_HOST ──"

# 2a. Render /etc/platinum.env from the encrypted profile that matches this CP
# (apps/api/.env.dev | .env.staging | .env.prod). OPT-IN: it only runs when the matching
# DOTENV_PRIVATE_KEY_* is available, so a deploy from a machine without the key
# leaves the hand-managed file exactly as it is — the pre-dotenvx behaviour.
# infra/env.sh refuses to drop a key the box already has, and blue-green means
# a bad env only fails the incoming color while the old one keeps serving.
# See docs/env-management.md.
# (a `case` inside ${VAR:-$(...)} trips bash's parser on the pattern's `)` —
# keep this as a plain if/elif)
ENV_PROFILE="${PT_ENV_PROFILE:-}"
if [ -z "$ENV_PROFILE" ]; then
  case "$CP_HOST" in
    dev-cp*|dnah-cp*) ENV_PROFILE=dev ;;
    staging-cp*)      ENV_PROFILE=staging ;;
    pt-cp*)           ENV_PROFILE=prod ;;
  esac
fi
if [ -n "$ENV_PROFILE" ]; then
  ENV_KEYVAR="DOTENV_PRIVATE_KEY_$(echo "$ENV_PROFILE" | tr '[:lower:]' '[:upper:]')"
  if [ -n "${!ENV_KEYVAR:-}" ] || grep -q "^$ENV_KEYVAR=" apps/api/.env.keys 2>/dev/null; then
    log "rendering /etc/platinum.env ← apps/api/.env.$ENV_PROFILE"
    t=$(date +%s)
    PT_DEV_CP_SSH="$CP_HOST" PT_STAGING_CP_SSH="$CP_HOST" PT_PROD_CP_SSH="$CP_HOST" \
      infra/env.sh render "$ENV_PROFILE" --apply
    T_RENDER=$(since "$t")
  else
    log "no $ENV_KEYVAR — leaving /etc/platinum.env untouched"
  fi
fi

# 2. Stage source + binaries on the CP
log "staging tree → $CP_HOST:/tmp/platinum-deploy/"
t=$(date +%s)
ssh "$CP_HOST" 'mkdir -p /tmp/platinum-deploy' >/dev/null
# --delete --delete-excluded: the staging dir persists between deploys, and
# without them it kept every file the repo ever held (and so did /opt/platinum,
# which is synced from it with --delete). research_notes/ is benchmark evidence
# (~200 MB) the control plane never reads; it filled pt-cp's root disk twice
# over (here and in /opt/platinum) on the 2026-10-27 disk-full incident.
rsync -aqz --delete --delete-excluded \
  --exclude '.git/' \
  --exclude 'node_modules/' \
  --exclude 'research_notes/' \
  --exclude '*.linux-amd64' \
  --exclude 'host-agent.linux-amd64' \
  --exclude '.env.keys' \
  --exclude '.env.local' \
  "$REPO_ROOT/" "$CP_HOST:/tmp/platinum-deploy/"
# .env.keys / .env.local are excluded deliberately: the box gets the RENDERED
# /etc/platinum.env, never the private keys that decrypt every environment, and
# never an operator's local plaintext. The encrypted profiles do ship — they're
# ciphertext, and having them on the box makes `infra/env.sh diff` runnable there.
T_STAGE=$(since "$t")
log "$CP_HOST: stage ${T_STAGE}s"

# 3. Swap into place via sudo. The rsync-into-/opt/platinum keeps the dest's
# node_modules (we use --filter 'protect') so there is no dependency-free window
# while the new tree is staged. We still repair the dependency tree from the
# committed lockfile before starting the new color: package-manager layouts can
# change even when package.json does not (for example, Better Auth needs its
# nested Zod 4 while the application intentionally remains on Zod 3).
log "installing on $CP_HOST"
t=$(date +%s)
# From here this node's disk may hold the new tree: a run that ends without
# swapping it puts the proven one back (restore_unswapped, at exit).
printf '%s\n' "$CP_HOST" > "$(node_state "$CP_HOST").prepared"
ssh "$CP_HOST" "sudo -n bash -s" <<EOF
set -e
# Keep the tree the serving colour runs from before overwriting it, and mark
# the new one unproven until a colour passes the gate on it (infra/cp-tree.sh).
bash /tmp/platinum-deploy/infra/cp-tree.sh snapshot "$VERSION"
mkdir -p /opt/platinum/dist
# --filter 'protect node_modules' tells rsync NOT to delete node_modules
# on the destination even though they're not in the source (we excluded
# them in stage 2). Without this, --delete + --exclude=node_modules wipes
# the dest's modules and Bun fails to start with "Cannot find package …".
rsync -aq --delete \
  --filter 'protect node_modules' \
  --filter 'protect dist' \
  /tmp/platinum-deploy/ /opt/platinum/
# A pooled DB connection keeps its send window across idle gaps. With the
# kernel default (1) a connection idle past one RTO restarts at 10 segments, so
# a create carrying Kortix's env (p50 68 KB, max 205 KB) paid ~3 extra round
# trips per large write: a 68 KB query on an idle connection took 48-52 ms
# against 14 ms warm on prod (2026-10-29), and 14 ms idle with this set.
#
# A blue-green swap closes the outgoing colour's SO_REUSEPORT listener. With the
# kernel default (0) a connection still in its accept queue is reset; with 1 the
# kernel moves it to the peer listener. A handover loop under load lost
# connections in 16 of 300 handovers at 0 and in none of 300 at 1 (2026-11-06).
printf 'net.ipv4.tcp_slow_start_after_idle = 0\nnet.ipv4.tcp_migrate_req = 1\n' > /etc/sysctl.d/90-platinum-cp-net.conf
sysctl -q -p /etc/sysctl.d/90-platinum-cp-net.conf || echo "  (a CP net sysctl is not settable here — continuing)"
# Host-agent binaries are only present when built (PT_NO_BUILD unset, or a prior
# local build). A CP-only deploy (e.g. CI checkout with no dist/) ships no
# binaries — keep the CP's existing ones (rsync '--filter protect dist' above
# already preserved them) instead of failing the install. Host binaries are
# rolled to hosts separately via deploy-hosts.sh.
if [ -s /tmp/platinum-deploy/dist/host-agent ]; then
  install -m 0755 /tmp/platinum-deploy/dist/host-agent /opt/platinum/dist/host-agent
else
  echo "  (no host-agent in bundle — keeping existing; CP-only deploy)"
fi
if [ -s /tmp/platinum-deploy/dist/invm-agent ]; then
  install -m 0755 /tmp/platinum-deploy/dist/invm-agent /opt/platinum/dist/invm-agent
fi
# pt-volfs + pt-ka ride in the /install bundle too, so a host installed from
# the CP gets volumes and template builds get the keepalive.
for b in pt-volfs pt-ka; do
  if [ -s /tmp/platinum-deploy/dist/\$b ]; then
    install -m 0755 /tmp/platinum-deploy/dist/\$b /opt/platinum/dist/\$b
  fi
done
# vmlinux: optional in operator's local dist/. When present it bundles into
# /install/source.tar.gz so fresh hosts get the canonical guest kernel
# without depending on a public mirror (azureedge has 404'd). The --filter
# 'protect dist' rsync above means new files in dist/ don't sync — install
# it explicitly here so a re-deploy refreshes it.
# Its module set (dist/modules-<kver>.tar.zst — the durable bundle get-vmlinux.sh
# writes on any host that staged that kernel) rides along, so a host whose apt
# archive lacks the exact kernel can still stage it; see the installer's
# "4b/10 guest kernel" stage in apps/api/src/server.ts.
if [ -s /tmp/platinum-deploy/dist/vmlinux ]; then
  install -m 0644 /tmp/platinum-deploy/dist/vmlinux /opt/platinum/dist/vmlinux
  for m in /tmp/platinum-deploy/dist/modules-*.tar.zst; do
    if [ -s "\$m" ]; then install -m 0644 "\$m" /opt/platinum/dist/; fi
  done
fi

# Always reconcile the preserved dependency tree with the committed lockfile.
# --frozen-lockfile makes package/lock drift fatal; --force repairs stale or
# incomplete nested dependency layouts instead of trusting node_modules.
# The sandbox preview edge. Caddy is hand-installed on a CP (DEPLOY.md), and on
# Development it never had the *.sbx-dev block, so every exposed-port URL was
# dead. The installer is idempotent, validates before reloading and restores
# the file on failure; it never fails the deploy, only says what it could not do.
SBX_DOMAIN=\$(grep -m1 '^PT_SBX_DOMAIN=' /etc/platinum.env | cut -d= -f2- | tr -d '"' || true)
if command -v caddy >/dev/null 2>&1 && [ -f /etc/caddy/Caddyfile ] && [ -n "\$SBX_DOMAIN" ]; then
  # PT_E2B_DOMAIN one label under it (e2b.<sbx domain>) rides in the same block: the E2B SDK's envd host.
  E2B_DOMAIN=\$(grep -m1 '^PT_E2B_DOMAIN=' /etc/platinum.env | cut -d= -f2- | tr -d '"' || true)
  APPS_DOMAIN=\$(grep -m1 '^PT_APPS_DOMAIN=' /etc/platinum.env | cut -d= -f2- | tr -d '"' || true)
  PT_E2B_DOMAIN="\$E2B_DOMAIN" PT_APPS_DOMAIN="\$APPS_DOMAIN" bash /opt/platinum/infra/caddy/install-sbx-edge.sh "\$SBX_DOMAIN" || echo "  ✗ sandbox edge for *.\$SBX_DOMAIN not installed (see above); the API deploy continues"
else
  echo "  (no caddy / no /etc/caddy/Caddyfile / no PT_SBX_DOMAIN — sandbox edge step skipped)"
fi
# The API's Keep-Alive hint on HTTP/1.1 (Node's fetch drops an idle connection after 4 s
# without one). Idempotent, validated before the reload, restored on failure; never fails the deploy.
# PT_API_KEEPALIVE_S in the lane's profile overrides the 120 s; 0 takes the hint out at the next deploy.
if command -v caddy >/dev/null 2>&1 && [ -f /etc/caddy/Caddyfile ]; then
  KA_S=\$(grep -m1 '^PT_API_KEEPALIVE_S=' /etc/platinum.env | cut -d= -f2- | tr -d '"' || true)
  PT_API_KEEPALIVE_S="\${KA_S:-120}" bash /opt/platinum/infra/caddy/install-api-keepalive.sh || echo "  ✗ API keep-alive hint not installed (see above); the API deploy continues"
fi
echo "▶ installing control-plane Bun $PT_CP_BUN_VERSION runtime"
PT_HOST_BUN_VERSION=$PT_CP_BUN_VERSION \
PT_HOST_BUN_BUILD=auto \
PT_HOST_BUN_BIN=/root/.bun/bin/bun \
PT_HOST_BUN_MARKER=/root/.bun/.platinum-bun-$PT_CP_BUN_VERSION \
  bash /opt/platinum/infra/scripts/install-host-bun.sh >/dev/null
test "\$(/root/.bun/bin/bun --version)" = "$PT_CP_BUN_VERSION"
echo "▶ installing control-plane dependencies from frozen lockfile"
(
  cd /opt/platinum/apps/api
  /root/.bun/bin/bun install --frozen-lockfile --force >/dev/null

  # Fail before migrations or the blue-green swap if Better Auth cannot load.
  # This catches incompatible dependency resolution (notably Zod 3 being
  # resolved where Better Auth requires its nested Zod 4) at deploy time.
  /root/.bun/bin/bun -e \
    'await import("better-auth"); await import("@better-auth/oauth-provider");'
)
echo "✓ control-plane auth runtime dependencies load"

# Zero-downtime blue-green deploy (SO_REUSEPORT). Install/refresh the templated
# unit, cap the DB pool so two colors fit under PG max_connections during the
# overlap, then run the swap (brings up the new color, health-gates it on its
# private port, drains the old — never unbinds :3000). Auto-rollback inside.
install -m 0644 /opt/platinum/infra/systemd/platinum-control-plane@.service \
  /etc/systemd/system/platinum-control-plane@.service
# Drop "systemctl set-property" drift so THIS FILE is the only source of truth.
#
# NOTE FOR EDITORS: this whole block is inside an UNQUOTED heredoc (<<EOF above),
# so the LOCAL shell expands it before it is sent. Every remote variable needs a
# backslash, and comments must never contain backticks — an earlier version of
# this block had "systemctl set-property" in backticks and the local shell ran it
# during the deploy, failing the run with "Too few arguments".
#
# set-property writes /etc/systemd/system.control/<unit>.d/*.conf, which OUTRANKS
# both the unit above and any --runtime override (systemd.unit(5) load path puts
# /etc/systemd/system.control first). During the 2026-08-08/09 incident an
# operator set MemoryHigh/MemoryMax that way; the values then survived every
# deploy, silently overrode the tracked unit, and MemoryHigh=6G is what wedged
# the CP alive for 20 minutes. Config you cannot see in git is config you cannot
# reason about at 4 AM. Log what we remove so it is never a silent revert.
#
# BOTH paths: plain set-property writes /etc/systemd/system.control, and
# "set-property --runtime" writes /run/systemd/system.control. Clearing only
# /etc leaves a runtime MemoryHigh alive until the next reboot, which is exactly
# the wedge this deploy is supposed to make impossible.
for d in /etc/systemd/system.control/platinum-control-plane@*.service.d \
         /run/systemd/system.control/platinum-control-plane@*.service.d; do
  [ -d "\$d" ] || continue
  echo "▶ removing untracked set-property drift: \$d"
  grep -H . "\$d"/*.conf 2>/dev/null | sed 's/^/    /' || true
  rm -rf "\$d"
done
systemctl daemon-reload
# Assert the tracked unit actually won — a silent revert is how MemoryHigh
# survived every deploy for two days. Both colours, since cp-swap has not picked
# one yet at this point.
for colour in blue green; do
  eff_high=\$(systemctl show "platinum-control-plane@\${colour}" -p MemoryHigh --value 2>/dev/null || echo '?')
  eff_max=\$(systemctl show "platinum-control-plane@\${colour}" -p MemoryMax --value 2>/dev/null || echo '?')
  echo "▶ \${colour}: MemoryHigh=\${eff_high} MemoryMax=\${eff_max}"
  case "\$eff_high" in
    infinity|'') ;;
    *) echo "WARNING: \${colour} still has MemoryHigh=\${eff_high} after drift cleanup — a throttled CP cannot be killed and wedges alive instead; investigate before trusting this deploy" ;;
  esac
done
# 8, not 40. A PS-10 allows 25 connections total (22 non-superuser) and this CP
# also runs a control pool, so 40 could never fit — it exhausted the slots on
# 2026-08-04, PgBouncer lost its own auth connection, and the fleet was served
# the READ-ONLY REPLICA. db/client.ts clamps to what the server reports, so this
# is just a sane starting point rather than the guarantee.
grep -q '^PT_DB_POOL_MAX=' /etc/platinum.env || echo 'PT_DB_POOL_MAX=8' >> /etc/platinum.env

# PT_SENTRY_ENV is the LANE (dev|staging|production), set by the lane profile
# for every region. It is also the lane marker: the alert-cron's capacity checks
# run only when it is "production", and the host and cache roll buttons refuse
# an unknown value. The us-east CP's node.env set production-us-east, which
# turned all three off there and kept its errors out of every production rule
# (2026-10-04). The region reaches errors as a tag from PT_REGION, so a per-node
# value is removed, here, before the new colour starts.
if grep -q '^PT_SENTRY_ENV=' /etc/platinum/node.env 2>/dev/null; then
  sed -i '/^PT_SENTRY_ENV=/d' /etc/platinum/node.env
  echo "  node.env: removed PT_SENTRY_ENV; the lane profile sets it and errors carry the region as a tag"
fi

# Domain-alert cron (Layer 3). Install the service+timer and enable it — without
# this the alert-cron ships inert. Seed /etc/platinum/alert.env (dry-run until an
# operator sets PT_ALERT_WEBHOOK_URL). Idempotent; runs alert-cron.ts every 2 min.
#
# PT_ONFAILURE_URL is NOT seeded: the failure-alert units read it from the lane
# profile, and an empty line in alert.env, loaded later, would blank it. Older
# bundles seeded one (the us-east CP still had it on 2026-10-04), so an empty
# line is removed; a value an operator set stays.
install -m 0644 /opt/platinum/infra/systemd/platinum-alert-cron.service \
  /opt/platinum/infra/systemd/platinum-alert-cron.timer \
  /opt/platinum/infra/systemd/platinum-alert-cron-alert.service /etc/systemd/system/
install -d -m 0755 /etc/platinum
[ -f /etc/platinum/alert.env ] || { printf 'PT_ALERT_WEBHOOK_URL=\n' > /etc/platinum/alert.env; chmod 0600 /etc/platinum/alert.env; }
sed -i '/^PT_ONFAILURE_URL=$/d' /etc/platinum/alert.env
systemctl daemon-reload
systemctl enable --now platinum-alert-cron.timer

# CAS chunk GC runs as its own unit, not inside the control plane: in-process it
# pinned the API event loop at prod size (2026-09-29). The CP's scheduler is off
# unless PT_CAS_GC_IN_PROCESS=1; this timer is what runs the nightly sweep, through
# the hourly tick.
#
# A timer that fired a unit sits in running until that unit ends, and daemon-reload
# restores that state. If the reload also changes the timer's Unit=, the old unit
# ending no longer reaches it and it never arms again: 0 firings and no error,
# measured on systemd 249 and 255. A restart re-arms it and leaves a sweep in
# progress alone (same invocation, one start). Only when the file changed: on
# systemd 249 a restart just after a slot opens lost that slot 6 times in 6, which
# on every deploy would cost a night's sweep to one landing at 04:0x.
if cmp -s /opt/platinum/infra/systemd/platinum-cas-gc.timer /etc/systemd/system/platinum-cas-gc.timer; then
  cas_gc_timer_changed=0
else
  cas_gc_timer_changed=1
fi
install -m 0644 /opt/platinum/infra/systemd/platinum-cas-gc.service \
  /opt/platinum/infra/systemd/platinum-cas-gc-tick.service \
  /opt/platinum/infra/systemd/platinum-cas-gc.timer \
  /opt/platinum/infra/systemd/platinum-cas-gc-alert.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now platinum-cas-gc.timer
if [ "\$cas_gc_timer_changed" = 1 ]; then systemctl restart platinum-cas-gc.timer; fi

# The volume block sweep runs as its own unit too: a big org's run lasts days
# and the control plane is redeployed many times a day (prod 2026-10-30), so
# in-process it never completed. The control plane does not schedule the sweep
# where this timer is installed (apps/api/src/vol/gc.ts blockSweepOutOfProcess).
# Installed before the swap: the new colour sees the timer at boot. A run in
# progress is not restarted by this; its next start picks up the new code.
install -m 0644 /opt/platinum/infra/systemd/platinum-vol-sweep.service \
  /opt/platinum/infra/systemd/platinum-vol-sweep.timer \
  /opt/platinum/infra/systemd/platinum-vol-sweep-alert.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now platinum-vol-sweep.timer
EOF
T_INSTALL=$(since "$t")
log "$CP_HOST: install ${T_INSTALL}s"

# A home node's database publishes the GLOBAL tables its subscribers copy, so
# it migrates only after they have (see "Regions" below).
if [ "$NODE_ROLE" = home ]; then wait_for_subscribers; fi

t=$(date +%s)
ssh "$CP_HOST" "sudo -n bash -s" <<EOF
set -e
# ── DB migrations (expand-only) — run BEFORE the blue-green swap ──────────────
# The CP deploys code-first (push-to-main → this script), so a migration a new
# build depends on MUST be applied before that build takes traffic. Our
# migrations are expand-only (ADD COLUMN / CREATE INDEX … IF NOT EXISTS), so the
# still-live OLD color tolerates the additive change during the window, and the
# NEW color finds the columns/indexes it needs the instant cp-swap promotes it.
#
# There are TWO committed migration lanes and both are load-bearing:
#   1. drizzle/migrations/*.sql — checksum-tracked by src/db/migrate.ts
#   2. migrations/*.sql         — idempotent operational SQL, including
#      CREATE INDEX CONCURRENTLY that cannot run inside Drizzle's transaction
#
# Under \`set -e\`, failure in either lane ABORTS before the swap. Running only
# lane 1 previously deployed billing code while its concurrent idempotency index
# was absent, leaving retries able to double-apply credit ledger entries.
echo "▶ applying DB migrations (expand-only) before swap"
# Resolve the DB URL from the env file we just rendered. It is the source of
# truth for THIS release and may intentionally change roles/endpoints between
# deploys. Reading an arbitrary existing src/server.ts PID first can select
# the outgoing blue/green color and run migrations with stale, non-owner
# credentials. Fall back to a live process only for legacy hand-managed boxes
# whose env file does not contain DATABASE_URL.
# RESOLVE IT THE WAY SYSTEMD DOES. The unit loads /etc/platinum.env, then
# /etc/platinum/node.env, so the per-node file WINS — that is the whole point of
# the per-node override: one lane profile running a control plane in a second
# region. This resolver only ever read the lane profile, so on a node that
# overrides the endpoint it migrated the lane's database while the control plane
# served from the node's. That is not a hypothetical: us-cp's lane profile names
# a local rig and its node.env names us-east-2.pg.psdb.cloud.
#
# PT_MIGRATE_DATABASE_URL wins over both, for the common case where the runtime
# role is deliberately not migration-capable (a managed provider's scoped
# credential cannot run DDL) and migrations need an owner role against the same
# database.
# /etc/platinum/migrate.env is deliberately NOT an EnvironmentFile on the
# control-plane unit. The migration role owns the schema; the server has no use
# for it, and putting it in node.env would hand every request handler a
# credential that can DROP TABLE. Deploy-time only, 0600, root.
PT_DBURL=\$(grep -m1 '^PT_MIGRATE_DATABASE_URL=' /etc/platinum/migrate.env 2>/dev/null | cut -d= -f2- | tr -d '"')
[ -z "\$PT_DBURL" ] && PT_DBURL=\$(grep -m1 '^PT_MIGRATE_DATABASE_URL=' /etc/platinum/node.env 2>/dev/null | cut -d= -f2- | tr -d '"')
[ -z "\$PT_DBURL" ] && PT_DBURL=\$(grep -m1 '^PT_MIGRATE_DATABASE_URL=' /etc/platinum.env 2>/dev/null | cut -d= -f2- | tr -d '"')
[ -z "\$PT_DBURL" ] && PT_DBURL=\$(grep -m1 '^DATABASE_URL=' /etc/platinum/node.env 2>/dev/null | cut -d= -f2- | tr -d '"')
[ -z "\$PT_DBURL" ] && PT_DBURL=\$(grep -m1 '^DATABASE_URL=' /etc/platinum.env | cut -d= -f2- | tr -d '"')
if [ -z "\$PT_DBURL" ]; then
  PT_PID=\$(pgrep -f 'src/server.ts' | head -1)
  PT_DBURL=\$(tr '\0' '\n' < /proc/\$PT_PID/environ 2>/dev/null | grep -m1 '^DATABASE_URL=' | cut -d= -f2-)
fi
if [ -z "\$PT_DBURL" ]; then echo "FATAL: cannot resolve DATABASE_URL for migrate" >&2; exit 1; fi

# THE FILE AND THE PROCESS MUST NAME THE SAME DATABASE.
#
# The resolution above is file-first on purpose — the file is the source of
# truth for THIS release and may intentionally change roles or endpoints. But
# "intentionally different credentials for the same database" and "a different
# database entirely" look identical here, and only the first is intended.
#
# On us-cp the file named the local netem rig (127.0.0.1/platinum) while the
# control plane served from us-east-2.pg.psdb.cloud. Every deploy migrated the
# rig and reported success; the database the region actually uses never saw a
# migration, and it drifted two columns behind its own code until a deploy shipped
# a SELECT for one of them and every create started failing.
#
# Compare host+database only, never the role — a deliberate role change must
# still deploy. PT_ALLOW_DB_MISMATCH=1 overrides, for a genuine endpoint move.
PT_LIVE_PID=\$(pgrep -f 'src/server.ts' | head -1 || true)
if [ -n "\$PT_LIVE_PID" ] && [ "\${PT_ALLOW_DB_MISMATCH:-}" != "1" ]; then
  PT_LIVEURL=\$(tr '\0' '\n' < /proc/\$PT_LIVE_PID/environ 2>/dev/null | grep -m1 '^DATABASE_URL=' | cut -d= -f2- || true)
  if [ -n "\$PT_LIVEURL" ]; then
    pt_dbid() { DATABASE_URL="\$1" /root/.bun/bin/bun -e \
      'const u=new URL(process.env.DATABASE_URL); console.log(u.hostname+"|"+decodeURIComponent(u.pathname.slice(1)))'; }
    PT_FILE_ID=\$(pt_dbid "\$PT_DBURL"); PT_LIVE_ID=\$(pt_dbid "\$PT_LIVEURL")
    if [ "\$PT_FILE_ID" != "\$PT_LIVE_ID" ]; then
      echo "FATAL: the resolved migration target is a DIFFERENT database than the running control plane." >&2
      echo "         migrate target: \$PT_FILE_ID" >&2
      echo "         control plane:  \$PT_LIVE_ID" >&2
      echo "       Migrating the first while the second serves traffic leaves the live database" >&2
      echo "       behind its own code, silently. Fix /etc/platinum.env, or set" >&2
      echo "       PT_ALLOW_DB_MISMATCH=1 if this deploy really is moving the endpoint." >&2
      exit 1
    fi
    echo "▶ migrate target confirmed: \$PT_FILE_ID (matches the running control plane)"
  fi
fi

# The original single-box installs use PostgreSQL on loopback. Some historical
# tables on those boxes were created by the postgres OS role before
# platinum_admin became the application role, so replaying otherwise-idempotent
# DDL as platinum_admin can fail with "must be owner of table". Use local peer
# auth as postgres for the hand-written DDL lane. Managed/external databases
# continue to use the profile's migration-capable DATABASE_URL.
PT_DBHOST=\$(DATABASE_URL="\$PT_DBURL" /root/.bun/bin/bun -e \
  'const u = new URL(process.env.DATABASE_URL); console.log(u.hostname)')
PT_DBNAME=\$(DATABASE_URL="\$PT_DBURL" /root/.bun/bin/bun -e \
  'const u = new URL(process.env.DATABASE_URL); console.log(decodeURIComponent(u.pathname.slice(1)))')
if [ -z "\$PT_DBNAME" ]; then echo "FATAL: DATABASE_URL has no database name" >&2; exit 1; fi
case "\$PT_DBHOST" in
  127.0.0.1|localhost|::1)
    echo "▶ local PostgreSQL detected — operational DDL uses the postgres owner role"
    PT_PSQL=(runuser -u postgres -- psql -d "\$PT_DBNAME")
    ;;
  *)
    # Remote/managed PostgreSQL boxes do not necessarily have a local server
    # package, so psql may be absent even though the Bun driver can run the
    # versioned migration lane. Reconcile the client dependency here before
    # touching the operational DDL lane. This keeps a fresh CP host deployable
    # without a one-off bootstrap command and still fails closed if apt fails.
    if ! command -v psql >/dev/null 2>&1; then
      echo "▶ installing PostgreSQL client for remote operational migrations"
      export DEBIAN_FRONTEND=noninteractive
      apt-get update -qq
      apt-get install -y -qq postgresql-client
    fi
    PT_PSQL=(psql "\$PT_DBURL")
    ;;
esac

# PT_MIGRATE_LOCK_TIMEOUT bounds how long a migration WAITS for a lock before
# aborting the deploy (before the swap, with the batch rolled back). Raise it for
# a known-heavy migration without editing this script:
#   PT_MIGRATE_LOCK_TIMEOUT=60s bash infra/deploy-bundle.sh …
# PT_MIGRATE_ALLOW_SKIPPED is forwarded so the migrator's silent-skip gate has a
# reachable override. It blocks the deploy without one, which is the point: a
# deploy that swaps onto a schema the tree does not describe is how us-east came
# to answer every create with \`column "billable_since" ... does not exist\`.
# psql and the JS driver disagree about one parameter. A managed provider hands
# out \`?sslmode=verify-full&sslrootcert=system\`; psql needs the sslrootcert to
# find a trust store at all, and postgres.js does not know the key, forwards it
# as a server setting, and the connection dies with
#   unrecognized configuration parameter "sslrootcert"
# So strip it for the driver only. Dropping it does not weaken anything: the
# mode stays verify-full and Bun verifies against the system store by default.
PT_DBURL_JS=\$(printf '%s' "\$PT_DBURL" | sed -E 's/[?&]sslrootcert=[^&]*//')
( cd /opt/platinum/apps/api && DATABASE_URL="\$PT_DBURL_JS" PT_MIGRATE_LOCK_TIMEOUT="${PT_MIGRATE_LOCK_TIMEOUT:-10s}" PT_MIGRATE_ALLOW_SKIPPED="${PT_MIGRATE_ALLOW_SKIPPED:-}" /root/.bun/bin/bun src/db/migrate.ts )

echo "▶ applying operational DB migrations (idempotent, non-transactional)"
# One runner for the deploy and CI (db-migrations.yml), so they cannot drift.
# It runs every file with statement_timeout=0 for its own session: the 30 s cap
# lives ON THE DATABASE ROLE, so psql inherited it, and on 2026-10-27 it
# cancelled prod eu-west's volume_commits index build mid-deploy. It also drops an
# INVALID copy of an index this lane builds (what a cancelled concurrent build
# leaves, and what IF NOT EXISTS then skips forever), and FAILS, before the swap,
# if any index is still invalid. PT_MIGRATE_ALLOW_INVALID_INDEX=1 overrides.
PT_MIGRATE_ALLOW_INVALID_INDEX="${PT_MIGRATE_ALLOW_INVALID_INDEX:-}" \
  bash /opt/platinum/infra/scripts/apply-hand-migrations.sh /opt/platinum/apps/api/migrations "\${PT_PSQL[@]}"

# The telemetry store's schema (scripts/telemetry-migrate.ts), only where one is configured: its owner
# login is PT_TELEMETRY_OWNER_URL in /etc/platinum/migrate.env, which no service loads. systemd reads the
# env files, so no login passes through this shell. Never fatal and bounded (the script gives up at 90 s,
# this at 120): telemetry is not worth a deploy, and the release uses only what the store has.
if grep -q '^PT_TELEMETRY_OWNER_URL="\?http' /etc/platinum/migrate.env 2>/dev/null; then
  echo "▶ applying the telemetry store's schema"
  timeout 120 systemd-run --wait --pipe --collect --quiet \
    -p EnvironmentFile=-/etc/platinum.env -p EnvironmentFile=-/etc/platinum/node.env -p EnvironmentFile=/etc/platinum/migrate.env \
    -p WorkingDirectory=/opt/platinum/apps/api -p RuntimeMaxSec=110 -E PT_DB_SCRIPT_POOL_MAX=4 \
    /root/.bun/bin/bun scripts/telemetry-migrate.ts \
    || echo "WARNING: the telemetry store's schema step failed; the deploy goes on, and saved app logs and charts use only what the store has"
fi
EOF
T_MIGRATE=$(since "$t")
log "$CP_HOST: migrate ${T_MIGRATE}s"
# The first node of a subscriber region has migrated its database; a later
# node of the same region finds nothing to apply.
if [ "$NODE_ROLE" = subscriber ]; then : > "$BARRIER_DIR/$NODE_REGION.migrated"; fi
printf 'node_t0=%s\nT_RENDER=%s\nT_STAGE=%s\nT_INSTALL=%s\nT_WAIT=%s\nT_MIGRATE=%s\n' \
  "$node_t0" "$T_RENDER" "$T_STAGE" "$T_INSTALL" "$T_WAIT" "$T_MIGRATE" > "$(node_state "$CP_HOST")"
log "$CP_HOST: prepared and migrated"
}

swap_node() {
CP_HOST="$1"
node_t0=$(date +%s); T_RENDER=0; T_STAGE=0; T_INSTALL=0; T_WAIT=""; T_MIGRATE=0
# shellcheck disable=SC1090
[ -f "$(node_state "$CP_HOST")" ] && . "$(node_state "$CP_HOST")"
t=$(date +%s)
ssh "$CP_HOST" "sudo -n bash -s" <<EOF
set -e
# Patch /etc/platinum.env: set or update PT_SOURCE_VERSION.
#
# Remember what is ACTUALLY running first. cp-swap.sh reads PT_SOURCE_VERSION to
# know which version to health-gate the new colour on, so the stamp has to be
# written BEFORE the swap — but the swap can REFUSE (a cas-gc sweep is running),
# and then the old binary keeps serving while the file claims the new version.
# See the restore below the swap. Written here, after the migrations, so a failed
# migration leaves the file naming what still runs.
PREV_SOURCE_VERSION=\$(grep -oE '^PT_SOURCE_VERSION=.*' /etc/platinum.env | head -1 | cut -d= -f2- || true)
sed -i '/^PT_SOURCE_VERSION=/d' /etc/platinum.env
echo "PT_SOURCE_VERSION=$VERSION" >> /etc/platinum.env
# The set of agent shas that are current for this tree (see HOST_VERSIONS above).
sed -i '/^PT_HOST_SOURCE_VERSIONS=/d' /etc/platinum.env
echo "PT_HOST_SOURCE_VERSIONS=$HOST_VERSIONS" >> /etc/platinum.env

# THE STAMP MUST NOT OUTLIVE A SWAP THAT DID NOT HAPPEN.
#
# cp-swap refuses when a cas-gc sweep holds the leader lease (infra/cp-swap.sh,
# added after the sweep was killed by a deploy twice). Under 'set -euo pipefail'
# that refusal ended this script right here, with PT_SOURCE_VERSION already
# rewritten above — so /etc/platinum.env named a version that nothing was
# running, and every check that reads that file reported the deploy as landed.
#
# MEASURED, prod 2026-08-19: a deploy of git:4d6b47050361 was refused at 10:10:09
# ("a cas-gc sweep is RUNNING and this swap would kill it"). The guard did its
# job. But for the next 8 minutes /etc/platinum.env read PT_SOURCE_VERSION=
# git:4d6b47050361 while pid 608664 — git:b47734cbf03c, up since 01:44Z — served
# every request. The refusal was correct AND invisible.
#
# The running version is not a guess: each colour serves it on its private health
# port ({"status":"ok","version":"git:..."}), which is what cp-swap gates on. This
# only stops the FILE from disagreeing with it.
# PT_SWAP_STAGED_TREE: this is the deploy that staged the unproven tree, the
# one caller cp-swap lets start a colour on it.
if ! PT_ALLOW_SWEEP_INTERRUPT="${PT_ALLOW_SWEEP_INTERRUPT:-0}" PT_SWAP_STAGED_TREE=1 \
    bash /opt/platinum/infra/cp-swap.sh; then
  # ASK THE PROCESS, don't trust the file. Restoring PREV_SOURCE_VERSION alone
  # only preserves whatever the file already said — and if a PREVIOUS deploy was
  # refused, what it already said is wrong. That is the state this was written
  # in: prod's file read git:4d6b47050361 from a refusal 40 minutes earlier while
  # git:b47734cbf03c served. A restore-to-previous would have written the lie
  # back, faithfully.
  #
  # Each colour reports its own version on its private health port, which is what
  # cp-swap health-gates on, so it is the same source the deploy already trusts.
  # Same idiom as deploy-cp.yml's "Verify the new version is live on every node".
  live_colour=\$(cat /etc/platinum/cp-active 2>/dev/null || echo "")
  if [ "\$live_colour" = blue ]; then live_hp=3001; else live_hp=3002; fi
  RUNNING_VERSION=\$(curl -s -m3 "http://127.0.0.1:\$live_hp/health" 2>/dev/null | grep -oE 'git:[0-9a-f]+' | head -1 || true)
  # Fall back to the file only when nothing answered — an unreachable health port
  # is not a licence to invent a version.
  [ -n "\$RUNNING_VERSION" ] || RUNNING_VERSION="\$PREV_SOURCE_VERSION"
  sed -i '/^PT_SOURCE_VERSION=/d' /etc/platinum.env
  if [ -n "\$RUNNING_VERSION" ]; then
    echo "PT_SOURCE_VERSION=\$RUNNING_VERSION" >> /etc/platinum.env
  fi
  echo "✗ deploy: cp-swap did not swap — PT_SOURCE_VERSION set to \${RUNNING_VERSION:-<unset>} (what :\$live_hp reports serving)"
  # And the CODE must match that label: put back the tree the serving colour
  # came from now, not when the whole run ends, since another region may keep
  # rolling for minutes and a crash restart here would boot the failed tree.
  bash /opt/platinum/infra/cp-tree.sh restore || echo "✗ deploy: the proven tree could not be put back (see above)"
  exit 1
fi

# The telemetry process, only where a store is configured to write to (PT_TELEMETRY_WRITE_URL; node.env wins, as in the
# control plane's unit). After the swap, so it runs the release that serves. It gets a file of its own with the few lines it
# needs, as they are written in the control plane's; with the PT_V ones it reads apps' logs out of their VMs. The control plane
# never waits for it, and the deploy no longer than a minute: a step that fails is said, the unit goes on trying, and the
# deploy is done. Where the store was removed, the process goes too.
TELEMETRY_LINES=\$(cat /etc/platinum.env /etc/platinum/node.env 2>/dev/null | grep -E '^(PT_TELEMETRY_WRITE_URL|PT_SOURCE_VERSION|PT_REGION|PT_ENV|PT_SENTRY_DSN|PT_SENTRY_ENV|PT_VSOCK_PROXY_(TOKEN|CA|CLIENT_CERT|CLIENT_KEY)|PT_VM_DATA_ROOT)=' || true)
if printf '%s\n' "\$TELEMETRY_LINES" | grep '^PT_TELEMETRY_WRITE_URL=' | tail -1 | grep -q '="\?http'; then
  echo "▶ restarting the telemetry process"
  { (umask 077; rm -f /etc/platinum/telemetry.env; printf '%s\n' "\$TELEMETRY_LINES" > /etc/platinum/telemetry.env) \
      && timeout --kill-after=5 60 bash -c 'install -m 0644 /opt/platinum/infra/systemd/platinum-telemetry.service /etc/systemd/system/platinum-telemetry.service \
        && systemctl daemon-reload && systemctl enable --quiet platinum-telemetry.service && systemctl restart platinum-telemetry.service'; } \
    || echo "WARNING: the telemetry process did not restart; apps are not affected, their saved logs and charts fall behind"
elif [ -e /etc/systemd/system/platinum-telemetry.service ]; then
  echo "▶ no telemetry store any more: removing the telemetry process"
  timeout --kill-after=5 60 bash -c 'systemctl disable --now platinum-telemetry.service \
      && rm -f /etc/systemd/system/platinum-telemetry.service /etc/platinum/telemetry.env && systemctl daemon-reload' \
    || echo "WARNING: the telemetry process could not be removed"
fi
EOF
T_SWAP=$(since "$t")
ok "deployed $VERSION to $CP_HOST in $(since "$node_t0")s (render ${T_RENDER}s, stage ${T_STAGE}s, install ${T_INSTALL}s,${T_WAIT:+ waited for subscribers ${T_WAIT}s,} migrate ${T_MIGRATE}s, swap ${T_SWAP}s)"
}

# The whole roll of one node, for a node whose database another node of its
# region has already migrated (its migrate session is then a no-op).
deploy_node() { prepare_node "$@"; swap_node "$1"; }

# ── Regions ───────────────────────────────────────────────────────────────────
# A node's region is what its control plane runs as: PT_REGION, with
# /etc/platinum/node.env overriding /etc/platinum.env, the order systemd loads
# them. Regions share no database and no ingress, so they roll in parallel;
# measured on prod 2026-10-02, EU then US took 2m45s with the EU node alone
# ~2 min.
#
# A node whose PT_HOME_REGION names another region is a SUBSCRIBER: its database
# copies the GLOBAL tables from the home database by logical replication
# (docs/multi-region-db.md). DDL is not replicated, and a published row carrying
# a column the subscriber's table lacks stops replication with an apply error
# until the subscriber has it; PostgreSQL's own guidance is to apply additive
# changes to the subscriber first. Our migrations are additive (expand-only),
# so a home node waits, just before its migrate session, until every subscriber
# region has migrated or its roll has ended. The sequential roll this replaces
# went in CP_HOSTS order, which in prod is home first.
#
# Any doubt keeps the sequential roll: one region, a node whose region cannot be
# read, or PT_DEPLOY_SEQUENTIAL=1.
#
# ── Phases: every region migrates before ANY region swaps ─────────────────────
# Each region has its own database, so "the schema is ready for the new code" is
# a per-region fact, and a region whose migration fails must leave the WHOLE lane
# on the old code. Rolling each region end to end did not: on 2026-10-27 (run
# 40597650281) us-east migrated and swapped onto git:98e0c9c51f20 at 23:11:14,
# while eu-west's index build was still running; it was cancelled at 23:12:50,
# eu-west stayed on the old code, and prod ran split across two versions for
# about four hours.
#
#   phase 1  the FIRST node of every region (in parallel across regions):
#            render, stage, install, migrate. A home node still waits for its
#            subscribers before it migrates.
#   barrier  every region's phase 1 succeeded, or nothing swaps anywhere: the
#            deploy fails and every node keeps serving the old colour.
#   phase 2  per region (in parallel): swap that first node, then roll the
#            region's remaining nodes one at a time exactly as before (their
#            migrate session finds nothing to apply).
#
# When the regions cannot be told apart (PT_DEPLOY_SEQUENTIAL=1 or a probe that
# fails), any two nodes may have different databases, so every node is prepared
# and migrated, in CP_HOSTS order, before the first one swaps. One region with
# known nodes is unchanged: its first node migrates, then the nodes roll in order.
# ── This release's browser templates, before any swap ────────────────────────
# A release that changed a browser recipe used to build its templates only once its
# leader was up, and until they were ready every create that needs the current
# recipe (a proxy, restricted CDP, request signing...) answered 503
# browser_template_unavailable: Prod b3a3f49cb 2026-12-06, 22:54:46-22:56:17, right
# after the 22:50 release. After every region migrated and before the first swap,
# each region's first node runs scripts/prebuild-browser-templates.ts from the
# staged tree with the control plane's own env (browsers/service.ts
# prebuildBrowserTemplates): the home region builds the new templates while the old
# release keeps serving on its own, and waits until they are ready; other regions
# return at once. Never fatal and bounded: a refused or failed build, Browsers off,
# or PT_PREBUILD_TIMEOUT_S (default 600) passed, and the release goes out as
# before, its keeper building after the swap. PT_DEPLOY_PREBUILD_TEMPLATES=0 skips it.
prebuild_browser_templates() {
  local h="$1" t
  [ "${PT_DEPLOY_PREBUILD_TEMPLATES:-1}" = "0" ] && { log "$h: browser template prebuild skipped (PT_DEPLOY_PREBUILD_TEMPLATES=0)"; return 0; }
  t=$(date +%s)
  log "$h: this release's browser templates, before the swap"
  ssh "$h" "sudo -n bash -s -- ${PT_PREBUILD_TIMEOUT_S:-600}" <<'PREBUILD' \
    || echo "WARNING: $h: the browser template prebuild could not run; the keeper builds after the swap"
lim="$1"; case "$lim" in ''|*[!0-9]*) lim=600 ;; esac
if ! command -v systemd-run >/dev/null 2>&1; then echo "[prebuild-browser-templates] no systemd-run here; skipped"; exit 0; fi
if [ ! -f /opt/platinum/apps/api/scripts/prebuild-browser-templates.ts ]; then echo "[prebuild-browser-templates] not in this tree; skipped"; exit 0; fi
timeout $((lim + 60)) systemd-run --wait --pipe --collect --quiet \
  -p EnvironmentFile=/etc/platinum.env -p EnvironmentFile=-/etc/platinum/node.env \
  -p WorkingDirectory=/opt/platinum/apps/api -p RuntimeMaxSec=$((lim + 30)) \
  -E PT_PREBUILD_TIMEOUT_S="$lim" -E PT_DB_SCRIPT_POOL_MAX=4 \
  /root/.bun/bin/bun scripts/prebuild-browser-templates.ts \
  || echo "[prebuild-browser-templates] ended with $?; the keeper builds after the swap"
exit 0
PREBUILD
  log "$h: browser template prebuild $(since "$t")s"
}

node_region() {   # prints "<PT_REGION>|<PT_HOME_REGION>" as the node resolves them
  ssh "$1" "sudo -n bash -s" <<'PROBE' 2>/dev/null || true
v() { val=""; for f in /etc/platinum.env /etc/platinum/node.env; do [ -r "$f" ] || continue; x=$(grep "^$1=" "$f" | tail -1 | cut -d= -f2- | tr -d "\"'"); [ -n "$x" ] && val="$x"; done; printf '%s' "$val"; }
printf '%s|%s\n' "$(v PT_REGION)" "$(v PT_HOME_REGION)"
PROBE
}

# Called by a home node before it migrates. Bounded by
# PT_DEPLOY_SUBSCRIBER_WAIT_S (default 600): past that, or when a subscriber's
# phase 1 ended without migrating, the home database migrates anyway, as the
# sequential roll always did, and says what that means.
wait_for_subscribers() {
  [ -n "$SUBSCRIBER_REGIONS" ] || return 0
  local t0 limit r pending
  t0=$(date +%s); limit="${PT_DEPLOY_SUBSCRIBER_WAIT_S:-600}"
  case "$limit" in ''|*[!0-9]*) limit=600 ;; esac
  while :; do
    pending=""
    for r in $SUBSCRIBER_REGIONS; do
      # Never this node's own region: its nodes roll after this one.
      if [ "$r" = "$NODE_REGION" ]; then continue; fi
      if [ ! -e "$BARRIER_DIR/$r.migrated" ] && [ ! -e "$BARRIER_DIR/$r.exited" ]; then pending="$pending $r"; fi
    done
    if [ -z "$pending" ]; then break; fi
    if [ "$(since "$t0")" -ge "$limit" ]; then
      echo "WARNING: subscriber region(s)$pending did not finish migrating within ${limit}s; migrating the home database anyway"
      break
    fi
    sleep 2
  done
  for r in $SUBSCRIBER_REGIONS; do
    if [ "$r" != "$NODE_REGION" ] && [ ! -e "$BARRIER_DIR/$r.migrated" ]; then
      echo "WARNING: region $r has not migrated; replication of any new GLOBAL column to it stops with an apply error until it does"
    fi
  done
  T_WAIT=$(since "$t0")
}

STATE_DIR="$(mktemp -d)"
BARRIER_DIR="$STATE_DIR"
# A run that fails leaves every node it prepared but did not swap with the new
# tree on disk under the old running process. Put the proven tree back on each
# (cp-tree.sh restore is a no-op on a node whose swap passed its gate), so the
# label, the code on disk and what a restart boots agree again. Runs after
# every region's subshell has ended, so it never races a swap.
restore_unswapped() {
  local f h
  for f in "$STATE_DIR"/*.prepared; do
    [ -e "$f" ] || continue
    h="$(cat "$f")"
    log "$h: this run did not finish; putting back the tree its serving colour runs"
    ssh "$h" "sudo -n bash -s restore" < "$REPO_ROOT/infra/cp-tree.sh" \
      || echo "✗ $h: could not put the proven tree back; cp-swap there refuses to start a colour until a deploy swaps or cp-tree.sh restore succeeds" >&2
  done
}
on_exit() {
  local rc=$?
  if [ "$rc" != 0 ]; then restore_unswapped; fi
  rm -rf "$STATE_DIR"
}
trap on_exit EXIT

REGIONS=""            # distinct regions, first-seen order
N_REGIONS=0
SUBSCRIBER_REGIONS="" # regions whose nodes name another region as home
NODE_REGIONS=()       # per CP_HOSTS index
NODE_ROLES=()
PARALLEL=0
KNOWN=0               # every node's region was read
if [ "${#CP_HOSTS[@]}" -gt 1 ] && [ "${PT_DEPLOY_SEQUENTIAL:-0}" != "1" ]; then
  PARALLEL=1; KNOWN=1
  for i in "${!CP_HOSTS[@]}"; do
    probe="$(node_region "${CP_HOSTS[$i]}")"
    region="${probe%%|*}"; home="${probe#*|}"
    if ! printf '%s' "$region" | grep -qE '^[a-z0-9-]+$'; then
      log "could not read ${CP_HOSTS[$i]}'s region; rolling every node sequentially"
      PARALLEL=0; KNOWN=0
      break
    fi
    role=home
    if [ -n "$home" ] && [ "$home" != "$region" ]; then role=subscriber; fi
    NODE_REGIONS[i]="$region"
    NODE_ROLES[i]="$role"
    case " $REGIONS " in *" $region "*) ;; *) REGIONS="${REGIONS:+$REGIONS }$region"; N_REGIONS=$((N_REGIONS + 1)) ;; esac
    if [ "$role" = subscriber ]; then
      case " $SUBSCRIBER_REGIONS " in *" $region "*) ;; *) SUBSCRIBER_REGIONS="${SUBSCRIBER_REGIONS:+$SUBSCRIBER_REGIONS }$region" ;; esac
    fi
  done
  if [ "$N_REGIONS" -lt 2 ]; then PARALLEL=0; fi
fi

# A node's migration group: its region when every region is known, else the node
# itself (nothing says two nodes share a database). The group's first node, in
# CP_HOSTS order, is the one that migrates in phase 1.
GROUPS_ORDER=""
NODE_GROUP=()
for i in "${!CP_HOSTS[@]}"; do
  if [ "$KNOWN" = 1 ]; then g="${NODE_REGIONS[i]}"; else g="node$i"; fi
  NODE_GROUP[i]="$g"
  case " $GROUPS_ORDER " in *" $g "*) ;; *) GROUPS_ORDER="${GROUPS_ORDER:+$GROUPS_ORDER }$g" ;; esac
done
group_leader() { local i; for i in "${!CP_HOSTS[@]}"; do if [ "${NODE_GROUP[i]}" = "$1" ]; then echo "$i"; return; fi; done; }
# Phase 2 of one group: swap its first node, then roll the rest end to end.
roll_group() {
  local g="$1" lead i
  lead="$(group_leader "$g")"
  swap_node "${CP_HOSTS[$lead]}"
  for i in "${!CP_HOSTS[@]}"; do
    if [ "${NODE_GROUP[i]}" != "$g" ] || [ "$i" = "$lead" ]; then continue; fi
    deploy_node "${CP_HOSTS[$i]}"
  done
}

if [ "$PARALLEL" = 1 ]; then
  log "regions roll in parallel: $REGIONS${SUBSCRIBER_REGIONS:+ (subscribers migrate first: $SUBSCRIBER_REGIONS)}"
  log "phase 1: migrate every region's database before any region swaps"
  pids=""
  for r in $REGIONS; do
    # set -e ends the subshell at the first failure; its EXIT trap records the
    # result and releases a home node waiting on this region.
    (
      trap 'echo "$?" > "$BARRIER_DIR/$r.rc"; : > "$BARRIER_DIR/$r.exited"' EXIT
      lead="$(group_leader "$r")"
      prepare_node "${CP_HOSTS[$lead]}" "$r" "${NODE_ROLES[lead]}"
    ) 2>&1 | awk -v p="[$r] " '{ print p $0; fflush() }' &
    pids="$pids $!"
  done
  for p in $pids; do wait "$p" || true; done
  failed=""
  for r in $REGIONS; do
    if [ "$(cat "$BARRIER_DIR/$r.rc" 2>/dev/null)" != "0" ]; then failed="$failed $r"; fi
  done
  if [ -n "$failed" ]; then
    echo "✗ deploy failed in region(s):$failed before migrating (see the [region] lines above)." >&2
    echo "  NO region was swapped: every node still serves its old colour. A region that did migrate" >&2
    echo "  holds only additive (expand-only) changes, which the old code tolerates." >&2
    exit 1
  fi
  ok "every region migrated ($REGIONS); swapping"
  for r in $REGIONS; do prebuild_browser_templates "${CP_HOSTS[$(group_leader "$r")]}"; done
  log "phase 2: swap"
  pids=""
  for r in $REGIONS; do
    (
      trap 'echo "$?" > "$BARRIER_DIR/$r.swap.rc"' EXIT
      roll_group "$r"
    ) 2>&1 | awk -v p="[$r] " '{ print p $0; fflush() }' &
    pids="$pids $!"
  done
  for p in $pids; do wait "$p" || true; done
  failed=""
  for r in $REGIONS; do
    if [ "$(cat "$BARRIER_DIR/$r.swap.rc" 2>/dev/null)" != "0" ]; then failed="$failed $r"; fi
  done
  if [ -n "$failed" ]; then
    echo "✗ deploy failed in region(s):$failed (see the [region] lines above)" >&2
    exit 1
  fi
else
  # Sequential: set -e stops at the first failure, and nothing has swapped yet
  # while any group is still migrating.
  for g in $GROUPS_ORDER; do
    lead="$(group_leader "$g")"
    prepare_node "${CP_HOSTS[$lead]}"
  done
  if [ "$(printf '%s\n' $GROUPS_ORDER | wc -l | tr -d ' ')" -gt 1 ]; then
    ok "every node's database migrated; swapping"
  fi
  for g in $GROUPS_ORDER; do prebuild_browser_templates "${CP_HOSTS[$(group_leader "$g")]}"; done
  for g in $GROUPS_ORDER; do roll_group "$g"; done
fi

# 4. Verify the bundle endpoint reports the new version. Best-effort ONLY — the
# swap already succeeded above; a flaky probe here must NOT fail the deploy.
# `|| true` keeps `set -e`/pipefail from aborting when the grep finds nothing
# (CDN timing / transient) — the swap's own health gate is the real gate.
log "verifying"
# Actual probe — assume api.platinum.dev since that's where CP serves
SEEN=$(curl -sS -I "https://api.platinum.dev/install/source.tar.gz?token=invalid" 2>&1 | grep -i x-platinum-version | awk '{print $2}' | tr -d '\r' || true)
if [ -n "$SEEN" ]; then
  ok "x-platinum-version header reports: $SEEN"
else
  echo "  (couldn't probe — auth required, but CP should now be on $VERSION)"
fi
