package fileapi

// The recursive listing: a depth-first walk, parents before children and
// each folder's entries in name order (metad lists a folder sorted by name),
// so every path has one fixed place in the order. A page ends after `limit`
// entries and its cursor names the last path it returned; the next page
// resumes at the first path after it in that order, wherever that is now.
//
// Consistency. The cursor is a position, not a snapshot: each page reads
// its session's read point. With one read point for every page (the
// control plane pins the first page's stamp into its cursor), the pages
// together are exactly the tree at that point, each entry once. Across
// changing read points (a client that pages the live head itself), a path
// present for the whole walk is returned exactly once, the walk only moves
// forward (it never repeats a path or loops), and a path created or removed
// meanwhile may or may not appear. A folder renamed meanwhile is a removal
// and a creation.

import (
	"encoding/base64"
	"fmt"
	"strings"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// walkCursorPrefix marks a recursive listing's cursor (a folder listing's
// cursor is a bare name, which can never start with it: it holds a '.').
const walkCursorPrefix = "w1."

type walker struct {
	conversion bool
	s          *sess
	limit      int
	refuse     bool // past limit: 413 (the whole tree or nothing), not a page
	out        []Entry
	rel        []string // the last entry's path below the listed folder
	more       bool     // an entry past limit exists
}

// next: the cursor after the page (nil at the end).
func (w *walker) next() any {
	if !w.more || len(w.out) == 0 {
		return nil
	}
	return walkCursorPrefix + base64.RawURLEncoding.EncodeToString([]byte(strings.Join(w.rel, "/")))
}

// parseWalkCursor: the path below the listed folder a cursor resumes after
// (nil for "": from the start).
func parseWalkCursor(c string) ([]string, error) {
	if c == "" {
		return nil, nil
	}
	bad := aerr(400, "bad_request", "cursor is not one a recursive listing returned")
	raw, ok := strings.CutPrefix(c, walkCursorPrefix)
	if !ok {
		return nil, bad
	}
	b, err := base64.RawURLEncoding.DecodeString(raw)
	if err != nil || len(b) == 0 {
		return nil, bad
	}
	parts := strings.Split(string(b), "/")
	for _, p := range parts {
		if p == "" || p == "." || p == ".." || strings.ContainsRune(p, 0) || len(p) > 255 {
			return nil, bad
		}
	}
	return parts, nil
}

// walk emits, in walk order, the entries under folder ino (its path is
// prefix, its path below the listed folder rel) that come after the path
// rel+after (all of them for an empty after), until the page is full.
func (w *walker) walk(ino uint64, prefix string, after []string) error {
	_, err := w.walkIn(ino, prefix, nil, after)
	return err
}

// walkIn is walk; false = the page is full.
func (w *walker) walkIn(ino uint64, prefix string, rel, after []string) (bool, error) {
	cur := ""
	if len(after) > 0 {
		// after[0] itself was returned. Its subtree comes next (from where
		// after[1:] says, or from its start when it was the last entry
		// returned), then the names after it.
		name := after[0]
		in, err := w.s.lookup(ino, name)
		switch {
		case errnoOf(err) == wire2.ENOENT || errnoOf(err) == wire2.ENOTDIR:
		case err != nil:
			return false, err
		case in.Type == "d" && !hidden(name):
			ok, err := w.walkIn(in.Ino, prefix+"/"+name, append(rel[:len(rel):len(rel)], name), after[1:])
			if !ok || err != nil {
				return ok, err
			}
		}
		cur = name
	}
	for {
		ds, ins, nx, err := w.s.readdir(ino, cur, min(1000, w.limit-len(w.out)+1))
		if err != nil {
			return false, err
		}
		for i, d := range ds {
			// A mount can create names that look like temporary uploads.
			// Never certify a conversion from a silently filtered listing.
			if w.conversion && (strings.HasPrefix(d.Name, tmpPrefix) || ins[i] == nil) {
				return false, aerr(409, "incomplete_listing", "cannot convert an incomplete directory or reserved upload name")
			}
			if hidden(d.Name) || ins[i] == nil {
				continue
			}
			if len(w.out) == w.limit {
				if w.refuse {
					return false, aerr(413, "too_many_entries", fmt.Sprintf("more than %d entries under the path", w.limit))
				}
				w.more = true
				return false, nil
			}
			r := append(rel[:len(rel):len(rel)], d.Name)
			w.out = append(w.out, entryOf(prefix+"/"+d.Name, ins[i]))
			w.rel = r
			if ins[i].Type == "d" {
				ok, err := w.walkIn(ins[i].Ino, prefix+"/"+d.Name, r, nil)
				if !ok || err != nil {
					return ok, err
				}
			}
		}
		if nx == "" {
			return true, nil
		}
		cur = nx
	}
}
