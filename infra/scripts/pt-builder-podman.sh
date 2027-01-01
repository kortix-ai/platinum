#!/bin/sh
# podman as pt-builder, against pt-builder's own image store: the rootless half
# of PT_BUILD_ROOTLESS=1 (hosts/host-agent/cmd/host-agent/build_rootless.go).
#
#   pt-builder-podman.sh [--cgroup <dir>] [--cache-scope <scope> | --store <name>] [--https-only] <podman args...>
#
# Run as root. The host agent runs `podman build` and the store's prune through
# it, and template-from-docker.sh --rootless its create/export/inspect, so the
# image a build commits and the image the wrapper exports are the same.
# Provisioned by ensure-build-rootless.sh.
#
# Every call first moves into a leaf of systemd's pt-builds.slice, whose cgroup
# is pt.slice/pt-builds.slice, when it exists. It is the cgroup the build egress
# guard matches and whose CPU and IO limits apply; the agent's systemd-run scope
# puts us in it already, but in a scope a rootless crun cannot leave, so every
# RUN step would share the scope's cgroup with podman itself.
#   --cgroup <leaf>  the agent's own leaf for one `podman build`
#                    (pt.slice/pt-builds.slice/r-<n>), mandatory: pt_build_in
#                    pairs a build only with listeners in its own leaf.
#   --store <name>   the leaf of that name, the build's own, mandatory too: the
#                    store is removed when the leaf is empty.
#   otherwise        the shared pt.slice/pt-builds.slice/rootless, best effort
#                    (the wrapper's export, the prune).
#
# --https-only is for a pull with a login (registry_login.go): a registry can send podman
# on to an address without TLS, and the login or its token with it. Plain HTTP goes
# through a proxy at port 0, which nothing can be.
#
# --cache-scope <scope> is the build's org (16 lowercase hex characters, the
# CP's hash of the template's org; build_cache.go), mandatory for a build.
# buildah keeps RUN --mount=type=cache in $TMPDIR/buildah-cache-<uid>/<id>, keyed
# by nothing but the id, so with one TMPDIR every org's `id=pip` was the same
# directory. A build runs with TMPDIR=$home/tmp/s-<scope>: its own cache parent,
# made by pt-builder itself (root never writes into a directory pt-builder owns)
# and stamped on every build, which is what the agent's prune ages it by. Every
# other call (prune, the wrapper's create/export/inspect) keeps $home/tmp. A
# scope of any other shape is refused; a build without one (an older agent)
# gets a random one-off scope. Never the shared directory.
#
# Rootless podman keeps one long-lived pause process per user (catatonit), born
# wherever the first podman after it is gone runs. When there is none, it is
# started first in the shared leaf (`podman unshare true`, ~0.1 s), so it never
# pins a build's leaf (which the agent then could not remove) or a systemd unit.
#
# setpriv, not su/runuser -l/sudo -u: no PAM session, so pam_systemd never moves
# the build into user.slice. No --no-new-privs: rootless podman needs the setuid
# newuidmap/newgidmap to map its subordinate range.
#
# Refuses (exit 125, podman's own "could not run" code) instead of falling back
# to root, and refuses rather than let the store land on the OS root disk when
# the bind mount is missing. Test seams: PT_ROOTLESS_ETC, PT_SUBID_DIR,
# PT_ROOTLESS_CGROUP_PARENT, PT_ROOTLESS_RUNDIR, PT_ROOTLESS_STORES.
set -eu
user=pt-builder
home=/var/lib/pt-builder
etc=${PT_ROOTLESS_ETC:-/etc/pt-builder}
subid=${PT_SUBID_DIR:-/etc}
parent=${PT_ROOTLESS_CGROUP_PARENT:-/sys/fs/cgroup/pt.slice/pt-builds.slice}
rundir=${PT_ROOTLESS_RUNDIR:-/run/pt-builder}
stores=${PT_ROOTLESS_STORES:-/run/pt-store}

