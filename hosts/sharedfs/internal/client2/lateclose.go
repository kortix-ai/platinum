package client2

// Files whose last close could not save them.
//
// A close that cannot save says so, and the bytes stay on this mount, where its
// programs read them. Nothing saved them after that (of a closed file, openpub.go
// only asks what became of a save without an answer): they went along with what the
// next program here wrote to the file, or with the unmount, and were gone when the
// client died before. Until then no other mount saw them.
//
// Such a file is late now, and the mount goes on trying to save it:
//
//   - One file at a time, and each after a pause that doubles (lateFirst to
//     lateMost). Without a connection to metad nothing is tried; once there is one
//     again, all of them are due.
//   - Other mounts may have saved the file since, and were told so. A write or a
//     truncate of before must not go over that. So a late save is done on the very
//     version its bytes were written on, or not at all: then they are given up, as
//     their close had said that they are not saved. Appended bytes go behind what
//     is there by now, and over nothing.
//   - For the same reason a save that had no answer is not sent again when it is
//     late, but only asked for (unsure.go).
//   - It ends when the file is deleted, when metad says that this mount may not
//     write (any more), and with the unmount, which saves what is left (drain).
//   - Once a program here has opened the file for writing, what is late is a part
//     of its unsaved bytes, and written before them.
//   - What is held is bounded, by lateBytes and lateFiles. Beyond, this mount opens
//     no file for writing until something is saved or deleted: the open fails with
//     the error the saves had. Nothing that is held is thrown away for room.

import (
	"cmp"
	"slices"
	"sync"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

var (
	lateFirst = 2 * time.Second
	lateMost  = 30 * time.Second
	lateBytes = int64(1 << 30) // of unsaved pieces, each counted whole: what they take in the cache
	lateFiles = 4096
)

// lateSet: the late files of a mount.
type lateSet struct {
	mu    sync.Mutex
	files map[*fileData]*lateFile
	bytes int64
	errno syscall.Errno // of the last save that failed
}

type lateFile struct {
	bytes int64
	wait  time.Duration
	next  time.Time
}

// unsaved: the file has bytes here that metad does not have, or not for sure.
// fd.mu held.
func (fd *fileData) unsaved() bool {
	return !fd.gone && !fd.lost && (fd.isDirty() || len(fd.appendBuf) > 0 || fd.unk != nil || len(fd.flights) > 0)
}

// closeFailed: a close could not save the file, just now, and there is nothing new
// to save since. When a sandbox's program closes its last descriptor, more closes
// come here right behind: of the other processes that have it, and of the host's
// own. They say the same at once, and the background does not try in between
// (publishFor). Each of them used to try for as long as the first. The file was not
// late before the last one, nor given up when another mount saved it meanwhile.
// fd.mu held.
func (fd *fileData) closeFailed() syscall.Errno {
	if time.Since(fd.told.at) > openPubAfter {
		return 0
	}
	return fd.toldUnsaved()
}

// toldUnsaved: what the last close said, if it could not save the file, and there
// is nothing new to save since. fd.mu held.
func (fd *fileData) toldUnsaved() syscall.Errno {
	t := &fd.told
	if t.wseq != fd.wseq || t.tail != len(fd.appendBuf) || t.size != fd.size || !fd.unsaved() {
		return 0
	}
	return t.errno
}

// leftUnsaved: a save ended with errno. When nobody here has the file open for
// writing any more, it is late. fd.mu held.
func (fd *fileData) leftUnsaved(errno syscall.Errno) {
	if errno == 0 || fd.writers > 0 || !fd.unsaved() {
		return
	}
	var n int64
	for i := range fd.dirty {
		n += min(cs, max(fd.size-int64(i)*cs, 0))
	}
	fd.late = true
	l := &fd.c.late
	l.mu.Lock()
	defer l.mu.Unlock()
	f := l.files[fd]
	if f == nil {
		if l.files == nil {
			l.files = map[*fileData]*lateFile{}
		}
		f = &lateFile{wait: lateFirst, next: time.Now().Add(lateFirst)}
		l.files[fd] = f
	}
	l.bytes += n - f.bytes
	f.bytes, l.errno = n, errno
}

// notLate: it is saved, or gone, or a program here writes it again. fd.mu held.
func (fd *fileData) notLate() {
	fd.late = false
	l := &fd.c.late
	l.mu.Lock()
	if f := l.files[fd]; f != nil {
		l.bytes -= f.bytes
		delete(l.files, fd)
	}
	l.mu.Unlock()
}

func (l *lateSet) held() (files int, bytes int64) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.files), l.bytes
}

// full: the error for an open for writing, when this mount holds all it may.
func (l *lateSet) full() syscall.Errno {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.bytes < lateBytes && len(l.files) < lateFiles {
		return 0
	}
	return l.errno
}

// due: the files to try now, the one that waits longest first.
func (l *lateSet) due() []*fileData {
	l.mu.Lock()
	defer l.mu.Unlock()
	var out []*fileData
	now := time.Now()
	for fd, f := range l.files {
		if !f.next.After(now) {
			out = append(out, fd)
		}
	}
	slices.SortFunc(out, func(a, b *fileData) int {
		return cmp.Or(l.files[a].next.Compare(l.files[b].next), cmp.Compare(a.ino, b.ino))
	})
	return out
}

// allDue: metad is there again.
func (l *lateSet) allDue() {
	l.mu.Lock()
	for _, f := range l.files {
		f.wait, f.next = lateFirst, time.Time{}
	}
	l.mu.Unlock()
}

