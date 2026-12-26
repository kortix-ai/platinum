#!/bin/sh
# podman as pt-builder, against pt-builder's own image store: the rootless half
# of PT_BUILD_ROOTLESS=1 (hosts/host-agent/cmd/host-agent/build_rootless.go).
#
#   pt-builder-podman.sh [--cgroup <dir>] [--cache-scope <scope>] <podman args...>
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
#   otherwise        the shared pt.slice/pt-builds.slice/rootless, best effort
#                    (the wrapper's export, the prune).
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
# PT_ROOTLESS_CGROUP_PARENT, PT_ROOTLESS_RUNDIR.
set -eu
user=pt-builder
home=${PT_ROOTLESS_HOME:-/var/lib/pt-builder}
etc=${PT_ROOTLESS_ETC:-/etc/pt-builder}
subid=${PT_SUBID_DIR:-/etc}
parent=${PT_ROOTLESS_CGROUP_PARENT:-/sys/fs/cgroup/pt.slice/pt-builds.slice}
rundir=${PT_ROOTLESS_RUNDIR:-/run/pt-builder}

die() { echo "ERROR: rootless build: $*. Refusing to build as root (infra/scripts/ensure-build-rootless.sh)." >&2; exit 125; }
# podman as pt-builder; execs, so call it last or in a subshell.
as_builder() {
  exec setpriv --reuid="$user" --regid="$user" --clear-groups --reset-env -- \
    env XDG_RUNTIME_DIR="$rundir" TMPDIR="$tmp" \
    CONTAINERS_CONF="$etc/containers.conf" CONTAINERS_STORAGE_CONF="$etc/storage.conf" \
    podman "$@"
}
# 16 lowercase hex, spelled out: a [a-f] range follows the locale's collation in some shells.
valid_scope() {
  [ "${#1}" -eq 16 ] || return 1
  case $1 in *[!0123456789abcdef]*) return 1 ;; esac
}
pause_alive() {
  f="$rundir/libpod/tmp/pause.pid"
  [ -f "$f" ] && [ ! -L "$f" ] || return 1
  p=$(head -c 32 "$f" 2>/dev/null | tr -dc '0-9') && [ -n "$p" ] && kill -0 "$p" 2>/dev/null
}
shared=""
[ -d "$parent" ] && shared="$parent/rootless"
cgroup="" must=0 scope="" scoped=0
while [ $# -gt 0 ]; do
  case $1 in
    --cgroup) [ $# -ge 2 ] || die "--cgroup needs a directory"; cgroup=$2 must=1; shift 2 ;;
    --cache-scope) [ $# -ge 2 ] || die "--cache-scope needs a value"; scope=$2 scoped=1; shift 2 ;;
    *) break ;;
  esac
done
[ "$must" = 1 ] || cgroup=$shared
tmp="$home/tmp"
if [ "$scoped" = 1 ]; then
  valid_scope "$scope" || die "--cache-scope must be 16 lowercase hex characters"
  tmp="$home/tmp/s-$scope"
fi
case "${1:-} ${2:-}" in
  "build "*|"buildx "*|"image build")
    if [ "$scoped" != 1 ]; then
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
# Refuse symlinks and create as $user (never root install -d) so a symlink
# planted inside $home cannot cause root to chown/chmod an arbitrary host path.
[ ! -L "$home/storage" ] && [ ! -L "$home/tmp" ] || die "refusing symlink in $home"
{ [ -d "$home/storage" ] && [ -d "$home/tmp" ]; } \
  || setpriv --reuid="$user" --regid="$user" --clear-groups --reset-env -- \
       sh -c 'mkdir -p -m 0700 "$1" "$2"' pt-builder-dirs "$home/storage" "$home/tmp" \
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
if [ -n "$shared" ] && [ "$cgroup" != "$shared" ] && ! pause_alive; then
  # `echo 0` moves the writing process: the subshell, not this script.
  # Not part of the build: the pause process gets the default TMPDIR.
  ( tmp="$home/tmp"; mkdir -p "$shared" && echo 0 > "$shared/cgroup.procs" && as_builder unshare true ) >/dev/null 2>&1 || true
fi
if [ -n "$cgroup" ] && ! { mkdir -p "$cgroup" && echo $$ > "$cgroup/cgroup.procs"; } 2>/dev/null; then
  [ "$must" = 0 ] || die "cannot enter $cgroup, the cgroup the build egress guard matches"
fi

as_builder "$@"
