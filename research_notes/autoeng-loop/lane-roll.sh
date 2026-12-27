#!/usr/bin/env bash
# lane-roll.sh — put the giga load lane on ONE exact commit, everywhere (load-lane.md).
#
#   research_notes/autoeng-loop/lane-roll.sh <sha> [--proof | --prepare]
#
#   <sha>    normally the prod head: git fetch gh prod && git rev-parse gh/prod
#   --proof  after the roll, still under the same lock: giga correctness (light, --parallel 4)
#            and ch_round.py --lane (3 local + 2 remote resumes per host, 0 SIGSYS)
#   --prepare  steps 1-3 only: build, verify and keep the bundle locally; the lane is not touched
#
# What it does, in this order:
#   laptop  1. builds the host binaries at <sha> exactly as prod does (infra/build-host-binaries.sh:
#              docker golang:1.22, CGO_ENABLED=0, -ldflags "-s -w -X main.agentVersion=git:<sha12>")
#              and refuses a binary whose stamp is not git:<sha12>
#           2. copies prod's Cloud Hypervisor off one prod host (scp, a read) and refuses it unless its
#              sha256 starts with $CH_WANT (unset: the hash installed on that host, read over ssh) and
#              it carries every deploy-ch.sh patch marker
#           3. reads prod's capacity/limit config (BEGIN READ ONLY ... ROLLBACK)
#           4. uploads the bundle to the bench CP and starts remote.sh there as a transient unit,
#              inside ONE lane-run hold of /run/giga-lane.lock, then follows its log
#   bench   5. lane CP: rsync the tree into /opt/platinum (node_modules, dist protected), host binaries
#              into /opt/platinum/dist, bun install --frozen-lockfile with the pinned Bun, drizzle
#              migrate, every apps/api/migrations/2026-*.sql not yet in the ledger
#              /etc/platinum/lane-hand-migrations.ledger (never bauth_cutover.sql), PT_SOURCE_VERSION,
#              restart platinum-lane-cp, gate on GET / sourceVersion and /health 200
#           6. config parity: every prod limits.* placement.* overcommit.* create.* backup.* key
#              (not limits.org_overrides, not placement.regions) PUT on CP loopback where it differs
#           7. hosts, one at a time: infra/deploy-ch.sh patched (prod's CH), infra/deploy-hosts.sh
#              (source, host-agent, invm-agent, pt-ka, pt-volfs, units, edge, health-gated restart),
#              deploy-ch.sh verify, then gate on the binaries on disk and on the lane CP's hosts row
#              (ready, agent_version git:<sha12>, fresh heartbeat)
#
# Needs: docker; ~/.ssh/pt_bench_ed25519 (bench CP); ~/.ssh/platinum_prod_ed25519 (prod, READ only:
# one scp and one read-only query). The lane keys never leave the bench CP. No secret is printed or
# put in argv: the DB URL becomes PG* env vars, the admin token reaches curl on stdin.
#
# A PR head (pr-dynamic.py) is code nobody has merged, so two knobs keep it away from secrets:
#   BUILD_WITH=<file>  the host binaries are built by this trusted copy of infra/build-host-binaries.sh
#                      (main's), not by the head's own script, which would run on this laptop beside
#                      the prod SSH key and the gh login. The tree is a git archive, not a worktree, so
#                      no hook the head ships (core.hooksPath is the tracked .githooks) runs either.
#   RUN_AS=giga-pr     the bench side (remote.sh, which runs the head's infra/deploy-ch.sh and
#                      deploy-hosts.sh) runs as that unprivileged user with its lane-only keys from
#                      /etc/giga-pr, never as root beside /etc/giga's prod and staging keys. Its work dir
#                      is /var/lib/giga-pr-roll/<sha12> (a root-owned parent it cannot write).
#
# LEDGER_SEED=<file> adopts a CP whose dated SQL was applied without a ledger: the file ("<sha256> <name>"
# lines) becomes /etc/platinum/lane-hand-migrations.ledger, only if the CP has no ledger yet.
#
# A dropped laptop session does not cut a roll in half: the work is the unit lane-roll-<sha12> on the
# bench CP. Re-follow it with
#   ssh -i ~/.ssh/pt_bench_ed25519 root@78.232.61.137 tail -F /root/lane-roll/<sha12>/roll.log
# and read /root/lane-roll/<sha12>/status for the verdict. The lock is lane-run's: it is released
# when the unit ends, however it ends.
set -euo pipefail

REV=""; PROOF=0; PREPARE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --proof) PROOF=1 ;;
    --prepare) PREPARE=1 ;;
    -h|--help) sed -n '2,40p' "$0"; exit 0 ;;
    -*) echo "unknown flag: $1" >&2; exit 2 ;;
    *) REV=$1 ;;
  esac
  shift
done
[ -n "$REV" ] || { sed -n '2,10p' "$0"; exit 2; }

HERE=$(cd "$(dirname "$0")" && pwd)
# LANE_REPO: the git repository holding <sha> (the bench worker's mirror); default: the one this script is in.
REPO=${LANE_REPO:-$(git -C "$HERE" rev-parse --show-toplevel)}
SHA=$(git -C "$REPO" rev-parse --verify "${REV}^{commit}")
SHA12=${SHA:0:12}

BENCH=${BENCH:-root@78.232.61.137}
BENCH_KEY=${BENCH_KEY:-$HOME/.ssh/pt_bench_ed25519}
PROD_KEY=${PROD_KEY:-$HOME/.ssh/platinum_prod_ed25519}
PROD_CP=${PROD_CP:-ubuntu@51.158.243.127}
PROD_CH_HOST=${PROD_CH_HOST:-ubuntu@51.158.248.121}   # any prod host already on the patched CH
CH_WANT=${CH_WANT:-}   # sha256 prefix the CH must have; unset = what $PROD_CH_HOST runs now (a pinned
                       # default went stale: 34667cc23b8a refused prod's d50411522d11 on 2026-11-05)
LOCK_WAIT=${LOCK_WAIT:-3600}
# giga on the bench CP that --proof runs (the pre-prod gate passes the copy it staged from its own commit)
GIGA_DIR=${GIGA_DIR:-/opt/giga}
# A script on the bench CP that runs right after a PASSING roll, inside the SAME lane-run hold
# (the pre-prod gate's latency + heavy/destructive tiers): no other lane user can roll the lane
# between the roll and those steps. Empty: nothing more runs.
LANE_STEPS=${LANE_STEPS:-}
case "$LANE_STEPS" in ''|/*) ;; *) echo "LANE_STEPS must be an absolute path on the bench CP" >&2; exit 2 ;; esac
case "$LANE_STEPS" in *[!A-Za-z0-9/._-]*) echo "LANE_STEPS: letters, digits and / . _ - only" >&2; exit 2 ;; esac
case "$GIGA_DIR" in /*) ;; *) echo "GIGA_DIR must be an absolute path on the bench CP" >&2; exit 2 ;; esac
case "$GIGA_DIR" in *[!A-Za-z0-9/._-]*) echo "GIGA_DIR: letters, digits and / . _ - only" >&2; exit 2 ;; esac
PROD_REMOTE=${PROD_REMOTE:-gh}
BUILD_WITH=${BUILD_WITH:-}
RUN_AS=${RUN_AS:-}
# The bench worker (pr-dynamic-worker.py, --prepare on the bench CP itself):
#   BUILD_NATIVE_AS=<user>  build the host binaries natively as that unprivileged user (the bench has no
#                           docker), with the same go build lines as infra/build-host-binaries.sh
#   PROD_SNAPSHOT=<dir>     prod's CH, guest kernel, boot env and parity config from the snapshot the
#                           release gate leaves on the bench (no prod credential on the bench CP)
BUILD_NATIVE_AS=${BUILD_NATIVE_AS:-}
PROD_SNAPSHOT=${PROD_SNAPSHOT:-}
case "$BUILD_NATIVE_AS" in ''|giga-pr) ;; *) echo "BUILD_NATIVE_AS: only giga-pr" >&2; exit 2 ;; esac
if [ -n "$PROD_SNAPSHOT" ]; then
  for f in cloud-hypervisor ch.sha256 boot.env prod-config.tsv; do
    [ -s "$PROD_SNAPSHOT/$f" ] || { echo "PROD_SNAPSHOT: $PROD_SNAPSHOT/$f missing" >&2; exit 2; }
  done
  CH_BIN=$PROD_SNAPSHOT/cloud-hypervisor; CH_WANT=$(cut -c1-12 "$PROD_SNAPSHOT/ch.sha256")
fi
case "$RUN_AS" in ''|giga-pr) ;; *) echo "RUN_AS: only giga-pr (the bench user with lane-only keys)" >&2; exit 2 ;; esac
[ -z "$BUILD_WITH" ] || [ -s "$BUILD_WITH" ] || { echo "BUILD_WITH=$BUILD_WITH is not a file" >&2; exit 2; }

log() { printf '\033[36m▶ %s\033[0m\n' "$*"; }
die() { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }
SSHO=(-o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=8)
# BENCH=local: this script runs ON the bench CP (the release gate's bench worker): the same commands, run
# here, and the uploads are copies.
if [ "$BENCH" = local ]; then
  bench() { bash -c "$*"; }
  # A copy onto itself (the evidence dir is the run dir here) is skipped, not an error under set -e.
  bput() { local dst=${*: -1} f; for f in "${@:1:$#-1}"; do
    [ "$f" -ef "$dst" ] || { [ -d "$dst" ] && [ "$f" -ef "$dst/${f##*/}" ]; } || cp "$f" "$dst"; done; }
