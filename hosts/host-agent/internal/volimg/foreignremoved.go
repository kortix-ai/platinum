package volimg

import (
	"context"
	"unicode/utf8"
)

// ForeignRemoved are the removals of a side commit that are not its mount's own:
// a sync or the change log removed the paths in the guest, because another mount
// had. Merged as the mount's own, they took the files from a volume that had
// since been restored to a version with them. "a/d" is that path, "a/d/" also
// everything in it, and "/" every path. The names are as RecordPath has them: one
// with U+FFFD is of each file that reads like that, so a file the mount deleted
// itself beside such a one comes back once, and no other.
type ForeignRemoved map[string]bool

// RecordPath is p as a host's record of it has it. The records are JSON, which
// holds U+FFFD for a byte that is not UTF-8.
func RecordPath(p string) string {
	if utf8.ValidString(p) {
		return p
	}
	return string([]rune(p))
}

func (f ForeignRemoved) has(p string) bool {
	p = RecordPath(p)
	if f[p] || f["/"] {
		return true
	}
	for ; p != ""; p = ParentOf(p) {
		if f[p+"/"] {
			return true
		}
	}
	return false
}

// Split takes the removals in f out of a job's changes, and returns the paths.
func (f ForeignRemoved) Split(changes []Change) (own []Change, foreign map[string]bool) {
	if len(f) == 0 {
		return changes, nil
	}
	foreign = map[string]bool{}
	for _, c := range changes {
		if c.Del && f.has(c.Path) {
			foreign[c.Path] = true
		} else {
			own = append(own, c)
		}
	}
	return own, foreign
}

// Without is a job's base without the paths of its foreign removals, as if they
// had been a commit of their own before it. For lookups, all a merge asks a base.
func Without(b Tree, paths map[string]bool) Tree {
	if len(paths) == 0 {
		return b
	}
	return treeWithout{b, paths}
}

type treeWithout struct {
	Tree
	paths map[string]bool
}

func (t treeWithout) Lookup(ctx context.Context, p string) (*Entry, bool, error) {
	if t.paths[p] {
		return nil, false, nil
	}
	return t.Tree.Lookup(ctx, p)
}
