package nodefs

import (
	"path"
	"path/filepath"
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
func (h *Hub) Changed(root string, paths []string) {
	if h == nil || len(paths) == 0 {
		return
	}
	key := filepath.Clean(root)
	h.mu.Lock()
	g := h.groups[key]
	h.mu.Unlock()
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
func (s *Session) deliver(ev event) {
	select {
	case s.events <- ev:
	default:
		s.dropped.Add(1)
	}
}
