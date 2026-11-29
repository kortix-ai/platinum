#!/usr/bin/env bash
# PROVISION ONE FOUNDATIONDB BOX for shared-volume metadata (metad's store).
# Ubuntu 24.04, run as root, idempotent: a second run converges and changes
# nothing that is already right. docs/internal/sharedfs-fdb-runbook.md, Bring-up.
#
#   infra/fdb/install-fdb-box.sh --private-ip 10.0.0.1 --allow-cidr 10.0.0.0/22 \
#       --cluster-file /root/fdb.cluster [--configure-new] [--yes] \
#       [--ntp ntp.example] [--ssh-from 203.0.113.0/24] [--sentry-dsn-from /etc/platinum/host.env]
#   infra/fdb/install-fdb-box.sh ... --render DIR   # write every file under DIR, touch nothing
#
# What it does, in order:
#   1. time sync: chrony (replaces systemd-timesyncd), optional --ntp servers
#   2. data disk at /var/platinum/data (ext4, label pt-fdbdata), see "Disk" below
#   3. the cluster file, before the server package (whose first start would
#      otherwise make a one-node database of its own)
#   4. foundationdb-clients + -server, the pinned .debs (infra/fdb/versions.sh)
#   5. /etc/foundationdb/foundationdb.conf: 3 processes (stateless :4500 also
#      the coordinator, transaction :4501, storage :4502) on the private IP,
#      data on the data disk, one backup_agent
#   6. firewall: FDB (4500-4509) and metad (7600-7602) ports only from
#      --allow-cidr, in its own nft table; SSH only from --ssh-from if given
#   7. the watch timer (fdb-watch.sh) and /etc/platinum/fdb-box.env
#   8. --configure-new (first box only, after all three are installed):
#      `configure new double ssd` if the database has no configuration yet
#
# Disk. Each box has two SSDs. The data disk is a RAID1 mirror of both:
#   - a dead SSD (the common hardware fault) then costs nothing: the box keeps
#     serving and FDB keeps both copies. Separate data/log disks would make
#     one SSD loss a box loss for the storage server on it: with 3 boxes in
#     `double`, the cluster re-replicates onto the 2 left and has no margin
#     until the box is back;
#   - FDB already keeps 2 copies across boxes; the mirror protects the box,
#     not the data, and halves the capacity (1 TB usable per box);
#   - the transaction log and storage server share the mirror's fsyncs. On
#     SSDs that is the price of the above; measure commit latency in the lab
#     (fdb-watch commit_latency) before deciding otherwise.
# The script uses, in this order: a filesystem labelled pt-fdbdata; or two
# free, unmounted partitions of >= 100 GiB on two different disks, mirrored
# with mdadm (needs --yes: they are wiped); or, on a stock Scaleway install
# whose root filesystem is already a RAID1 over both disks, a directory on
# root. Anything else is refused.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
FDB_LOG_TAG=install-fdb-box
# shellcheck source=infra/fdb/lib.sh
. "$HERE/lib.sh"

PRIVATE_IP="" CLUSTER_SRC="" CONFIGURE_NEW=0 YES=0 RENDER="" SSH_FROM="" ENV_FROM=""
ALLOW=() NTP=()
while [ $# -gt 0 ]; do
  case "$1" in
    --private-ip) PRIVATE_IP=$2; shift 2 ;;
    --allow-cidr) ALLOW+=("$2"); shift 2 ;;
    --cluster-file) CLUSTER_SRC=$2; shift 2 ;;
    --configure-new) CONFIGURE_NEW=1; shift ;;
    --yes) YES=1; shift ;;
    --ntp) NTP+=("$2"); shift 2 ;;
    --ssh-from) SSH_FROM=$2; shift 2 ;;
    --sentry-dsn-from) ENV_FROM=$2; shift 2 ;;
    --render) RENDER=$2; shift 2 ;;
    *) fdb_die "unknown argument $1 (see the header of $0)" ;;
  esac
done

