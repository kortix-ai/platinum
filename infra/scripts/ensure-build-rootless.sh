#!/bin/sh
# Provision the unprivileged user that runs template-build `podman build` when
# PT_BUILD_ROOTLESS=1 (hosts/host-agent/cmd/host-agent/build_rootless.go).
# Idempotent; inert until the flag is set.
#
# Rootless podman runs a Dockerfile RUN step as root of a user namespace owned
# by this user: container root is the host uid of pt-builder, every other
# container id lands in pt-builder's subordinate range. Its image store keeps
# container ids in the layers by design, so the image the wrapper exports is
# the same one a rootful build commits.
#
#   user     pt-builder, a system account: no shell, no password, no groups.
#   ids      pt-builder:1073741824:268435456 in /etc/subuid and /etc/subgid.
#            Below root's build range (2147483647, ensure-build-userns.sh) and
#            far above ubuntu's 100000:65536. Container uids up to 268435455
#            map; an existing line is never edited or removed.
#   store    $DATA/pt-builder (0700, pt-builder), on the data volume, bind
#            mounted at /var/lib/pt-builder (its home). /var/platinum stays
#            0750: pt-builder never traverses it, so it cannot reach a
#            template, a sandbox disk or host.env.
#   runtime  /run/pt-builder (tmpfiles.d), its XDG_RUNTIME_DIR.
#   config   /etc/pt-builder/{containers,storage,own-store}.conf, root-owned, so an
#            escaped build running as pt-builder cannot rewrite what the next
#            build runs (runtime, hooks, storage). pt-builder-podman.sh
#            points podman at them.
#
# host-install.sh and 01-bootstrap.sh run this at install, deploy-hosts.sh on
# every roll. Test seams: PT_SUBID_DIR, PT_ROOTLESS_DATA, PT_ROOTLESS_ETC,
# PT_ROOTLESS_SYSTEMD, PT_ROOTLESS_TMPFILES, PT_ROOTLESS_HOME, PT_ROOTLESS_DRY
# (skip useradd, chown, systemctl and mount).
set -eu
user=pt-builder
ids="1073741824:268435456"
subid_dir=${PT_SUBID_DIR:-/etc}
data=${PT_ROOTLESS_DATA:-/var/platinum/data}
etc=${PT_ROOTLESS_ETC:-/etc/pt-builder}
unitdir=${PT_ROOTLESS_SYSTEMD:-/etc/systemd/system}
tmpfiles=${PT_ROOTLESS_TMPFILES:-/etc/tmpfiles.d}
dry=${PT_ROOTLESS_DRY:-0}
home=${PT_ROOTLESS_HOME:-/var/lib/pt-builder}
store="$data/pt-builder"
unit='var-lib-pt\x2dbuilder.mount'

run() { if [ "$dry" = 1 ]; then echo "dry: $*"; else "$@"; fi; }

if [ "$dry" != 1 ] && ! id "$user" >/dev/null 2>&1; then
  useradd --system --user-group --no-create-home --home-dir "$home" \
    --shell /usr/sbin/nologin "$user"
fi

line="$user:$ids"
for f in "$subid_dir/subuid" "$subid_dir/subgid"; do
  [ -e "$f" ] || { : > "$f"; chmod 0644 "$f"; }
  if ! grep -qxF "$line" "$f"; then
    if grep -q "^$user:" "$f"; then
      # Someone gave pt-builder other ids by hand. Two ranges would both be
      # mapped; refuse rather than guess which one the store was built with.
      echo "build rootless: $f already has a different $user range; leaving it" >&2
      exit 1
    fi
    if [ -s "$f" ] && [ -n "$(tail -c 1 "$f")" ]; then echo >> "$f"; fi
    echo "$line" >> "$f"
  fi
done

