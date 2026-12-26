#!/usr/bin/env bash
# INSTALL metad ON A FOUNDATIONDB BOX: pt-sharedfs built with -tags fdb, the
# platinum-sharedfs-metad-fdb unit and its env file. Run as root after
# install-fdb-box.sh. Idempotent. docs/internal/sharedfs-fdb-runbook.md.
#
#   infra/fdb/install-metad.sh --binary ./pt-sharedfs-fdb --private-ip 10.0.0.1 \
#       --from-env /root/sharedfs-metad.env [--cache-max 200G] [--cpus "12-15 28-31"] \
#       [--peer 10.0.0.2] [--force-env] [--start] [--fresh]
#   ... --render DIR     # write the files under DIR, touch nothing
#
# --from-env is a copy of the env file of the metad that serves the store
# today (/etc/platinum/sharedfs-metad.env on the control plane box). The new
# env keeps everything that must stay the same for the same volumes: the
# file API token, the S3 keys, and every METAD_ARGS flag (-allow, -durability,
# -s3-*, -vol-root, -gc-*, ...), and replaces what belongs to this box:
#   -kv fdb -cluster /etc/foundationdb/fdb.cluster
#   -listen/-http/-files on the private IP (7600, 7601, 7602)
#   -chunks and -files-cache on the data disk, -cache-max (the chunk cache
#   shares the disk with FoundationDB, so it must be bounded)
# and drops -peer and the Postgres settings (SFS_PG_*).
#
# --peer IP pairs this metad with the one on the other box (its private IPv4):
# METAD_ARGS gets -peer http://IP:7601, and every chunk PUT here is also stored
# there before it is answered; the pair uploads each chunk to S3 once. Without
# --peer no -peer is written, as before. With -tls-pins among the kept flags or
# an SFS_TLS_PINS line in the env (sharedfs TLS, docs/internal/sharedfs-deploy.md)
# the peer is -peer https://IP:7601, verified against those pins: add the pins
# only once both boxes of the pair run -tls prefer. Both boxes of a pair name each other
# and run the same -durability. A paired metad answers chunk PUTs 503 while
# its peer is down (runbook, "Pair the metads"). Re-pairing or unpairing a box
# whose env exists: --from-env that env itself, --force-env (the box's own
# addresses, -cache-max and -peer are rendered again, everything else kept).
# The rendered file is never printed (it holds secrets); an existing one is
# kept unless --force-env.
#
# --cpus pins metad (a systemd CPUAffinity drop-in) to the cores
# install-fdb-box.sh leaves free of fdbserver: on the EM-I220E, cores 12-15
# and their SMT siblings 28-31. The lab bench ran metad pinned this way; at
# 5,000 creates/s it used 1.6-2.8 of its 4 cores, and fdbserver never
# competed with it for a core.
#
# The unit is installed but neither enabled nor started: it refuses to start
# until /etc/platinum/sharedfs-metad-fdb.copied exists, which the cutover
# creates after the copy (runbook, Cutover). --start enables and starts it
# once that file exists.
#
# --fresh is for a new installation, with no metad to copy from: write the env
# file for --from-env from infra/fdb/metad.env.example. It initializes the empty
# store in this box's cluster (metad-init) and creates that file itself. On the
# next boxes of the same cluster it finds the store initialized and joins it.
# Never use it on a cluster that waits for a copy.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
FDB_LOG_TAG=install-metad
# shellcheck source=infra/fdb/lib.sh
. "$HERE/lib.sh"

BIN="" PRIVATE_IP="" FROM_ENV="" CACHE_MAX=200G CPUS="12-15 28-31" PEER="" FORCE_ENV=0 START=0 FRESH=0 RENDER=""
while [ $# -gt 0 ]; do
  case "$1" in
    --binary) BIN=$2; shift 2 ;;
    --private-ip) PRIVATE_IP=$2; shift 2 ;;
    --from-env) FROM_ENV=$2; shift 2 ;;
    --cache-max) CACHE_MAX=$2; shift 2 ;;
    --cpus) CPUS=$2; shift 2 ;;
    --peer) PEER=$2; shift 2 ;;
    --force-env) FORCE_ENV=1; shift ;;
    --start) START=1; shift ;;
    --fresh) FRESH=1; shift ;;
    --render) RENDER=$2; shift 2 ;;
    *) fdb_die "unknown argument $1 (see the header of $0)" ;;
  esac
