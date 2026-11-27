package client2

// Namespace ops at the Client level: leased (local apply + journal) when a
// lease covers the dirs, else shared (one synchronous request to metad).
// The FUSE handlers (fs.go) are thin wrappers around these, and the history
// checker drives the same functions through Lib* (lib.go) without a kernel.

import (
	"strings"
	"syscall"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// createEntry: create (file), mkdir, symlink, mknod (kind = wire2.O*).
func (c *Client) createEntry(kind string, parent uint64, name string, mode, uid, gid uint32, excl bool, target string, rdev uint32) (*wire2.Inode, bool, syscall.Errno) {
	// an O_EXCL create of a lock file (name *.lock: git, lockfile and
	// most lock idioms) means mutual exclusion: it is never acknowledged
	// from the lease, only after metad committed it, so "I hold the lock"
	// can never be reported lost later (shared(): the lease's queued ops
	// commit first). Other O_EXCL creates stay on the lease (tar and git
	// create nearly every file O_EXCL)
	if kind != wire2.OMknod && !(excl && kind == wire2.OCreate && c.lockOp(parent, name)) {
		if kind == wire2.OCreate && c.leaseFor(parent) == nil {
			c.awaitGrant(parent)
		}
		in, existed, handled, errno := c.leasedNew(kind, parent, name, mode, uid, gid, excl, target)
		if handled {
			return in, existed, errno
		}
	}
	ino, errno := c.allocIno()
	if errno != 0 {
		return nil, false, errno
	}
	done, errno := c.shared(parent)
	if errno != 0 {
		return nil, false, errno
	}
	req := wire2.Req{Op: kind, Parent: parent, Name: name, Mode: mode & 0o7777, NewIno: ino, Uid: uid, Gid: gid, Excl: excl, Target: target}
	if kind == wire2.OMknod {
		req.Mode, req.Flags = mode, rdev // file type bits travel in Mode
	}
	r, errno := c.call(req)
	if errno != 0 {
		c.learnFailed(kind, parent, name, 0, "", 0, r, errno)
		done()
		return nil, false, errno
	}
	if r.Existed || !c.settle(r.Stamp) {
		st := r.Stamp
		if r.Existed {
			st = r.At // an existing name's record as of At
		}
		c.applyLate(st, func() {
			c.putInode(r.Inode)
			c.setDirent(parent, name, r.Inode)
			if kind == wire2.OMkdir {
				c.mu.Lock()
				c.putDirL(r.Inode.Ino, &dirc{ents: map[string]wire2.Dirent{}, complete: true})
				c.mu.Unlock()
			}
		})
	}
	if r.Existed { // an existing file's record, newer than the stream
		c.pinRead(parent, name, r.Inode.Ino, r.At)
	}
	if kind == wire2.OCreate && !r.Existed && !(excl && c.lockOp(parent, name)) {
		// committed with no content, visible to every mount (publish).
		// A lock file is left out: shared by choice even under a lease,
		// its content follows the lease and its rename into place is
		// atomic
		if fd, err := c.file(r.Inode.Ino); err == nil {
			fd.mu.Lock()
			fd.sharedNew = true
			fd.mu.Unlock()
		}
	}
	done()
	c.setParent(r.Inode.Ino, parent)
	c.noteOp(parent)
	if kind == wire2.OMkdir {
		c.requestLease(r.Inode.Ino, "mkdir")
	}
	return r.Inode, r.Existed, 0
}

func (c *Client) linkEntry(ino, parent uint64, name string) (*wire2.Inode, syscall.Errno) {
	// a dirty source must be published first: the link shares its inode
	if fd := c.fileIf(ino); fd != nil {
		if errno := fd.publish(); errno != 0 {
			return nil, errno
		}
	}
	// link(2) to a lock name is the other lock idiom (link a temp file to
	// it): committed before it is acknowledged; other links (git links
	// every object it writes) stay on the lease
	if !c.lockOp(parent, name) {
		if in, handled, errno := c.leasedLink(ino, parent, name); handled {
			return in, errno
		}
	}

	done, errno := c.shared(parent, c.parentOf(ino), ino)
	if errno != 0 {
		return nil, errno
	}
	r, errno := c.call(wire2.Req{Op: wire2.OLink, Ino: ino, Parent: parent, Name: name})
	if errno != 0 {
		c.learnFailed(wire2.OLink, parent, name, 0, "", ino, r, errno)
		done()
		return nil, errno
	}
	if !c.settle(r.Stamp) {
		c.applyLate(r.Stamp, func() {
			c.putInode(r.Inode)
			c.setDirent(parent, name, r.Inode)
		})
	}
	done()
	return r.Inode, 0
}

// unlinkEntry; hint = the child's ino if the caller knows it (kernel node).
func (c *Client) unlinkEntry(parent uint64, name string, hint uint64) syscall.Errno {
	victim := hint
	if victim == 0 {
		victim = c.childAny(parent, name)
	}
	if handled, errno := c.leasedUnlink(parent, name); handled {
		return errno
	}
	done, errno := c.shared(parent)
	if errno != 0 {
		return errno
	}
	r, errno := c.call(wire2.Req{Op: wire2.OUnlink, Parent: parent, Name: name, IfIno: c.takeLostName(parent, name)})
	if errno != 0 {
		c.learnFailed(wire2.OUnlink, parent, name, 0, "", victim, r, errno)
		done()
		return errno
	}
	settled := c.settle(r.Stamp)
	done()
	c.noteOp(parent)
	if !settled {
		c.applyLate(r.Stamp, func() {
			c.delDirent(parent, name)
			if victim != 0 {
				c.mu.Lock()
				in := c.inodes[victim]
				if in != nil && in.Nlink > 1 {
					in.Nlink--
				} else {
					delete(c.inodes, victim)
				}
				c.mu.Unlock()
			}
		})
	}
	if victim != 0 && (r.Inode == nil || r.Inode.Nlink == 0) {
		c.dropFile(victim) // last link: open handles keep it until they close
	}
	return 0
}

func (c *Client) rmdirEntry(parent uint64, name string) syscall.Errno {
	if handled, errno := c.leasedRmdir(parent, name); handled {
		return errno
	}
	done, errno := c.shared(parent, c.childDir(parent, name))
	if errno != 0 {
		return errno
	}
	r, errno := c.call(wire2.Req{Op: wire2.ORmdir, Parent: parent, Name: name})
	if errno != 0 {
		c.learnFailed(wire2.ORmdir, parent, name, 0, "", c.childDir(parent, name), r, errno)
		done()
		return errno
	}
	settled := c.settle(r.Stamp)
	done()
	c.noteOp(parent)
	if !settled {
		c.applyLate(r.Stamp, func() {
			if e, ok := c.delDirent(parent, name); ok {
				c.mu.Lock()
				delete(c.dirs, e.Ino)
				delete(c.inodes, e.Ino)
				c.mu.Unlock()
			}
		})
	}
	return 0
}

func (c *Client) renameEntry(p1 uint64, n1 string, p2 uint64, n2 string, flags uint32) syscall.Errno {
	replaced := uint64(0)
	if flags&2 == 0 {
		replaced = c.childAny(p2, n2)
	}
	// renaming a lock file into place is a lock protocol's commit (a ref
	// update's last step): committed before it is acknowledged, never from
	// the lease, so an acknowledged update is never reported lost later
	if !c.lockOp(p1, n1) {
		if handled, errno := c.leasedRename(p1, n1, p2, n2, flags); handled {
			return errno
		}
	}
	// a rename into, out of or across leased subtrees depends on them: flush
	done, errno := c.shared(p1, p2, c.childAny(p1, n1))
	if errno != 0 {
		return errno
	}
	r, errno := c.call(wire2.Req{Op: wire2.ORename, Parent: p1, Name: n1, Parent2: p2, Name2: n2, Flags: flags, IfIno: c.takeLostName(p1, n1)})
	if errno != 0 {
		c.learnFailed(wire2.ORename, p1, n1, p2, n2, c.childAny(p1, n1), r, errno)
		done()
		return errno
	}
	if !c.settle(r.Stamp) {
		var movedIno uint64
		if r.Inode != nil {
			movedIno = r.Inode.Ino
		}
		c.applyLate(r.Stamp, func() {
			c.applyRename(p1, n1, p2, n2, flags, movedIno, r.Inode, r.Inode2, true) // r: the records after the rename
		})
	}
	done()
	if flags&2 == 0 && r.Inode != nil {
		c.setParent(r.Inode.Ino, p2)
	}
	if replaced != 0 && (r.Inode2 == nil || r.Inode2.Nlink == 0) && flags&2 == 0 { // Inode2: after the rename
		c.dropFile(replaced) // replaced file: open handles keep it until they close
	}
	c.noteOp(p1)
	return 0
}

// setattrEntry applies attr changes (not size: data.go) leased or shared.
func (c *Client) setattrEntry(req wire2.Req) (*wire2.Inode, syscall.Errno) {
	if !c.multiLinked(req.Ino) {
		if in, handled, errno := c.leasedSetattr(req); handled {
			return in, errno
		}
	}
	done, errno := c.shared(c.parentOf(req.Ino), req.Ino)
	if errno != 0 {
		return nil, errno
	}
	r, errno := c.call(req)
	if errno == 0 && !c.settle(r.Stamp) {
		c.applyLate(r.Stamp, func() { c.putInode(r.Inode) })
	}
	done()
	if errno == syscall.ENOENT && r != nil {
		c.distrustInode(req.Ino, r.At) // the inode is gone (proof.go)
	}
	if errno != 0 {
		return nil, errno
	}
	return r.Inode, 0
}

// isLockName: a name whose O_EXCL create (or link) means "take the lock"
// and whose rename into place means "commit": git's index.lock, HEAD.lock,
// packed-refs.lock, shallow.lock and <ref>.lock, and the lockfile
// convention, all end in ".lock".
func isLockName(name string) bool { return strings.HasSuffix(name, ".lock") }

// pkgLockfiles: package managers' lockfiles. They end in ".lock" but are
// ordinary files: a checkout or an install writes them like any other file,
// and no tool takes them as a mutex with O_EXCL or commits them by renaming
// a ".lock" into place.
var pkgLockfiles = map[string]bool{
	"uv.lock": true, "Cargo.lock": true, "yarn.lock": true, "poetry.lock": true, "pdm.lock": true,
	"Pipfile.lock": true, "pixi.lock": true, "Gemfile.lock": true, "flake.lock": true, "composer.lock": true,
	"bun.lock": true, "deno.lock": true, "mix.lock": true, "pubspec.lock": true, "Podfile.lock": true,
	"Chart.lock": true, "renv.lock": true, "MODULE.bazel.lock": true, "Package.lock": true,
	"Berksfile.lock": true, "Puppetfile.lock": true, "shard.lock": true, "rebar.lock": true, "stack.yaml.lock": true,
}

// lockOp: an O_EXCL create, link or rename-from of name in parent is a lock
// protocol step (isLockName), committed in metad before it is acknowledged
// and never from the lease, so a lease lost later cannot take back a lock
// this client was told it holds. A package lockfile (pkgLockfiles) is not
// one, unless it may be a git ref's lock: a branch named "uv" is locked as
// refs/heads/uv.lock. So it leaves the lock path only when this client knows
// every directory from parent up to the root and none of them is "refs";
// anything it cannot prove stays on the lock path.
func (c *Client) lockOp(parent uint64, name string) bool {
	if !isLockName(name) {
		return false
	}
	if !pkgLockfiles[name] {
		return true
	}
	return !c.provablyNotUnder(parent, "refs")
}

// provablyNotUnder: dir and its ancestors are all known here (parent links
// and the names in their parents' cached listings) and none is named name.
func (c *Client) provablyNotUnder(dir uint64, name string) bool {
	for range 4096 {
		if dir == wire2.RootIno {
			return true
		}
		p := c.parentOf(dir)
		if p == 0 {
			return false
		}
		n, ok := c.nameIn(p, dir)
		if !ok || n == name {
			return false
		}
		dir = p
	}
	return false
}

// nameIn: dir's name in the cached listing of parent.
func (c *Client) nameIn(parent, dir uint64) (string, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	d := c.dirs[parent]
	if d == nil {
		return "", false
	}
	for n, e := range d.ents {
		if e.Ino == dir {
			return n, true
		}
	}
	return "", false
}
