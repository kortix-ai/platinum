package volimg

import (
	"context"
	"sync"
	"sync/atomic"
)

// fullDiffHelpers is how many pt-volfs helpers a full diff lists directories
// with: the delta's own and read-only clones of it over the same image. A
// listing is a few round trips, each waiting on image reads (a cold base
// block comes from the store), so one helper leaves the walk waiting.
var fullDiffHelpers = 8 // a var for the test that compares it with one

// fullDiffAhead bounds the directories a full diff has listed, or is
// listing, ahead of the one it compares; fullDiffAheadEntries bounds the
// entries those listings hold. Together they bound its memory beyond the
// path the walk is on.
const (
	fullDiffAhead        = 64
	fullDiffAheadEntries = 1 << 18
)

// fullDiff replaces the ops with a diff of the whole image against the
// base: exact whatever changed, at the cost of reading every directory. It
// goes directory by directory, comparing each one's entries with its base
// children, so what it holds follows the changes and the depth of the tree,
// not its size: a tree of millions of unchanged files costs reads, never the
// path budget (a full walk built every path first and outgrew it).
//
// The directories are compared one at a time in depth-first name order, as
// a recursive walk would; only their listings (dirents, inodes and base
// children) are read ahead, by several helpers, for the next directories on
// the walk's stack. The ops are the same, in the same order, as one
// helper's.
func (d *deltaRun) fullDiff() error {
	d.ops = d.ops[:0]
	d.paths = NewPathBudget()
	root, err := d.fs.Stat("")
	if err != nil {
		return err
	}
	old, ok, err := d.base.Lookup(d.ctx, "")
	if err != nil {
		return err
	}
	if !ok || !root.SameContent(old) {
		d.keep("", root)
	}
	ls := d.startListers()
	defer ls.stop()

	type item struct {
		path string
		ino  uint32
		got  chan dirListing
	}
	stack := []*item{{path: "", ino: uint32(root.Ino)}}
	seen := map[uint32]bool{uint32(root.Ino): true}
	inflight := 0
	start := func(it *item) {
		it.got = ls.list(it.path, it.ino)
		inflight++
	}
	for len(stack) > 0 {
		if err := d.ctx.Err(); err != nil {
			return err
		}
		it := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if it.got == nil {
			start(it)
		}
		l := <-it.got
		inflight--
		ls.ahead.Add(-int64(len(l.des)))
		if l.err != nil {
			return l.err
		}
		subs, err := d.diffListing(it.path, l, seen)
		if err != nil {
			return err
		}
		for i := len(subs) - 1; i >= 0; i-- {
			stack = append(stack, &item{path: subs[i].path, ino: subs[i].ino})
		}
		// Read ahead the directories the walk comes to next: the top of
		// the stack.
		for i, n := len(stack)-1, 0; i >= 0 && n < fullDiffAhead; i, n = i-1, n+1 {
			if stack[i].got != nil {
				continue
			}
			if inflight >= fullDiffAhead || ls.ahead.Load() >= fullDiffAheadEntries {
				break
			}
			start(stack[i])
		}
	}
	return nil
}

// keep emits e at path (a full diff's put: no emitted bookkeeping).
func (d *deltaRun) keep(path string, e *Entry) {
	e.Path, e.Vid = path, d.vid
	d.ops = append(d.ops, EntryOp{Entry: e})
}

// delBelow deletes every base path under dir, and dir itself with self.
func (d *deltaRun) delBelow(dir string, self bool) error {
	return d.base.Walk(d.ctx, dir, func(e *Entry) bool {
		if self || e.Path != dir {
			d.ops = append(d.ops, EntryOp{Del: true, Path: e.Path})
		}
		return true
	})
}

// dirListing is what comparing one directory with the base needs: its
// dirents, their inodes (nil for a free one) and the base's children of its
// path.
type dirListing struct {
	des  []DirEnt
	ents []*Entry
	kids []Entry
	err  error
}

// listDir reads the listing of directory ino, at dir, through fs.
func (d *deltaRun) listDir(fs *Volfs, dir string, ino uint32) (l dirListing) {
	if l.des, l.err = fs.ReadDir(ino); l.err != nil {
		return l
	}
	inos := make([]uint32, len(l.des))
	for i, de := range l.des {
		inos[i] = de.Ino
	}
	if l.ents, l.err = fs.IGetN(inos); l.err != nil {
		return l
	}
	l.kids, l.err = d.base.Children(d.ctx, dir, "", 0)
	return l
}

