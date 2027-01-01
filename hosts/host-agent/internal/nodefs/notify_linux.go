package nodefs

import (
	"strings"
	"sync/atomic"
	"syscall"

	"github.com/hanwen/go-fuse/v2/fs"
)

// A change made through one session is pushed to the other sessions of its
// group as a FUSE notification. It is asynchronous on purpose:
//
//   - FUSE_NOTIFY_INVAL_ENTRY takes the directory's i_rwsem in the peer
//     guest, which a peer request in flight in that directory may hold, and
//     that request's handler may be waiting to notify us back. Sending
//     from inside the handler could deadlock two guests creating files in
//     one directory; sending from a queue cannot.
//   - A paused guest reads nothing. A synchronous send would stall every
//     other guest's writes once its socket buffer filled.
//
// Correctness does not hang on delivery: file attributes are never cached
// and stale nodes answer ESTALE, so the next open/stat/read in a peer is
// right regardless. Notifications make cached directory attributes and the
// pages of files a peer keeps open catch up within one hop.

type eventKind uint8

const (
	evInode eventKind = iota // drop attrs and cached pages of path
	evEntry                  // drop the name "name" in directory path
)

type event struct {
	kind eventKind
	path string // below the receiving session's root
	name string
	// pending, if set, is cleared when the event is taken off a queue, so
	// the writer queues the next one.
	pending *atomic.Bool
	// seq numbers the event in the receiving session's queue (enqueue).
	seq uint64
}

func (s *Session) changedInode(volPath string, pending *atomic.Bool) {
	s.publish(event{kind: evInode, path: volPath, pending: pending})
}

func (s *Session) changedEntry(dirVolPath, name string) {
	s.publish(event{kind: evEntry, path: dirVolPath, name: name})
}

// notifyOff drops every invalidation (tests: coherence must not depend
// on them).
var notifyOff atomic.Bool

func (s *Session) publish(ev event) {
	s.noteChange(ev)
	g := s.group
	queued := false
	if g != nil && !notifyOff.Load() {
		g.mu.RLock()
		for peer := range g.sessions {
			if peer == s {
				continue
			}
			rel, ok := peer.below(ev.path)
			if !ok {
				continue
			}
			e := ev
			e.path = rel
			if peer.enqueue(e) {
				queued = true
			}
		}
		g.mu.RUnlock()
	}
	if !queued && ev.pending != nil {
		ev.pending.Store(false)
	}
}

// below maps a path under Options.Root to one under this session's root.
func (s *Session) below(volPath string) (string, bool) {
	switch {
	case s.subdir == "":
		return volPath, true
	case volPath == s.subdir:
		return "", true
	case strings.HasPrefix(volPath, s.subdir+"/"):
		return volPath[len(s.subdir)+1:], true
	}
	return "", false
}

func (s *Session) notifier() {
	for {
		select {
		case <-s.teardown:
			return
		case ev := <-s.events:
			if ev.pending != nil {
				ev.pending.Store(false)
			}
			in := s.known(ev.path)
			if in == nil {
				continue // this guest never looked it up: nothing cached
			}
			switch ev.kind {
			case evInode:
				if n, ok := in.Operations().(*node); ok && n.coveredByOpen(ev.seq) {
					continue
				}
				s.dropNote(in)
			case evEntry:
				// The guest kernel acts on FUSE_NOTIFY_INVAL_ENTRY only for
				// a name it holds a dentry for, and every dentry it holds
				// is a child here (a LOOKUP or CREATE through this session
				// made it). For any other name it would only take the
				// directory's i_rwsem exclusively, stalling this guest's
				// lookups there, and do nothing.
				if in.GetChild(ev.name) == nil {
					continue
				}
				s.note(func() syscall.Errno { return in.NotifyEntry(ev.name) })
			}
		}
	}
}

// known walks this session's tree of looked-up inodes (memory only, no
// host calls) to the inode at rel, or nil if the guest does not hold it.
func (s *Session) known(rel string) *fs.Inode {
	in := s.root.EmbeddedInode()
	if rel == "" {
		return in
	}
	for _, c := range strings.Split(rel, "/") {
		if in = in.GetChild(c); in == nil {
			return nil
		}
	}
	return in
}
