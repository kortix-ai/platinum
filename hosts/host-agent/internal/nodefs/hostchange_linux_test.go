package nodefs

import (
	"reflect"
	"sort"
	"testing"
)

// A host-side change reaches every session of the root it was made in, each
// under its own root (a subdir session only for paths inside its subdir),
// and nothing of another root.
func TestChangedReachesSessionsOfItsRoot(t *testing.T) {
	h := NewHub(Config{})
	mk := func(root, subdir string) *Session {
		s := &Session{hub: h, groupKey: root, subdir: subdir, events: make(chan event, 16)}
		g := h.groups[root]
		if g == nil {
			g = &group{sessions: map[*Session]struct{}{}}
			h.groups[root] = g
		}
		g.sessions[s] = struct{}{}
		s.group = g
		return s
	}
	whole := mk("/r/v1/mnt", "")
	sub := mk("/r/v1/mnt", "children/a")
	other := mk("/r/v2/mnt", "")

	h.Changed("/r/v1/mnt/", []string{"children/a/out.txt", "/top.txt", ""})

	got := func(s *Session) []string {
		var out []string
		for {
			select {
			case ev := <-s.events:
				k := "inode"
				if ev.kind == evEntry {
					k = "entry"
				}
				out = append(out, k+":"+ev.path+"|"+ev.name)
			default:
				sort.Strings(out)
				return out
			}
		}
	}
	if g, want := got(whole), []string{"entry:children/a|out.txt", "entry:|top.txt", "inode:children/a/out.txt|", "inode:top.txt|"}; !reflect.DeepEqual(g, want) {
		t.Fatalf("whole-volume session got %q, want %q", g, want)
	}
	if g, want := got(sub), []string{"entry:|out.txt", "inode:out.txt|"}; !reflect.DeepEqual(g, want) {
		t.Fatalf("subdir session got %q, want %q", g, want)
	}
	if g := got(other); len(g) != 0 {
		t.Fatalf("another root's session got %q", g)
	}
}

// A full queue drops, never blocks.
func TestChangedNeverBlocks(t *testing.T) {
	h := NewHub(Config{})
	s := &Session{hub: h, groupKey: "/r", events: make(chan event, 1)}
	g := &group{sessions: map[*Session]struct{}{s: {}}}
	h.groups["/r"] = g
	s.group = g
	h.Changed("/r", []string{"a", "b", "c"})
	if s.Dropped() == 0 {
		t.Fatal("expected drops on a full queue")
	}
}