else
  bench() { ssh -i "$BENCH_KEY" "${SSHO[@]}" "$BENCH" "$@"; }
  bput() { local dst=${*: -1}; scp -q -i "$BENCH_KEY" "${SSHO[@]}" "${@:1:$#-1}" "$BENCH:$dst"; }
fi
first_stamp() { strings "$1" | grep -oE 'git:[0-9a-f]{12}(-dirty)?' | awk 'NR == 1 { f = $0 } END { print f }'; }
sha256() { shasum -a 256 "$1" 2>/dev/null | cut -c1-64 || sha256sum "$1" | cut -c1-64; }

prod_head=$(git -C "$REPO" ls-remote "$PROD_REMOTE" refs/heads/prod 2>/dev/null | cut -f1 || true)
if [ -n "$prod_head" ] && [ "$prod_head" != "$SHA" ]; then
  log "note: $SHA12 is not the prod head (${prod_head:0:12}); rolling it anyway"
fi
log "lane roll to git:$SHA12 ($(git -C "$REPO" log -1 --format=%s "$SHA" | cut -c1-90))"

WORK=$(mktemp -d "${TMPDIR:-/tmp}/lane-roll.XXXXXX")
PREPARED=0
cleanup() {
  # --prepare keeps WORK (the bundle is in it) only when the bundle was prepared: a failed build on the
  # bench worker left ~120 MB a time on a 36 GB disk.
  [ "$PREPARE" = 1 ] && [ "$PREPARED" = 1 ] || rm -rf "$WORK"
}
trap cleanup EXIT
B="$WORK/bundle"; mkdir -p "$B/dist"

# 1. host binaries at exactly <sha>. A git archive, not a worktree: a checkout runs the tree's own hooks.
mkdir -p "$WORK/tree"
git -C "$REPO" archive --format=tar "$SHA" -- . ':(exclude)research_notes' | tar -x -C "$WORK/tree"
if [ -n "$BUILD_WITH" ]; then
  cp "$BUILD_WITH" "$WORK/tree/infra/build-host-binaries.sh"
  log "build script: $BUILD_WITH (trusted), not the head's own"
fi
if [ -n "$BUILD_NATIVE_AS" ]; then
  # The head's tree is the user's; only its Go and C sources are compiled (CGO off: go build runs none
  # of them), its Makefile for pt-volfs runs as that user. No script of the head runs here.
  chmod 711 "$WORK"   # mktemp -d is 0700: the user must reach its tree, and only its tree
  chown -R "$BUILD_NATIVE_AS:$BUILD_NATIVE_AS" "$WORK/tree"
  # pt-volfs links libext2fs statically, and this machine's (Ubuntu 24.04, e2fsprogs 1.47.0) lacks what
  # its source calls (ext2fs_set_dtime): the release gate's own pt-volfs build (docker, debian trixie)
  # is used when the head's pt-volfs source tree is the one it was built from.
  volfs_tree=$(git -C "$REPO" rev-parse "$SHA:hosts/host-agent/cmd/pt-volfs" 2>/dev/null || true)
  volfs_from_snapshot=0
  if [ -n "$PROD_SNAPSHOT" ] && [ -s "$PROD_SNAPSHOT/pt-volfs" ] && [ -n "$volfs_tree" ] \
     && [ "$volfs_tree" = "$(cat "$PROD_SNAPSHOT/pt-volfs.tree" 2>/dev/null)" ]; then volfs_from_snapshot=1; fi
  # A changed pt-volfs source is compiled in debian trixie (infra/build-host-binaries.sh's image) under
  # podman, as nobody, with no network and the source read-only: only main.c and the Makefile go in.
  # 2026-11-09 on the bench: byte-identical to the gate's docker build, 2.4 s. The builder image is
  # this script's own (trusted) recipe, made once.
  volfs_podman=0
  if [ "$volfs_from_snapshot" != 1 ] && command -v podman >/dev/null; then
    if ! podman image exists localhost/pt-volfs-builder:trixie; then
      ctx=$(mktemp -d); printf '%s\n' 'FROM docker.io/library/debian:trixie-slim' \
        'RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends gcc make libc6-dev libext2fs-dev >/dev/null && rm -rf /var/lib/apt/lists/*' > "$ctx/Containerfile"
      podman build -q -t localhost/pt-volfs-builder:trixie "$ctx" >/dev/null || log "note: the pt-volfs builder image could not be made"
      rm -rf "$ctx"
    fi
    podman image exists localhost/pt-volfs-builder:trixie && volfs_podman=1
  fi
  runuser -u "$BUILD_NATIVE_AS" -- env -i PATH=/usr/local/go/bin:/usr/bin:/bin HOME="$(getent passwd "$BUILD_NATIVE_AS" | cut -d: -f6)" \
    GOTOOLCHAIN=auto CGO_ENABLED=0 GOOS=linux GOARCH=amd64 VERSION="git:$SHA12" VOLFS_SKIP="$(( volfs_from_snapshot || volfs_podman ))" bash -c '
    set -euo pipefail; cd "$1"; mkdir -p dist; D=$PWD/dist
    (cd hosts/host-agent && go build -buildvcs=false -ldflags="-s -w -X main.agentVersion=$VERSION" -o "$D/host-agent" ./cmd/host-agent)
    (cd hosts/host-agent && go build -buildvcs=false -ldflags="-s -w -X main.agentVersion=$VERSION" -o "$D/cache-agent" ./cmd/cache-agent)
    (cd hosts/invm-agent && go build -buildvcs=false -ldflags="-s -w" -o "$D/invm-agent" ./cmd/invm-agent)
    (cd hosts/pt-ka && go build -buildvcs=false -ldflags="-s -w" -o "$D/pt-ka" .)
    if [ -d hosts/sharedfs/cmd/sharedfs ]; then
      (cd hosts/sharedfs && go build -buildvcs=false -ldflags="-s -w -X main.version=$VERSION" -o "$D/pt-sharedfs" ./cmd/sharedfs)
    fi
    if [ "$VOLFS_SKIP" != 1 ]; then
      t=$(mktemp -d); cp hosts/host-agent/cmd/pt-volfs/main.c hosts/host-agent/cmd/pt-volfs/Makefile "$t/"
      make -s -C "$t" OUT="$D/pt-volfs"; rm -rf "$t"
    fi
    echo "built natively as $(id -un)"' _ "$WORK/tree" | tail -1
  if [ "$volfs_from_snapshot" = 1 ]; then
    cp "$PROD_SNAPSHOT/pt-volfs" "$WORK/tree/dist/pt-volfs"
    log "pt-volfs: the release gate's build (source tree ${volfs_tree:0:12} unchanged)"
  elif [ "$volfs_podman" = 1 ]; then
    vo=$(mktemp -d); chmod 777 "$vo"
    podman run --rm --network=none --user 65534:65534 -v "$WORK/tree/hosts/host-agent/cmd/pt-volfs:/src:ro" -v "$vo:/out" \
      localhost/pt-volfs-builder:trixie sh -ec 'cp /src/main.c /src/Makefile /tmp/ && cd /tmp && make -s OUT=/out/pt-volfs' \
      || die "pt-volfs did not build in the trixie builder"
    install -m 755 "$vo/pt-volfs" "$WORK/tree/dist/pt-volfs"; rm -rf "$vo"
    log "pt-volfs: built in debian trixie under podman (source tree ${volfs_tree:0:12})"
  fi
else
  ( cd "$WORK/tree" && VERSION=git:$SHA12 bash infra/build-host-binaries.sh ) | tail -1
fi
for bin in host-agent cache-agent invm-agent pt-ka pt-volfs; do
  [ -s "$WORK/tree/dist/$bin" ] || die "build left no dist/$bin"
  cp "$WORK/tree/dist/$bin" "$B/dist/$bin"
done
# pt-sharedfs: the shared-volume client (deploy-hosts.sh stages dist/pt-sharedfs onto each host) and metad (the
# lane CP runs it, remote.sh), both of this commit, so a PR's sharedfs change is what its lane run tests.
# A tree from before shared volumes (no source, or a deploy-hosts.sh that stages none) ships none.
if [ -d "$WORK/tree/hosts/sharedfs/cmd/sharedfs" ] && grep -q 'pt-staging/dist/pt-sharedfs' "$WORK/tree/infra/deploy-hosts.sh"; then
  [ -s "$WORK/tree/dist/pt-sharedfs" ] || die "build left no dist/pt-sharedfs"
  cp "$WORK/tree/dist/pt-sharedfs" "$B/dist/pt-sharedfs"
fi
stamp=$(first_stamp "$B/dist/host-agent" || true)
[ "$stamp" = "git:$SHA12" ] || die "dist/host-agent is stamped '${stamp:-none}', not git:$SHA12"
file "$B/dist/host-agent" | grep -q 'ELF.*x86-64' || die "dist/host-agent is not linux/amd64"
log "host-agent built: $stamp"

# 2. prod's Cloud Hypervisor (a read: scp of the installed binary)
if [ -z "$CH_WANT" ]; then
  [ -z "${CH_BIN:-}" ] || die "CH_BIN=$CH_BIN needs CH_WANT (the sha256 prefix that build must have)"
  CH_WANT=$(ssh -i "$PROD_KEY" "${SSHO[@]}" "$PROD_CH_HOST" 'sha256sum /usr/local/bin/cloud-hypervisor' | cut -c1-12)
  case "$CH_WANT" in [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) ;;
    *) die "cannot read the CH hash installed on $PROD_CH_HOST (got '${CH_WANT}')" ;; esac
  log "prod CH on $PROD_CH_HOST: $CH_WANT"
