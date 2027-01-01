package metad

// Changes: what a volume's writes changed between two stamps, from its event
// log (the one mounts tail), so the cost is the number of changes, never the
// size of the tree. The control plane counts a version's changes with it, as
// a block commit counts its changed and deleted paths.
//
// Counted per entry (parent, name) and per inode, each once however many
// times it was written: created (made in the window and still there),
// modified (an inode that existed before, written or chmodded), moved (a
// rename of an entry that existed before), deleted (an entry that existed
// before, gone). Something made and removed inside the window counts
// nothing. Past maxEvents the counts so far come back with Truncated. A
// `from` below the log's floor (trimmed by GC) answers errLogTrimmed: the
// caller compares the two states some other way.

import (
	"bytes"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// ChangeSummary is what GET /vol/{vol}/changes answers.
type ChangeSummary struct {
	Changed   int  `json:"changed"` // created + modified + moved
	Deleted   int  `json:"deleted"`
	Created   int  `json:"created"`
	Modified  int  `json:"modified"`
	Moved     int  `json:"moved"`
	Events    int  `json:"events"`
	Truncated bool `json:"truncated,omitempty"`
}

const changesPage = 2000

// Changes summarises the log entries with from < stamp <= to (to nil: up to the head).
func (s *Server) Changes(vol string, from, to []byte, maxEvents int) (*ChangeSummary, error) {
	k, err := volKeys(s.kv, s.cfg.Prefix, vol, false)
	if err != nil {
		return nil, err
	}
	type ent struct {
		p uint64
		n string
	}
	created, deleted, moved := map[ent]bool{}, map[ent]bool{}, map[ent]bool{}
	newIno, modified := map[uint64]bool{}, map[uint64]bool{}
	out := &ChangeSummary{}
	cursor := from
	for {
		evs, next, more, err := readLog(s.kv, k, cursor, changesPage)
		if err != nil {
			return nil, err
		}
		for i := range evs {
			e := &evs[i]
			if st, err := parseStamp(e.Stamp); err != nil || (to != nil && bytes.Compare(st, to) > 0) {
				return summarize(out, created, deleted, moved, modified), nil
			}
			if out.Events >= maxEvents {
				out.Truncated = true
				return summarize(out, created, deleted, moved, modified), nil
			}
			out.Events++
			at, at2 := ent{e.Parent, e.Name}, ent{e.Parent2, e.Name2}
			switch e.Kind {
			case wire2.EvCreate, wire2.EvMkdir, wire2.EvSymlink, wire2.EvLink:
				if deleted[at] { // replaced: an entry that was there is there again
					delete(deleted, at)
					moved[at] = true
				} else {
					created[at] = true
				}
				if e.Inode != nil {
					newIno[e.Inode.Ino] = true
				}
			case wire2.EvUnlink, wire2.EvRmdir:
				switch {
				case created[at]:
					delete(created, at)
				case moved[at]:
					delete(moved, at)
					deleted[at] = true
				default:
					deleted[at] = true
				}
			case wire2.EvRename:
				// a move is one change, under its new name (a block diff's "renamed")
				was := created[at]
				delete(created, at)
				delete(moved, at)
				if was {
					created[at2] = true
				} else {
					delete(deleted, at2)
					moved[at2] = true
				}
			case wire2.EvAttr, wire2.EvPublish:
				ino := e.Ino
				if e.Inode != nil {
					ino = e.Inode.Ino
				}
				if !newIno[ino] {
					modified[ino] = true
				}
			}
		}
		if !more || next == nil || bytes.Equal(next, cursor) {
			return summarize(out, created, deleted, moved, modified), nil
		}
		cursor = next
	}
}

func summarize[K comparable](out *ChangeSummary, created, deleted, moved map[K]bool, modified map[uint64]bool) *ChangeSummary {
	out.Created, out.Deleted, out.Moved, out.Modified = len(created), len(deleted), len(moved), len(modified)
	out.Changed = out.Created + out.Modified + out.Moved
	return out
}
