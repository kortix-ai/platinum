package nodefs

import (
	"path"
	"strings"
)

// Changed tells every guest served from root that the host changed paths
// there itself, outside any session: a node replica's host agent applying
// another node's writes (docs/internal/volume-node-share-plan.md, P2). Each
// path is volume-relative ("a/b.txt", no leading slash). For each, every
// session whose guest holds the path drops its cached attributes and pages
// (FUSE_NOTIFY_INVAL_INODE) and the name in its folder
// (FUSE_NOTIFY_INVAL_ENTRY), the same notifications a change made through a
// peer session sends.
//
// As for a peer's change, correctness does not depend on delivery: file
// attributes are never cached, a name whose host inode changed answers
// ESTALE, and an open validates what the guest cached. Changed only lets a
// reader that keeps a file open, or a cached directory, catch up at once.
// It never blocks: a full queue drops the event (Session.Dropped).
func (h *Hub) canonKey(root string) string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.canonLocked(root)
}

func (h *Hub) Changed(root string, paths []string) {
	if h == nil || len(paths) == 0 {
		return
	}
	h.mu.Lock()
	g := h.groups[h.canonLocked(root)]
	h.mu.Unlock()
	if t := h.leasesOf(h.canonKey(root)); t.n.Load() > 0 {
		h.endLeases(h.canonKey(root), paths)
	}
	if g == nil {
		return
	}
	g.mu.RLock()
	defer g.mu.RUnlock()
	for _, p := range paths {
		p = strings.Trim(path.Clean("/"+p), "/")
		if p == "" {
			continue
		}
		dir, name := path.Split(p)
		dir = strings.TrimSuffix(dir, "/")
		for s := range g.sessions {
			if rel, ok := s.below(p); ok && rel != "" {
				s.deliver(event{kind: evInode, path: rel})
			}
			if rel, ok := s.below(dir); ok {
				s.deliver(event{kind: evEntry, path: rel, name: name})
			}
		}
	}
}

// deliver queues ev for this session's notifier, or counts it dropped.
func (s *Session) deliver(ev event) { s.enqueue(ev) }

// enqueue numbers ev and queues it for this session's notifier, or counts
// it dropped. The number is taken after the change was made (callers send
// events for changes already made), so an event numbered at or below what
// an open read when it began is for a change that open sees
// (coveredByOpen). Two senders may queue in the other order than they
// numbered; nothing relies on the order.
func (s *Session) enqueue(ev event) bool {
	ev.seq = s.evSeq.Add(1)
	select {
	case s.events <- ev:
		return true
	default:
		s.dropped.Add(1)
		return false
	}
}