// failed: fd could not be saved now either.
func (l *lateSet) failed(fd *fileData, errno syscall.Errno) {
	l.mu.Lock()
	if f := l.files[fd]; f != nil {
		f.wait = min(2*f.wait, lateMost)
		f.next, l.errno = time.Now().Add(f.wait), errno
	}
	l.mu.Unlock()
}

// lateSaver saves the late files.
func (c *Client) lateSaver() {
	t := time.NewTicker(lateFirst / 2)
	defer t.Stop()
	up := true
	for {
		select {
		case <-c.stop:
			return
		case <-t.C:
		}
		was := up
		if up = c.k.connected(); !up {
			continue
		}
		if !was {
			c.late.allDue()
		}
		for _, fd := range c.late.due() {
			errno := fd.saveLate()
			if errno != 0 {
				c.late.failed(fd, errno)
			}
			if errno == syscall.ETIMEDOUT || c.isStopped() {
				break // metad may be away: the others would wait for it just as long
			}
		}
	}
}

func (c *Client) isStopped() bool {
	select {
	case <-c.stop:
		return true
	default:
		return false
	}
}

func (fd *fileData) saveLate() syscall.Errno {
	fd.mu.Lock()
	if !fd.late || !fd.unsaved() {
		fd.notLate()
		fd.mu.Unlock()
		return 0
	}
	fd.mu.Unlock()
	errno := fd.publish()
	fd.mu.Lock()
	if !fd.late { // saved, or given up, or a program here writes it
		errno = 0
	}
	fd.mu.Unlock()
	fd.closeIdle()
	return errno
}

// triedLate: a save of a late file ended with errno. fd.mu held.
func (fd *fileData) triedLate(errno syscall.Errno) syscall.Errno {
	switch {
	case !fd.unsaved():
		if errno == 0 && !fd.gone {
			fd.c.stats.lateSaved.Add(1)
		}
		fd.notLate()
	case errno == syscall.EROFS || errno == syscall.EACCES:
		fd.giveUp("this mount may not write the volume")
	}
	return errno
}

// publishLate saves the writes and truncates of a late file, if nobody else has
// saved it since. fd.mu held.
func (fd *fileData) publishLate() syscall.Errno {
	for {
		if !fd.isDirty() || fd.gone || fd.lost {
			return fd.publishOnce()
		}
		if fd.c.leaseFor(fd.c.parentOf(fd.ino)) == nil { // else nobody else can, and leasedPublish looks at what was before
			// The save itself is refused on another version, too (publishOnce).
			// A patch is only refused on another content: this is for the one
			// that saved again what was there.
			r, errno := fd.c.call(wire2.Req{Op: wire2.OGetattr, Ino: fd.ino})
			switch {
			case errno == syscall.ENOENT && r != nil:
				return fd.dropGone(r)
			case errno != 0:
				return errno
			case r.Inode.Ver != fd.ver:
				return fd.overtaken()
			}
		}
		if err := fd.fillAll(); err != nil {
			fd.c.logf("publish ino=%d: fill: %v", fd.ino, err)
			return syscall.EIO
		}
		errno := fd.publishOnce()
		switch {
		case errno == syscall.ENOLCK && fd.refused != nil:
			if errno := fd.dropLocked(); errno != 0 {
				return errno
			}
			continue
		case errno == syscall.ESTALE && fd.patchStale:
			fd.patchStale, fd.staleIn = false, nil
			return fd.overtaken()
		}
		return errno
	}
}

func (fd *fileData) overtaken() syscall.Errno {
	fd.giveUp("another mount has saved it since")
	return syscall.EIO
}

// giveUp drops what is late: the file is what metad has. fd.mu held.
func (fd *fileData) giveUp(why string) {
	var n int64
	for i, ss := range fd.spans {
		for _, s := range ss {
			n += min(s.b, fd.size-int64(i)*cs) - s.a
		}
	}
	fd.c.logf("ino=%d: %d bytes that its last close could not save are given up: %s", fd.ino, max(n, int64(len(fd.appendBuf))), why)
	fd.c.stats.lateGivenUp.Add(1)
	fd.notLate()
	fd.noDoubt()
	fd.unk = nil
	fd.nothingUnsaved()
	fd.have, fd.present, fd.known = false, nil, nil // what the cache holds is no version of it
	fd.c.notif.content(fd.ino)                      // nor are the kernel's pages
	if kn := fd.c.knode(fd.ino); kn != nil {
		kn.pageVer.Store(0)
	}
}

// addWriter counts an open for writing. What is late comes before all that is
// written through it; if that cannot be found out, or there is no room for more
// (full), the open fails. fd.mu held, and released while metad is asked: the open
// is counted already, and is not after an error.
func (fd *fileData) addWriter() syscall.Errno {
	errno := fd.c.late.full()
	if errno == 0 {
		errno = fd.writeAgain()
	}
	if errno != 0 {
		fd.dropOpen()
		return errno
	}
	fd.writers++
	return 0
}

// writeAgain: a program here is about to change the file. fd.mu held.
func (fd *fileData) writeAgain() syscall.Errno {
	if !fd.late {
		return 0
	}
	if !fd.appendOnly {
		if errno := fd.waitOut(); errno != 0 {
			return errno
		}
		if errno := fd.resolveUnknown(); errno != 0 {
			return errno
		}
		if err := fd.ensureCurrent(); err != nil { // gives up what others saved over
			return ioErrno(err)
		}
	}
	fd.notLate()
	return 0
}
