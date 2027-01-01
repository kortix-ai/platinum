#!/bin/bash
# A TEMPLATE KEEPS THE FILE CAPABILITIES ITS IMAGE SHIPS, AND NO OTHER XATTR.
#
# template-from-docker.sh extracts `podman export`'s tar into the tree that
# mkfs.ext4 -d copies into the template. podman writes each file's
# security.capability into that tar, and a plain `tar -xf` dropped it: ping lost
# cap_net_raw and newuidmap/newgidmap lost cap_setuid/cap_setgid in every
# template, so a non-root user could not ping or run rootless Docker/podman.
#
#   1. the wrapper extracts the rootfs tar once, with --xattrs and an include
#      filter of security.capability alone (no --acls, no --selinux);
#   2. live (Linux, root, GNU tar, setcap/getcap, python3): that exact line, on a
#      tar whose file is owned by 1000 and carries security.capability, user.*,
#      trusted.* and security.selinux, restores the capability (after tar's
#      chown, which would clear it), keeps owner and mode, and sets nothing
#      else; the plain `tar -xf` it replaced drops it; and mkfs.ext4 -d carries
#      it into the image.
#
# PT_TFD_SCRIPT points it at another copy of the wrapper.
set -u
cd "$(dirname "$0")/.." || exit 1
SCRIPT="${PT_TFD_SCRIPT:-scripts/template-from-docker.sh}"
fail=0
pass() { echo "  PASS $*"; }
bad() { echo "  FAIL $*"; fail=1; }

# --- 1. the extraction line ---------------------------------------------------
x=$(grep -E '^[[:space:]]*[^#[:space:]].*"\$WORK/rootfs\.tar".*-C "\$WORK/rfs"' "$SCRIPT")
if [ "$(printf '%s\n' "$x" | grep -c .)" = 1 ]; then pass "one extraction of the rootfs tar into the build tree"
else bad "expected one rootfs extraction line, found: $x"; fi
case " $x " in
  *" --xattrs "*) pass "it restores xattrs (--xattrs)" ;;
  *) bad "no --xattrs: every file capability is dropped ($x)" ;;
esac
incl=$(printf '%s\n' "$x" | grep -oE -- '--xattrs-include=[^[:space:]]+' | tr '\n' ' ')
if [ "$incl" = "--xattrs-include=security.capability " ]; then pass "it restores security.capability and nothing else"
else bad "include filter is '${incl:-none}', want --xattrs-include=security.capability alone"; fi
if printf '%s' "$x" | grep -qE -- '--acls|--selinux'; then bad "the extraction restores ACLs or SELinux labels from the image"
else pass "no ACLs or SELinux labels from the image"; fi

# --- 2. live ------------------------------------------------------------------
if [ "$(uname -s)" != Linux ] || [ "$(id -u)" != 0 ] || ! tar --version 2>/dev/null | grep -q 'GNU tar' \
   || ! command -v setcap >/dev/null || ! command -v getcap >/dev/null || ! command -v python3 >/dev/null; then
  echo "  SKIP live check (needs Linux, root, GNU tar, setcap/getcap, python3)"
else
  T=$(mktemp -d)
  trap 'rm -rf "$T"' EXIT
  f=usr/bin/ping
  mkdir -p "$T/src/usr/bin" "$T/WORK/rfs" "$T/plain"
  printf '#!/bin/sh\n' > "$T/src/$f"
  chmod 0755 "$T/src/$f"; chown 1000:1000 "$T/src/$f"
  setcap cap_net_raw=ep "$T/src/$f"
  python3 -I -c 'import os, sys
for k, v in ((b"user.pt", b"u"), (b"trusted.pt", b"t"), (b"security.selinux", b"system_u:object_r:bin_t:s0")):
    os.setxattr(sys.argv[1], k, v)' "$T/src/$f"
  tar --xattrs --xattrs-include='*' -cf "$T/WORK/rootfs.tar" -C "$T/src" .
  keys=$(python3 -I -c 'import sys, tarfile
print(" ".join(sorted({k[13:] for m in tarfile.open(sys.argv[1]) for k in m.pax_headers if k.startswith("SCHILY.xattr.")})))' "$T/WORK/rootfs.tar")
  if [ "$keys" = "security.capability security.selinux trusted.pt user.pt" ]; then pass "live: the image tar carries all four xattrs"
  else bad "live: the image tar carries '$keys', so the filter checks below prove nothing"; fi
  xa() { python3 -I -c 'import os, sys; print(" ".join(sorted(os.listxattr(sys.argv[1]))))' "$1"; }
  WORK="$T/WORK" eval "$x" 2>"$T/err" || bad "the extraction line failed: $(cat "$T/err")"
  got=$(getcap "$T/WORK/rfs/$f")
  case "$got" in *cap_net_raw=ep*) pass "live: the capability survives the extraction and its chown ($got)" ;;
    *) bad "live: capability lost: '$got'" ;; esac
  if [ "$(stat -c '%u:%g %a' "$T/WORK/rfs/$f")" = "1000:1000 755" ]; then pass "live: owner and mode are the tar's (1000:1000 755)"
  else bad "live: owner/mode $(stat -c '%u:%g %a' "$T/WORK/rfs/$f")"; fi
  if [ "$(xa "$T/WORK/rfs/$f")" = security.capability ]; then pass "live: no user.*, trusted.* or security.selinux xattr from the image"
  else bad "live: xattrs restored: $(xa "$T/WORK/rfs/$f")"; fi
  tar -xf "$T/WORK/rootfs.tar" -C "$T/plain"
  if [ -z "$(getcap "$T/plain/$f")" ]; then pass "live: control: the plain tar -xf drops it"
  else bad "live: control: plain tar -xf kept '$(getcap "$T/plain/$f")', so this test proves nothing"; fi
  if command -v mkfs.ext4 >/dev/null && command -v debugfs >/dev/null; then
    truncate -s 16M "$T/img"
    mkfs.ext4 -q -d "$T/WORK/rfs" -F -O ^has_journal "$T/img" >/dev/null 2>&1
    if debugfs -R "ea_list /$f" "$T/img" 2>/dev/null | grep -q 'security\.capability'; then pass "live: mkfs.ext4 -d carries it into the image"
    else bad "live: the image has no security.capability on /$f"; fi
  else echo "  SKIP mkfs.ext4 -d check (no mkfs.ext4/debugfs)"; fi
fi

[ "$fail" -eq 0 ] && echo "template-file-caps: OK"
exit "$fail"