cidr_ok() { [[ "$1" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}/[0-9]{1,2}$ ]]; }
[[ "$PRIVATE_IP" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || fdb_die "--private-ip must be this box's private IPv4 address"
[ "${#ALLOW[@]}" -gt 0 ] || fdb_die "--allow-cidr is required (the private network the other boxes, hosts and control plane use)"
for c in "${ALLOW[@]}"; do cidr_ok "$c" || fdb_die "--allow-cidr $c is not an IPv4 CIDR"; done
[ -z "$SSH_FROM" ] || cidr_ok "$SSH_FROM" || fdb_die "--ssh-from $SSH_FROM is not an IPv4 CIDR"
[ -f "$CLUSTER_SRC" ] || fdb_die "--cluster-file must name the cluster file (infra/fdb/make-cluster-file.sh)"
CLUSTER_LINE=$(head -1 "$CLUSTER_SRC" | tr -d '[:space:]')
fdb_valid_cluster_line "$CLUSTER_LINE" || fdb_die "$CLUSTER_SRC is not a cluster file line (description:ID@ip:port,...)"

ROOT=${RENDER:-}
DATA=/var/platinum/data
FDB_DATA=$DATA/foundationdb
LABEL=pt-fdbdata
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
fi

# --- 1. time --------------------------------------------------------------------
if [ -z "$RENDER" ]; then
  export DEBIAN_FRONTEND=noninteractive
  missing=()
  for p in chrony mdadm nftables jq curl; do dpkg-query -W -f '${Status}' "$p" 2>/dev/null | grep -q 'install ok installed' || missing+=("$p"); done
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

# --- 2. data disk -------------------------------------------------------------------
prepare_disk() {
  if [ -n "$RENDER" ]; then echo "would prepare the data disk at $DATA" >> "$RENDER/commands.log"; return; fi
  if blkid -L "$LABEL" >/dev/null 2>&1; then
    :
  else
    local parts=() disks=() dev parent sz
    for dev in /dev/nvme*n*p[0-9]* /dev/sd[a-z][0-9]*; do
      [ -b "$dev" ] || continue
      [ "$(lsblk -dno TYPE "$dev" 2>/dev/null)" = part ] || continue
      [ -z "$(lsblk -dno MOUNTPOINT "$dev" 2>/dev/null)" ] || continue
      [ -z "$(lsblk -dno FSTYPE "$dev" 2>/dev/null)" ] || continue
      sz=$(blockdev --getsize64 "$dev" 2>/dev/null || echo 0)
      [ "$sz" -ge $((100 * 1024 * 1024 * 1024)) ] || continue
      parent=$(lsblk -dno PKNAME "$dev")
      case " ${disks[*]} " in *" $parent "*) continue ;; esac
      parts+=("$dev"); disks+=("$parent")
    done
    if [ "${#parts[@]}" -ge 2 ]; then
      [ "$YES" = 1 ] || fdb_die "would mirror ${parts[0]} and ${parts[1]} (WIPED) into the data disk; run again with --yes"
      mdadm --create /dev/md/ptfdb --level=1 --raid-devices=2 --metadata=1.2 \
        --homehost=any --name=ptfdb --run "${parts[0]}" "${parts[1]}"
      mdadm --detail --scan | grep -i ptfdb >> /etc/mdadm/mdadm.conf
      update-initramfs -u >/dev/null 2>&1 || true
      mkfs.ext4 -q -L "$LABEL" -E lazy_itable_init=1 /dev/md/ptfdb
    else
      local src level
      src=$(findmnt -no SOURCE /)
      level=$(mdadm --detail "$src" 2>/dev/null | sed -n 's/^ *Raid Level : //p')
      if [ "$level" = raid1 ]; then
        fdb_log "no free partitions; the root filesystem ($src) is a RAID1 over both disks: the data directory lives on it"
        mkdir -p "$DATA"
        return
      fi
      fdb_die "no data disk: no pt-fdbdata filesystem, no two free partitions on two disks, and / ($src) is not RAID1. See the Disk note in $0"
    fi
  fi
  mkdir -p "$DATA"
  grep -q "^LABEL=$LABEL " /etc/fstab || echo "LABEL=$LABEL $DATA ext4 defaults,noatime 0 2" >> /etc/fstab
  findmnt -n "$DATA" >/dev/null || mount "$DATA"
}
prepare_disk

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
  install -d -o foundationdb -g foundationdb -m 0755 "$FDB_DATA"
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

# 4 cores, 32 GB per box: three fdbserver processes at the 8 GiB default
# memory, a core and ~8 GB left for metad and the page cache. Starting
# values: tune them from the lab bench.
[fdbserver.4500]
class = stateless
[fdbserver.4501]
class = transaction
[fdbserver.4502]
class = storage

[backup_agent]
command = /usr/lib/foundationdb/backup_agent/backup_agent
logdir = /var/log/foundationdb
$backup_creds

[backup_agent.1]
EOF
# The package's default datadir, never ours.
if [ -z "$RENDER" ]; then rm -rf /var/lib/foundationdb/data/4500; fi

# Never start fdbserver on the root filesystem when the data disk is missing.
printf '[Unit]\nRequiresMountsFor=%s\n' "$DATA" | put 0644 /etc/systemd/system/foundationdb.service.d/platinum.conf || true

# --- 6. firewall -------------------------------------------------------------------
allow_set=$(IFS=,; echo "${ALLOW[*]}")
ssh_rule=""
[ -n "$SSH_FROM" ] && ssh_rule="    tcp dport 22 ip saddr != { $SSH_FROM, $allow_set } drop"
cat <<EOF | put 0644 /etc/platinum/fdb-firewall.nft || true
#!/usr/sbin/nft -f
# Rendered by infra/fdb/install-fdb-box.sh, loaded by platinum-fdb-firewall.service.
# FoundationDB (4500-4509) and metad (7600 ops, 7601 chunks, 7602 file API)
# answer only the private network; metad's own -allow filters again.
table inet platinum_fdb
delete table inet platinum_fdb
table inet platinum_fdb {
  chain input {
    type filter hook input priority filter - 5; policy accept;
    iif lo accept
    tcp dport { 4500-4509, 7600-7602 } ip saddr { $allow_set } accept
    tcp dport { 4500-4509, 7600-7602 } drop
$ssh_rule
  }
}
EOF
if [ -z "$RENDER" ]; then
  install -m 0644 "$HERE/../systemd/platinum-fdb-firewall.service" /etc/systemd/system/platinum-fdb-firewall.service
  nft -c -f /etc/platinum/fdb-firewall.nft || fdb_die "the rendered firewall does not parse"
fi
run systemctl daemon-reload
run systemctl enable platinum-fdb-firewall.service
run systemctl restart platinum-fdb-firewall.service

# --- 7. box env + watch -------------------------------------------------------------
{
  echo "# Rendered by infra/fdb/install-fdb-box.sh"
  echo "PT_FDB_PRIVATE_IP=$PRIVATE_IP"
  if [ -n "$ENV_FROM" ] && [ -f "$ENV_FROM" ]; then grep -E '^(PT_SENTRY_DSN|PT_SENTRY_ENV|PT_ONFAILURE_URL)=' "$ENV_FROM" || true; fi
} | put 0600 /etc/platinum/fdb-box.env || true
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
    st=$(fdbcli -C "$CF" --exec 'status json' --timeout 10 2>/dev/null) && [ -n "$st" ] && break
    sleep 5
  done
  if printf '%s' "$st" | jq -e '.cluster.configuration.redundancy_mode' >/dev/null 2>&1; then
    fdb_log "the database is already configured ($(printf '%s' "$st" | jq -r '.cluster.configuration.redundancy_mode')); configure new skipped"
  else
    out=$(fdbcli -C "$CF" --exec 'configure new double ssd' --timeout 120 2>&1) || true
    case "$out" in
      *"Database created"*) fdb_log "configure new double ssd: database created" ;;
      *"already exists"*) fdb_log "the database already exists; configure new skipped" ;;
      *) fdb_die "configure new double ssd failed: $out" ;;
    esac
  fi
  fdb_log "cluster: $(fdbcli -C "$CF" --exec 'status minimal' --timeout 20 2>&1 | head -1)"
fi
fdb_log "done on $HOSTNAME_ ($PRIVATE_IP)"
