package client2

// Permission checks in the daemon (exp "nodefperm"). Mounted without
// default_permissions the kernel checks nothing but "some x bit" for exec,
// and stops re-reading a directory's attributes for every path walk after a
// create or unlink in it (one GETATTR per entry op, profile.md 3). The same
// rules as the kernel's generic_permission (no ACLs: the volume stores none)
// are applied here, per request, with the caller's fsuid/fsgid from the FUSE
// header and its supplementary groups from /proc/<pid>/status (only read
// when the answer depends on them). uid 0 passes every check, as with
// CAP_DAC_OVERRIDE/CAP_FOWNER (the kernel still refuses exec of a file with
// no x bit at all).
//
// Path traversal: the kernel walks cached dentries without asking. A child
// of a directory that some caller may not search (mode without o+x) is
// therefore never cached by the kernel (entry timeout 0): every walk through
// it reaches LOOKUP, which checks search permission for that caller. A chmod
// that takes o+x away drops the kernel's cached children first.

import (
	"bufio"
	"context"
	"fmt"
	"os"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
)

const (
	mayExec  = 1
	mayWrite = 2
	mayRead  = 4
)

type cred struct {
	uid, gid uint32
	pid      uint32
	groups   []uint32 // supplementary groups, loaded on first need
	loaded   bool
}

// callerUID: the caller's fsuid without building a cred (root fast paths).
func callerUID(ctx context.Context) uint32 {
	if cl, ok := fuse.FromContext(ctx); ok {
		return cl.Uid
	}
	return 0
}

func credOf(ctx context.Context) *cred {
	if cl, ok := fuse.FromContext(ctx); ok {
		return &cred{uid: cl.Uid, gid: cl.Gid, pid: cl.Pid}
	}
	return &cred{} // no caller (internal): root
}

// inGroup: the caller's fsgid or one of its supplementary groups is g.
func (cr *cred) inGroup(g uint32) bool {
	if cr.gid == g {
		return true
	}
	if !cr.loaded {
		cr.loaded = true
		cr.groups = procGroups(cr.pid)
	}
	for _, x := range cr.groups {
		if x == g {
			return true
		}
	}
	return false
}

var procGroupsHook func(pid uint32) []uint32 // tests

func procGroups(pid uint32) []uint32 {
	if procGroupsHook != nil {
		return procGroupsHook(pid)
	}
	if pid == 0 {
		return nil
	}
	f, err := os.Open(fmt.Sprintf("/proc/%d/status", pid))
	if err != nil {
		return nil
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := sc.Text()
		if !strings.HasPrefix(line, "Groups:") {
			continue
		}
		var out []uint32
		for _, w := range strings.Fields(line[len("Groups:"):]) {
			if v, err := strconv.ParseUint(w, 10, 32); err == nil {
				out = append(out, uint32(v))
			}
		}
		return out
	}
	return nil
}

// permits: generic_permission without ACLs. mask is a combination of
// mayRead/mayWrite/mayExec. isDir matters for root and exec.
func permits(cr *cred, mode, fuid, fgid uint32, mask uint32) bool {
	if cr.uid == 0 {
		// CAP_DAC_OVERRIDE: everything but exec of a non-dir with no x bit
		if mask&mayExec != 0 && mode&syscall.S_IFMT != syscall.S_IFDIR && mode&0o111 == 0 {
			return false
		}
		return true
	}
	var bits uint32
	switch {
	case cr.uid == fuid:
		bits = (mode >> 6) & 7
	case cr.inGroup(fgid):
		bits = (mode >> 3) & 7
	default:
		bits = mode & 7
	}
	return bits&mask == mask
}

// isOwner: the caller owns the inode or is root (CAP_FOWNER).
func isOwner(cr *cred, fuid uint32) bool { return cr.uid == 0 || cr.uid == fuid }

// stickyDenied: removing/renaming child from a sticky dir needs ownership
// of the child or the dir (or CAP_FOWNER).
func stickyDenied(cr *cred, dirMode, dirUid, childUid uint32) bool {
	return dirMode&syscall.S_ISVTX != 0 && cr.uid != 0 && cr.uid != dirUid && cr.uid != childUid
}

