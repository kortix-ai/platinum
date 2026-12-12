package main

// Opt-in dedicated unprivileged user for Cloud Hypervisor: PT_CH_UID=<user> in
// /etc/platinum/host.env, layered on top of PT_CH_PRIVDROP (ch_privdrop.go).
//
// Privdrop alone strips every capability but leaves CH as uid 0, so through DAC
// it can still read and write every root-owned file on the host —
// /etc/platinum/host.env (the S3 org-admin key and ADMIN_TOKEN) among them. A
// guest that escapes the VMM inherits that. PT_CH_UID closes it: CH runs as a
// dedicated system user (installers create `platinum-vmm`), so DAC by itself
// keeps it out of everything it was not explicitly granted. Unset = byte-for-
// byte today (uid 0, privdrop if PT_CH_PRIVDROP=1, nothing otherwise).
//
// WHAT THE DEDICATED USER IS GRANTED, and nothing more:
//   - group `kvm` (/dev/kvm is root:kvm 0660) and group `platinum` (so it can
//     TRAVERSE /var/platinum, which is platinum:platinum 0750 on the fleet — a
//     group r-x, exactly what the agent itself has; it does NOT widen the dir).
//     Both arrive through `setpriv --init-groups`, which reads the user's
//     supplementary groups from /etc/group — the installer puts it in both.
//   - the per-sandbox jail files it opens: the agent lchowns the whole jail dir
//     to this user right before every launch (chownJailForCH in launchCH), and
//     the few inputs that live OUTSIDE the jail (a restore's snapshot source, a
//     snapshot's destination dir it writes into, the scratch disk) are chowned
//     at their own sites. Ownership is re-asserted on every launch, so a jail
//     that arrives from another host (migration/transfer) or from S3 (fetch_snap,
//     unarchive) with another host's uid numbers is corrected before CH opens it.
//   - the ublk volume block nodes (volEnsureNode) and the host-side helper/share
//     unix sockets CH connects to (vol_helper.go / vol_share.go).
//   - userfaultfd for ondemand restore: /dev/userfaultfd is root 0600 so a non-
//     root CH cannot open it, but CH's uffd::create falls back to the
//     userfaultfd(2) syscall, which an unprivileged process may call because
//     vm.unprivileged_userfaultfd=1 (01-bootstrap.sh). Proven on Dev (see the PR).
//
// NOT widened: /var/platinum stays 0750 and host.env stays 0600 root — the whole
// point is that the dedicated uid cannot read host.env.
//
// ONE USER FOR EVERY VM still lets one escaped VMM open every other jail: they
// all belong to it. PT_CH_UID_PER_VM=1 (ch_pervm_uid.go) layers on top of this
// and gives each launch a uid of its own; while it is set, the "configured user"
// helpers below are no-ops (each launch hands its own uid its own inputs).
//
// THE CAPABILITY-FREE COPY STILL APPLIES. CH is still exec'd through the privdrop
// setpriv with an empty bounding set, so it still runs the xattr-free copy at
// chPrivDropBinary (the installed binary's cap_net_admin+ep file capability would
// make the kernel refuse the exec). That copy lives under /var/lib/platinum,
// which is 0700 root — a non-root exec cannot even traverse it — so when this is
// on, capFreeCH also opens /var/lib/platinum to 0711 (traverse only; the files
// inside keep their own modes, host-api-key stays 0600 root). See capFreeCH.
//
// VFIO/GPU IS LEFT ON TODAY'S PATH. Passthrough needs CAP_IPC_LOCK to mlock all
// guest RAM, which a non-root exec cannot hold (no file caps, ambient cleared),
// so a launch carrying --device stays on the uid-0 privdrop path (which keeps
// ipc_lock). Dev has no GPU host, so the uid path there is unproven for VFIO.