fi
if [ -n "${CH_BIN:-}" ]; then cp "$CH_BIN" "$B/cloud-hypervisor"
else scp -q -i "$PROD_KEY" "${SSHO[@]}" "$PROD_CH_HOST:/usr/local/bin/cloud-hypervisor" "$B/cloud-hypervisor"; fi
ch_sha=$(sha256 "$B/cloud-hypervisor")
case "$ch_sha" in "$CH_WANT"*) ;; *) die "CH from ${CH_BIN:-$PROD_CH_HOST} is ${ch_sha:0:12}, wanted $CH_WANT" ;; esac
require=$(sed -n 's/^REQUIRE="\${PT_CH_REQUIRE:-\(.*\)}"$/\1/p' "$WORK/tree/infra/deploy-ch.sh")
[ -n "$require" ] || die "cannot read the CH patch markers from infra/deploy-ch.sh"
rest=$require
while [ -n "$rest" ]; do
  m=${rest%%|*}; [ "$m" = "$rest" ] && rest="" || rest=${rest#*|}
  [ -z "$m" ] || grep -aqF -- "$m" "$B/cloud-hypervisor" || die "CH ${ch_sha:0:12} lacks patch marker '$m'"
done
printf '%s\n' "$ch_sha" > "$B/ch.sha256"
log "CH ${ch_sha:0:12}: every patch marker present"

# 2b. prod's guest boot path (reads): the PT_GUEST_* / PT_TEMPLATE_COMPACTION lines of a prod host's
# host.env and the guest vmlinux it boots. The gate's parity table (preprod-gate.sh 3b) showed the
# lane booting the stock Ubuntu kernel without THP or the cmdline trims, the very gap that made prod's
# node-7 200 ms slower on 2026-11-04: a lane that differs there cannot see a regression there.
if [ -n "$PROD_SNAPSHOT" ]; then
  cp "$PROD_SNAPSHOT/boot.env" "$B/boot.env"
  if [ -s "$PROD_SNAPSHOT/vmlinux" ]; then cp "$PROD_SNAPSHOT/vmlinux" "$B/vmlinux"; else : > "$B/vmlinux"; fi
  log "prod snapshot: $PROD_SNAPSHOT (taken $(cat "$PROD_SNAPSHOT/taken_at" 2>/dev/null || echo '?'))"
else
ssh -i "$PROD_KEY" "${SSHO[@]}" "$PROD_CH_HOST" \
  'sudo -n grep -hE "^(PT_GUEST_[A-Z_]+|PT_TEMPLATE_COMPACTION|PT_LIVE_RESIZE[A-Z_]*)=" /etc/platinum/host.env' > "$B/boot.env" || : > "$B/boot.env"
ssh -i "$PROD_KEY" "${SSHO[@]}" "$PROD_CH_HOST" 'sudo -n cat /var/platinum/data/templates/_kernel/vmlinux' > "$B/vmlinux" || : > "$B/vmlinux"
fi
if [ -s "$B/vmlinux" ] && ! grep -aq 'Linux version 6\.' "$B/vmlinux"; then die "prod's guest vmlinux does not read as a Linux kernel"; fi
log "prod boot path: $(wc -l < "$B/boot.env" | tr -d ' ') host.env keys, guest vmlinux $( [ -s "$B/vmlinux" ] && sha256 "$B/vmlinux" | cut -c1-12 || echo none)"

# 3. prod's capacity and limit config, read-only
if [ -n "$PROD_SNAPSHOT" ]; then cp "$PROD_SNAPSHOT/prod-config.tsv" "$B/prod-config.tsv"; else
ssh -i "$PROD_KEY" "${SSHO[@]}" "$PROD_CP" \
  'sudo -n bash -c "set -a; . /etc/platinum.env; set +a; psql \"\$DATABASE_URL\" -X -q -At -v ON_ERROR_STOP=1"' \
  > "$B/prod-config.tsv" <<'SQL'
BEGIN READ ONLY;
SELECT key || E'\t' || value::text FROM app_config
 WHERE (key LIKE 'limits.%' OR key LIKE 'placement.%' OR key LIKE 'overcommit.%'
        OR key LIKE 'create.%' OR key LIKE 'backup.%'
        -- product switches a feature PR's dynamic test needs on the lane as prod has them: the lane's
        -- root-volume default (off) refused #3097's root_disk check with 404 while prod has it on
        OR key IN ('flags.vol_root_volume_enabled'))
   AND key NOT IN ('limits.org_overrides', 'placement.regions')
 ORDER BY key;
ROLLBACK;
SQL
fi
[ -s "$B/prod-config.tsv" ] || die "prod config read returned nothing"
log "prod config: $(wc -l < "$B/prod-config.tsv" | tr -d ' ') parity keys read"

# 4. bundle → bench CP, run under the lane lock
# research_notes/ is ~2/3 of the archive (210 MB of 328 MB at eb1833516) and nothing on the lane
# reads it; the rest is compressed. It goes up from a laptop: 328 MB took ~20 min per gate.
git -C "$REPO" archive --format=tar "$SHA" -- . \
  ':(exclude)apps/api/.env.dev' ':(exclude)apps/api/.env.staging' ':(exclude)apps/api/.env.prod' \
  ':(exclude)research_notes' | zstd -q -T0 -3 > "$B/tree.tar.zst"
log "tree: $(( $(wc -c < "$B/tree.tar.zst") / 1048576 )) MB compressed"
cp "$HERE/ch_round.py" "$B/ch_round.py"
if [ -n "${LEDGER_SEED:-}" ]; then cp "$LEDGER_SEED" "$B/ledger.seed"; else : > "$B/ledger.seed"; fi
cat > "$B/remote.sh" <<'REMOTE'
#!/bin/bash
# Runs on the bench CP, inside lane-run (the lane lock is held for all of it). Written by lane-roll.sh.
set -euo pipefail
# The CP serves git:<sha12> like prod: the CP-served host installer only accepts a bundle whose
# host-agent stamp (git:<sha12>) equals SOURCE_VERSION, and the PR benchmark accepts it (#2054).
SHA=$1; PROOF=${2:-0}; GIGA=${3:-/opt/giga}; STEPS=${4:-}; SHA12=${SHA:0:12}; WANT=git:$SHA12; CP_WANT=$WANT
D=$(cd "$(dirname "$0")" && pwd)
LANE_CP=root@78.232.61.154; CP_URL=http://78.232.61.154:3000; LANE_HOSTS=(62.210.216.178 62.210.216.164)
# RUN_AS (lane-roll.sh): an unprivileged user's lane-only key copies, and its own output dir.
K=${PT_LANE_KEYS:-/root/.ssh}; CP_KEY=$K/lane_cp_ed25519; HOST_KEY=$K/lane_hosts_ed25519
GOUT=${PT_GIGA_OUT:-/var/lib/giga}
SSHO=(-o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=40)
log() { printf '[%s] %s\n' "$(date -u +%T)" "$*"; }
die() { log "FAIL: $*"; echo "FAIL $*" > "$D/status"; exit 1; }
trap 'rc=$?; if [ $rc -ne 0 ] && ! grep -q . "$D/status" 2>/dev/null; then echo "FAIL exit $rc" > "$D/status"; fi' EXIT
: > "$D/status"
cpsh() { ssh -i "$CP_KEY" "${SSHO[@]}" "$LANE_CP" "$@"; }
cpq() { cpsh /root/lane-roll-q.sh; }   # SQL on stdin → rows 'a|b|c' (lane CP DB)
log "lane roll to $WANT as $(id -un); lock: $(cat /run/giga-lane.owner 2>/dev/null)"

zstd -dqf "$D/tree.tar.zst" -o "$D/tree.tar" && rm -f "$D/tree.tar.zst"
T=$D/tree; rm -rf "$T"; mkdir -p "$T/dist"; tar -xf "$D/tree.tar" -C "$T"
for b in host-agent cache-agent invm-agent pt-ka pt-volfs; do install -m0755 "$D/dist/$b" "$T/dist/$b"; done
if [ -s "$D/dist/pt-sharedfs" ]; then install -m0755 "$D/dist/pt-sharedfs" "$T/dist/pt-sharedfs"; fi

# ── 1. control plane ────────────────────────────────────────────────────────
scp -q -i "$CP_KEY" "${SSHO[@]}" "$D/tree.tar" "$LANE_CP:/tmp/lane-roll-$SHA12.tar"
cpsh "rm -rf /tmp/lane-roll-$SHA12-dist && mkdir -p /tmp/lane-roll-$SHA12-dist"
scp -q -i "$CP_KEY" "${SSHO[@]}" "$D"/dist/* "$LANE_CP:/tmp/lane-roll-$SHA12-dist/"
scp -q -i "$CP_KEY" "${SSHO[@]}" "$D/ledger.seed" /usr/local/share/ca-certificates/lane-caddy-local.crt \
  "$LANE_CP:/tmp/lane-roll-$SHA12-dist/"
cpsh 'cat > /root/lane-roll-q.sh && chmod 700 /root/lane-roll-q.sh' <<'Q'
#!/bin/bash
# SQL on stdin against the lane CP's DB. DATABASE_URL becomes PG* env vars, never argv.
set -euo pipefail
set -a; . /etc/platinum/control-plane.env; set +a
eval "$(python3 -c '
import os, shlex, urllib.parse as u
p = u.urlparse(os.environ["DATABASE_URL"]); q = u.parse_qs(p.query)
env = {"PGHOST": p.hostname or "127.0.0.1", "PGPORT": p.port or 5432, "PGUSER": u.unquote(p.username or ""),
       "PGPASSWORD": u.unquote(p.password or ""), "PGDATABASE": p.path.lstrip("/")}
if "sslmode" in q: env["PGSSLMODE"] = q["sslmode"][0]
print("\n".join(f"export {k}={shlex.quote(str(v))}" for k, v in env.items()))')"
exec psql -X -q -At -F'|' -v ON_ERROR_STOP=1 "$@"
Q
log "cp: install, migrate, restart"
cpsh "bash -s -- $SHA" <<'CP'
set -euo pipefail
SHA=$1; SHA12=${SHA:0:12}; WANT=git:$SHA12
ENVF=/etc/platinum/control-plane.env; LEDGER=/etc/platinum/lane-hand-migrations.ledger
STAGE=/tmp/lane-roll-$SHA12
ver() { curl -s --max-time 5 http://127.0.0.1:3000/ | python3 -c 'import sys, json; print(json.load(sys.stdin).get("sourceVersion", ""))' 2>/dev/null || true; }
rm -rf "$STAGE"; mkdir -p "$STAGE"; tar -xf "$STAGE.tar" -C "$STAGE"
before=$(ver); echo "cp: was serving ${before:-unknown}"
# The Bun prod's control plane runs: deploy-bundle.sh's PT_CP_BUN_VERSION.
BUNV=$(sed -n 's/^PT_CP_BUN_VERSION="\${PT_CP_BUN_VERSION:-\([0-9.]*\)}"$/\1/p' "$STAGE/infra/deploy-bundle.sh")
[ -n "$BUNV" ] || { echo "cp: cannot read PT_CP_BUN_VERSION"; exit 1; }
BUN=/opt/bun-$BUNV/bun
if [ "$("$BUN" --version 2>/dev/null || true)" != "$BUNV" ]; then
  PT_HOST_BUN_VERSION=$BUNV PT_HOST_BUN_BUILD=auto PT_HOST_BUN_BIN=$BUN PT_HOST_BUN_MARKER=/opt/bun-$BUNV/.platinum-bun \
    bash "$STAGE/infra/scripts/install-host-bun.sh" >/dev/null
fi
[ "$("$BUN" --version)" = "$BUNV" ] || { echo "cp: $BUN is not Bun $BUNV"; exit 1; }
# Session workers are reached over the lane's HTTPS preview URLs. Give only
# the lane API the public CA already trusted by the bench running giga.
preview_ca="$STAGE-dist/lane-caddy-local.crt"
openssl verify -CAfile "$preview_ca" /var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt
install -m0644 "$preview_ca" /etc/platinum/lane-preview-ca.crt
dropins=/etc/systemd/system/platinum-lane-cp.service.d
mkdir -p "$dropins"
printf '%s\n' '[Service]' 'Environment=NODE_EXTRA_CA_CERTS=/etc/platinum/lane-preview-ca.crt' > "$dropins/90-preview-ca.conf"
if ! systemctl cat platinum-lane-cp | grep -q "^ExecStart=$BUN "; then
  sed -i "s#^ExecStart=[^ ]*bun #ExecStart=$BUN #" /etc/systemd/system/platinum-lane-cp.service
fi
systemctl daemon-reload
echo "cp: Bun $BUNV ($BUN)"
rsync -a --delete --filter 'protect node_modules' --filter 'protect dist' "$STAGE/" /opt/platinum/
mkdir -p /opt/platinum/dist
for b in host-agent cache-agent invm-agent pt-ka pt-volfs; do install -m0755 "$STAGE-dist/$b" "/opt/platinum/dist/$b"; done
if [ -s "$STAGE-dist/pt-sharedfs" ]; then install -m0755 "$STAGE-dist/pt-sharedfs" /opt/platinum/dist/pt-sharedfs; fi
cd /opt/platinum/apps/api
"$BUN" install --frozen-lockfile --force >/dev/null </dev/null
"$BUN" -e 'await import("better-auth"); await import("@better-auth/oauth-provider");' </dev/null
echo "cp: dependencies installed from the frozen lockfile; auth runtime loads"
# One lane database serves every tree. A migration an unmerged PR applied stays in its ledger, and drizzle
# decides by the newest ledger timestamp: 2026-11-13 #3263's 0185_vol_sources (1794432453603) sat above
# #3286's valid 0186 (1794429000000, after main's newest), and the migrate guard refused #3286 as "SILENTLY
# SKIPPED". So the ledger rows of migrations this tree does not have are parked aside, and this tree's
# parked rows come back. Matched by hash (sha256 of the .sql, the migrator's own key). A parked migration's
# objects stay in the schema, so unparking it when its branch rolls again is exact and its non-idempotent
# statements never re-run. Rails: the tree must yield 100+ hashes, and more than 10 rows to park refuses.
python3 - drizzle/migrations > "$STAGE.hashes" <<'PY'
import hashlib, json, os, sys
d = sys.argv[1]
for e in json.load(open(os.path.join(d, "meta", "_journal.json")))["entries"]:
    print(hashlib.sha256(open(os.path.join(d, e["tag"] + ".sql"), "rb").read()).hexdigest())
PY
[ "$(grep -cE '^[0-9a-f]{64}$' "$STAGE.hashes")" -ge 100 ] || { echo "cp: ledger: this tree's migration hashes look wrong; not touching the ledger"; exit 1; }
tree_sql() {
  echo "CREATE TABLE IF NOT EXISTS drizzle.__lane_parked (hash text PRIMARY KEY, created_at bigint, parked_at timestamptz DEFAULT now());"
  echo "CREATE TEMP TABLE lane_tree (hash text PRIMARY KEY) ON COMMIT DROP;"
  sed "s/.*/INSERT INTO lane_tree VALUES ('&') ON CONFLICT DO NOTHING;/" "$STAGE.hashes"
}
foreign=$({ echo "BEGIN;"; tree_sql
  echo "SELECT count(*) FROM drizzle.__drizzle_migrations m WHERE NOT EXISTS (SELECT 1 FROM lane_tree t WHERE t.hash = m.hash);"
  echo "COMMIT;"; } | /root/lane-roll-q.sh)
