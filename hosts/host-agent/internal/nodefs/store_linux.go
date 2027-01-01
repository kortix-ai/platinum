package nodefs

import (
	"sync/atomic"
	"syscall"

	"golang.org/x/sys/unix"
)

// A small file's bytes go to the guest with its open.
//
// Reading a small file cold costs a LOOKUP, an OPEN and a READ, each a
// round trip the reader waits for (RELEASE is not waited for). The host has
// the bytes the READ would ask for when it answers the OPEN, so for a file
// of at most storeMax bytes it sends them ahead of the reply, as a
// FUSE_NOTIFY_STORE that the guest kernel puts in the file's page cache,
// and the reply keeps that cache (FOPEN_KEEP_CACHE). The read is then
// served in the guest. Close-to-open is unchanged: the bytes are read on
// the host after the host open, which is where the READ would have read
// them, and checked to be the file's at the stamp the open recorded
// (cache_linux.go), so a later open keeps them only if the file did not
// change, and drops them otherwise, as for bytes a READ brought.
//
// A store is sent only when all of these hold:
//
//   - the guest's relay writes it in the kernel in line, before the OPEN
//     reply (nodefswire.FeatureOrderedStore). An older relay never gets
//     one;
//   - the open is read-only, without O_TRUNC or O_APPEND, of a regular
//     file of 1 to storeMax bytes that was not replaced under the node,
//     and its stamp is settled;
//   - the guest never had a handle on this node (cacheState.used): it
//     caches none of the file's pages, so the stored ones are all it has,
//     and no READ or WRITE of the guest can hold a page lock the store
//     would wait for (it is written in line: a reply behind it that such a
//     request waited for would never come). Any other open of the node
//     waits until the store is on the wire, so its handle cannot exist
//     before it;
//   - the guest's attributes for the file are its current ones (guestHas):
//     its size is the file's, so it reads the stored bytes and no more.
//
// If the file changed while its bytes were read, nothing is stored. If it
// changed after (seen by a stat once the store is sent), the reply does not
// keep the cache: the guest drops the stored pages when the open completes,
// and the change's own invalidation follows as for any open file.
const storeMax = 64 << 10

// mayStore says an open with these flags of a file in state st may store
// its bytes ahead of the reply, as far as the open alone tells.
func (n *node) mayStore(flags uint32, st *syscall.Stat_t, replaced bool) bool {
	return n.s.storeOK.Load() && n.s.fileAttr.Load() != 0 && !replaced &&
		flags&(syscall.O_ACCMODE|syscall.O_TRUNC|syscall.O_APPEND) == syscall.O_RDONLY &&
		st.Mode&syscall.S_IFMT == syscall.S_IFREG && st.Size > 0 && st.Size <= storeMax &&
		settled(st)
}

// storeAhead reads fh's file and sends its bytes to the guest's cache for
// node id, ahead of the OPEN reply. at is the file's state at the open. It
// ends the store (storeDone) and says whether the reply keeps the guest's
// cache.
func (n *node) storeAhead(fh *file, id uint64, at *syscall.Stat_t) bool {
	h, done, errno := fh.use()
	if errno != 0 {
		done()
		fh.hold.storeDone(false)
		return false
	}
	want := stampOf(at)
	buf := make([]byte, at.Size+1) // one more: a file that grew is seen
	var sent, stale bool
	h.withHostFd(func(fd int) syscall.Errno {
		k, err := unix.Pread(fd, buf, 0)
		for err == unix.EINTR {
			k, err = unix.Pread(fd, buf, 0)
		}
		var st syscall.Stat_t
		if err != nil || int64(k) != at.Size || syscall.Fstat(fd, &st) != nil || stampOf(&st) != want {
			return 0
		}
		if n.WriteCache(0, buf[:k]) != 0 {
			return 0
		}
		sent = true
		if f := testStoreSent.Load(); f != nil {
			(*f)()
		}
		// A change after the read above but before the store reached the
		// wire may have sent its invalidation first: then the stored bytes
		// would outlive it.
		stale = syscall.Fstat(fd, &st) != nil || stampOf(&st) != want
		return 0
	})
	done()
	fh.hold.storeDone(stale)
	if sent && !stale {
		n.s.stores.Add(1)
	}
	return sent && !stale
}

// testStoreSent, if set, runs after a store is sent and before the file is
// looked at again.
var testStoreSent atomic.Pointer[func()]
