package client2

// Appends, and changes that have their place in the file, unsaved together.
//
// An append goes behind whatever the file has when it is saved, what other mounts
// appended meanwhile too. A write, or a truncate, goes where its program said. In
// one save of ranges the append had to take a place as well, the end this mount
// knew, and lay over what another mount had appended there. So what was pending of
// the one kind was saved before there was anything of the other (ready), and a
// program that does both by turns waited for a save at every turn.
//
// A write that ends before the appended bytes does not depend on where these end
// up, and they not on the write. Such ones are pending together:
//   - the appended bytes are not in the cache file then, but kept beside it
//     (fileData.tail). This mount reads them behind it;
//   - one merge publish takes everything, and metad puts them behind the version
//     current at commit (wire2.Req.Tail). So another mount sees all of it or
//     nothing, and a program's append never later than what it wrote after it;
//   - how long the file is then, only the answer says. Until it is here, writers
//     wait.
//
// Everything else is as before, the one kind is saved first: a write over the
// appended bytes or behind them, a truncate, more bytes than one append takes, a
// file in the inode, one under this mount's lease, a metad that does not know of it.

import (
	"slices"
	"syscall"
	"time"
)

// length: how long the file is for this mount's programs. fd.mu held.
func (fd *fileData) length() int64 { return fd.size + int64(len(fd.tail)) }

// placed: there are unsaved changes in the cache file. (Without a tail these are
// appended bytes at times: appendOnly.)
func (fd *fileData) placed() bool { return len(fd.dirty) > 0 || fd.sizeDirty || fd.doubt != nil }

// tailOK: one publish can take appended bytes and the other changes of a file that
// is size long without them. fd.mu held.
func (fd *fileData) tailOK(size int64) bool {
	c := fd.c
	return c.k.tails.Load() && !c.noTails.Load() && fd.mergeable(size)
}

// beside: a change may be unsaved together with what is now: an append of n bytes,
// else a write of [off, off+n), or a truncate (alone). fd.mu held.
func (fd *fileData) beside(appends, alone bool, off, n int64) bool {
	size, tail := fd.size, int64(len(fd.tail))
	if fd.appendOnly {
		tail = int64(len(fd.appendBuf))
		size -= tail // where lift puts them
	}
	switch {
	case appends && !fd.appendOnly:
		tail += n
	case appends, tail == 0: // of the same kind
		return true
	case alone || n > cs || off+n > size:
		return false
	}
	return tail <= appendChunkMax && len(fd.dirty) < mergeKick && fd.tailOK(size) && fd.c.leaseFor(fd.c.parentOf(fd.ino)) == nil
}

// lift takes the appended bytes, which are all that is unsaved, out of the cache
// file again. fd.mu held.
func (fd *fileData) lift() syscall.Errno {
	buf, mt := fd.appendBuf, fd.mtime
	size := fd.size - int64(len(buf))
	if err := fd.fhFor(size).Truncate(size); err != nil {
		return ioErrno(err)
	}
	fd.nothingPlaced()
	fd.size, fd.tail, fd.mtime = size, buf, mt
	fd.present = fd.present[:min(len(fd.present), max(fd.nbase, nchunks(size, cs)))]
	return 0
}

// layTail is the way back, when nothing else is unsaved any more: the appended
// bytes are pending by themselves (layPending). fd.mu held.
func (fd *fileData) layTail() {
	buf, mt := fd.tail, fd.mtime
	fd.tail = nil
	if fd.layPending(buf, fd.lazyOK() && len(buf) <= appendChunkMax); len(buf) > 0 {
		fd.mtime = mt
	}
}

// addTail: data was appended, beside what else is unsaved. fd.mu held.
func (fd *fileData) addTail(data []byte) (int, error) {
	n := int64(len(data))
	if fd.length()+n > maxFileSize {
		return 0, syscall.EFBIG
	}
	if err := fd.c.consume(n); err != nil {
		return 0, err
	}
	fd.tail = append(fd.tail, data...)
	fd.mtime = time.Now().UnixNano()
	return len(data), nil
}

// readTail adds to dest, which has n bytes of the file from off on, those of the
// appended ones that come next. fd.mu held.
func (fd *fileData) readTail(dest []byte, off int64, n int) int {
	if at := off + int64(n) - fd.size; len(fd.tail) > 0 && at >= 0 && at < int64(len(fd.tail)) {
		n += copy(dest[n:], fd.tail[at:])
	}
	return n
}

// tailOut: a publish that takes the appended bytes has no answer yet. fd.mu held.
func (fd *fileData) tailOut() bool {
	return slices.ContainsFunc(fd.flights, func(fl *mflight) bool { return fl.req.Tail > 0 })
}

// publishTail publishes appended bytes and what else is unsaved: together if that
// can be, else the other changes first. No writer adds to them meanwhile, and
// nothing is out. fd.mu held.
func (fd *fileData) publishTail() syscall.Errno {
	if len(fd.dirty) > 0 && fd.tailOK(fd.size) {
		errno := fd.mergeOnce(nil, fd.writers <= 1 && fd.bgRun == 0)
		if errno == syscall.ENOLCK && fd.refused != nil {
			if errno = fd.dropLocked(); errno == 0 {
				return fd.publishOne()
			}
		}
		return errno
	}
	if !fd.turning {
		fd.turning = true
		defer func() {
			fd.turning = false
			fd.pubCond.Broadcast()
		}()
	}
	if fd.placed() {
		if errno := fd.publishPlaced(); errno != 0 {
			return errno
		}
	}
	if fd.placed() {
		return fd.publishLocked() // another program's turn ended meanwhile, and let writers in
	}
	fd.layTail()
	return fd.publishPlaced()
}
