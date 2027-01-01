#!/usr/bin/env bash
# PROVISION ONE FOUNDATIONDB BOX for shared-volume metadata (metad's store).
# Ubuntu 24.04, run as root, idempotent: a second run converges and changes
# nothing that is already right. docs/internal/sharedfs-fdb-runbook.md, Bring-up.
#
#   infra/fdb/install-fdb-box.sh --private-ip 10.0.0.1 --allow-cidr 10.0.0.0/22 \
#       --cluster-file /root/fdb.cluster [--configure-new] [--yes] \
#       [--log-dev /dev/nvme0n1p3 --data-dev /dev/nvme1n1p3] [--fdb-cpus "0-11 16-27"] \
#       [--ntp ntp.example] --ssh-from 203.0.113.7/32 [--ssh-from ...] [--fdb-client 10.0.8.2 ...] \
#       [--sentry-dsn-from <a host's host.env copy>]
#   infra/fdb/install-fdb-box.sh ... --render DIR   # write every file under DIR, touch nothing
#
# The box: Scaleway EM-I220E-NVMe (AMD EPYC 8124P, 16 cores / 32 threads, one
# NUMA node, 119 GB, 2 x 960 GB datacenter NVMe with power-loss protection).
# The layout below is the one the lab bench ran on that box
# (docs/internal/sharedfs-fdb-runbook.md, Layout).
#
# What it does, in order:
#   1. time sync: chrony (replaces systemd-timesyncd), optional --ntp servers;
#      swap off (swapoff -a, swap lines in /etc/fstab commented out): an
#      fdbserver paged out stalls every commit it is on, and fdbmonitor
#      restarts a process the OOM killer takes. 9 x 8 GiB fits the 119 GB box.
#   2. two disks, see "Disks" below: the transaction log's at /var/platinum/fdblog
#      (ext4, label pt-fdblog), storage's at /var/platinum/data (label pt-fdbdata)
#   3. the cluster file, before the server package (whose first start would
#      otherwise make a one-node database of its own)
#   4. foundationdb-clients + -server, the pinned .debs (infra/fdb/versions.sh)
#   5. /etc/foundationdb/foundationdb.conf: 9 processes on the private IP:
#      :4500 and :4501 stateless (:4500 also the coordinator), :4502 transaction
#      (log) on the log disk, :4503-:4508 storage on the data disk; one backup_agent.
#      foundationdb.service is pinned to --fdb-cpus (cores 0-11 with their SMT
#      siblings 16-27); install-metad.sh pins metad to the other four cores.
#   6. firewall, two nft tables each loaded by its own unit, both required by
#      foundationdb.service and platinum-sharedfs-metad-fdb.service (neither
#      listener starts when a firewall failed to load):
#        inet platinum_base (platinum-base-firewall.service): input policy
#          drop; established traffic, ICMP, DHCP replies, SSH from --ssh-from
#          (required outside --render) and FDB/metad ports from --allow-cidr;
#        inet platinum_fdb (platinum-fdb-firewall.service): FDB (4500-4509)
#          only from the cluster file's coordinators and each --fdb-client (a
#          metad off these boxes), metad (7600-7602) only from --allow-cidr
#   7. the watch timer (fdb-watch.sh) and /etc/platinum/fdb-box.env
#   8. --configure-new (first box only, after all three are installed):
#      `configure new $FDB_CONFIGURE_NEW` (lib.sh) if the database has no
#      configuration yet
#
# Disks. One NVMe holds the transaction log, the other the storage servers;
# no RAID under FDB data:
#   - the log's fsyncs are the commit path. On its own NVMe they never queue
#     behind storage writes (lab: log NVMe 454 writes/s at 0.8% util, storage
#     NVMe 0.4%, during 500 creates/s);
#   - FDB keeps 2 copies across boxes (double): a dead NVMe takes that box's
#     log or storage out, the cluster re-replicates onto the other two boxes,
#     and no data is lost (lab: one whole box killed, 0 acknowledged files
#     lost). A mirror would protect the box, not the data, at half the capacity;
#   - the root filesystem (the stock Scaleway RAID1 over both disks, ~100 GiB)
#     holds the OS only.
# The script uses, in this order: filesystems labelled pt-fdblog and pt-fdbdata;
# or --log-dev and --data-dev; or two free (no filesystem, unmounted)
# partitions of >= 100 GiB on two different disks, the first by name for the
# log. A partition is formatted only with --yes (it is wiped). Anything else
# (one label without the other, both on one disk) is refused.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
FDB_LOG_TAG=install-fdb-box
# shellcheck source=infra/fdb/lib.sh
. "$HERE/lib.sh"