import (
	"fmt"
	"io/fs"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

const chUIDEnv = "PT_CH_UID"

func chUIDValue() string { return strings.TrimSpace(os.Getenv(chUIDEnv)) }

// chUIDEnabled reports whether a dedicated CH user is configured.
func chUIDEnabled() bool { return chUIDValue() != "" }

// chUIDLookup resolves a user name or numeric id to its uid and PRIMARY gid; a
// var so tests pin it without a real account on the box.
var chUIDLookup = func(nameOrID string) (uid, gid int, ok bool) {
	u, err := user.Lookup(nameOrID)
	if err != nil {
		u, err = user.LookupId(nameOrID)
	}
	if err != nil {
		return 0, 0, false
	}
	uid, e1 := strconv.Atoi(u.Uid)
	gid, e2 := strconv.Atoi(u.Gid)
	if e1 != nil || e2 != nil {
		return 0, 0, false
	}
	return uid, gid, true
}

// chUIDForDrop is the uid/gid a dropped launch runs CH as, or ok=false when
// PT_CH_UID is unset (so launches stay uid 0) or names a user this host has no
// account for (verifyLaunchScopeAccepted refuses that host before any launch).
func chUIDForDrop() (uid, gid int, ok bool) {
	v := chUIDValue()
	if v == "" {
		return 0, 0, false
	}
	return chUIDLookup(v)
}

// chLchown is os.Lchown; a var so tests see who a path was handed to without
// needing root to actually change it.
var chLchown = os.Lchown

// chownForCH lchowns one path to the CH user; a no-op when PT_CH_UID is unset.
// Lchown, never Chown, so a symlink in the jail (a clone's memory-ranges points
// into a shared snapshot) is retargeted, not its shared destination.
//
// This is the CONFIGURED user, i.e. the one the NEXT launch will run as. Use it
// only for paths a CH about to be launched opens. A path an already running CH
// opens goes through chownForRunningCH: that CH keeps the identity it was
// launched with, whatever PT_CH_UID says now.
//
// Under PT_CH_UID_PER_VM there is no configured user: the next launch's uid is
// allocated by startCH, which hands it its own inputs (chPerVMPrepareLaunch),
// and a VFIO launch runs as uid 0, which owns the root-owned paths. So no-op.
func chownForCH(path string) {
	if chPerVMEnabled() {
		return
	}
	if uid, gid, ok := chUIDForDrop(); ok {
		_ = chLchown(path, uid, gid)
	}
}

// RUNNING CH IDENTITY. PT_CH_UID is read at launch, so every live CH carries the
// identity of the host.env it was launched under. Adding PT_CH_UID to a host
// with VMs up (or a canary rollout, or removing it again) leaves the fleet of
// running CHs split between uid 0 and the dedicated user. A dir the agent makes
// for a running CH to write into must be owned by THAT CH's uid:
//
//   - a uid 0 CH under privdrop has CapEff 0, so no CAP_DAC_OVERRIDE. On a dir
//     owned by platinum-vmm 0755 it is "other" (r-x) and its snapshot fails with
//     EACCES. On a root:root 0755 dir it is the OWNER (DAC compares fsuid to the
//     inode uid before any capability check), so rwx applies without any cap.
//   - a platinum-vmm CH on a root:root 0755 dir is "other" and fails the same way.
//
// So the owner is the running CH's own fsuid/fsgid, read from /proc. Only when
// no CH is serving the socket (it is about to be launched) does the configured
// user apply.

// chProcIdentity reads the fsuid/fsgid (the ids the kernel's DAC check uses) of
// pid from /proc/<pid>/status. A var so tests describe a CH without one.
var chProcIdentity = func(pid int) (uid, gid int, ok bool) {
	b, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "status"))
	if err != nil {
		return 0, 0, false
	}
	return parseProcStatusFSIDs(string(b))
}

// parseProcStatusFSIDs takes the fsuid and fsgid out of a /proc/<pid>/status
// body. The Uid:/Gid: lines are "real effective saved filesystem".
func parseProcStatusFSIDs(status string) (uid, gid int, ok bool) {
	uid, gid = -1, -1
	for _, line := range strings.Split(status, "\n") {
		f := strings.Fields(line)
		if len(f) != 5 || (f[0] != "Uid:" && f[0] != "Gid:") {
			continue
		}
		n, err := strconv.Atoi(f[4])
		if err != nil || n < 0 {
			return 0, 0, false
		}
		if f[0] == "Uid:" {
			uid = n
		} else {
			gid = n
		}
	}
	if uid < 0 || gid < 0 {
		return 0, 0, false
	}
	return uid, gid, true
}

// runningCHPid is the CH serving apiSock, or 0. A var so tests pin it.
var runningCHPid = func(apiSock string) int { return findCHPidForSock(apiSock) }

// chOwnerForRunningCH is who a path for the CH on apiSock must belong to: the
// running CH's own identity (uid 0 included), else the configured user when
// none is running, else ok=false (nothing to change). Under PT_CH_UID_PER_VM a
// CH not yet launched has no uid yet; its launch hands it the whole jail.
func chOwnerForRunningCH(apiSock string) (uid, gid int, ok bool) {
	if pid := runningCHPid(apiSock); pid > 0 {
		if uid, gid, ok := chProcIdentity(pid); ok {
			return uid, gid, true
		}
	}
	if chPerVMEnabled() {
		return 0, 0, false
	}
	return chUIDForDrop()
}

// chownForRunningCH lchowns path to the identity of the CH serving apiSock (see
// chOwnerForRunningCH). A per-VM uid (ch_pervm_uid.go) gets it through its
// record, so its release hands the path back even when it is outside the jail.
func chownForRunningCH(apiSock, path string) {
	if uid, gid, ok := chOwnerForRunningCH(apiSock); ok {
		if chPerVMInRange(uid) {
			chUIDs.grantRunning(uid, apiSock, path)
			return
		}
		_ = chLchown(path, uid, gid)
	}
}

// jailAPISock is the api socket of the sandbox's CH.
func jailAPISock(sandboxID string) string {
	return filepath.Join(jailDirFor(sandboxID), "api.sock")
}