[ "$foreign" -le 10 ] || { echo "cp: ledger: $foreign rows are not in this tree; refusing to park more than 10"; exit 1; }
{ echo "BEGIN;"; tree_sql
  echo "INSERT INTO drizzle.__drizzle_migrations (hash, created_at) SELECT p.hash, p.created_at FROM drizzle.__lane_parked p JOIN lane_tree t USING (hash) WHERE NOT EXISTS (SELECT 1 FROM drizzle.__drizzle_migrations m WHERE m.hash = p.hash) RETURNING 'unparked ' || left(hash, 12) || ' @' || created_at;"
  echo "DELETE FROM drizzle.__lane_parked p USING lane_tree t WHERE p.hash = t.hash;"
  echo "WITH f AS (DELETE FROM drizzle.__drizzle_migrations m WHERE NOT EXISTS (SELECT 1 FROM lane_tree t WHERE t.hash = m.hash) RETURNING m.hash, m.created_at) INSERT INTO drizzle.__lane_parked (hash, created_at) SELECT hash, created_at FROM f ON CONFLICT (hash) DO UPDATE SET created_at = EXCLUDED.created_at, parked_at = now() RETURNING 'parked ' || left(hash, 12) || ' @' || created_at;"
  echo "COMMIT;"; } | /root/lane-roll-q.sh | sed 's/^/cp: ledger /'
n0=$(echo 'select count(*) from drizzle.__drizzle_migrations' | /root/lane-roll-q.sh)
( set -a; . "$ENVF"; set +a; PT_MIGRATE_LOCK_TIMEOUT=10s "$BUN" src/db/migrate.ts </dev/null ) 2>&1 | tail -5
n1=$(echo 'select count(*) from drizzle.__drizzle_migrations' | /root/lane-roll-q.sh)
echo "cp: drizzle migrations $n0 -> $n1"
# Hand-run SQL: every dated file whose exact bytes are not in the ledger yet. A missing ledger means
# a fresh CP: all of them. bauth_cutover.sql TRUNCATEs the identity tables and is never run.
if [ ! -e "$LEDGER" ] && [ -s "$STAGE-dist/ledger.seed" ]; then
  install -m600 "$STAGE-dist/ledger.seed" "$LEDGER"; echo "cp: ledger seeded with $(grep -c '^[0-9a-f]' "$LEDGER") already-applied files"
fi
touch "$LEDGER"; chmod 600 "$LEDGER"; applied=""
for f in /opt/platinum/apps/api/migrations/2026-*.sql; do
  b=$(basename "$f")
  case "$b" in *bauth_cutover*) continue ;; esac
  h=$(sha256sum "$f" | cut -c1-64)
  grep -qxF "$h $b" "$LEDGER" && continue
  echo "cp: apply $b"
  /root/lane-roll-q.sh < "$f" >/dev/null
  echo "$h $b" >> "$LEDGER"; applied="$applied $b"