PRIVATE_IP="" CLUSTER_SRC="" CONFIGURE_NEW=0 YES=0 RENDER="" ENV_FROM=""
LOG_DEV="" DATA_DEV="" FDB_CPUS="0-11 16-27"
ALLOW=() NTP=() SSH=() FDB_CLIENT=()
while [ $# -gt 0 ]; do
  case "$1" in
    --private-ip) PRIVATE_IP=$2; shift 2 ;;
    --allow-cidr) ALLOW+=("$2"); shift 2 ;;
    --fdb-client) FDB_CLIENT+=("$2"); shift 2 ;;
    --cluster-file) CLUSTER_SRC=$2; shift 2 ;;
    --configure-new) CONFIGURE_NEW=1; shift ;;
    --yes) YES=1; shift ;;
    --log-dev) LOG_DEV=$2; shift 2 ;;
    --data-dev) DATA_DEV=$2; shift 2 ;;
    --fdb-cpus) FDB_CPUS=$2; shift 2 ;;
    --ntp) NTP+=("$2"); shift 2 ;;
    --ssh-from) SSH+=("$2"); shift 2 ;;
    --sentry-dsn-from) ENV_FROM=$2; shift 2 ;;
    --render) RENDER=$2; shift 2 ;;
    *) fdb_die "unknown argument $1 (see the header of $0)" ;;
  esac
done

