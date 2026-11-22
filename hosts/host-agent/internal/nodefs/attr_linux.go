package nodefs

import (
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefswire"
)

// How long a guest caches a file's attributes.
//
// With no caching at all (timeout 0, what an older relay gets) the guest
// kernel asks the host for them every time it looks: the permission check
// of every open, the fstat(2) that stdio and Python make after it, and a
// read(2) that reaches the end of the file, twice for a small file read to
// the end. Each is a round trip, so reading a small file cost five and
// creating one eight.
//
// A guest whose relay delivers attribute invalidations in order
// (nodefswire.FeatureOrderedAttrInval) caches them for fileAttrTimeout,
// about one guest clock tick: the attributes one reply brings are used by
// the rest of the syscall, or the next few, that asked for them. What a
// syscall sees is never older than that, and close-to-open stays exact:
//
//   - every OPEN reply is preceded by an invalidation of the file's
//     attributes (openedInval), which the relay hands the kernel before the
//     reply. Whatever the guest cached before the open is gone when the
//     open returns, so the first read or fstat after it asks the host, and
//     the host answers after the open, after any close that came before it.
//     A reply the guest asked for before the invalidation and that arrives
//     after it is discarded by the guest kernel (its attr_version moved).
//   - a CREATE reply carries the attributes the create saw.
//
// A stat(2) without an open may see attributes up to fileAttrTimeout old
// (stat after another guest's write), the only thing that changes for a
// guest: before, it always asked. Directories keep DirAttrTimeout.
const fileAttrTimeout = time.Millisecond

func (s *Session) setFeatures(f uint32) {
	var t time.Duration
	if f&nodefswire.FeatureOrderedAttrInval != 0 {
		t = fileAttrTimeout
	}
	s.fileAttr.Store(int64(t))
}

// attrTimeout is how long the guest may cache the attributes of an object
// of this mode.
func (s *Session) attrTimeout(mode uint32) time.Duration {
	if mode&syscall.S_IFMT == syscall.S_IFDIR {
		return s.opts.DirAttrTimeout
	}
	return time.Duration(s.fileAttr.Load())
}

// openedInval drops the attributes of n that the guest caches, ahead of the
// OPEN reply being sent (see above). Nothing to do for a guest that does not
// cache them. seen is the session's event number when the open began; kept
// says the reply keeps the guest's cached pages.
func (s *Session) openedInval(n *node, seen uint64, kept bool) {
	if s.fileAttr.Load() == 0 {
		return
	}
	if !kept {
		for {
			at := n.openedAt.Load()
			if at >= seen || n.openedAt.CompareAndSwap(at, seen) {
				break
			}
		}
	}
	// A negative offset: attributes only, no pages (the open's KEEP_CACHE
	// decision is what keeps or drops those).
	n.NotifyContent(-1, 0)
}

// coveredByOpen says a queued change event numbered seq for n need not be
// sent: an open that began after it was queued has dropped everything it
// would drop (the open saw the change, sent no KEEP_CACHE, and invalidated
// the attributes in order). Sent anyway, it would arrive after that open and
// bump the inode's attr_version while the guest's first GETATTR after the
// open is out, and the guest kernel discards a reply that raced an
// invalidation: the read that asked for it then uses the size the guest
// had before the open (TestGrowingFileIsVisibleToThePeerAtOnce).
func (n *node) coveredByOpen(seq uint64) bool {
	return n.s.fileAttr.Load() != 0 && seq <= n.openedAt.Load()
}
