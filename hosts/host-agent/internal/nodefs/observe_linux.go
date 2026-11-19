package nodefs

import (
	"path"
	"sync"
	"sync/atomic"
	"syscall"
)

// Observer hears what guests change through a Hub, after each change is
// made: the node replica's sequencer stream (internal/volseq,
// docs/internal/volume-node-share-plan.md P3) hands closed files over to the
// volume's other nodes as they happen. Paths are relative to the root
// (Options.Root), the same paths Hub.Changed takes.
//
// It is called from the request that made the change, so it must not block:
// note the path and return. Nothing a guest sees depends on it.
type Observer interface {
	// Changed: path's content or attributes changed (a write, a truncate, a
	// setattr), or its name did (made, removed, renamed to or from it). A
	// stream of writes to one handle is reported about once per drain of the
	// invalidation queues, not per write.
	Changed(root, path string)
	// Closed: a guest closed a handle it had opened for writing. path is
	// where the file is now (a rename since the open is followed).
	Closed(root, path string)
}

// SetObserver installs o (nil removes it) for every session of the hub.
func (h *Hub) SetObserver(o Observer) {
	if o == nil {
		h.obs.o.Store(nil)
		return
	}
	h.obs.o.Store(&o)
}

// Writing reports whether a guest holds the file with this host device and
// inode open for writing, through any session of the hub: its content may
// still change, so it is not a version to hand over yet.
func (h *Hub) Writing(dev, ino uint64) bool {
	if h == nil {
		return false
	}
	h.obs.mu.Lock()
	defer h.obs.mu.Unlock()
	return h.obs.writers[inoKey{dev, ino}] > 0
}

type inoKey struct{ dev, ino uint64 }

// observed is a Hub's observer and its count of writable handles per inode.
type observed struct {
	o       atomic.Pointer[Observer]
	mu      sync.Mutex
	writers map[inoKey]int
}

func (o *observed) get() Observer {
	if p := o.o.Load(); p != nil {
		return *p
	}
	return nil
}

func writable(flags uint32) bool {
	return flags&syscall.O_ACCMODE != syscall.O_RDONLY || flags&syscall.O_TRUNC != 0
}

// openedForWrite counts a writable handle on fd's inode and returns its key.
func (o *observed) openedForWrite(fd int) (inoKey, bool) {
	var st syscall.Stat_t
	if err := syscall.Fstat(fd, &st); err != nil {
		return inoKey{}, false
	}
	k := inoKey{uint64(st.Dev), st.Ino}
	o.mu.Lock()
	if o.writers == nil {
		o.writers = map[inoKey]int{}
	}
	o.writers[k]++
	o.mu.Unlock()
	return k, true
}

func (o *observed) closedForWrite(k inoKey) {
	o.mu.Lock()
	if o.writers[k]--; o.writers[k] <= 0 {
		delete(o.writers, k)
	}
	o.mu.Unlock()
}

// noteChange tells the observer about an event this session published.
func (s *Session) noteChange(ev event) {
	if s.hub == nil {
		return
	}
	o := s.hub.obs.get()
	if o == nil {
		return
	}
	p := ev.path
	if ev.kind == evEntry {
		p = path.Join(ev.path, ev.name)
	}
	o.Changed(s.groupKey, p)
}

// noteClosed is a writable handle of f's going away.
func (f *file) noteClosed() {
	if !f.counted {
		return
	}
	s := f.n.s
	if s.hub == nil {
		return
	}
	s.hub.obs.closedForWrite(f.wkey)
	if o := s.hub.obs.get(); o != nil {
		o.Closed(s.groupKey, f.n.volPath())
	}
}