// chownTreeForCH lchowns a directory and everything under it to the CH user.
// chown is metadata only, so even an 8 GiB memory-ranges or a 40 GiB rootfs is
// instant. A no-op when PT_CH_UID is unset, and under PT_CH_UID_PER_VM (see
// chownForCH): a restore source then gets per-VM ACL entries at launch, and is
// never chowned to one VM.
//
// A path the CH user already owns is left alone. Every warm fork walks its
// shared template directory here (restoreCloneFrom), and an lchown is an XFS
// transaction even when nothing changes; on rootfs-template.ext4 it also needs
// the inode lock exclusively, so it queued behind every in-flight reflink of
// that file under a burst of restores.
func chownTreeForCH(dir string) {
	if chPerVMEnabled() {
		return
	}
	uid, gid, ok := chUIDForDrop()
	if !ok {
		return
	}
	_ = filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err == nil && !chOwnedBy(d, uid, gid) {
			_ = chLchown(p, uid, gid)
		}
		return nil
	})
}

// chOwnedBy reports whether a walked entry (lstat'ed: a symlink is the link
// itself) is already uid:gid. False when it cannot tell, so the caller chowns.
func chOwnedBy(d fs.DirEntry, uid, gid int) bool {
	fi, err := d.Info()
	if err != nil {
		return false
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	return ok && int(st.Uid) == uid && int(st.Gid) == gid
}

// chownJailForCH gives the CH user the per-sandbox jail: its rootfs, stop-snap,
// sockets, console log, volume nodes and the clone symlinks. Called right before
// every launch so ownership is correct however the jail got here.
func chownJailForCH(jailDir string) {
	if jailDir == "" {
		return
	}
	// Under PT_CH_UID_PER_VM the only launch that gets here is a VFIO one, and it
	// runs as uid 0 without capabilities: it must own its jail, whoever had it
	// last (a 0700 jail of the shared user's would be closed to it).
	if chPerVMEnabled() {
		_ = filepath.WalkDir(jailDir, func(p string, _ fs.DirEntry, err error) error {
			if err == nil {
				_ = chLchown(p, 0, 0)
			}
			return nil
		})
		return
	}
	chownTreeForCH(jailDir)
}

// chLaunchOwner is the uid/gid a launch with these args runs CH as when it was
// not given a uid of its own (PT_CH_UID_PER_VM): the PT_CH_UID user, or uid 0
// for a VFIO launch (CAP_IPC_LOCK, see chPrivDropPrefixAs), a capability drop
// without a user, or no drop at all.
func chLaunchOwner(chArgs []string) (uid, gid int) {
	if len(chKeepCaps(chArgs)) == 0 {
		if uid, gid, ok := chUIDForDrop(); ok {
			return uid, gid
		}
	}
	return 0, 0
}

// chScratchForLaunch hands the sandbox's scratch file to the user the launch
// with chArgs runs CH as, right before it starts, and makes sure that user can
// reach it. The file lives outside the jail, in a root-owned 0700 dir, and is
// kept across stops, so it carries whoever opened it last: a file made under a
// uid 0 CH (before PT_CH_UID was set) is root 0600, and the dir is closed to
// platinum-vmm, so the first boot after the flag landed died with EACCES on
// every attempt (node-5, 2026-10-30). The reverse holds as well: a capability-
// free uid 0 CH cannot open a platinum-vmm 0600 file after the flag is removed.
//
// The dir stays root-owned. A non-root CH gets traverse through the dir's group,
// set to that user's primary gid (0710). A launch with a uid of its own is
// handled by chPerVMPrepareLaunch (a file chown and an ACL entry per uid).
func chScratchForLaunch(sandboxID string, chArgs []string) error {
	if chPerVMEnabled() && len(chKeepCaps(chArgs)) == 0 {
		return nil
	}
	if !scratchIDRe.MatchString(sandboxID) {
		return nil
	}
	sp := scratchPath(sandboxID)
	if !chArgsNamePath(chArgs, sp) {
		return nil
	}
	uid, gid := chLaunchOwner(chArgs)
	if err := chLchown(sp, uid, gid); err != nil {
		return fmt.Errorf("scratch disk %s: %w", sp, err)
	}
	if uid == 0 {
		return nil // the dir's owner: rwx without any capability
	}
	dir := filepath.Dir(sp)
	fi, err := os.Stat(dir)
	if err != nil {
		return fmt.Errorf("scratch dir %s: %w", dir, err)
	}
	if st, ok := fi.Sys().(*syscall.Stat_t); !ok || int(st.Gid) != gid {
		if err := chLchown(dir, -1, gid); err != nil {
			return fmt.Errorf("scratch dir %s: %w", dir, err)
		}
	}
	// With POSIX ACL entries (left by PT_CH_UID_PER_VM) the group bits are the
	// mask; adding x there keeps every per-uid traverse entry working.
	if mode := fi.Mode().Perm(); mode&0o010 == 0 {
		if err := os.Chmod(dir, mode|0o010); err != nil {
			return fmt.Errorf("scratch dir %s: %w", dir, err)
		}
	}
	return nil
}