done
echo "cp: hand-run migrations applied:${applied:- none} (ledger: $(grep -c "^[0-9a-f]" "$LEDGER" || true) files)"
echo "cp: invalid indexes: $(echo 'select count(*) from pg_index where not indisvalid' | /root/lane-roll-q.sh)"
# Shared volumes: the lane serves them while /etc/platinum/sharedfs-metad.env exists here (made once by hand: the
# store DSN of role sharedfs_metad, schema sharedfs made by the migrations above, the file API token equal to
# PT_SHAREDFS_FILES_TOKEN in $ENVF, the S3 keys and METAD_ARGS; /etc/nftables.conf lets the two lane hosts reach
# :7600 and :7601, which `ct state new drop` refuses otherwise). metad runs this commit's pt-sharedfs and unit,
# restarted after the migrations and before the CP; the hosts get PT_SHAREDFS_METAD only while it is up (roll_host).
# Remove the env file (and stop the unit) to take the lane off shared volumes: the next roll unsets the hosts.
SFS_ENV=/etc/platinum/sharedfs-metad.env; SFS_UNIT=$STAGE/infra/systemd/platinum-sharedfs-metad.service
if [ -s "$SFS_ENV" ] && [ -s "$STAGE-dist/pt-sharedfs" ] && [ -s "$SFS_UNIT" ]; then
  # Objects a later migration adds to the schema are the CP role's: re-granted each roll (idempotent).
  if [ "$(echo "select count(*) from pg_roles where rolname = 'sharedfs_metad'" | /root/lane-roll-q.sh)" = 1 ] \
     && [ "$(echo "select count(*) from pg_namespace where nspname = 'sharedfs'" | /root/lane-roll-q.sh)" = 1 ]; then
    printf '%s\n' 'GRANT USAGE ON SCHEMA sharedfs TO sharedfs_metad;' \
      'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA sharedfs TO sharedfs_metad;' \
      'GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA sharedfs TO sharedfs_metad;' | /root/lane-roll-q.sh
  fi
  install -m0755 "$STAGE-dist/pt-sharedfs" /usr/local/bin/.pt-sharedfs.new && mv -f /usr/local/bin/.pt-sharedfs.new /usr/local/bin/pt-sharedfs
  install -m0644 "$SFS_UNIT" /etc/systemd/system/platinum-sharedfs-metad.service
  systemctl daemon-reload; systemctl enable --quiet platinum-sharedfs-metad
  systemctl restart platinum-sharedfs-metad </dev/null
  s=""
  for _ in $(seq 1 30); do
    s=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:7601/stats || true)
    [ "$s" = 200 ] && break
    sleep 1
  done
  if [ "$s" != 200 ]; then
    journalctl -u platinum-sharedfs-metad -n 30 --no-pager -o cat | cut -c1-300
    echo "cp: metad NOT serving after restart (GET :7601/stats ${s:-none})"; exit 1
  fi
  echo "cp: metad $(/usr/local/bin/pt-sharedfs version 2>&1 | head -1) serving (:7600 ops, :7601 chunks, :7602 files)"
elif [ -s "$SFS_ENV" ]; then
  echo "cp: metad: this tree has no pt-sharedfs or no metad unit; metad left as it was"
fi
# The telemetry store (what is saved of apps: logs, metrics, traces): the lane has one while /etc/platinum/migrate.env
# names its owner login here (lane-store.sh makes both). The schema step runs after the migrations and before the CP,
# the telemetry process after it, as infra/deploy-bundle.sh does on prod. One difference: there a step that fails is a
# warning, here it FAILS the roll. The release's checks need the store, and one that is broken has to be seen.
TEL_OWNER=/etc/platinum/migrate.env; TEL_UNIT=/etc/systemd/system/platinum-telemetry.service; TEL=0
if grep -qE '^PT_TELEMETRY_OWNER_URL="?http' "$TEL_OWNER" 2>/dev/null; then TEL=1; fi
if [ "$TEL" = 1 ] && [ -s scripts/telemetry-migrate.ts ]; then
  timeout 120 systemd-run --wait --pipe --collect --quiet -p EnvironmentFile="$ENVF" -p EnvironmentFile="$TEL_OWNER" \
    -p WorkingDirectory=/opt/platinum/apps/api -p RuntimeMaxSec=110 "$BUN" scripts/telemetry-migrate.ts </dev/null 2>&1 | cut -c1-600 | sed 's/^/cp: /' \
    || { echo "cp: the telemetry store's schema step FAILED"; exit 1; }
elif [ "$TEL" = 1 ]; then
  echo "cp: telemetry: this tree has no schema step (scripts/telemetry-migrate.ts); the store is left as it was"
fi
sed -i '/^PT_SOURCE_VERSION=/d' "$ENVF"; echo "PT_SOURCE_VERSION=$WANT" >> "$ENVF"
echo "$WANT" > /root/lane-source-version
systemctl restart platinum-lane-cp </dev/null
v=""; h=""
for _ in $(seq 1 90); do
  v=$(ver); h=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:3000/health || true)
  [ "$v" = "$WANT" ] && [ "$h" = 200 ] && break
  sleep 2
done
if [ "$v" != "$WANT" ] || [ "$h" != 200 ]; then
  journalctl -u platinum-lane-cp -n 40 --no-pager -o cat | cut -c1-300
  echo "cp: NOT healthy on $WANT (GET / ${v:-none}, /health ${h:-none})"; exit 1
fi
echo "cp: ${before:-unknown} -> $v, /health $h"
# The telemetry process, of this tree and under the CP's own Bun, with the few settings prod's deploy gives it (the list
# is read out of this tree's deploy-bundle.sh). Then the CP itself must say that the store is proven and that the process
# answers and takes rows; a tree from before either says nothing of it, and is not asked.
if [ "$TEL" = 1 ] && [ -s scripts/telemetry.ts ] && [ -s /opt/platinum/infra/systemd/platinum-telemetry.service ]; then
  keys=$(sed -n "s/^TELEMETRY_LINES=.*grep -E '\([^']*\)'.*/\1/p" /opt/platinum/infra/deploy-bundle.sh)
  [ -n "$keys" ] || { echo "cp: cannot read the telemetry process's settings (TELEMETRY_LINES) from this tree's deploy-bundle.sh"; exit 1; }
  ( umask 077; rm -f /etc/platinum/telemetry.env; grep -E "$keys" "$ENVF" > /etc/platinum/telemetry.env )
  sed "s#^ExecStart=[^ ]*bun #ExecStart=$BUN #" /opt/platinum/infra/systemd/platinum-telemetry.service > "$TEL_UNIT"; chmod 644 "$TEL_UNIT"
  systemctl daemon-reload; systemctl enable --quiet platinum-telemetry
  systemctl restart platinum-telemetry </dev/null || true
elif [ -e "$TEL_UNIT" ]; then
  systemctl disable --now platinum-telemetry >/dev/null 2>&1 </dev/null || true
  rm -f "$TEL_UNIT" /etc/platinum/telemetry.env; systemctl daemon-reload
  echo "cp: telemetry process removed ($([ "$TEL" = 1 ] && echo "this tree has none" || echo "the lane has no store"))"
fi
if [ "$TEL" = 1 ] && [ -s scripts/telemetry-migrate.ts ]; then
  said=""
  for _ in $(seq 1 45); do
    said=$( ( set -a; . "$ENVF"; set +a; printf 'header = "Authorization: Bearer %s"\n' "$ADMIN_TOKEN" ) \
      | curl -s --max-time 5 -K - http://127.0.0.1:3000/internal/admin/runtime | python3 -c '
import json, sys
t = json.load(sys.stdin).get("telemetry")
if not t: print("the control plane says nothing of a store"); sys.exit()
wrong = [] if t.get("on") else ["it is off"]
if t.get("on") and not t.get("ready"): wrong.append("the store is not proven: %s" % t.get("reason"))
if "process" in t:
    p = t["process"] or {}
    if not p.get("reachable"): wrong.append("the process does not answer")
    elif not p.get("accepting"): wrong.append("the process takes no rows")
print("; ".join(wrong) or "ok schema %s%s" % (t.get("schema"), ", process answers" if "process" in t else ", no process in this release"))' 2>/dev/null || true)
    case "$said" in ok*) break ;; esac
    sleep 2
  done
  case "$said" in
    ok*) echo "cp: telemetry: ${said#ok }" ;;
    *) journalctl -u platinum-telemetry -n 30 --no-pager -o cat 2>/dev/null | cut -c1-300 || true
       echo "cp: the telemetry store does NOT work: ${said:-the control plane does not say (GET /internal/admin/runtime)}"; exit 1 ;;
  esac
fi
rm -rf "$STAGE" "$STAGE.tar" "$STAGE-dist"
CP
pub=$(curl -s --max-time 10 "$CP_URL/" | python3 -c 'import sys, json; print(json.load(sys.stdin).get("sourceVersion", ""))' || true)
[ "$pub" = "$CP_WANT" ] || die "public GET $CP_URL/ reports '${pub:-nothing}', not $CP_WANT"
log "cp: $CP_URL/ serves $pub"

# ── 2. config parity with prod ──────────────────────────────────────────────
scp -q -i "$CP_KEY" "${SSHO[@]}" "$D/prod-config.tsv" "$LANE_CP:/tmp/lane-roll-prod-config.tsv"
cpsh 'bash -s' <<'CFG'
set -euo pipefail
set -a; . /etc/platinum/control-plane.env; set +a
copied=0; same=0
while IFS=$'\t' read -r key _; do
  [[ "$key" =~ ^[a-z0-9_.]+$ ]] || { echo "config: refusing odd key '$key'"; exit 1; }