// openMask: the access an open with flags needs.
func openMask(flags uint32) uint32 {
	var m uint32
	switch flags & syscall.O_ACCMODE {
	case syscall.O_RDONLY:
		m = mayRead
	case syscall.O_WRONLY:
		m = mayWrite
	case syscall.O_RDWR:
		m = mayRead | mayWrite
	}
	if flags&syscall.O_TRUNC != 0 {
		m |= mayWrite
	}
	if flags&fuse.FMODE_EXEC != 0 {
		m |= mayExec
	}
	return m
}

// setattrCheck: may cr apply sa to an inode with these attrs? It may also
// strip S_ISGID from a chmod by a non-member (as setattr_prepare does).
func setattrCheck(cr *cred, a *fuse.Attr, sa *fuse.SetAttrIn) syscall.Errno {
	if cr.uid == 0 {
		return 0
	}
	if u, ok := sa.GetUID(); ok && (cr.uid != a.Uid || u != a.Uid) {
		return syscall.EPERM // only CAP_CHOWN changes the owner (chown_ok)
	}
	if g, ok := sa.GetGID(); ok && (cr.uid != a.Uid || (g != a.Gid && !cr.inGroup(g))) {
		return syscall.EPERM // owner, to its current group or one it is in (chgrp_ok)
	}
	if m, ok := sa.GetMode(); ok {
		if cr.uid != a.Uid {
			return syscall.EPERM
		}
		gid := a.Gid
		if g, ok := sa.GetGID(); ok {
			gid = g
		}
		if m&syscall.S_ISGID != 0 && !cr.inGroup(gid) {
			sa.Mode = (sa.Mode &^ syscall.S_ISGID)
		}
	}
	if _, ok := sa.GetSize(); ok {
		if _, viaFh := sa.GetFh(); !viaFh && !permits(cr, a.Mode, a.Uid, a.Gid, mayWrite) {
			return syscall.EACCES
		}
	}
	_, mtOk := sa.GetMTime()
	_, atOk := sa.GetATime()
	if mtOk || atOk {
		now := sa.Valid&(fuse.FATTR_ATIME_NOW|fuse.FATTR_MTIME_NOW) != 0
		explicit := (atOk && sa.Valid&fuse.FATTR_ATIME_NOW == 0) || (mtOk && sa.Valid&fuse.FATTR_MTIME_NOW == 0)
		if cr.uid != a.Uid {
			if explicit {
				return syscall.EPERM
			}
			if now && !permits(cr, a.Mode, a.Uid, a.Gid, mayWrite) {
				return syscall.EACCES
			}
		}
	}
	return 0
}

// ---- wiring into the node methods ----

type pattr struct{ mode, uid, gid uint32 }

func (n *node) pattr() (pattr, syscall.Errno) {
	in, errno := n.c.getattr(n.ino, false)
	if errno != 0 {
		return pattr{}, stale(errno)
	}
	return pattr{typeMode(in.Type) | in.Mode&0o7777, in.Uid, in.Gid}, 0
}

// childPattr: attrs of parent/name, ok=false if it does not exist.
func (n *node) childPattr(name string) (pattr, bool) {
	in, errno := n.c.lookup(n.ino, name)
	if errno != 0 {
		return pattr{}, false
	}
	return pattr{typeMode(in.Type) | in.Mode&0o7777, in.Uid, in.Gid}, true
}

type permNode interface {
	pattr() (pattr, syscall.Errno)
	childPattr(name string) (pattr, bool)
	IsDir() bool
}

// may: the caller has mask on pn (nodefperm only; root always).
func (c *Client) may(ctx context.Context, pn permNode, mask uint32) syscall.Errno {
	if !c.exp("nodefperm") {
		return 0
	}
	if callerUID(ctx) == 0 && (mask&mayExec == 0 || pn.IsDir()) {
		return 0 // root: everything but exec of a file without any x bit
	}
	cr := credOf(ctx)
	a, errno := pn.pattr()
	if errno != 0 {
		return errno
	}
	if !permits(cr, a.mode, a.uid, a.gid, mask) {
		return syscall.EACCES
	}
	return 0
}

// mayRemove: unlink/rmdir/rename-away of name in dir: W|X on dir and the
// sticky-bit rule.
func (c *Client) mayRemove(ctx context.Context, dir permNode, name string) syscall.Errno {
	if !c.exp("nodefperm") {
		return 0
	}
	if callerUID(ctx) == 0 {
		return 0
	}
	cr := credOf(ctx)
	a, errno := dir.pattr()
	if errno != 0 {
		return errno
	}
	if !permits(cr, a.mode, a.uid, a.gid, mayWrite|mayExec) {
		return syscall.EACCES
	}
	if a.mode&syscall.S_ISVTX != 0 {
		if ch, ok := dir.childPattr(name); ok && stickyDenied(cr, a.mode, a.uid, ch.uid) {
			return syscall.EPERM
		}
	}
	return 0
}

