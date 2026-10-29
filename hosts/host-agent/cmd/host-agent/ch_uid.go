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
	"io/fs"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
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

// chownForCH lchowns one path to the CH user; a no-op when PT_CH_UID is unset.
// Lchown, never Chown, so a symlink in the jail (a clone's memory-ranges points
// into a shared snapshot) is retargeted, not its shared destination.
func chownForCH(path string) {
	if uid, gid, ok := chUIDForDrop(); ok {
		_ = os.Lchown(path, uid, gid)
	}
}

// chownTreeForCH lchowns a directory and everything under it to the CH user.
// chown is metadata only, so even an 8 GiB memory-ranges or a 40 GiB rootfs is
// instant. A no-op when PT_CH_UID is unset.
func chownTreeForCH(dir string) {
	if _, _, ok := chUIDForDrop(); !ok {
		return
	}
	_ = filepath.WalkDir(dir, func(p string, _ fs.DirEntry, err error) error {
		if err == nil {
			chownForCH(p)
		}
		return nil
	})
}

// chownJailForCH gives the CH user the per-sandbox jail: its rootfs, stop-snap,
// sockets, console log, volume nodes and the clone symlinks. Called right before
// every launch so ownership is correct however the jail got here.
func chownJailForCH(jailDir string) {
	if jailDir == "" {
		return
	}
	chownTreeForCH(jailDir)
}