done < /tmp/lane-roll-prod-config.tsv
while IFS=$'\t' read -r key val; do
  [ -n "$key" ] || continue
  # Prod still stores 0 ("unlimited") in some tiers' pools. The write path refuses 0 since #2531
  # (load keeps accepting it), so the lane gets an equally unreachable number instead.
  val=$(printf '%s' "$val" | sed -E 's/("(maxTotalCpu|maxTotalRamMb|maxTotalDiskGb)": *)0([,}])/\11000000000\3/g')
  cur=$(echo "select value::text from app_config where key = '$key'" | /root/lane-roll-q.sh)
  if [ "$cur" = "$val" ]; then same=$((same + 1)); continue; fi
  printf '{"value":%s}' "$val" > /tmp/lane-roll-cfg.json
  code=$(printf 'header = "Authorization: Bearer %s"\n' "$ADMIN_TOKEN" \
    | curl -sS -K - -o /tmp/lane-roll-cfg.out -w '%{http_code}' -X PUT -H 'Content-Type: application/json' \
        --data-binary @/tmp/lane-roll-cfg.json "http://127.0.0.1:3000/internal/admin/config/$key")
  [ "$code" = 200 ] || { echo "config: PUT $key -> HTTP $code $(head -c 300 /tmp/lane-roll-cfg.out)"; exit 1; }
  echo "config: copied $key: ${cur:-<code default>} -> $(printf '%s' "$val" | cut -c1-120)"
  copied=$((copied + 1))