// mayRename: both dirs W|X, sticky on the source and a replaced target, and
// W on a directory that changes parent (its ".." entry changes).
func (c *Client) mayRename(ctx context.Context, from permNode, name string, to permNode, newName string, sameDir bool) syscall.Errno {
	if errno := c.mayRemove(ctx, from, name); errno != 0 {
		return errno
	}
	if !c.exp("nodefperm") || callerUID(ctx) == 0 {
		return 0
	}
	if _, ok := to.childPattr(newName); ok {
		if errno := c.mayRemove(ctx, to, newName); errno != 0 {
			return errno
		}
	} else if errno := c.may(ctx, to, mayWrite|mayExec); errno != 0 {
		return errno
	}
	if ch, ok := from.childPattr(name); ok && ch.mode&syscall.S_IFMT == syscall.S_IFDIR && !sameDir {
		if !permits(credOf(ctx), ch.mode, ch.uid, ch.gid, mayWrite) {
			return syscall.EACCES
		}
	}
	return 0
}

// traversal: a child of a dir that not everyone may search must not be
// cached by the kernel (the walk would skip the search check).
func (c *Client) traversal(dir pattr, out *fuse.EntryOut) {
	if c.exp("nodefperm") && dir.mode&0o001 == 0 {
		// 1 ns, not 0: go-fuse replaces 0 by the mount's default (1 s); the
		// kernel rounds 1 ns up to one jiffy, so such a dentry is trusted for
		// at most ~2 jiffies (8 ms at HZ=250) after the lookup that made it
		out.SetEntryTimeout(time.Nanosecond)
	}
}

// accessMask maps access(2)'s R_OK/W_OK/X_OK (4/2/1) to ours (the same).
func (c *Client) access(ctx context.Context, pn permNode, mask uint32) syscall.Errno {
	if mask&7 == 0 {
		return 0
	}
	if !c.exp("nodefperm") {
		cr := credOf(ctx)
		a, errno := pn.pattr()
		if errno != 0 {
			return errno
		}
		if !permits(cr, a.mode, a.uid, a.gid, mask&7) {
			return syscall.EACCES
		}
		return 0
	}
	return c.may(ctx, pn, mask&7)
}

func (n *node) traversal(out *fuse.EntryOut) {
	if !n.c.exp("nodefperm") {
		return
	}
	if in := n.c.cachedInode(n.ino); in != nil && in.Mode&0o001 != 0 {
		return // searchable by everyone: nothing to hide
	}
	if a, errno := n.pattr(); errno == 0 {
		n.c.traversal(a, out)
	}
}

// mayCreate: open(O_CREAT) of name in n: an existing name needs the open
// permission on it, a new one W|X on the dir.
func (n *node) mayCreate(ctx context.Context, name string, flags uint32) syscall.Errno {
	if !n.c.exp("nodefperm") || callerUID(ctx) == 0 {
		return 0
	}
	if ch, ok := n.childPattr(name); ok {
		if flags&syscall.O_EXCL != 0 {
			return 0 // EEXIST comes from the create itself
		}
		if !permits(credOf(ctx), ch.mode, ch.uid, ch.gid, openMask(flags)) {
			return syscall.EACCES
		}
		return n.c.may(ctx, n, mayExec)
	}
	return n.c.may(ctx, n, mayWrite|mayExec)
}

func (n *node) setattrPerm(ctx context.Context, sa *fuse.SetAttrIn) syscall.Errno {
	if !n.c.exp("nodefperm") {
		return 0
	}
	cr := credOf(ctx)
	if cr.uid == 0 {
		return 0
	}
	a, errno := n.pattr()
	if errno != 0 {
		return errno
	}
	at := fuse.Attr{Mode: a.mode, Owner: fuse.Owner{Uid: a.uid, Gid: a.gid}}
	return setattrCheck(cr, &at, sa)
}

func (n *node) Access(ctx context.Context, mask uint32) syscall.Errno {
	n.c.revalOther(ctx, "access", n.ino)
	defer track("access").done()
	return n.c.access(ctx, n, mask)
}

var (
	_ fs.NodeAccesser = (*node)(nil)
)
