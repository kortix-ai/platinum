package main

// The in-guest pressure guard (pt-guard.sh) and the tmpfs it runs from.
//
// The guest's control path (the agent's exec, the network keepalive, the
// terminal holder) shared everything with the user's work: one cgroup, one
// page cache, one disk, and files on that disk (/tmp is a loop file on the
// root disk). Under a write storm it blocked with the rest (prod 2026-11-04
// 19:06, main2). The guard puts the control path in a cgroup of its own with
// CPU and memory protection, and slows the work's writes (never the control
// path's) once the disk stays saturated; see pt-guard.sh.
//
// It is installed by the baseline exec (guest_baseline.go) after every boot,
// restore and resume, and once per running guest when the host agent starts:
// the same live path every other guest fix-up takes. It runs from /run/pt, a
// small tmpfs, with its own copy of sleep, so once started it never reads the
// guest's disk. A second install of the same version changes nothing; a new
// version replaces the running one.

import (
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"fmt"
	"strings"
)

//go:embed pt-guard.sh
var ptGuardScript string

// ptGuardVersion names this build's guard: an install of another replaces it.
func ptGuardVersion() string {
	s := sha256.Sum256([]byte(ptGuardScript))
	return hex.EncodeToString(s[:6])
}

// guestPathPrefix starts a host-internal exec's script: the PATH a login
// shell would set, without the login shell. `sh -lc` read /etc/profile and
// every profile.d script from the guest's disk before the script ran, so each
// such exec blocked on a stalled disk (prod 2026-11-04 19:06, main2).
const guestPathPrefix = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin${PATH:+:$PATH}; export PATH; "

// guestRunTmpfs mounts /run/pt (a tmpfs) when it is not: what the control
// path keeps on it never waits on the guest's disk.
const guestRunTmpfs = `mkdir -p /run/pt 2>/dev/null
grep -qs ' /run/pt tmpfs ' /proc/mounts || mount -t tmpfs -o size=16m,mode=0755 pt-run /run/pt 2>/dev/null
`

// guestScratchCaches routes rebuildable caches onto /scratch, the box's
// never-saved disk, when it has one: what a package manager or compiler
// caches there costs no RPO, no commit bandwidth and no write-back on the
// saved disks. Only caches that are pure caches, only where the user set
// nothing (a profile.d file the box's own settings come before or override),
// and never the pnpm store or cargo's target dirs: pnpm hard-links from its
// store into node_modules, so a store on another disk turns every install
// into copies on the saved one, and a shared CARGO_TARGET_DIR mixes repos.
//
// Not on a PTXP box (/etc/pt-experience): ptxp routes every class there
// itself (docs/internal/storage-classes.md), and one router per box keeps
// one answer to where a byte lives, so a file an older host agent wrote
// there is removed. The paths are that doc's canonical /scratch/cache/<tool>;
// a file with other content (the first version's /scratch/.cache) is
// rewritten, so every guest converges.
const guestScratchCaches = `F=/etc/profile.d/pt-scratch-caches.sh
if [ -z "$R" ] && [ -e /etc/pt-experience ]; then
  # A PTXP box: ptxp routes it. A file an older host agent wrote goes (only ours).
  grep -qs 'host-agent guest_guard.go' "$F" && rm -f "$F" && echo "scratch caches: left to ptxp"
elif [ -z "$R" ] && grep -qs ' /scratch ' /proc/mounts && [ -d /etc/profile.d ]; then
  cat > "$F.new" <<'PTSCRATCH'
# Rebuildable caches on /scratch, the never-saved disk (host-agent guest_guard.go).
if [ -d /scratch ] && [ -w /scratch ]; then
  for kv in XDG_CACHE_HOME=/scratch/cache npm_config_cache=/scratch/cache/npm YARN_CACHE_FOLDER=/scratch/cache/yarn \
            PIP_CACHE_DIR=/scratch/cache/pip GOCACHE=/scratch/cache/go/build BUN_INSTALL_CACHE_DIR=/scratch/cache/bun \
            UV_CACHE_DIR=/scratch/cache/uv; do
    k=${kv%%=*}
    eval "[ -n \"\${$k:-}\" ]" || export "$kv"
  done
  unset kv k
fi
PTSCRATCH
  # Rewritten when it differs (an older agent's paths), silent when it does not.
  if cmp -s "$F.new" "$F"; then rm -f "$F.new"; else mv -f "$F.new" "$F" && echo "scratch caches on"; fi
fi
`