die() { echo "ERROR: rootless build: $*. Refusing to build as root (infra/scripts/ensure-build-rootless.sh)." >&2; exit 125; }
# podman as pt-builder; execs, so call it last or in a subshell.
as_builder() {
  [ -z "$own" ] || set -- --root "$own/storage" --runroot "$own/run" --tmpdir "$own/tmp" "$@"
  set -- setpriv --reuid="$user" --regid="$user" --clear-groups --reset-env -- \
    env XDG_RUNTIME_DIR="${own:-$rundir}${own:+/run}" TMPDIR="$tmp" ${https:+HTTP_PROXY=http://127.0.0.1:0} ${own:+HOME="$own" CONTAINERS_CONF_OVERRIDE="$etc/own-store.conf"} \
    CONTAINERS_CONF="$etc/containers.conf" CONTAINERS_STORAGE_CONF="$etc/storage.conf" \
    podman "$@"
  # A new namespace of podman's, which its pause process keeps, has a copy of every
  # mount there is then. A copy of another build's store would keep that store in use
  # after its build, so podman starts where there is none, and none arrives. Other
  # mounts of the host still do, as they do without this.
  [ -d "$stores" ] || exec "$@"
  exec unshare --mount --propagation slave -- sh -c '
    stores=$1 own=$2; shift 2
    mount --make-private "$(stat -c %m "$stores")" || exit 125
    for m in "$stores"/*; do
      [ "$m" = "$own" ] || ! mountpoint -q "$m" || umount -l "$m" || exit 125
    done
    exec "$@"' pt-own-mounts "$stores" "${own%/p}" "$@"
}
# 16 lowercase hex, spelled out: a [a-f] range follows the locale's collation in some shells.
valid_scope() {
  [ "${#1}" -eq 16 ] || return 1
  case $1 in *[!0123456789abcdef]*) return 1 ;; esac
}
# r-<digits>-<digits>, the name of the build's cgroup leaf.
valid_store() {
  a=${1#r-} b=${1##*-}
  a=${a%%-*}
  [ "$1" = "r-$a-$b" ] || return 1
  case $a in ""|*[!0123456789]*) return 1 ;; esac
  case $b in ""|*[!0123456789]*) return 1 ;; esac
}
pause_alive() {
  p=$(cat "$rundir/libpod/tmp/pause.pid" 2>/dev/null) && [ -n "$p" ] && kill -0 "$p" 2>/dev/null
}
shared=""
[ -d "$parent" ] && shared="$parent/rootless"
cgroup="" must=0 scope="" scoped=0 own="" https=""
while [ $# -gt 0 ]; do
  case $1 in
    --cgroup) [ $# -ge 2 ] || die "--cgroup needs a directory"; cgroup=$2 must=1; shift 2 ;;
    --cache-scope) [ $# -ge 2 ] || die "--cache-scope needs a value"; scope=$2 scoped=1; shift 2 ;;
    --store) [ $# -ge 2 ] || die "--store needs a name"
      valid_store "$2" || die "--store must be the name of a build's cgroup leaf"
      own="$stores/$2/p" cgroup="$parent/$2" must=1; shift 2 ;;
    --https-only) https=1; shift ;;
    *) break ;;
  esac
done
[ "$must" = 1 ] || cgroup=$shared
tmp="$home/tmp"
if [ "$scoped" = 1 ]; then
  valid_scope "$scope" || die "--cache-scope must be 16 lowercase hex characters"
  tmp="$home/tmp/s-$scope"
fi
# A build's own store: images, containers, volumes, locks, caches, runtime files and
# podman's own notes (HOME) in the filesystem the agent mounted for the build and
# removes with it (build_store.go). podman takes a runroot of 50 characters at most.
# Its pause process is its own too: it starts in the build's leaf, sees the mount, and
# is killed with the leaf.
if [ -n "$own" ]; then
  [ "$scoped" = 0 ] || die "a build with its own --store has its own caches and takes no --cache-scope"
  [ -r "$etc/own-store.conf" ] || die "no $etc/own-store.conf"
  mountpoint -q "${own%/p}" || die "${own%/p} is not mounted"
  tmp="$own/cache"
fi
case "${1:-} ${2:-}" in
  "build "*|"buildx "*|"image build")
    if [ "$scoped" != 1 ] && [ -z "$own" ]; then
      # An agent older than this script (the gap in a host roll) sends no scope.
      # Refusing would fail the build as a host fault (podman 125); a one-off
      # scope keeps it off the shared $home/tmp, isolated, with no cache reuse.
      scope=$(od -An -N8 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n')
      valid_scope "$scope" || die "a build without --cache-scope could not get a one-off scope"
      scoped=1 tmp="$home/tmp/s-$scope"
      echo "pt-builder-podman: a build without --cache-scope runs under one-off scope $scope (no cache reuse)" >&2
    fi ;;
esac
[ "$(id -u)" -eq 0 ] || die "pt-builder-podman.sh must start as root"
id "$user" >/dev/null 2>&1 || die "no $user user"
grep -q "^$user:" "$subid/subuid" && grep -q "^$user:" "$subid/subgid" || die "no $user range in $subid/subuid and $subid/subgid"
[ -r "$etc/containers.conf" ] && [ -r "$etc/storage.conf" ] || die "no $etc/containers.conf or storage.conf"
mountpoint -q "$home" || die "$home is not mounted (its image store would land on the OS root disk)"
# Rootless podman maps the range through these setuid helpers; host-install.sh installs podman
# without its Recommends, which is where they come from.
command -v newuidmap >/dev/null && command -v newgidmap >/dev/null || die "no newuidmap/newgidmap (apt-get install uidmap)"
# /run is a tmpfs: tmpfiles.d recreates this at boot; recreate it here too.
[ -d "$rundir" ] || install -d -m 0700 -o "$user" -g "$user" "$rundir"
# rootless_storage_path and TMPDIR: podman stats both before it does anything.
{ [ -d "$home/storage" ] && [ -d "$home/tmp" ]; } \
  || install -d -m 0700 -o "$user" -g "$user" "$home/storage" "$home/tmp" \
  || die "cannot create $home/storage and $home/tmp"
# podman re-execs itself into its user namespace and fails if it cannot chdir
# back to a cwd pt-builder may not enter (root's, a 0750 home). Every path the
# callers pass is absolute.
cd /
# The scope's TMPDIR, as pt-builder: a link planted at the name can only lead
# where pt-builder could write anyway. touch: the prune's "last used".
if [ "$scoped" = 1 ]; then
  setpriv --reuid="$user" --regid="$user" --clear-groups --reset-env -- \
    sh -c 'mkdir -p -m 0700 "$1" && chmod 0700 "$1" && touch "$1"' pt-cache-dir "$tmp" \
    || die "cannot create $tmp"
fi
if [ -n "$own" ]; then
  # Its parent is root's.
  [ -d "$own" ] || install -d -m 0700 -o "$user" -g "$user" "$own" || die "cannot create $own"
  setpriv --reuid="$user" --regid="$user" --clear-groups --reset-env -- \
    sh -c 'mkdir -p -m 0700 "$1/storage" "$1/tmp" "$1/cache" "$1/run"' pt-store-dir "$own" \
    || die "cannot create $own"
fi
if [ -z "$own" ] && [ -n "$shared" ] && [ "$cgroup" != "$shared" ] && ! pause_alive; then
  # `echo 0` moves the writing process: the subshell, not this script.
  # Not part of the build: the pause process gets the default TMPDIR.
  ( tmp="$home/tmp"; mkdir -p "$shared" && echo 0 > "$shared/cgroup.procs" && as_builder unshare true ) >/dev/null 2>&1 || true
fi
if [ -n "$cgroup" ] && ! { mkdir -p "$cgroup" && echo $$ > "$cgroup/cgroup.procs"; } 2>/dev/null; then
  [ "$must" = 0 ] || die "cannot enter $cgroup, the cgroup the build egress guard matches"
fi

as_builder "$@"
