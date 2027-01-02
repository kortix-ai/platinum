package nodefs

import (
	"sync"
	"sync/atomic"
)

// A lease goes by the directory. Whoever opens a file in it, or changes one by
// its path, ends the lease first (touchKid). But an open file has no path.
// Another guest may have opened it before it was moved into the directory, or
// found it elsewhere while it was out, or under a second name, and what it
// writes ends no lease here. So every change is told, by the file, to the nodes
// of the other guests that keep pages of it under a lease (changedFile), before
// it is answered. (changedInode goes by the path, and comes late.)
//
// For the changes of another host the metadata service does the same: it ends
// the lease on the directory that has the file, however that host found it. It
// knows one such directory. So a guest that takes its file to another one, or
// gives it a second name there, gives up its own pages (Rename, Link).

// under is what the guest's pages of a file can be kept under: a lease on its
// directory, and no change by others since then.
type under struct {
	lease  uint64 // 0 = nothing
	others *atomic.Uint64
	seen   uint64
}

func (u under) holds() bool { return u.lease != 0 && u.others.Load() == u.seen }

// fileID is an object of the host by itself (fs.StableAttr).
type fileID struct{ ino, gen uint64 }

func (n *node) id() fileID {
	a := n.StableAttr()
	return fileID{a.Ino, a.Gen}
}

// keepers are the nodes that keep pages under a lease, by file.
type keepers struct {
	n  atomic.Int64 // len(by)
	mu sync.Mutex
	by map[fileID]map[*node]struct{}
}

// under says n's guest may keep pages of it under lease. From here on n hears
// of the changes that others make to the file.
func (n *node) under(lease uint64) under {
	if lease == 0 {
		return under{}
	}
	if k := &n.s.leaseTab().kept; !n.keeping.Load() {
		k.mu.Lock()
		if n.s.noKeeper {
			k.mu.Unlock()
			return under{}
		}
		id := n.id()
		if k.by == nil {
			k.by = map[fileID]map[*node]struct{}{}
		}
		if k.by[id] == nil {
			k.by[id] = map[*node]struct{}{}
			k.n.Add(1)
		}
		k.by[id][n] = struct{}{}
		n.keeping.Store(true)
		k.mu.Unlock()
	}
	return under{lease: lease, others: &n.others, seen: n.others.Load()}
}

// unkeep: the guest's pages of n may not be the file's any more.
func (n *node) unkeep() {
	n.others.Add(1) // first: whoever is about to note a lease sees it, or has it taken away here
	n.cache.unkeep()
	n.lock.unkeep()
}

// changedFile is called once a request of s has changed the bytes of a file,
// and before it is answered.
func (s *Session) changedFile(id fileID) {
	k := &s.leaseTab().kept
	if k.n.Load() == 0 {
		return
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	for n := range k.by[id] {
		if n.s != s {
			n.unkeep()
		}
	}
}

func (k *keepers) dropLocked(n *node) {
	id := n.id()
	delete(k.by[id], n)
	if len(k.by[id]) == 0 {
		delete(k.by, id)
		k.n.Add(-1)
	}
	n.keeping.Store(false)
	n.unkeep()
}

// OnForget: the guest's kernel has let go of n, and of its pages.
func (n *node) OnForget() {
	if !n.keeping.Load() {
		return
	}
	k := &n.s.leaseTab().kept
	k.mu.Lock()
	defer k.mu.Unlock()
	if n.keeping.Load() {
		k.dropLocked(n)
	}
}

// endKeepers: s is over.
func (s *Session) endKeepers() {
	k := &s.leaseTab().kept
	k.mu.Lock()
	defer k.mu.Unlock()
	s.noKeeper = true
	for _, ns := range k.by {
		for n := range ns {
			if n.s == s {
				k.dropLocked(n)
			}
		}
	}
}
