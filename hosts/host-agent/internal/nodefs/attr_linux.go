package nodefs

import (
	"context"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"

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
	s.storeOK.Store(f&nodefswire.FeatureOrderedStore != 0)
	s.leaseOK.Store(f&nodefswire.FeatureDirLease != 0)
	s.namesOK.Store(f&nodefswire.FeatureDirLease != 0 && f&nodefswire.FeatureLeaseNames != 0)
	s.behindOK.Store(f&nodefswire.FeatureDirLease != 0 && f&nodefswire.FeatureFlushBehind != 0)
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
// says the reply keeps the guest's cached pages; id is the open's FUSE node
// id, and current says what the guest holds of the attributes is the
// file's now (guestHas), so they need not be dropped.
func (s *Session) openedInval(n *node, seen uint64, kept bool, id uint64, current bool) {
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
	if current {
		s.attrSkips.Add(1)
		return
	}
	s.forgetAttrs(id) // before the invalidation: what is recorded after it may land after it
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

// What the guest may hold of a file's attributes, so an open can leave
// them alone when they are the file's current ones.
//
// The invalidation openedInval sends is what makes the guest's first fstat
// after an open ask the host, and so it costs a GETATTR round trip on every
// open of every file: in a cold read (LOOKUP, OPEN, fstat, READ) the
// attributes the LOOKUP just brought are dropped by the OPEN and fetched
// again, unchanged. The session records the attributes of every reply that
// carries a file's (LOOKUP, CREATE, MKNOD, LINK, GETATTR, SETATTR), per
// FUSE node id, until the guest forgets the node or an open invalidates
// them. A read-only open sends no invalidation when, at the open:
//
//   - every reply recorded since the last invalidation carried the same
//     attributes, and they are the file's now (size, times, mode, owner,
//     links);
//   - that stamp is settled (cache_linux.go): no later change can carry
//     the same ctime.
//
// Whatever the guest then holds of the file's attributes, if anything
// (they may have expired, and then its fstat asks), is the host's at the
// open, as if it had asked after it. A reply the guest asked for before
// one it applied is discarded by its kernel (attr_version), so no older
// reply can land on top. Anything not known (no record, a STATX or
// READDIRPLUS reply, a write or truncating open) still invalidates.
//
// What is left is a reply about the node that was being made while the
// open looked: it read the attributes before the open did (so they may be
// older than the open's) and is recorded after. Every request answering
// with attributes takes a number from attrSeq before it reads them, and an
// open that leaves the attributes notes the number current then
// (sentAttrs.skip). A reply numbered at or below that whose attributes are
// not the ones the open left is stale: the host invalidates the node's
// attributes before the reply is sent, so the guest kernel discards it and
// asks again. This is per node: readers of other files in parallel keep
// their opens' savings.
type sentAttrs struct {
	a     attrKey
	mixed bool   // replies since the last invalidation disagreed
	skip  uint64 // attrSeq when an open last left the attributes as a
}

type attrKey struct {
	size, blocks                     uint64
	mtime, ctime                     uint64
	mtimensec, ctimensec             uint32
	mode, nlink, uid, gid, rdev, ino uint32
}

func keyOfAttr(a *fuse.Attr) attrKey {
	return attrKey{size: a.Size, blocks: a.Blocks, mtime: a.Mtime, ctime: a.Ctime,
		mtimensec: a.Mtimensec, ctimensec: a.Ctimensec, mode: a.Mode, nlink: a.Nlink,
		uid: a.Uid, gid: a.Gid, rdev: a.Rdev, ino: uint32(a.Ino)}
}

func keyOfStat(st *syscall.Stat_t) attrKey {
	var a fuse.Attr
	a.FromStat(st)
	return keyOfAttr(&a)
}

// attrStart numbers a request that answers with attributes, before it
// reads them (see sentAttrs).
func (s *Session) attrStart() uint64 { return s.attrSeq.Add(1) }

// noteAttrs records that a reply about node id carries a, read by a
// request numbered start. It says whether the reply is stale (see
// sentAttrs): the caller must then invalidate the node's attributes before
// the reply is sent (staleAttrs). The record then restarts.
func (s *Session) noteAttrs(id uint64, a *fuse.Attr, start uint64) (stale bool) {
	if a.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return false // only files are opened for I/O
	}
	k := keyOfAttr(a)
	s.sentMu.Lock()
	defer s.sentMu.Unlock()
	if s.sent == nil {
		s.sent = make(map[uint64]sentAttrs)
	}
	p, ok := s.sent[id]
	switch {
	case !ok:
		s.sent[id] = sentAttrs{a: k}
	case start <= p.skip && p.a != k:
		delete(s.sent, id)
		return true
	case !p.mixed && p.a != k:
		p.mixed = true
		s.sent[id] = p
	}
	return false
}

// unknownAttrs records that a reply about node id carried attributes the
// record does not follow (STATX), read by a request numbered start. It
// says whether the reply may be stale, as noteAttrs.
func (s *Session) unknownAttrs(id uint64, start uint64) (stale bool) {
	s.sentMu.Lock()
	defer s.sentMu.Unlock()
	if s.sent == nil {
		s.sent = make(map[uint64]sentAttrs)
	}
	if p, ok := s.sent[id]; ok && start <= p.skip {
		delete(s.sent, id)
		return true
	}
	s.sent[id] = sentAttrs{mixed: true}
	return false
}

// forgetAttrs drops node id's record: the guest forgot the node, or its
// attributes are being invalidated.
func (s *Session) forgetAttrs(id uint64) {
	s.sentMu.Lock()
	delete(s.sent, id)
	s.sentMu.Unlock()
}

// guestHas says whether whatever the guest holds of node id's attributes
// is cur, settled (see sentAttrs). Called after cur was read, by an open
// that then leaves them: a yes is noted as that open's skip.
func (s *Session) guestHas(id uint64, cur attrKey, settledNow bool) bool {
	if !settledNow || id == 0 || s.plusSeen.Load() {
		return false
	}
	s.sentMu.Lock()
	defer s.sentMu.Unlock()
	p, ok := s.sent[id]
	if !ok || p.mixed || p.a != cur {
		return false
	}
	p.skip = s.attrSeq.Load()
	s.sent[id] = p
	return true
}

// staleAttrs invalidates node id's attributes in the guest, ahead of a
// reply noteAttrs found stale.
func (s *Session) staleAttrs(id uint64) {
	s.attrStale.Add(1)
	if srv := s.server; srv != nil {
		srv.InodeNotify(id, -1, 0)
	}
}

// openNodeID is the FUSE node id of the OPEN served under ctx (rawFS.Open).
func (s *Session) openNodeID(ctx context.Context) uint64 {
	if fc, ok := ctx.(*fuse.Context); ok {
		if v, ok := s.openID.Load(fc.Cancel); ok {
			return v.(uint64)
		}
	}
	return 0
}
