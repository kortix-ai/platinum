package main

import (
	"os/user"
	"path/filepath"
	"strconv"
	"sync"
)

// vsockGroup is the group a control plane on this box runs as (the systemd
// units use User=platinum, Group=platinum).
const vsockGroup = "platinum"

var (
	vsockGIDOnce sync.Once
	vsockGID     = -1
)

// openVsockSock lets a control plane on the same box dial the guest. CH binds
// vsock.sock root-only, and binds it afresh on every snapshot restore. The
// socket is a full exec channel into the guest, so it opens to the platinum
// group only, never to every local user. With no platinum group (a split host,
// where the control plane comes in through the root vsock-rpc proxy) the
// socket stays root-only.
//
// Operates strictly on a non-symlink S_IFSOCK inside the jail directory via
// openat2(RESOLVE_BENEATH|RESOLVE_NO_SYMLINKS) so a compromised VMM cannot
// redirect chown/chmod onto an arbitrary host file.
func openVsockSock(sock string) {
	vsockGIDOnce.Do(func() {
		if g, err := user.LookupGroup(vsockGroup); err == nil {
			if gid, err := strconv.Atoi(g.Gid); err == nil {
				vsockGID = gid
			}
		}
	})
	if vsockGID < 0 {
		return
	}
	_ = fchownChmodSocketInJail(filepath.Dir(sock), filepath.Base(sock), vsockGID, 0o660)
}