done
[[ "$PRIVATE_IP" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || fdb_die "--private-ip must be this box's private IPv4 address"
[ -f "$FROM_ENV" ] || fdb_die "--from-env must name a copy of the current metad's env file"
[[ "$CACHE_MAX" =~ ^[0-9]+[KMGT]?$ ]] || fdb_die "--cache-max like 200G"
if [ -n "$PEER" ]; then
  [[ "$PEER" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || fdb_die "--peer must be the other metad box's private IPv4 address"
  [ "$PEER" != "$PRIVATE_IP" ] || fdb_die "--peer names this box ($PRIVATE_IP): it must be the other metad's"
fi
fdb_valid_cpus "$CPUS" || fdb_die "--cpus like \"12-15 28-31\" (CPU numbers and ranges)"
if [ -z "$RENDER" ] && [ "$(fdb_cpus_max "$CPUS")" -ge "$(nproc --all)" ]; then fdb_die "--cpus $CPUS names a CPU this box does not have"; fi
ROOT=${RENDER:-}
DATA=/var/platinum/data
ENV=/etc/platinum/sharedfs-metad-fdb.env
MARKER=/etc/platinum/sharedfs-metad-fdb.copied

# --- the env file -----------------------------------------------------------------
# peer_scheme FLAGS...: https when the metads' TLS certificates are pinned
# (-tls-pins in the flags, or PINS_ENV=1: an SFS_TLS_PINS line in the env):
# the peer's chunk port is then reached over TLS, as metad requires of an
# -tls require node; else http, as before.
PINS_ENV=0
peer_scheme() {
  local tok
  [ "$PINS_ENV" = 1 ] && { echo https; return; }
  for tok in "$@"; do
    case "$tok" in -tls-pins|-tls-pins=*) echo https; return ;; esac
  done
  echo http
}

# render_env SRC: the new env on stdout.
render_env() {
  local src=$1 line args="" k v
  echo "# Rendered by infra/fdb/install-metad.sh from the current metad's env file."
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    k=${line%%=*}; v=${line#*=}
    case "$k" in
      METAD_ARGS) args=$v ;;
      SFS_PG_*) ;;
      SFS_TLS_PINS) [ -n "${v//\"/}" ] && PINS_ENV=1; printf '%s\n' "$line" ;;
      *) printf '%s\n' "$line" ;;
    esac
  done < "$src"
  # Quotes around the value are part of env-file syntax, not of the flags.
  args=${args#\"}; args=${args%\"}
  local kept=() skip=0 tok
  for tok in $args; do
    if [ "$skip" = 1 ]; then skip=0; continue; fi
    case "$tok" in
      -kv=*|-cluster=*|-listen=*|-http=*|-files=*|-files-cache=*|-chunks=*|-cache-max=*|-peer=*) ;;
      -kv|-cluster|-listen|-http|-files|-files-cache|-chunks|-cache-max|-peer) skip=1 ;;
      *) kept+=("$tok") ;;
    esac
  done
  printf 'METAD_ARGS=-kv fdb -cluster /etc/foundationdb/fdb.cluster -listen %s:7600 -http %s:7601 -files %s:7602 -chunks %s/sharedfs/chunks -files-cache %s/sharedfs/files-cache -cache-max %s%s%s\n' \
    "$PRIVATE_IP" "$PRIVATE_IP" "$PRIVATE_IP" "$DATA" "$DATA" "$CACHE_MAX" "${PEER:+ -peer $(peer_scheme "${kept[@]}")://$PEER:7601}" "${kept[*]:+ ${kept[*]}}"
}

new=$(mktemp); trap 'rm -f "$new"' EXIT
render_env "$FROM_ENV" > "$new"
grep -q '^SFS_FILES_TOKEN=.' "$new" || fdb_log "WARNING: no SFS_FILES_TOKEN in $FROM_ENV: the control plane's file API calls will be refused"
[ -z "$PEER" ] || fdb_log "paired with the metad at $PEER ($(grep -o -- '-peer [^ ]*' "$new")): that box must name this one ($PRIVATE_IP) and run the same -durability"
grep -q -- '-durability s3' "$new" || fdb_log "WARNING: METAD_ARGS has no '-durability s3': with node durability a chunk is on one metad's disk until uploaded (docs/internal/sharedfs-deploy.md)"
mkdir -p "$(dirname "$ROOT$ENV")"
if [ -f "$ROOT$ENV" ] && ! cmp -s "$new" "$ROOT$ENV"; then
  if [ "$FORCE_ENV" = 1 ]; then install -m 0600 "$new" "$ROOT$ENV"; fdb_log "replaced $ENV (--force-env)"
  else
    fdb_log "kept $ENV, which differs from the one rendered now in: $(diff <(cut -d= -f1 "$ROOT$ENV") <(cut -d= -f1 "$new") >/dev/null && echo 'values only' || echo 'variable names'); --force-env replaces it"
  fi
