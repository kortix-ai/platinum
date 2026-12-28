package volimg

import "context"

// ForeignRemoved are the removals of a side commit that are not its mount's own:
// a sync or the change log removed the paths in the guest, because another mount
// had. Merged as the mount's own, they took the files from a volume that had
// since been restored to a version with them. "a/d" is that path, "a/d/" also
// everything in it, and "/" every path.
type ForeignRemoved map[string]bool

func (f ForeignRemoved) has(p string) bool {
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
