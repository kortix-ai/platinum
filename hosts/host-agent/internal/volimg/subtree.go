package volimg

import "context"

// SubtreeSame reports whether dir and everything below it are the same in a
// and b: the same paths, each with the same vid and the same content
// (Entry.SameContent). The vid alone is not enough here: a merge that keeps a
// parent dir's vid still re-reads its size and times.
//
// A page the two indexes share whole (same sha, both read up to its start) is
// skipped without being read; the pages at the edges of the range, which
// also hold siblings such as "dir.x" or "dir0", are compared entry by entry.
// It stops at the first difference, so a changed subtree costs a few pages
// however large it is. pages counts the path pages it read.
func SubtreeSame(ctx context.Context, a, b *Index, dir string) (same bool, pages int, err error) {
	count := func(int) { pages++ }
	ra := newRangeIter(ctx, a, dir, count)
	rb := newRangeIter(ctx, b, dir, count)
	for {
		for !ra.past() && !rb.past() {
			sa, oka := ra.it.AtPageStart()
			sb, okb := rb.it.AtPageStart()
			if !oka || !okb || sa != sb {
				break
			}
			ra.it.SkipPage()
			rb.it.SkipPage()
		}
		ea, eb := ra.next(), rb.next()
		if err := ra.it.Err(); err != nil {
			return false, pages, err
		}
		if err := rb.it.Err(); err != nil {
			return false, pages, err
		}
		if ea == nil || eb == nil {
			return ea == nil && eb == nil, pages, nil
		}
		if ea.Path != eb.Path || ea.Vid != eb.Vid || !ea.SameContent(eb) {
			return false, pages, nil
		}
	}
}

// rangeIter iterates the entries at dir and below, in path order.
type rangeIter struct {
	it  *Iter
	dir string
	end string // the first key past every path under dir ("" for the root)
}

func newRangeIter(ctx context.Context, x *Index, dir string, before func(int)) *rangeIter {
	r := &rangeIter{it: &Iter{x: x, ctx: ctx, before: before}, dir: dir}
	if dir != "" {
		r.end = dir + "0" // '0' follows '/'
	}
	r.it.seek(dir)
	return r
}

// past reports whether the next page the iterator would read starts at or
// after the range end: it is never read.
func (r *rangeIter) past() bool {
	it := r.it
	if r.end == "" || it.err != nil || (it.page != nil && it.pos < len(it.page)) {
		return false
	}
	pages := it.x.Root.Pages
	return it.pi+1 < len(pages) && pages[it.pi+1].FirstKey >= r.end
}

// next returns the next entry in the range, nil past it (or on error).
func (r *rangeIter) next() *Entry {
	for {
		if r.past() {
			return nil
		}
		e := r.it.Next()
		if e == nil {
			return nil
		}
		if IsUnder(e.Path, r.dir) {
			return e
		}
		if r.end != "" && e.Path >= r.end {
			return nil
		}
		// A sibling like "dir.x" sorts between dir and dir/.
	}
}