elif [ ! -f "$ROOT$ENV" ]; then
  install -m 0600 "$new" "$ROOT$ENV"; fdb_log "wrote $ENV"
fi

# The CPU pin, a drop-in next to the shipped unit.
DROPIN=/etc/systemd/system/platinum-sharedfs-metad-fdb.service.d/platinum.conf
mkdir -p "$(dirname "$ROOT$DROPIN")"
printf '[Service]\n# metad on the cores fdbserver does not use (install-fdb-box.sh --fdb-cpus).\nCPUAffinity=%s\n' "$CPUS" > "$new"
cmp -s "$new" "$ROOT$DROPIN" 2>/dev/null || { install -m 0644 "$new" "$ROOT$DROPIN"; fdb_log "wrote $DROPIN (CPUAffinity=$CPUS)"; }

if [ -n "$RENDER" ]; then
  mkdir -p "$RENDER/etc/systemd/system"
  cp "$HERE/../systemd/platinum-sharedfs-metad-fdb.service" "$HERE/../systemd/platinum-sharedfs-metad-fdb-alert.service" "$RENDER/etc/systemd/system/"
  fdb_log "rendered under $RENDER"; exit 0
fi

# --- the binary ----------------------------------------------------------------------
[ "$(id -u)" = 0 ] || fdb_die "run as root"
[ -f "$BIN" ] || fdb_die "--binary must name pt-sharedfs built with -tags fdb (dist/pt-sharedfs-fdb)"
ldd "$BIN" | grep -q 'libfdb_c.so => /' || fdb_die "$BIN does not resolve libfdb_c.so here: not an fdb build, or foundationdb-clients is missing (install-fdb-box.sh)"
dest=/usr/local/bin/pt-sharedfs
if ! cmp -s "$BIN" "$dest" 2>/dev/null; then
  install -m 0755 "$BIN" "$dest.new"
  ver=$("$dest.new" version 2>&1) || { rm -f "$dest.new"; fdb_die "the new binary does not run here: $ver"; }
  case "$ver" in *fdb*) ;; *) rm -f "$dest.new"; fdb_die "the binary reports '$ver', not an fdb build" ;; esac
  mv -f "$dest.new" "$dest"
  fdb_log "installed $dest ($ver)"
fi

install -d -m 0750 "$DATA/sharedfs" "$DATA/sharedfs/chunks" "$DATA/sharedfs/files-cache"
for u in platinum-sharedfs-metad-fdb.service platinum-sharedfs-metad-fdb-alert.service; do
  install -m 0644 "$HERE/../systemd/$u" "/etc/systemd/system/$u"
done
systemctl daemon-reload
if [ "$FRESH" = 1 ] && [ ! -f "$MARKER" ]; then
  if out=$("$dest" metad-init -kv fdb -cluster /etc/foundationdb/fdb.cluster 2>&1); then fdb_log "initialized a new, empty store"
  else
    case "$out" in
      *"is not a new store"*) fdb_log "this cluster's store is already initialized; joining it" ;;
      *) fdb_die "cannot initialize the store: $out" ;;
    esac
  fi
  touch "$MARKER"
fi
# Enabled only once the store is copied in: enabled before, it would fail its
# start check at every boot, and fdb-watch would page metad_down.
if [ -f "$MARKER" ]; then
  if [ "$START" = 1 ]; then
    systemctl enable platinum-sharedfs-metad-fdb.service >/dev/null
    systemctl restart platinum-sharedfs-metad-fdb; fdb_log "metad enabled and (re)started"
  else fdb_log "the store is marked copied; --start enables and (re)starts metad, one box at a time"; fi
else
  fdb_log "metad installed, NOT enabled or started: $MARKER is created by the cutover after metad-kvcopy (runbook, Cutover)"
fi