// listers reads directory listings for a full diff, one goroutine per helper.
type listers struct {
	jobs  chan listJob
	wg    sync.WaitGroup
	ahead atomic.Int64 // entries listed and not yet compared
	stop  func()
}

type listJob struct {
	dir string
	ino uint32
	out chan dirListing
}

// startListers starts the delta's helper and up to fullDiffHelpers-1 clones
// of it listing directories. A clone that does not start is done without.
func (d *deltaRun) startListers() *listers {
	ls := &listers{jobs: make(chan listJob, fullDiffAhead+1)}
	// Cancelled when the diff ends: the clones die with it and the
	// listings still queued are not read.
	ctx, cancel := context.WithCancel(d.ctx)
	helpers := []*Volfs{d.fs}
	for len(helpers) < fullDiffHelpers {
		c, err := d.fs.cloneRO(ctx)
		if err != nil {
			break
		}
		helpers = append(helpers, c)
	}
	for _, fs := range helpers {
		ls.wg.Add(1)
		go func() {
			defer ls.wg.Done()
			for j := range ls.jobs {
				var l dirListing
				if l.err = ctx.Err(); l.err == nil {
					if err := Safely(func() error { l = d.listDir(fs, j.dir, j.ino); return nil }); err != nil {
						l.err = err
					}
				}
				ls.ahead.Add(int64(len(l.des)))
				j.out <- l
			}
		}()
	}
	ls.stop = func() {
		cancel()
		close(ls.jobs)
		ls.wg.Wait()
		for _, c := range helpers[1:] {
			c.Kill()
		}
	}
	return ls
}

// list queues the listing of directory ino at dir; the channel gets it.
func (ls *listers) list(dir string, ino uint32) chan dirListing {
	out := make(chan dirListing, 1)
	ls.jobs <- listJob{dir, ino, out}
	return out
}

type fullDiffSub struct {
	path string
	ino  uint32
}

// diffListing compares the directory at dir, listed as l, with dir's base
// children, and returns its subdirectories to compare next. seen holds the
// directory inodes already listed: a directory a damaged image links twice
// is listed once, as a full walk does.
func (d *deltaRun) diffListing(dir string, l dirListing, seen map[uint32]bool) ([]fullDiffSub, error) {
	byName := make(map[string]*Entry, len(l.kids))
	for i := range l.kids {
		byName[BaseOf(l.kids[i].Path)] = &l.kids[i]
	}
	present := make(map[string]bool, len(l.des))
	var subs []fullDiffSub
	for i, de := range l.des {
		e := l.ents[i]
		if e == nil {
			continue // a dirent to a free inode: a full walk skips it too
		}
		old := byName[de.Name]
		var p string
		if old != nil {
			p = old.Path
		} else {
			var ok bool
			var err error
			if p, ok, err = d.paths.Join(dir, de.Name); err != nil {
				return nil, err
			} else if !ok {
				continue // too long for the index: neither it nor its subtree is built
			}
		}
		present[de.Name] = true
		if old == nil || !e.SameContent(old) {
			if old != nil {
				// Kept by the ops: charged like a path the walk built.
				if err := d.paths.Charge(len(p)); err != nil {
					return nil, err
				}
			}
			d.keep(p, e)
		}
		if e.Type != TypeDir || seen[de.Ino] {
			if old != nil && old.Type == TypeDir {
				// A directory replaced by a file (or a second link to a
				// directory listed elsewhere): nothing of the base stays below.
				if err := d.delBelow(p, false); err != nil {
					return nil, err
				}
			}
			continue
		}
		seen[de.Ino] = true
		subs = append(subs, fullDiffSub{p, de.Ino})
	}
	// In the base's (path) order: the ops of a full diff do not depend on
	// map order.
	for i := range l.kids {
		if old := &l.kids[i]; !present[BaseOf(old.Path)] {
			if err := d.delBelow(old.Path, true); err != nil {
				return nil, err
			}
		}
	}
	return subs, nil
}
