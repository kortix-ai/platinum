package client2

// Files whose last close could not save them.
//
// A close that cannot save says so, and the bytes stay on this mount, where its
// programs read them. Other mounts may have saved the file since, and were told so,
// and the program may have saved its bytes somewhere else. So what is late is saved
// on the very version it was written on, or not at all: appended bytes do not go
// behind what is there by now either, the file may have been emptied. When another
// mount has saved the file, the late bytes are given up, as their close had said.
//
// What is late never shares a save with what is new, which may go onto any version:
// it is saved, or given up, before a program here changes the file again (ready). If
// it cannot be saved then either, that change fails. The unmount saves it, too.
//
//   - It is late once everybody here who has the file open and a part in what is
//     unsaved (by) has been told so by a close. If somebody has not, all of it is
//     theirs, and goes with their save.
//   - Nobody waits for the release. It comes some time after the close, or not at all:
//     another process may have the same open file. If that one writes on before the
//     file is saved, what is unsaved is its own again. If it was given up by then, the
//     next fsync or close says so (undone).
//   - A request that had no answer is only asked for (unsure.go).

import (
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// part is what an open file has to do with the unsaved bytes of its file.
type part byte

const (
	_       part = iota
	changed      // some are its own, and no close of it has failed since
	told         // some are its own, and its close has failed
	none         // its close has failed, and they are all others'
)

// unsaved: the file has bytes here that metad does not have, or not for sure.
// fd.mu held.
func (fd *fileData) unsaved() bool {
	return !fd.gone && !fd.lost && (fd.isDirty() || fd.unk != nil || len(fd.flights) > 0)
}

// changes: who (an open file, mostly) is about to change the file, and nothing in it
// is late. fd.mu held.
func (fd *fileData) changes(who any) {
	if !fd.unsaved() {
		fd.by, fd.late = nil, false
	}
	if who == nil {
		return
	}
	if fd.by == nil {
		fd.by = map[any]part{}
	}
	fd.by[who] = changed
}

// left: who is done with the file, and has saved what it could. fd.mu held.
func (fd *fileData) left(who any) {
	delete(fd.by, who)
	delete(fd.undone, who)
	fd.late = fd.unsaved() && (fd.writers == 0 || fd.allTold())
}

// allTold: the closes of all who have a part in what is unsaved have failed. fd.mu held.
func (fd *fileData) allTold() bool {
	for _, p := range fd.by {
		if p == changed {
			return false
		}
	}
	return true
}

// dropWriter: who had the file open for writing. fd.mu held.
func (fd *fileData) dropWriter(who any) {
	fd.writers--
	fd.left(who)
}

// publishClose: publish, for the close of who.
func (fd *fileData) publishClose(who any) syscall.Errno {
	fd.mu.Lock()
	errno := fd.closeFailed(who)
	fd.mu.Unlock()
	if errno != 0 {
		return errno
	}
	return fd.publishFor(who, func(errno syscall.Errno) {
		t := &fd.told
		t.errno, t.at, t.wseq, t.tail, t.size = errno, time.Now(), fd.wseq, len(fd.appendBuf)+len(fd.tail), fd.size
		if errno != 0 && fd.unsaved() {
			if fd.by == nil {
				fd.by = map[any]part{}
			}
			if fd.by[who] == changed {
				fd.by[who] = told
			} else if fd.by[who] == 0 {
				fd.by[who] = none
			}
			fd.late = fd.allTold()
		}
	})
}

// closeFailed is what a close of who has just said, if it could not save the file,
// and there is nothing new to save since. When a sandbox's program closes its last
// descriptor, more closes of the same open file come here right behind: of the other
// processes that have it, and of the host's own. They must not save it after all.
// fd.mu held.
func (fd *fileData) closeFailed(who any) syscall.Errno {
	t := &fd.told
	if t.errno == 0 || fd.by[who] < told || t.wseq != fd.wseq || t.tail != len(fd.appendBuf)+len(fd.tail) || t.size != fd.size || !fd.unsaved() || time.Since(t.at) >= openPubAfter {
		return 0
	}
	return t.errno
}

// onlyAsks: a request without an answer is not done any more if it was not yet: its
// close has failed. fd.mu held.
func (fd *fileData) onlyAsks() bool { return fd.late || fd.writers == 0 }

// publishLate saves what is late, if nobody else has saved the file since. Nothing
// is out. fd.mu held.
func (fd *fileData) publishLate() syscall.Errno {
	for fd.unsaved() {
		// The save itself is refused on another version, too (publishOnce). This is
		// before anything of a version is fetched for it that may be gone by now.
		if errno := fd.stillOurs(); errno != 0 {
			return errno
		}
		if tail := fd.tail; len(tail) > 0 { // on this version its place is known
			fd.tail = nil
			if _, err := fd.writeLockedL(tail, fd.size, false, false); err != nil {
				fd.tail = tail
				return ioErrno(err)
			}
		}
		if err := fd.fillAll(); err != nil {
			fd.c.logf("publish ino=%d: fill: %v", fd.ino, err)
			return syscall.EIO
		}
		errno := fd.publishOnce()
		switch {
		case errno == 0:
			fd.late = false
		case errno == syscall.ENOLCK && fd.refused != nil:
			if errno = fd.dropLocked(); errno == 0 {
				continue
			}
		case errno == syscall.ESTALE:
			fd.patchStale, fd.staleIn = false, nil
			return fd.giveUp("another mount has saved it since")
		}
		return errno
	}
	fd.late = false
	return 0
}

// stillOurs asks metad if nobody else has saved the file since. If somebody has,
// what is late is given up, and the answer is ESTALE. fd.mu held.
func (fd *fileData) stillOurs() syscall.Errno {
	c := fd.c
	if fd.have && c.leaseFor(c.parentOf(fd.ino)) != nil {
		return 0 // nobody else can, and leasedPublish looks at what was before
	}
	r, errno := c.call(wire2.Req{Op: wire2.OGetattr, Ino: fd.ino})
	switch {
	case errno == syscall.ENOENT && r != nil:
		return fd.dropGone(r)
	case errno == 0 && (!fd.have || r.Inode.Ver != fd.ver):
		return fd.giveUp("another mount has saved it since")
	}
	return errno
}

// giveUp drops what is unsaved. All of it is late. Whoever has the file open still and
// a part in it is told at the next fsync or close. fd.mu held.
func (fd *fileData) giveUp(why string) syscall.Errno {
	fd.c.logf("ino=%d: what its last close could not save is given up: %s", fd.ino, why)
	if fd.undone == nil {
		fd.undone = map[any]bool{}
	}
	for who, p := range fd.by {
		if p == told {
			fd.undone[who] = true
		}
	}
	fd.by, fd.late = nil, false
	fd.nothingUnsaved()
	fd.have, fd.present, fd.known = false, nil, nil // what the cache holds is no version of it
	fd.c.notif.content(fd.ino)                      // nor are the kernel's pages
	if kn := fd.c.knode(fd.ino); kn != nil {
		kn.pageVer.Store(0)
	}
	return syscall.ESTALE
}

// settleLate: a program here is about to change the file, or to empty it. What is
// late is saved before that, or given up. After 0 the caller looks again: others were
// at the file if this had to wait. fd.mu held.
func (fd *fileData) settleLate(empties bool) syscall.Errno {
	errno := fd.waitOut()
	if errno == 0 && fd.late {
		errno = fd.resolveUnknown()
	}
	if !fd.late {
		return 0
	}
	if errno == 0 && empties && fd.unsaved() {
		fd.by = nil // as if it had been saved first
		fd.giveUp("the file is emptied")
		return 0
	}
	if errno == 0 {
		errno = fd.publishLate()
	}
	switch {
	case errno == syscall.ESTALE && !fd.late:
		return 0
	case errno != 0 && time.Now().Before(fd.final()):
		fd.mu.Unlock() // metad may still be at it, and that ends soon
		time.Sleep(200 * time.Millisecond)
		fd.mu.Lock()
		return 0
	}
	return errno
}

// final: from then on metad does no append any more that went out from here and has
// no answer (lateCommit). fd.mu held.
func (fd *fileData) final() time.Time {
	t := time.Time{}
	if fd.unk != nil {
		t = fd.unkFinal
	}
	for _, fl := range fd.flights {
		if fl.req.Tail > 0 && fl.final.After(t) {
			t = fl.final
		}
	}
	return t
}
