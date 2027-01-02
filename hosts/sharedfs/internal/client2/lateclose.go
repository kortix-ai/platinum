package client2

// Files whose last close could not save them.
//
// A close that cannot save says so, and the bytes stay on this mount, where its
// programs read them. They go along with what the next program here writes to the
// file, or with the unmount. Other mounts may have saved the file since, and were
// told so, and the program may have saved its bytes somewhere else. So what is late
// is saved on the very version it was written on, or not at all: appended bytes do
// not go behind what is there by now either, the file may have been emptied. When
// another mount has saved the file, the late bytes are given up, as their close had
// said.
//
//   - A request that had no answer is only asked for (unsure.go).
//   - Once a program here opens the file for writing, and nobody else has saved it,
//     what is late is a part of its unsaved bytes, and written before them.

import (
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// unsaved: the file has bytes here that metad does not have, or not for sure.
// fd.mu held.
func (fd *fileData) unsaved() bool {
	return !fd.gone && !fd.lost && (fd.isDirty() || fd.unk != nil || len(fd.flights) > 0)
}

// closeFailed is what the last close said, if it could not save the file, and there
// is nothing new to save since. When a sandbox's program closes its last descriptor,
// more closes come here right behind: of the other processes that have it, and of
// the host's own. They must not save it after all. fd.mu held.
func (fd *fileData) closeFailed() syscall.Errno {
	t := &fd.told
	if t.wseq != fd.wseq || t.tail != len(fd.appendBuf)+len(fd.tail) || t.size != fd.size || !fd.unsaved() {
		return 0
	}
	return t.errno
}

// publishClose: publish, for a close.
func (fd *fileData) publishClose() syscall.Errno {
	fd.mu.Lock()
	if errno := fd.closeFailed(); errno != 0 && time.Since(fd.told.at) < openPubAfter {
		fd.mu.Unlock()
		return errno
	}
	fd.mu.Unlock()
	errno := fd.publish()
	fd.mu.Lock()
	t := &fd.told
	t.errno, t.at, t.wseq, t.tail, t.size = errno, time.Now(), fd.wseq, len(fd.appendBuf)+len(fd.tail), fd.size
	fd.mu.Unlock()
	return errno
}

// publishLate saves what is late, if nobody else has saved the file since. Nothing
// is out. fd.mu held.
func (fd *fileData) publishLate() syscall.Errno {
	for fd.unsaved() {
		// The save itself is refused on another version, too (publishOnce). A patch
		// is only refused on another content: this is for the one that saved again
		// what was there.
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
		case errno == syscall.ENOLCK && fd.refused != nil:
			if errno = fd.dropLocked(); errno == 0 {
				continue
			}
		case errno == syscall.ESTALE:
			fd.patchStale, fd.staleIn = false, nil
			return fd.giveUp()
		}
		return errno
	}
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
		return fd.giveUp()
	}
	return errno
}

// giveUp drops what is late: another mount has saved the file since. fd.mu held.
func (fd *fileData) giveUp() syscall.Errno {
	fd.c.logf("ino=%d: what its last close could not save is given up: another mount has saved it since", fd.ino)
	fd.late = false
	fd.nothingUnsaved()
	fd.have, fd.present, fd.known = false, nil, nil // what the cache holds is no version of it
	fd.c.notif.content(fd.ino)                      // nor are the kernel's pages
	if kn := fd.c.knode(fd.ino); kn != nil {
		kn.pageVer.Store(0)
	}
	return syscall.ESTALE
}

// addWriter counts an open for writing, which is counted as an open already, and is
// not after an error. fd.mu held, and released while metad is asked.
func (fd *fileData) addWriter() syscall.Errno {
	if errno := fd.writeAgain(); errno != 0 {
		fd.dropOpen()
		return errno
	}
	fd.writers++
	return 0
}

// dropWriter: an open for writing is closed, and has saved what it could. fd.mu held.
func (fd *fileData) dropWriter() {
	fd.writers--
	fd.late = fd.writers == 0 && fd.unsaved()
}

// writeAgain: a program here is about to change the file. What is late comes before
// that, or is given up. fd.mu held.
func (fd *fileData) writeAgain() syscall.Errno {
	for fd.late {
		errno := fd.waitOut()
		if errno == 0 {
			errno = fd.resolveUnknown()
		}
		if errno == 0 && fd.unsaved() {
			errno = fd.stillOurs()
		}
		if errno == 0 || errno == syscall.ESTALE {
			fd.late = false
			if err := fd.ensureCurrent(); err != nil {
				return ioErrno(err)
			}
			return 0
		}
		if !time.Now().Before(fd.final()) {
			return errno
		}
		fd.mu.Unlock() // metad may still be at it, and that ends soon
		time.Sleep(200 * time.Millisecond)
		fd.mu.Lock()
	}
	return 0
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