done < /tmp/lane-roll-prod-config.tsv
prod_keys=$(cut -f1 /tmp/lane-roll-prod-config.tsv | sed "s/.*/'&'/" | paste -sd, -)
lane_only=$(echo "select string_agg(key || '=' || left(value::text, 40), '; ' order by key) from app_config
  where (key like 'limits.%' or key like 'placement.%' or key like 'overcommit.%' or key like 'create.%' or key like 'backup.%')
    and key not in ('limits.org_overrides', 'placement.regions') and key <> all(array[$prod_keys])" | /root/lane-roll-q.sh)
echo "config: $same already equal, $copied copied; lane-only keys (left as they are): ${lane_only:-none}"
rm -f /tmp/lane-roll-cfg.json /tmp/lane-roll-cfg.out /tmp/lane-roll-prod-config.tsv
CFG

# ── 3. hosts, one at a time ─────────────────────────────────────────────────
mkdir -p "$D/bin"
# One SSH connection per host, reused by every ssh/scp of the roll (deploy-hosts.sh's too, through the
# wrappers below). The lane hosts' sshd faces internet scans and throttles new handshakes past
# MaxStartups: 2026-11-09 02:12 the bench gate's roll had its scp to .164 dropped ("drop connection #11
# from 78.232.61.137 past MaxStartups") after dozens of fresh connections; a reused one is never dropped.
{ echo "Host ${LANE_HOSTS[*]}"; echo "  User ubuntu"; echo "  IdentityFile $HOST_KEY"; echo "  IdentitiesOnly yes"
  echo "  BatchMode yes"; echo "  ConnectTimeout 15"
  echo "  ControlMaster auto"; echo "  ControlPath $D/cm-%C"; echo "  ControlPersist 900"; } > "$D/ssh_config"
printf '#!/bin/sh\nexec /usr/bin/ssh -F %s "$@"\n' "$D/ssh_config" > "$D/bin/ssh"
printf '#!/bin/sh\nexec /usr/bin/scp -F %s "$@"\n' "$D/ssh_config" > "$D/bin/scp"
chmod +x "$D/bin/ssh" "$D/bin/scp"
export PATH="$D/bin:$PATH"
# The tree is a git archive, not a checkout: never let git find an unrelated parent repository.
export GIT_CEILING_DIRECTORIES=$D
CH_SHA=$(cat "$D/ch.sha256")
want_invm=$(sha256sum "$T/dist/invm-agent" | cut -c1-12)
want_ka=$(sha256sum "$T/dist/pt-ka" | cut -c1-12)
want_vol=$(sha256sum "$T/dist/pt-volfs" | cut -c1-12)
hostrow() { echo "select id, state, agent_version, round(extract(epoch from now() - last_heartbeat)) from hosts where public_ip = '$1'" | cpq; }
# Shared volumes: the hosts name the lane CP's metad while it runs there (the CP step above), and no metad otherwise.
# An unreachable CP fails the roll: read as "no metad" it would take the hosts off shared volumes.
sfs=$(cpsh "if [ -s /etc/platinum/sharedfs-metad.env ] && systemctl is-active --quiet platinum-sharedfs-metad; then echo on; else echo off; fi") \
  || die "cannot read the lane CP's metad state"
case "$sfs" in on) SFS_METAD=${LANE_CP#*@}:7600 ;; off) SFS_METAD="" ;; *) die "lane CP metad state '$sfs'" ;; esac
log "sharedfs: hosts' PT_SHAREDFS_METAD=${SFS_METAD:-<unset>}"
# Each host's roll, in its own subshell (die ends that subshell; its FAIL line stays in $D/status).
roll_host() {
  local ip=$1
  # The master connection, opened with retries: the one handshake MaxStartups can still drop.
  for t in 1 2 3 4 5 6; do
    ssh "$ip" true 2>/dev/null && break
    [ "$t" = 6 ] && die "ssh to $ip failed 6 times (sshd MaxStartups under internet scans, or the host is down)"
    log "ssh $ip: connection $t refused or dropped; again in $((t * 5)) s"; sleep $((t * 5))
  done
  log "host $ip: before: $(hostrow "$ip"); CH $(ssh "$ip" 'sha256sum /usr/local/bin/cloud-hypervisor | cut -c1-12')"
  # prod's guest boot path, before deploy-hosts.sh restarts the agent that reads it (2b).
  if [ -s "$D/boot.env" ]; then
    scp -q "$D/boot.env" "$ip:/tmp/pt-boot.env" || die "copying the boot env to $ip failed"
    if [ -s "$D/vmlinux" ]; then scp -q "$D/vmlinux" "$ip:/tmp/pt-vmlinux" || die "copying the guest vmlinux to $ip failed"; fi
    ssh "$ip" 'sudo -n bash -s' <<'EOS' || die "applying prod's boot path on $ip failed"
set -eu
E=/etc/platinum/host.env
while IFS= read -r line; do
  k=${line%%=*}; [ -n "$k" ] || continue
  grep -v "^$k=" "$E" > "$E.pt-tmp" || true
  printf '%s\n' "$line" >> "$E.pt-tmp"
  cat "$E.pt-tmp" > "$E"; rm -f "$E.pt-tmp"
done < /tmp/pt-boot.env
K=/var/platinum/data/templates/_kernel
if [ -s /tmp/pt-vmlinux ]; then
  new=$(sha256sum /tmp/pt-vmlinux | cut -c1-12); cur=$(sha256sum "$K/vmlinux" | cut -c1-12)
  if [ "$new" != "$cur" ]; then
    [ -e "$K/vmlinux.lane-$cur" ] || cp -p "$K/vmlinux" "$K/vmlinux.lane-$cur"
    install -m 644 -o root -g root /tmp/pt-vmlinux "$K/vmlinux.swap" && mv -f "$K/vmlinux.swap" "$K/vmlinux"
  fi
fi
rm -f /tmp/pt-boot.env /tmp/pt-vmlinux
echo "boot path: $(grep -cE '^(PT_GUEST_[A-Z_]+|PT_TEMPLATE_COMPACTION|PT_LIVE_RESIZE[A-Z_]*)=' "$E") keys, vmlinux $(sha256sum "$K/vmlinux" | cut -c1-12)"
EOS
  fi
  # Before deploy-hosts.sh restarts the agent, which reads it once at start.
  ssh "$ip" "sudo -n bash -s -- '$SFS_METAD'" <<'EOS' || die "setting PT_SHAREDFS_METAD on $ip failed"
set -eu
E=/etc/platinum/host.env; v=${1:-}
cur=$(sed -n 's/^PT_SHAREDFS_METAD=//p' "$E" | tail -1)
[ "$cur" = "$v" ] && exit 0
grep -v '^PT_SHAREDFS_METAD=' "$E" > "$E.pt-tmp" || true
[ -z "$v" ] || printf 'PT_SHAREDFS_METAD=%s\n' "$v" >> "$E.pt-tmp"
cat "$E.pt-tmp" > "$E"; rm -f "$E.pt-tmp"
echo "sharedfs: PT_SHAREDFS_METAD ${cur:-<unset>} -> ${v:-<unset>}"
EOS
  if ! bash "$T/infra/deploy-ch.sh" patched "$ip" "$D/cloud-hypervisor" 2>&1 | sed 's/^/    /'; then
    die "deploy-ch.sh patched failed on $ip"
  fi
  # deploy-hosts.sh writes PT_LIVE_RESIZE* and PT_GUEST_FREE_PAGE_REPORTING from its env (the lane's GitHub
  # variables in the real roll; default off), over the boot env applied above: the gate's parity table showed the
  # lane at live resize off and free page reporting 0 while prod runs root/32/131072 and 1 (11-09), so the lane
  # could not see a regression in either boot path. They are prod's values from the boot env here.
  bv() { sed -n "s/^$1=//p" "$D/boot.env" | tail -1 | tr -d "\"'"; }
  case "$(bv PT_GUEST_FREE_PAGE_REPORTING)" in 1|on|true) fpr=on ;; *) fpr=off ;; esac
  if ! ( cd "$T" && PT_EXPECT_CONTROL_PLANE_URL=$CP_URL PT_GUEST_FREE_PAGE_REPORTING=$fpr \
         PT_LIVE_RESIZE_MODE="$(bv PT_LIVE_RESIZE)" PT_LIVE_RESIZE_MAX_CPU="$(bv PT_LIVE_RESIZE_MAX_CPU)" \
         PT_LIVE_RESIZE_MAX_RAM_MB="$(bv PT_LIVE_RESIZE_MAX_RAM_MB)" bash infra/deploy-hosts.sh "$ip" ) 2>&1 | sed 's/^/    /'; then
    die "deploy-hosts.sh failed on $ip (the gate output is above)"
  fi
  bash "$T/infra/deploy-ch.sh" verify "$ip" 2>&1 | sed 's/^/    /' || true
  got=$(ssh "$ip" "sha256sum /usr/local/bin/cloud-hypervisor | cut -c1-64
    strings /usr/local/bin/host-agent | grep -oE 'git:[0-9a-f]{12}(-dirty)?' | awk 'NR == 1 { f = \$0 } END { print f }'
    sudo -n sha256sum /var/platinum/data/builds/invm-agent /var/platinum/data/builds/pt-ka /usr/local/bin/pt-volfs | cut -c1-12" | tr '\n' ' ')
  set -- $got
  [ "$1" = "$CH_SHA" ] || die "$ip runs CH ${1:0:12}, not ${CH_SHA:0:12}"
  [ "$2" = "$WANT" ] || die "$ip has host-agent ${2:-none}, not $WANT"
  [ "$3 $4 $5" = "$want_invm $want_ka $want_vol" ] || die "$ip helper binaries $3 $4 $5 != $want_invm $want_ka $want_vol"
  if [ -s "$T/dist/pt-sharedfs" ]; then
    want_sfs=$(sha256sum "$T/dist/pt-sharedfs" | cut -c1-12)
    got_sfs=$(ssh "$ip" 'b=$(sudo -n sed -n "s/^PT_SHAREDFS_BIN=//p" /etc/platinum/host.env | tail -1)
      sudo -n sha256sum "${b:-/usr/local/bin/pt-sharedfs}" 2>/dev/null | cut -c1-12' || true)
    [ "$got_sfs" = "$want_sfs" ] || die "$ip has pt-sharedfs ${got_sfs:-none}, not $want_sfs"
  fi
  row=""
  for _ in $(seq 1 60); do
    row=$(hostrow "$ip")
    IFS='|' read -r _id st av hb <<< "$row"
    [ "$st" = ready ] && [ "$av" = "$WANT" ] && [ "${hb:-99}" -lt 20 ] && break
    sleep 3
  done
  IFS='|' read -r _id st av hb <<< "$row"
  [ "$st" = ready ] && [ "$av" = "$WANT" ] && [ "${hb:-99}" -lt 20 ] || die "$ip not ready on $WANT in the lane CP: $row"
  log "host $ip: after: $row; CH ${CH_SHA:0:12}; invm-agent $want_invm pt-ka $want_ka pt-volfs $want_vol"
}
# Both hosts at once (2026-11-16): one after the other they were ~55 s each, 1.8 of a 2 min roll, on every PR run
# and release gate (~66 rolls a day). They share nothing on this side: deploy-hosts.sh only reads the tree and
# stages into each host's own /tmp/pt-staging, and the ssh masters are per host. Each host's lines print together,
# in host order, once both are done; either failing fails the roll with that host's reason.
declare -A RPID=()
for ip in "${LANE_HOSTS[@]}"; do
  ( roll_host "$ip" ) > "$D/roll-$ip.log" 2>&1 &
  RPID[$ip]=$!
done
rfail=""
for ip in "${LANE_HOSTS[@]}"; do
  wait "${RPID[$ip]}" || rfail="${rfail:+$rfail, }$ip"
done
for ip in "${LANE_HOSTS[@]}"; do cat "$D/roll-$ip.log"; done
if [ -n "$rfail" ]; then
  why=$(sed -n 's/^FAIL //p' "$D/status" 2>/dev/null | tail -1)
  die "host roll failed on $rfail${why:+: $why}"
fi

log "lane: CP $pub; hosts: $(echo "select string_agg(public_ip || ' ' || state || ' ' || agent_version, '; ' order by public_ip) from hosts" | cpq)"
echo "PASS roll $CP_WANT" > "$D/status"

# ── 4. proof, same lock ─────────────────────────────────────────────────────
if [ "$PROOF" = 1 ]; then
  # What runs stopped mid-check left behind, swept under the lane lock, before this proof makes anything of its
  # own: with the lock held no other giga run is live, so a run older than 30 min is a leftover. 2026-12-07 the
  # gates stopped by hand had left 309 sandboxes in 12 lane orgs, 37 of them running (260 GB of the giga org's
  # 367 GB), and flow.fork_fanout_5 failed the gate on the org's RAM cap (429 org resource pool exhausted).
  # Never fatal: a failed sweep leaves the lane as it was, and the proof judges the candidate as before.
  if ( cd "$GIGA" && python3 giga.py sweep --help >/dev/null 2>&1 ); then
    log "sweep: giga leftovers older than 30 min (lane lock held)"
    ( cd "$GIGA" && timeout 600 python3 giga.py sweep --target lane --older-min 30 2>&1 | grep -vE '^swept ' | tail -3 ) \
      || log "sweep: failed (exit $?); the proof runs on the lane as it is"
  fi
  log "proof: giga correctness (light, --parallel ${PT_PROOF_PARALLEL:-4}) from $GIGA"
  gr=0
  # One proof, one file: giga --out appends, and a re-roll of the same commit (a re-gate) otherwise reads the
  # previous run's results beside its own. 2026-11-13 the re-gate of 639a6e22e carried the first gate's
  # web.cm_qr_link "skip" next to its own "pass"; a run cut short would have shown old results as current.
  rm -f "$GOUT/lane-roll-$SHA12.jsonl"
  # PT_PROOF_PARALLEL: the light proof runs 4 wide by default, the release gate too since 2026-11-16 (PR runs
  # have since 11-12: 3.2 → ~1.6 min; the gate's 2 wide took 3.6 min); the lane hosts are 32 cores / 250 GB.
  # Checks that need an org feature no prod org has run on lane org B (target lane-ns), never on the main
  # org, which keeps prod's settings. The list is report.FEATURE_ORG_CHECKS (test_report_features.py holds
  # them equal). 2026-11-15: #3260's account.capacity_refusal_hides_hosts (needs GPU access) failed every
  # PR's light suite on the main org, and a session turned GPU on there. A giga.py without --match (a tree
  # from before it) runs the old single proof.
  ORGB="${PT_ORGB_CHECKS-node_share,errors.capacity_refusal_names_resource,account.capacity_refusal_hides_hosts}"
  EXC=()
  if [ -n "$ORGB" ] && ( cd "$GIGA" && python3 giga.py run --help 2>/dev/null | grep -q -- '--match' ); then
    EXC=(--exclude "$ORGB")
  fi
  # PT_PROOF_EXCLUDE (pr-dynamic-worker, a PR run only): the checks this PR edits. They run from the PR's own
  # giga as its named checks and must pass there; main's copy of them is not this PR's test. 2026-11-21: #3594
  # changed the footer markup, main's web.cm_qr_link and web.contact_booking failed every head, and #3670 (the
  # fix to those two checks) failed main's copy in its own light proof. The release gate never sets it.
  if [ -n "${PT_PROOF_EXCLUDE:-}" ] && ( cd "$GIGA" && python3 giga.py run --help 2>/dev/null | grep -q -- '--exclude' ); then
    EXC=(--exclude "${ORGB:+$ORGB,}$PT_PROOF_EXCLUDE")
    echo "proof: leaves out the PR's own edited check(s), judged from its giga: $PT_PROOF_EXCLUDE"
  fi
  ( cd "$GIGA" && python3 giga.py run --target lane --only correctness --cost light "${EXC[@]}" --parallel "${PT_PROOF_PARALLEL:-4}" \
      --out "$GOUT/lane-roll-$SHA12.jsonl" --label "lane-roll-$SHA12" ) > "$D/giga.log" 2>&1 || gr=$?
  # ONE RE-RUN of what failed, as giga.py devwatch does and api-int does for a failed file: a light check that
  # fails and then passes at once is a flake, not the candidate. 2026-12-22: apps.release_cmd failed 4 of the last
  # 11 gates (issue #4823) and journey.user_path once on a guest egress blip ('000' from example.com), each holding
  # the release. At most PT_PROOF_RETRY_MAX (4) checks: more failures than that are not flakes. The re-run's rows
  # follow the first ones in the same file, so report.py (last row per check) judges the re-run; giga.log keeps both.
  if [ "$gr" -ne 0 ]; then
    redo=$(awk '$1=="FAIL"||$1=="ERROR"{print $2}' "$D/giga.log" | sort -u | paste -sd, -)
    nredo=$(printf '%s' "$redo" | tr ',' '\n' | grep -c . || true)
    if [ -n "$redo" ] && [ "$nredo" -le "${PT_PROOF_RETRY_MAX:-4}" ] && ( cd "$GIGA" && python3 giga.py run --help 2>/dev/null | grep -q -- '--check' ); then
      log "proof: $nredo check(s) failed; re-running them once: $redo"
      rr=0
      ( cd "$GIGA" && python3 giga.py run --target lane --only correctness --cost light --check "$redo" --parallel 1 \
          --out "$GOUT/lane-roll-$SHA12.jsonl" --label "lane-roll-$SHA12-retry" ) > "$D/giga-retry.log" 2>&1 || rr=$?
      grep -E '^(FAIL|ERROR)' "$D/giga-retry.log" | cut -c1-220 | sed 's/^/    re-run: /' || true
      if [ "$rr" -eq 0 ]; then
        log "proof: every failed check passed on its re-run (a flake, recorded in giga.log): $redo"
        gr=0
      else
        log "proof: the re-run failed too (exit $rr)"
      fi
      sed 's/^/re-run: /' "$D/giga-retry.log" >> "$D/giga.log"
    fi
  fi
  if [ "${#EXC[@]}" -gt 0 ]; then
    # Same file (giga --out appends), so the proof's light results are the whole suite. "No valid run"
    # means none of them is light: nothing to prove here, not a failure.
    ( cd "$GIGA" && python3 giga.py run --target lane-ns --only correctness --cost light --match "$ORGB" --parallel 1 \
        --out "$GOUT/lane-roll-$SHA12.jsonl" --label "lane-roll-$SHA12-orgb" ) > "$D/giga-orgb.log" 2>&1 \
      || { grep -q '^No valid run' "$D/giga-orgb.log" || gr=1; }
    cat "$D/giga-orgb.log" >> "$D/giga.log"
  fi
  grep -E '^(FAIL|ERROR)' "$D/giga.log" | cut -c1-220 | sed 's/^/    /' || true
  gsum=$(grep -E ' run [0-9T]+-[0-9a-f]+ .*pass' "$D/giga.log" | head -1 || true)
  osum=$(grep -E ' run [0-9T]+-[0-9a-f]+ .*pass' "$D/giga-orgb.log" 2>/dev/null | tail -1 || true)
  log "proof: $gsum${osum:+ · org B: ${osum#*: }}"
  log "proof: ch_round --lane (3 local + 2 remote resumes per host)"
  cr=0; python3 -I "$D/ch_round.py" --lane --local 3 --remote 2 --alive 30 --out "$D/ch_round.json" > "$D/ch_round.log" 2>&1 || cr=$?
  sed 's/^/    /' "$D/ch_round.log" | tail -8
  if [ "$gr" -ne 0 ] || [ "$cr" -ne 0 ]; then
    echo "FAIL proof $CP_WANT; giga exit $gr; ch_round exit $cr" > "$D/status"
    log "$(cat "$D/status")"
    exit 1
  fi
  echo "PASS roll $CP_WANT; giga: ${gsum#*: }; ch_round: PASS" > "$D/status"
fi
log "$(cat "$D/status")"
# Still under this lane-run hold: the caller's next steps, only after a roll that passed.
if [ -n "$STEPS" ] && grep -q '^PASS' "$D/status"; then
  log "steps (same lane hold): $STEPS"
  /bin/bash "$STEPS" || log "steps exit $?"
fi
# The build inputs are spent: ~660 MB a roll (the repo tarball and its extracted tree). On
# 2026-11-02 eight rolls left 5.3 GB of them and filled the bench CP's 36 GB disk, which
# failed every scp to it (a gate, and any other lane user). status, logs, ch_round.json stay.
rm -rf "$T" "$D/tree.tar"
REMOTE
chmod +x "$B/remote.sh"
if [ "$PREPARE" = 1 ]; then
  PREPARED=1
  log "prepared (lane untouched): $B"; ls -l "$B" "$B/dist"; exit 0
fi

# remote.sh runs over ssh inside lane-run with none of this shell's environment: the knobs it reads go in by name.
# 2026-12-06: the worker's PT_PROOF_PARALLEL=6 never reached the gate's proof, which ran 4 wide.
# HOME: the systemd-run unit below has no User=, so systemd gives it no HOME. Python and Bun fall back to the
# password database; Go does not, and has no module or build cache without it. 2026-12-14: the gate on 22ad2bdd6
# failed template.git_failure_reason_candidate with "go: module cache not found: neither GOMODCACHE nor GOPATH is set".
R=/root/lane-roll/$SHA12; RUNNER="/usr/bin/env HOME=/root PT_PROOF_PARALLEL=${PT_PROOF_PARALLEL:-4} /bin/bash $R/remote.sh"
if [ -n "$RUN_AS" ]; then
  P=/var/lib/$RUN_AS-roll; R=$P/$SHA12
  RUNNER="/usr/sbin/runuser -u $RUN_AS -- /usr/bin/env HOME=/var/lib/$RUN_AS PT_LANE_KEYS=/etc/$RUN_AS PT_GIGA_OUT=$R PT_PROOF_PARALLEL=${PT_PROOF_PARALLEL:-4} /bin/bash $R/remote.sh"
fi
bench "systemctl is-active --quiet lane-roll-$SHA12" && die "lane-roll-$SHA12 is already running on the bench CP"
if [ -n "$RUN_AS" ]; then
  # Nothing the last head left running as $RUN_AS outlives it; root builds the dir, then hands it over.
  bench "pkill -KILL -u $RUN_AS || true; install -d -m 750 -o root -g $RUN_AS $P && rm -rf $R && install -d -m 700 $R $R/dist"
else
  bench "rm -rf $R && mkdir -p $R/dist"
fi
# Prod's guest kernel (~52 MB) and Cloud Hypervisor (~5 MB) are the same files roll after roll, and
# this upload runs from a laptop: 2026-11-08 a roll's ~117 MB took 13-25 min at 80-150 KB/s (one lost
# its connection). So both go up once, into a cache on the bench keyed by their sha256, checked there
# before it is used, and each roll copies them from it. The host binaries change every commit:
# they travel as one zstd stream instead of five raw files.
CACHE=/var/lib/lane-roll-cache
bench "install -d -m 700 $CACHE && find $CACHE -type f -mtime +30 -delete"
put_cached() {   # <local file> <name in $R>: the bench's copy by content, uploaded only if it has none
  local f=$1 name=$2 h
  if [ ! -s "$f" ]; then bput "$f" "$R/$name"; return; fi
  h=$(sha256 "$f")
  if bench "test -s $CACHE/$h"; then
    log "$name ${h:0:12}: from the bench cache"
  else
    bput "$f" "$CACHE/$h.part"
    bench "echo '$h  $CACHE/$h.part' | sha256sum -c --quiet && mv $CACHE/$h.part $CACHE/$h" \
      || die "$name arrived on the bench damaged (sha256 is not $h)"
    log "$name ${h:0:12}: uploaded to the bench cache"
  fi
  bench "cp $CACHE/$h $R/$name"
}
bput "$B/tree.tar.zst" "$B/remote.sh" "$B/ch_round.py" \
  "$B/ch.sha256" "$B/prod-config.tsv" "$B/ledger.seed" "$B/boot.env" "$R/"
put_cached "$B/cloud-hypervisor" cloud-hypervisor
put_cached "$B/vmlinux" vmlinux
tar -C "$B/dist" -cf - . | zstd -q -T0 -3 | bench "zstd -dq | tar -x --no-same-owner -C $R/dist"
[ -z "$RUN_AS" ] || bench "chown -R $RUN_AS:$RUN_AS $R"
if [ -z "$RUN_AS" ] && [ -z "$PROD_SNAPSHOT" ]; then
  # The release gate's prod reads, kept for the bench worker, which holds no prod credential.
  S=/var/lib/lane-roll-cache/prod
  volfs_tree=$(git -C "$REPO" rev-parse "$SHA:hosts/host-agent/cmd/pt-volfs" 2>/dev/null || true)
  bench "install -d -m 700 $S && cp $R/cloud-hypervisor $R/ch.sha256 $R/boot.env $R/prod-config.tsv $S/ && cp $R/vmlinux $S/vmlinux \
         && cp $R/dist/pt-volfs $S/pt-volfs && echo '$volfs_tree' > $S/pt-volfs.tree && date -u +%FT%TZ > $S/taken_at" \
    || log "note: the bench's prod snapshot was not refreshed"
fi
log "bundle on $BENCH:$R; waiting for the lane lock (up to ${LOCK_WAIT}s), then rolling"
bench "systemd-run --quiet --collect --unit lane-roll-$SHA12 -p WorkingDirectory=$R \
  -p StandardOutput=append:$R/roll.log -p StandardError=append:$R/roll.log \
  /usr/local/bin/lane-run lane-roll-$SHA12 --wait $LOCK_WAIT -- $RUNNER $SHA $PROOF $GIGA_DIR $LANE_STEPS"
# Follow until the unit is over: systemd says inactive or failed. The follow is one ssh session
# held for the whole roll (20-40 min with LANE_STEPS), and a session that dropped used to end
# it there: 2026-11-04 the f3c9846a0 gate's follow ended at 23:34:55, the gate copied
# giga-full.jsonl at 23:35 and reported its last heavy check (still running, it passed) as "not
# run": Tests FAIL. The heavy run's last record and the whole destructive phase landed at
# 23:37:12. So a dropped follow is retried from the next line it had not shown, and an
# unreachable bench is never read as "over".
seen="$B/roll.followed"; : > "$seen"
for _ in $(seq 1 2880); do
  bench "pid=\$(systemctl show -p MainPID --value lane-roll-$SHA12 2>/dev/null); touch $R/roll.log
    if [ \"\${pid:-0}\" -gt 0 ]; then tail -n +$(( $(wc -l < "$seen") + 1 )) -F --pid=\$pid $R/roll.log 2>/dev/null
    else tail -n +$(( $(wc -l < "$seen") + 1 )) $R/roll.log; fi" | tee -a "$seen" || true
  state=$(bench "systemctl show -p ActiveState --value lane-roll-$SHA12" 2>/dev/null) || state=unreachable
  case "$state" in inactive|failed) break ;; esac
  log "lane-roll-$SHA12 is $state after the follow ended: following again"
  sleep 5
done
# A follow that dropped as the unit ended: the lines it had not shown.
bench "tail -n +$(( $(wc -l < "$seen") + 1 )) $R/roll.log" | tee -a "$seen" || true
st=$(bench "cat $R/status 2>/dev/null" || true)
echo "${st:-FAIL no verdict (lock wait timed out, or the unit was killed): see $R/roll.log}"
case "$st" in PASS*) exit 0 ;; *) exit 1 ;; esac