// guestZram gives a guest with no swap a compressed swap in RAM, a quarter of
// its memory. With no swap at all the kernel can answer anonymous memory
// pressure only by evicting page cache: the binaries and libraries of every
// running process, read back from the disk at once, which is the stall
// (main2 2026-11-05 16:45: ~30 GB of anonymous memory for minutes, page cache
// down to 1-2 GB, load 190, nothing answered). With zram the coldest
// anonymous pages are compressed instead (typically 3:1 for a dev box's
// heaps), so the page cache that keeps the box running stays.
//
// The costs: CPU to compress (zstd, else lz4), only under pressure; and RAM
// the compressed pages take, which is bounded by the size and counts as
// used for a live resize down. pt-control's swap stays off (pt-guard.sh), so
// the control path is never swapped. A guest that has a swap of its own is
// left alone, as is one whose zram0 is already in use. Sized at boot: a
// later live resize keeps it (a swap in use cannot be resized), and the next
// boot sizes it again.
//
// MemTotal is read and multiplied in the shell, never in awk: Debian's and
// Ubuntu's default awk (mawk 1.3.4 20200120, node:22's) prints MemTotal*1024 of
// an 8 GiB guest as 8.32865e+09, dash's $((mt / 4)) then stops the whole
// baseline with "Illegal number" (exit 2), and such a guest got neither this
// swap nor pt-guard (prod 2026-12-05: every node:22-based template, OOM-killed
// builds at 8 and 16 GiB). pt-guard.sh reads it the same way.
const guestZram = `if [ -z "$R" ] && [ -r /proc/swaps ] && [ "$(wc -l < /proc/swaps)" -le 1 ]; then
  [ -e /sys/block/zram0 ] || modprobe zram num_devices=1 2>/dev/null
  zd=$(cat /sys/block/zram0/disksize 2>/dev/null)
  if [ "$zd" = 0 ]; then
    mt=0; while read -r k v _; do [ "$k" = MemTotal: ] && { mt=$((v * 1024)); break; }; done < /proc/meminfo
    for a in zstd lz4 lzo-rle; do echo "$a" > /sys/block/zram0/comp_algorithm 2>/dev/null && break; done
    if [ "$mt" -gt 0 ] && echo $((mt / 4)) > /sys/block/zram0/disksize 2>/dev/null &&
      mkswap /dev/zram0 >/dev/null 2>&1 && swapon -p 100 /dev/zram0 2>/dev/null; then
      echo 0 > /proc/sys/vm/page-cluster 2>/dev/null
      echo "zram swap on: $((mt / 4 / 1048576)) MiB"
    fi
  fi
fi
`

// guestGuardKind tells the guard the guest is a browser: its create's env,
// which the host writes to /etc/pt-env, names PT_BROWSER_* (every browser
// create sets PT_BROWSER_START). Checked on every baseline run, not only with
// a new guard: a restored browser resumes the template's guard and its tmpfs
// (on Dev its kind was empty), and the env stays on the root disk through a
// cold boot (written before it, so nothing races it there) or a move to
// another host. Only ever raised to "browser", never cleared: on a restore the
// control plane rewrites /etc/pt-env (O_TRUNC) while this may read it, so an
// empty read proves nothing; the host's own env write sets it first
// (guestEnvGuardKind). The guard reads /run/pt/guard.kind every 10 s
// (pt-guard.sh "browser"). Another guest keeps every default; a user who names
// PT_BROWSER_* in their own box's env changes only their own box's guard.
const guestGuardKind = `hk=
read -r hk 2>/dev/null < "$R/run/pt/guard.kind"
if [ "$hk" != browser ] && grep -qs '^PT_BROWSER_' "$R/etc/pt-env"; then
  echo browser > "$R/run/pt/guard.kind" && echo "guard kind: browser"
fi
`

// guestEnvGuardKind is appended to the host's write of a restored guest's env
// (snapshot.go writeGuestEnv): with the env in hand, the guard learns it runs
// in a browser in the same exec, never from a read of /etc/pt-env back while
// the control plane rewrites it (sandboxes.ts; #3957 makes that rewrite
// atomic, which this does not count on). "" for any other env. Never fails the
// env write.
func guestEnvGuardKind(env map[string]string) string {
	for k := range env {
		if strings.HasPrefix(k, "PT_BROWSER_") {
			return "\n{ " + strings.ReplaceAll(strings.TrimSpace(guestRunTmpfs), "\n", "; ") +
				"; echo browser > /run/pt/guard.kind; } 2>/dev/null || :\n"
		}
	}
	return ""
}