mkdir -p "$etc" "$unitdir" "$tmpfiles" "$store"
chmod 0755 "$etc"
chmod 0700 "$store"
run chown "$user:$user" "$store"
# Repair a store an older 01-bootstrap.sh re-run handed to platinum (its chown -R
# of /var/platinum went through it): rootless podman then cannot open
# storage/libpod/bolt_state.db and every build fails. Only what platinum owns is
# changed; files of pt-builder's subordinate ids keep theirs.
if [ "$dry" = 1 ] || id platinum >/dev/null 2>&1; then
  run find "$store" -user platinum -exec chown -h "$user:$user" {} +
fi

cat > "$etc/storage.conf" <<EOF
# Managed by platinum (ensure-build-rootless.sh). pt-builder's image store, on
# the data volume through the /var/lib/pt-builder bind mount. A rootless podman
# ignores graphroot; rootless_storage_path is its graphroot. The runroot is
# \$XDG_RUNTIME_DIR/containers (/run/pt-builder/containers).
[storage]
driver = "overlay"
rootless_storage_path = "$home/storage"
EOF
cat > "$etc/containers.conf" <<EOF
# Managed by platinum (ensure-build-rootless.sh). Read instead of every other
# containers.conf (CONTAINERS_CONF), so root's drop-ins never apply here.
[engine]
# pt-builder has no systemd user session: no scope, no D-Bus, no journald.
# Build processes stay in the agent's pt-builds.slice scope, where the build
# egress guard (pt_build_out) matches them.
cgroup_manager = "cgroupfs"
events_logger = "file"
events_logfile_max_size = 1048576
# Committed layers are staged inside the store, on the data volume.
image_copy_tmp_dir = "storage"
EOF
cat > "$etc/own-store.conf" <<EOF
# Managed by platinum (ensure-build-rootless.sh). On top of containers.conf for a
# build with a store of its own (pt-builder-podman.sh --store).
[engine]
# podman's locks are otherwise one table per user, where a store deleted with its
# build would keep the ones it took.
lock_type = "file"
EOF
chmod 0644 "$etc/storage.conf" "$etc/containers.conf" "$etc/own-store.conf"

printf 'd /run/pt-builder 0700 %s %s -\n' "$user" "$user" > "$tmpfiles/pt-builder.conf"
chmod 0644 "$tmpfiles/pt-builder.conf"

cat > "$unitdir/$unit" <<EOF
# Managed by platinum (ensure-build-rootless.sh). pt-builder's home and image
# store live on the data volume; the bind keeps /var/platinum closed to it.
[Unit]
Description=Platinum rootless build store
RequiresMountsFor=$data
ConditionPathIsDirectory=$store

[Mount]
What=$store
Where=$home
Type=none
Options=bind

[Install]
WantedBy=local-fs.target
EOF
chmod 0644 "$unitdir/$unit"

if [ "$dry" != 1 ]; then
  systemd-tmpfiles --create "$tmpfiles/pt-builder.conf"
  install -d -m 0700 -o "$user" -g "$user" "$home"
  systemctl daemon-reload
  systemctl enable --now "$unit" >/dev/null 2>&1 || systemctl start "$unit"
  # An active bind mount outlives its source: after the store dir is removed or
  # the data volume re-created, $home still points at the old directory, and the
  # install -d below fails with ENOENT. Remount only then, so a normal roll
  # never touches a live mount.
  if [ ! "$home" -ef "$store" ]; then
    echo "build rootless: $home does not point at $store; remounting" >&2
    systemctl restart "$unit"
  fi
  mountpoint -q "$home" || { echo "build rootless: $home is not mounted" >&2; exit 1; }
  [ "$home" -ef "$store" ] || { echo "build rootless: $home is mounted but is not $store" >&2; exit 1; }
  # The bind mount's root is the store dir itself; podman's dirs go inside it.
  install -d -m 0700 -o "$user" -g "$user" "$home/storage" "$home/tmp"
fi
echo "build rootless: $user ($line) store $store at $home"