cidr_ok() { [[ "$1" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}/[0-9]{1,2}$ ]]; }
[[ "$PRIVATE_IP" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || fdb_die "--private-ip must be this box's private IPv4 address"
[ "${#ALLOW[@]}" -gt 0 ] || fdb_die "--allow-cidr is required (the private network the other boxes, hosts and control plane use)"
for c in "${ALLOW[@]}"; do cidr_ok "$c" || fdb_die "--allow-cidr $c is not an IPv4 CIDR"; done
for c in ${SSH[@]+"${SSH[@]}"}; do cidr_ok "$c" || fdb_die "--ssh-from $c is not an IPv4 CIDR"; done
for c in ${FDB_CLIENT[@]+"${FDB_CLIENT[@]}"}; do [[ "$c" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || fdb_die "--fdb-client $c is not an IPv4 address"; done
# The base firewall drops every other input: without --ssh-from a real install
# would lock SSH out.
if [ -z "$RENDER" ] && [ "${#SSH[@]}" = 0 ]; then fdb_die "--ssh-from is required (the base firewall drops SSH from anywhere else)"; fi
SSH_FROM=$(IFS=,; echo "${SSH[*]+"${SSH[*]}"}")
[ -z "$ENV_FROM" ] || [ -f "$ENV_FROM" ] || fdb_die "--sentry-dsn-from $ENV_FROM: no such file"
[ -f "$CLUSTER_SRC" ] || fdb_die "--cluster-file must name the cluster file (infra/fdb/make-cluster-file.sh)"
CLUSTER_LINE=$(head -1 "$CLUSTER_SRC" | tr -d '[:space:]')
fdb_valid_cluster_line "$CLUSTER_LINE" || fdb_die "$CLUSTER_SRC is not a cluster file line (description:ID@ip:port,...)"
fdb_valid_cpus "$FDB_CPUS" || fdb_die "--fdb-cpus like \"0-11 16-27\" (CPU numbers and ranges)"
if [ -n "$LOG_DEV$DATA_DEV" ] && { [ -z "$LOG_DEV" ] || [ -z "$DATA_DEV" ]; }; then fdb_die "--log-dev and --data-dev go together"; fi

ROOT=${RENDER:-}
DATA=/var/platinum/data
FDB_DATA=$DATA/foundationdb
LOGDISK=/var/platinum/fdblog
FDB_LOG=$LOGDISK/foundationdb
LABEL=pt-fdbdata
LOG_LABEL=pt-fdblog
HOSTNAME_=$(hostname -s 2>/dev/null || hostname)
run() { if [ -n "$RENDER" ]; then echo "would run: $*" >> "$RENDER/commands.log"; else "$@"; fi; }
put() { # put MODE PATH: write stdin to $ROOT/PATH atomically, report a change
  local mode=$1 path=$ROOT$2 tmp
  mkdir -p "$(dirname "$path")"
  tmp=$(mktemp "$path.XXXXXX")
  cat > "$tmp"; chmod "$mode" "$tmp"
  if [ -f "$path" ] && cmp -s "$tmp" "$path"; then rm -f "$tmp"; return 1; fi
  mv -f "$tmp" "$path"; fdb_log "wrote $2"; return 0
}
if [ -n "$RENDER" ]; then mkdir -p "$RENDER"; : > "$RENDER/commands.log"
else
  [ "$(id -u)" = 0 ] || fdb_die "run as root"
  # shellcheck source=/dev/null
  . /etc/os-release
  if [ "${ID:-}" != ubuntu ] || [ "${VERSION_ID:-}" != 24.04 ]; then fdb_die "Ubuntu 24.04 only (this is ${PRETTY_NAME:-unknown})"; fi
  ip -o -4 addr show | grep -q " $PRIVATE_IP/" || fdb_die "no interface has $PRIVATE_IP"
  ncpu=$(nproc --all)
  [ "$(fdb_cpus_max "$FDB_CPUS")" -lt "$ncpu" ] || fdb_die "--fdb-cpus $FDB_CPUS names a CPU this box (CPUs 0-$((ncpu - 1))) does not have"
  [ "$ncpu" = 32 ] || fdb_log "WARNING: $ncpu CPUs, not the 32 of the EM-I220E this layout is for: check --fdb-cpus and install-metad.sh --cpus"
fi

# --- 1. time --------------------------------------------------------------------
if [ -z "$RENDER" ]; then
  export DEBIAN_FRONTEND=noninteractive
  missing=()
  for p in chrony nftables jq curl; do dpkg-query -W -f '${Status}' "$p" 2>/dev/null | grep -q 'install ok installed' || missing+=("$p"); done
  if [ "${#missing[@]}" -gt 0 ]; then apt-get update -qq; apt-get install -y -qq "${missing[@]}" >/dev/null; fi
fi
if [ "${#NTP[@]}" -gt 0 ]; then
  if for s in "${NTP[@]}"; do echo "server $s iburst"; done | put 0644 /etc/chrony/sources.d/platinum.sources; then
    run chronyc reload sources || true
  fi
fi
run systemctl enable --now chrony
if [ -z "$RENDER" ] && ! chronyc -n tracking 2>/dev/null | grep -q '^Leap status *: Normal'; then
  fdb_log "WARNING: chrony is not synchronised yet (chronyc tracking); check again before configure new"
fi

# Swap off, and off after a reboot. The stock Scaleway install has a swap
# partition (swappiness 1, but still used under pressure).
if [ -n "$RENDER" ]; then echo "would run: swapoff -a; comment out swap in /etc/fstab" >> "$RENDER/commands.log"
else
  if [ -n "$(swapon --noheadings --show=NAME 2>/dev/null)" ]; then swapoff -a; fdb_log "swap turned off"; fi
  if grep -qE '^[^#[:space:]]+[[:space:]]+[^[:space:]]+[[:space:]]+swap[[:space:]]' /etc/fstab; then
    sed -i.pt-bak -E 's/^([^#[:space:]]+[[:space:]]+[^[:space:]]+[[:space:]]+swap[[:space:]].*)$/# swap off for FoundationDB (install-fdb-box.sh): \1/' /etc/fstab
    fdb_log "swap lines in /etc/fstab commented out (backup /etc/fstab.pt-bak)"
  fi
fi

# --- 2. disks --------------------------------------------------------------------
# free_part DEV: a partition with no filesystem, not mounted, of >= 100 GiB.
free_part() {
  [ -b "$1" ] || return 1
  [ "$(lsblk -dno TYPE "$1" 2>/dev/null)" = part ] || return 1
  [ -z "$(lsblk -dno MOUNTPOINT "$1" 2>/dev/null)" ] || return 1
  [ "$(blockdev --getsize64 "$1" 2>/dev/null || echo 0)" -ge $((100 * 1024 * 1024 * 1024)) ]
}
prepare_disks() {
  if [ -n "$RENDER" ]; then echo "would prepare the log disk at $LOGDISK and the data disk at $DATA" >> "$RENDER/commands.log"; return; fi
  local have_log=0 have_data=0
  blkid -L "$LOG_LABEL" >/dev/null 2>&1 && have_log=1
  blkid -L "$LABEL" >/dev/null 2>&1 && have_data=1
  if [ "$have_log$have_data" = 10 ] || [ "$have_log$have_data" = 01 ]; then
    fdb_die "only one of the labels $LOG_LABEL and $LABEL exists (blkid): finish or undo that by hand. See the Disks note in $0"
  fi
  if [ "$have_log$have_data" = 00 ]; then
    local log=$LOG_DEV data=$DATA_DEV dev parent
    if [ -n "$log" ]; then
      for dev in "$log" "$data"; do
        if [ ! -b "$dev" ] || [ "$(lsblk -dno TYPE "$dev" 2>/dev/null)" != part ]; then fdb_die "$dev is not a partition"; fi
        [ -z "$(lsblk -dno MOUNTPOINT "$dev" 2>/dev/null)" ] || fdb_die "$dev is mounted"
      done
    else
      local parts=() disks=()
      for dev in /dev/nvme*n*p[0-9]* /dev/sd[a-z][0-9]*; do
        free_part "$dev" || continue
        [ -z "$(lsblk -dno FSTYPE "$dev" 2>/dev/null)" ] || continue
        parent=$(lsblk -dno PKNAME "$dev")
        case " ${disks[*]} " in *" $parent "*) continue ;; esac
        parts+=("$dev"); disks+=("$parent")
      done
      [ "${#parts[@]}" -ge 2 ] || fdb_die "no disks: no $LOG_LABEL/$LABEL filesystems, no --log-dev/--data-dev, and not two free partitions of >= 100 GiB on two disks. See the Disks note in $0"
      log=${parts[0]} data=${parts[1]}
    fi
    [ "$(lsblk -dno PKNAME "$log")" != "$(lsblk -dno PKNAME "$data")" ] || fdb_die "$log and $data are on the same disk: the log needs a disk of its own"
    [ "$YES" = 1 ] || fdb_die "would format $log (WIPED) as the log disk and $data (WIPED) as the data disk; run again with --yes"
    mkfs.ext4 -q -F -L "$LOG_LABEL" -E lazy_itable_init=1 "$log"
    mkfs.ext4 -q -F -L "$LABEL" -E lazy_itable_init=1 "$data"
    fdb_log "formatted $log ($LOG_LABEL) and $data ($LABEL)"
  fi
  local l m
  for l in "$LOG_LABEL:$LOGDISK" "$LABEL:$DATA"; do
    m=${l#*:}; l=${l%%:*}
    mkdir -p "$m"
    grep -q "^LABEL=$l " /etc/fstab || echo "LABEL=$l $m ext4 defaults,noatime 0 2" >> /etc/fstab
    findmnt -n "$m" >/dev/null || mount "$m"
  done
}
prepare_disks

# --- 3. cluster file ---------------------------------------------------------------
CF=/etc/foundationdb/fdb.cluster
want_id=${CLUSTER_LINE%%@*}
if [ -f "$ROOT$CF" ]; then
  have_id=$(fdb_cluster_id "$ROOT$CF")
  # FDB rewrites the coordinator list itself (`coordinators ...`); only the
  # description:ID names the database.
  [ "$have_id" = "$want_id" ] || fdb_die "$CF names database $have_id, not $want_id: this box belongs to another cluster. Remove the box from it first (runbook: Replace a box)"
  fdb_log "cluster file already names $want_id; kept (FDB keeps its coordinator list)"
else
  printf '%s\n' "$CLUSTER_LINE" | put 0664 "$CF" || true
fi

# --- 4. packages ------------------------------------------------------------------
installed() { dpkg-query -W -f '${Version}' "$1" 2>/dev/null || true; }
if [ -z "$RENDER" ]; then
  cache=${PT_FDB_DEB_CACHE:-/var/cache/platinum-fdb}/$FDB_VERSION
  for pkg in clients server; do
    if [ "$(installed "foundationdb-$pkg")" != "$FDB_VERSION-1" ]; then
      if [ "$pkg" = clients ]; then fdb_fetch "$FDB_CLIENTS_DEB" "$FDB_CLIENTS_DEB_SHA256" "$cache"; deb=$FDB_CLIENTS_DEB
      else fdb_fetch "$FDB_SERVER_DEB" "$FDB_SERVER_DEB_SHA256" "$cache"; deb=$FDB_SERVER_DEB; fi
      dpkg -i "$cache/$deb" >/dev/null
      fdb_log "installed foundationdb-$pkg $FDB_VERSION"
    fi
  done
  chown foundationdb:foundationdb "$CF"
  install -d -o foundationdb -g foundationdb -m 0755 "$FDB_DATA" "$FDB_LOG"
else
  echo "would install $FDB_CLIENTS_DEB and $FDB_SERVER_DEB (sha256 from versions.sh)" >> "$RENDER/commands.log"
fi

# --- 5. foundationdb.conf ------------------------------------------------------------
backup_creds=""
[ -f "$ROOT/etc/foundationdb/blob-credentials.json" ] && backup_creds="blob-credentials = /etc/foundationdb/blob-credentials.json"
conf_changed=0
cat <<EOF | put 0644 /etc/foundationdb/foundationdb.conf && conf_changed=1
## Rendered by infra/fdb/install-fdb-box.sh; edit there, not here.
## fdbmonitor applies changes to this file by itself.
[fdbmonitor]
user = foundationdb
group = foundationdb

[general]
restart-delay = 60
cluster-file = $CF

[fdbserver]
command = /usr/sbin/fdbserver
public-address = $PRIVATE_IP:\$ID
listen-address = public
datadir = $FDB_DATA/\$ID
logdir = /var/log/foundationdb
# One machine and zone per box: the two copies of every key in "double" are
# always on two different boxes.
locality-machineid = $HOSTNAME_
locality-zoneid = $HOSTNAME_

# The lab layout for the EM-I220E (16 cores, 119 GB, 2 NVMe): 2 stateless,
# 1 transaction (log) on the log NVMe, 6 storage on the data NVMe; per cluster
# 3 logs, 18 storage servers. At the 8 GiB default memory per process that is
# 72 GB, leaving ~45 GB for metad and the page cache. fdbserver runs on CPUs
# $FDB_CPUS (foundationdb.service drop-in); metad has the rest.
[fdbserver.4500]
class = stateless
[fdbserver.4501]
class = stateless
[fdbserver.4502]
class = transaction
datadir = $FDB_LOG/\$ID
[fdbserver.4503]
class = storage
[fdbserver.4504]
class = storage
[fdbserver.4505]
class = storage
[fdbserver.4506]
class = storage
[fdbserver.4507]
class = storage
[fdbserver.4508]
class = storage

[backup_agent]
command = /usr/lib/foundationdb/backup_agent/backup_agent
logdir = /var/log/foundationdb
# The object storage endpoint's certificate is verified against this bundle
# (lib.sh, FDB_S3_CA_FILE); without it every backup upload fails.
tls-ca-file = $FDB_S3_CA_FILE
$backup_creds

[backup_agent.1]
EOF
# The package's default datadir, never ours.
if [ -z "$RENDER" ]; then rm -rf /var/lib/foundationdb/data/4500; fi

# Never start fdbserver on the root filesystem when a data disk is missing;
# fdbmonitor and every fdbserver it starts stay on the FDB cores.
# Never start it either when a firewall failed to load (section 6).
printf '[Unit]\nRequiresMountsFor=%s %s\nRequires=%s\nAfter=%s\n\n[Service]\nCPUAffinity=%s\n' "$LOGDISK" "$DATA" \
  "platinum-base-firewall.service platinum-fdb-firewall.service" "platinum-base-firewall.service platinum-fdb-firewall.service" "$FDB_CPUS" \
  | put 0644 /etc/systemd/system/foundationdb.service.d/platinum.conf || true

# --- 6. firewall -------------------------------------------------------------------
allow_set=$(IFS=,; echo "${ALLOW[*]}")
# FoundationDB's own ports answer only the cluster's boxes (the coordinators of
# the cluster file) and each --fdb-client: a metad that runs off these boxes
# (the US metad runs on its control plane). Hosts and the control plane talk to
# metad (7600-7602), never to FoundationDB, so they get no route to it.
fdb_peers=$( { echo "${CLUSTER_LINE#*@}" | tr ',' '\n' | sed 's/:.*//'; printf '%s\n' ${FDB_CLIENT[@]+"${FDB_CLIENT[@]}"}; } | grep . | sort -u | paste -sd, -)
ssh_rule="" ssh_accept="    tcp dport 22 accept"
if [ -n "$SSH_FROM" ]; then
  ssh_rule="    tcp dport 22 ip saddr != { $SSH_FROM, $allow_set } drop"
  ssh_accept="    tcp dport 22 ip saddr { $SSH_FROM } accept"
fi
cat <<EOF | put 0644 /etc/platinum/base-firewall.nft || true
#!/usr/sbin/nft -f
# Rendered by infra/fdb/install-fdb-box.sh, loaded by platinum-base-firewall.service.
# The FoundationDB box's base firewall: input policy drop. Its own table; inet
# platinum_fdb (fdb-firewall.nft) is separate.
table inet platinum_base
delete table inet platinum_base
table inet platinum_base {
  chain input {
    type filter hook input priority filter; policy drop;
    iif lo accept
    ct state established,related accept
    ct state invalid drop
    meta l4proto icmp accept
    meta l4proto ipv6-icmp accept
    udp sport 67 udp dport 68 accept
    udp sport 547 udp dport 546 accept
$ssh_accept
    ip saddr { $allow_set } tcp dport { 4500-4509, 7600-7602 } accept
  }
  chain forward {
    type filter hook forward priority filter; policy drop;
  }
}
EOF
cat <<EOF | put 0644 /etc/platinum/fdb-firewall.nft || true
#!/usr/sbin/nft -f
# Rendered by infra/fdb/install-fdb-box.sh, loaded by platinum-fdb-firewall.service.
# FoundationDB (4500-4509) answers only the cluster's boxes (the cluster file's
# coordinators); metad (7600 ops, 7601 chunks, 7602 file API) answers the
# private network (hosts, control plane), and metad's own -allow filters again.
table inet platinum_fdb
delete table inet platinum_fdb
table inet platinum_fdb {
  chain input {
    type filter hook input priority filter - 5; policy accept;
    iif lo accept
    tcp dport 4500-4509 ip saddr { $fdb_peers } accept
    tcp dport 7600-7602 ip saddr { $allow_set } accept
    tcp dport { 4500-4509, 7600-7602 } drop
$ssh_rule
  }
}
EOF
if [ -z "$RENDER" ]; then
  for fw in base fdb; do
    install -m 0644 "$HERE/../systemd/platinum-$fw-firewall.service" "/etc/systemd/system/platinum-$fw-firewall.service"
    nft -c -f "/etc/platinum/$fw-firewall.nft" || fdb_die "the rendered $fw firewall does not parse"
  done
fi
run systemctl daemon-reload
for fw in base fdb; do
  run systemctl enable "platinum-$fw-firewall.service"
  # reload, not restart: foundationdb and metad Require= these units, and a
  # restart would restart them too. reload-or-restart starts a stopped one.
  run systemctl reload-or-restart "platinum-$fw-firewall.service"
  if [ -z "$RENDER" ]; then nft list table inet "platinum_$fw" >/dev/null || fdb_die "table inet platinum_$fw is not loaded"; fi
done

# --- 7. box env + watch -------------------------------------------------------------
{
  echo "# Rendered by infra/fdb/install-fdb-box.sh"
  echo "PT_FDB_PRIVATE_IP=$PRIVATE_IP"
  # The alert destinations, from the same place the hosts keep them: a host's
  # /etc/platinum/host.env (written by infra/scripts/host-install.sh, PT_SENTRY_DSN
  # for Better Stack, PT_SENTRY_ENV, PT_ONFAILURE_URL). onfailure-alert.sh reads them.
  if [ -n "$ENV_FROM" ] && [ -f "$ENV_FROM" ]; then grep -E '^(PT_SENTRY_DSN|PT_SENTRY_ENV|PT_ONFAILURE_URL)=.' "$ENV_FROM" || true; fi
} | put 0600 /etc/platinum/fdb-box.env || true
if ! grep -qE '^(PT_SENTRY_DSN|PT_ONFAILURE_URL)=.' "$ROOT/etc/platinum/fdb-box.env"; then
  fdb_log "WARNING: no PT_SENTRY_DSN or PT_ONFAILURE_URL in /etc/platinum/fdb-box.env: the watch's alerts reach nobody. Pass --sentry-dsn-from with a copy of a host's /etc/platinum/host.env"
fi
if [ -z "$RENDER" ]; then
  # The watch and backup scripts run from /opt/platinum, like every other unit.
  install -d /opt/platinum/infra/fdb /opt/platinum/infra/scripts
  install -m 0644 "$HERE/lib.sh" "$HERE/versions.sh" "$HERE/fdb-watch.jq" /opt/platinum/infra/fdb/
  install -m 0755 "$HERE"/*.sh /opt/platinum/infra/fdb/
  install -m 0755 "$HERE/../scripts/onfailure-alert.sh" /opt/platinum/infra/scripts/
  for u in platinum-fdb-watch.service platinum-fdb-watch.timer; do
    install -m 0644 "$HERE/../systemd/$u" "/etc/systemd/system/$u"
  done
fi
run systemctl daemon-reload
run systemctl enable --now foundationdb
[ "$conf_changed" = 1 ] && fdb_log "foundationdb.conf changed: fdbmonitor restarts the processes whose sections changed"
run systemctl enable --now platinum-fdb-watch.timer

# --- 8. configure new (first box) --------------------------------------------------------
if [ "$CONFIGURE_NEW" = 1 ] && [ -z "$RENDER" ]; then
  fdb_log "waiting for the coordinators (all boxes must be installed)"
  st=""
  for _ in $(seq 1 60); do
    # A database with no configuration takes about 20 s to answer this.
    st=$(fdbcli -C "$CF" --exec 'status json' --timeout 60 2>/dev/null) && [ -n "$st" ] && break
    sleep 5
  done
  if printf '%s' "$st" | jq -e '.cluster.configuration.redundancy_mode' >/dev/null 2>&1; then
    fdb_log "the database is already configured ($(printf '%s' "$st" | jq -r '.cluster.configuration.redundancy_mode')); configure new skipped"
  else
    out=$(fdbcli -C "$CF" --exec "configure new $FDB_CONFIGURE_NEW" --timeout 120 2>&1) || true
    case "$out" in
      *"Database created"*) fdb_log "configure new $FDB_CONFIGURE_NEW: database created" ;;
      *"already exists"*) fdb_log "the database already exists; configure new skipped" ;;
      *) fdb_die "configure new $FDB_CONFIGURE_NEW failed: $out" ;;
    esac
  fi
  fdb_log "cluster: $(fdbcli -C "$CF" --exec 'status minimal' --timeout 20 2>&1 | head -1)"
fi
fdb_log "done on $HOSTNAME_ ($PRIVATE_IP)"