// guestGuardInstall is the install, appended to the baseline script. Only in
// a real guest ($R empty): the baseline's tests run on a fake root.
func guestGuardInstall(lim vmRateLimits) string {
	bps := int64(lim.diskBytesPerSec())
	if bps <= 0 {
		bps = guestDirtyAssumeBps
	}
	if strings.Contains(ptGuardScript, "\nPTGUARD\n") {
		panic("pt-guard.sh contains its own heredoc delimiter")
	}
	return guestScratchCaches + guestZram + fmt.Sprintf(`if [ -z "$R" ] && [ -w /sys/fs/cgroup/cgroup.subtree_control ]; then
%s  if grep -qs ' /run/pt tmpfs ' /proc/mounts; then
%s    v=%s gp=
    read -r have 2>/dev/null < /run/pt/guard.version || have=
    read -r gp 2>/dev/null < /run/pt/guard.pid || gp=
    gc=
    [ -n "$gp" ] && read -r gc 2>/dev/null < /proc/$gp/comm
    if [ "$have" != "$v" ] || [ "$gc" != pt-guard ]; then
      # Into pt-control first, when it exists: the tmpfs pages written here
      # (the guard, its sleep) are charged to it and never swapped; a current
      # agent starts this exec in pt-work. The guard's sweep moves this shell
      # back. A first install (no pt-control yet, the guard makes it) charges
      # them where the exec runs, as before.
      [ -d /sys/fs/cgroup/pt-control ] && echo $$ > /sys/fs/cgroup/pt-control/cgroup.procs 2>/dev/null
      cat > /run/pt/pt-guard.new <<'PTGUARD'
%s
PTGUARD
      chmod 755 /run/pt/pt-guard.new && mv -f /run/pt/pt-guard.new /run/pt/pt-guard
      s=$(command -v sleep) && cp -L "$s" /run/pt/sleep 2>/dev/null
      echo "PT_GUARD_DISK_BPS=%d" > /run/pt/guard.conf
      [ "$gc" = pt-guard ] && kill "$gp" 2>/dev/null
      setsid /run/pt/pt-guard </dev/null >/dev/null 2>&1 &
      echo "$v" > /run/pt/guard.version
      sleep 0.3
      echo "guard $have -> $v"
    fi
  fi
fi
`, guestRunTmpfs, guestGuardKind, ptGuardVersion(), strings.TrimRight(ptGuardScript, "\n"), bps)
}

// guestGuardInstallFor is the install for one sandbox. Without an org's own
// disk limits it is guestGuardInstall exactly. With them, the guard's conf is
// also compared with the wanted rate and, when it differs (a guest restored
// from a capture taken at another rate), re-written and the guard restarted:
// the guard reads its conf only when it starts.
func guestGuardInstallFor(lim vmRateLimits, override bool) string {
	s := guestGuardInstall(lim)
	if !override {
		return s
	}
	bps := int64(lim.diskBytesPerSec())
	if bps <= 0 {
		bps = guestDirtyAssumeBps
	}
	want := fmt.Sprintf("PT_GUARD_DISK_BPS=%d", bps)
	edits := [][2]string{
		{"    v=" + ptGuardVersion() + " gp=\n", "    v=" + ptGuardVersion() + " gp= want=" + want + " hc=\n"},
		{"    read -r gp 2>/dev/null < /run/pt/guard.pid || gp=\n", "    read -r gp 2>/dev/null < /run/pt/guard.pid || gp=\n    read -r hc 2>/dev/null < /run/pt/guard.conf || hc=\n"},
		{`    if [ "$have" != "$v" ] || [ "$gc" != pt-guard ]; then` + "\n", `    if [ "$have" != "$v" ] || [ "$gc" != pt-guard ] || [ "$hc" != "$want" ]; then` + "\n"},
		{`      echo "` + want + `" > /run/pt/guard.conf` + "\n", `      echo "$want" > /run/pt/guard.conf` + "\n"},
	}
	out := s
	for _, e := range edits {
		if strings.Count(out, e[0]) != 1 {
			return s // the install moved: the base install, as without an override
		}
		out = strings.Replace(out, e[0], e[1], 1)
	}
	return out
}
