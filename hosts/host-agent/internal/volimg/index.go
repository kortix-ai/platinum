package volimg

import (
	"container/list"
	"context"
	"fmt"
	"slices"
	"sort"
	"strings"
	"sync"
	"unsafe"
)

// Index is a loaded index root with lazily fetched, cached pages.
type Index struct {
	st   BlockStore
	org  string
	vol  string // the volume it was loaded for (the metadata fallback's authority)
	Root *Root
	Sha  string
	Raw  []byte
}

// EmptyIndex is an index with no entries (used before the first write).
func EmptyIndex(st BlockStore, org string) *Index {
	x := &Index{st: st, org: org, Root: &Root{}}
	x.Raw = x.Root.Encode()
	x.Sha = Sum(x.Raw).String()
	return x
}

// LoadIndexAt loads index.bin from dir. When wantSha is set the file must hash
// to it.
func LoadIndexAt(ctx context.Context, st BlockStore, org, dir, wantSha string) (*Index, error) {
	if wantSha != "" {
		if x, ok := rootCache.get(wantSha); ok {
			return &Index{st: st, org: org, Root: x.Root, Sha: x.Sha, Raw: x.Raw}, nil
		}
	}
	raw, err := GetFileSha(ctx, st, dir+"/index.bin", "index", org, wantSha)
	if err != nil {
		return nil, fmt.Errorf("volimg: load %s/index.bin: %w", dir, err)
	}
	sha := Sum(raw).String()
	if wantSha != "" && sha != wantSha {
		return nil, fmt.Errorf("volimg: %s/index.bin sha mismatch", dir)
	}
	root, err := DecodeRoot(raw)
	if err != nil {
		return nil, err
	}
	x := &Index{st: st, org: org, Root: root, Sha: sha, Raw: raw}
	cacheRoot(x)
	return x, nil
}

// cacheRoot keeps x's root for the next load, which brings its own store. With
// x's the cache kept everything alive that the store holds, and counted only
// the root.
func cacheRoot(x *Index) {
	rootCache.put(x.Sha, &Index{Root: x.Root, Sha: x.Sha, Raw: x.Raw})
}

// LoadIndex loads the index a CommitRef names.
func LoadIndex(ctx context.Context, st BlockStore, org, volumeID string, ref CommitRef) (*Index, error) {
	x, err := LoadIndexAt(WithVolume(ctx, volumeID), st, org, RefDir(org, volumeID, ref), ref.IndexSha)
	if err != nil {
		return nil, err
	}
	x.vol = volumeID
	return x, nil
}

// ---- decoded caches ----

type countLRU[V any] struct {
	mu    sync.Mutex
	max   int
	used  int
	weigh func(V) int // an item's share of max (nil: 1)
	ll    *list.List
	items map[string]*list.Element
}

type countItem[V any] struct {
	k string
	v V
	w int
}

func newCountLRU[V any](n int) *countLRU[V] {
	return &countLRU[V]{max: n, ll: list.New(), items: map[string]*list.Element{}}
}

// newWeightedLRU is a countLRU whose items count weigh(v) (at least 1)
// against n, for items whose sizes differ by orders of magnitude.
func newWeightedLRU[V any](n int, weigh func(V) int) *countLRU[V] {
	c := newCountLRU[V](n)
	c.weigh = weigh
	return c
}

func (c *countLRU[V]) get(k string) (V, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e, ok := c.items[k]; ok {
		c.ll.MoveToFront(e)
		return e.Value.(countItem[V]).v, true
	}
	var z V
	return z, false
}

func (c *countLRU[V]) del(k string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e, ok := c.items[k]; ok {
		c.used -= e.Value.(countItem[V]).w
		c.ll.Remove(e)
		delete(c.items, k)
	}
}

func (c *countLRU[V]) put(k string, v V) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e, ok := c.items[k]; ok {
		c.ll.MoveToFront(e)
		return
	}
	w := 1
	if c.weigh != nil {
		w = max(c.weigh(v), 1)
	}
	c.items[k] = c.ll.PushFront(countItem[V]{k, v, w})
	c.used += w
	// The newest item stays, however heavy.
	for c.used > c.max && c.ll.Len() > 1 {
		e := c.ll.Back()
		it := e.Value.(countItem[V])
		c.used -= it.w
		c.ll.Remove(e)
		delete(c.items, it.k)
	}
}

// The decoded index caches are bounded by the bytes their items hold, not
// by how many. A page is about 256 KiB encoded and 0.4-0.5 MiB decoded, but
// a root grows with its volume (about 130 bytes per page it names, so 5 MiB
// for a volume of 85 million files), and 512 roots of large volumes held
// gigabytes. Every process that reads indexes (the agent
// and the volume daemon) has one set. Together they get 160 MiB: on a 32 GiB
// host, 0.5% of its memory, the rest being the sandboxes'. That holds the
// pages a host's commits, syncs and change-log runs are working through
// (the ones a commit just wrote, read back by the next sync of each mount,
// a few per commit on a host with thousands of volumes), which is what the
// hit rate comes from; a page older than that is read again from the meta
// cache or the disk, as a page evicted by count always was.
const (
	pageCacheBytes    = 96 << 20
	inoPageCacheBytes = 32 << 20
	rootCacheBytes    = 32 << 20
)

var (
	rootCache    = newWeightedLRU(rootCacheBytes, (*Index).heldBytes)
	pageCache    = newWeightedLRU(pageCacheBytes, entriesBytes)
	inoPageCache = newWeightedLRU(inoPageCacheBytes, inoRowsBytes)
)

// What a cached item keeps alive, in bytes: its arrays at their capacity and
// the strings and slices each element points to.
var (
	entrySize   = int(unsafe.Sizeof(Entry{}))
	extentSize  = int(unsafe.Sizeof(Extent{}))
	inoRowSize  = int(unsafe.Sizeof(InoRow{}))
	pageRefSize = int(unsafe.Sizeof(PageRef{}))
	inoRefSize  = int(unsafe.Sizeof(InoPageRef{}))
)

func entriesBytes(es []Entry) int {
	n := cap(es) * entrySize
	for i := range es {
		e := &es[i]
		n += len(e.Path) + len(e.Target) + cap(e.Xattrs) + cap(e.Extents)*extentSize
	}
	return n
}

func inoRowsBytes(rs []InoRow) int {
	n := cap(rs) * inoRowSize
	for i := range rs {
		n += len(rs[i].Path)
	}
	return n
}

func (x *Index) heldBytes() int {
	n := int(unsafe.Sizeof(Index{})) + cap(x.Raw)
	if x.Root != nil {
		n += cap(x.Root.Pages)*pageRefSize + cap(x.Root.InoPages)*inoRefSize
		for i := range x.Root.Pages {
			n += len(x.Root.Pages[i].FirstKey)
		}
	}
	return n
}

func (x *Index) loadPage(ctx context.Context, i int) ([]Entry, error) {
	sha := x.Root.Pages[i].Sha.String()
	if p, ok := pageCache.get(sha); ok {
		return p, nil
	}
	raw, err := x.st.GetMeta(WithVolume(ctx, x.vol), KindIdx, x.org, sha)
	if err != nil {
		return nil, fmt.Errorf("volimg: index page: %w", err)
	}
	p, err := DecodePage(raw)
	if err != nil {
		return nil, err
	}
	pageCache.put(sha, p)
	return p, nil
}

func (x *Index) loadInoPage(ctx context.Context, i int) ([]InoRow, error) {
	sha := x.Root.InoPages[i].Sha.String()
	if p, ok := inoPageCache.get(sha); ok {
		return p, nil
	}
	raw, err := x.st.GetMeta(WithVolume(ctx, x.vol), KindIdx, x.org, sha)
	if err != nil {
		return nil, fmt.Errorf("volimg: ino page: %w", err)
	}
	p, err := DecodeInoPage(raw)
	if err != nil {
		return nil, err
	}
	inoPageCache.put(sha, p)
	return p, nil
}

// pageFor returns the page that would hold key: the last page whose first
// key is <= key (0 when key sorts before every page).
func (x *Index) pageFor(key string) int {
	i := sort.Search(len(x.Root.Pages), func(i int) bool { return x.Root.Pages[i].FirstKey > key })
	return max(i-1, 0)
}

// Lookup finds one path.
func (x *Index) Lookup(ctx context.Context, path string) (*Entry, bool, error) {
	if len(x.Root.Pages) == 0 {
		return nil, false, nil
	}
	p, err := x.loadPage(ctx, x.pageFor(path))
	if err != nil {
		return nil, false, err
	}
	j := sort.Search(len(p), func(j int) bool { return p[j].Path >= path })
	if j < len(p) && p[j].Path == path {
		e := p[j]
		return &e, true, nil
	}
	return nil, false, nil
}

// Iter walks entries in path order.
type Iter struct {
	x    *Index
	ctx  context.Context
	pi   int
	pos  int
	page []Entry
	err  error
	// before, when set, is called with each page's number before the page
	// is read: a read-ahead that keeps pace with the iterator.
	before func(pi int)
}

func (it *Iter) load(pi int) {
	if it.before != nil {
		it.before(pi)
	}
	it.page, it.err = it.x.loadPage(it.ctx, pi)
}

// Seek positions an iterator at the first entry >= from.
func (x *Index) Seek(ctx context.Context, from string) *Iter {
	it := &Iter{x: x, ctx: ctx}
	it.seek(from)
	return it
}

func (it *Iter) seek(from string) {
	if len(it.x.Root.Pages) == 0 {
		it.pi = 0
		it.page = nil
		return
	}
	pi := it.x.pageFor(from)
	if pi != it.pi || it.page == nil {
		it.pi = pi
		it.load(pi)
		if it.err != nil {
			return
		}
	}
	it.pos = sort.Search(len(it.page), func(j int) bool { return it.page[j].Path >= from })
}

// Next returns the next entry, or nil at the end or on error (see Err).
func (it *Iter) Next() *Entry {
	for it.err == nil {
		if it.page != nil && it.pos < len(it.page) {
			e := &it.page[it.pos]
			it.pos++
			return e
		}
		if it.pi+1 >= len(it.x.Root.Pages) {
			return nil
		}
		it.pi++
		it.pos = 0
		it.load(it.pi)
	}
	return nil
}

// AtPageStart reports whether the next entry is the first of a page, and that
// page's sha: two indexes sharing a page can skip it whole.
func (it *Iter) AtPageStart() (SHA, bool) {
	if it.err != nil || len(it.x.Root.Pages) == 0 {
		return SHA{}, false
	}
	if it.page != nil && it.pos < len(it.page) {
		if it.pos == 0 {
			return it.x.Root.Pages[it.pi].Sha, true
		}
		return SHA{}, false
	}
	if it.pi+1 < len(it.x.Root.Pages) {
		return it.x.Root.Pages[it.pi+1].Sha, true
	}
	return SHA{}, false
}

// SkipPage skips the page AtPageStart reported, without reading it: Next
// goes on with the page after it.
func (it *Iter) SkipPage() {
	if it.page != nil && it.pos < len(it.page) && it.pos == 0 {
		it.pos = len(it.page)
		return
	}
	if it.pi+1 < len(it.x.Root.Pages) {
		it.pi++
		it.page = nil
		it.pos = 0
	}
}

// Err reports the first page load error.
func (it *Iter) Err() error { return it.err }

func childPrefix(dir string) string {
	if dir == "" {
		return ""
	}
	return dir + "/"
}

// Children lists the direct children of dir after the given path (exclusive,
// "" to start), at most limit (<=0: all). Descendant subtrees are skipped by
// seeking, so a listing costs O(children) lookups, not O(subtree).
func (x *Index) Children(ctx context.Context, dir, after string, limit int) ([]Entry, error) {
	return x.children(ctx, dir, after, limit, nil)
}

// children is Children calling before(pi) ahead of each page it reads.
func (x *Index) children(ctx context.Context, dir, after string, limit int, before func(int)) ([]Entry, error) {
	prefix := childPrefix(dir)
	from := prefix
	if after != "" {
		from = after + "\x00"
	}
	it := &Iter{x: x, ctx: ctx, before: before}
	it.seek(from)
	var out []Entry
	for {
		e := it.Next()
		if e == nil {
			return out, it.Err()
		}
		if !strings.HasPrefix(e.Path, prefix) {
			return out, nil
		}
		rest := e.Path[len(prefix):]
		if rest == "" {
			continue // the root entry itself
		}
		if k := strings.IndexByte(rest, '/'); k >= 0 {
			// A descendant whose parent row is missing or already emitted:
			// jump past that child's whole subtree.
			it.seek(prefix + rest[:k] + "0")
			continue
		}
		out = append(out, *e)
		if limit > 0 && len(out) >= limit {
			return out, nil
		}
	}
}

// childPages lists the pages a listing of dir's children (children) is
// likely to read, ascending. A listing seeks past each child's subtree, so it
// reads the page the dir starts in, the pages direct children are in, and the
// two pages around each subtree's end; a page that starts and ends inside one
// child's subtree, with the pages on both sides in it too, is never read.
// Page first keys are all it takes, so the plan costs no read. It is a hint
// for a read-ahead: a page it misses the listing reads itself.
func (x *Index) childPages(dir string) []int {
	first := x.pageOf(childPrefix(dir))
	if first < 0 {
		return nil
	}
	prefix := childPrefix(dir)
	pages := x.Root.Pages
	// below names the child whose subtree key is in, "" for the dir's direct
	// children and for keys outside the dir.
	below := func(key string) string {
		if !strings.HasPrefix(key, prefix) {
			return ""
		}
		rest := key[len(prefix):]
		if k := strings.IndexByte(rest, '/'); k >= 0 {
			return rest[:k]
		}
		return ""
	}
	var out []int
	for p := first; p < len(pages); p++ {
		key := pages[p].FirstKey
		if p > first && key > prefix && !strings.HasPrefix(key, prefix) {
			// The page after the dir's last: the listing reads it to see
			// where the dir ends.
			out = append(out, p)
			break
		}
		if c := below(key); c != "" && p > first && p+1 < len(pages) && below(pages[p-1].FirstKey) == c && below(pages[p+1].FirstKey) == c {
			continue
		}
		out = append(out, p)
	}
	return out
}

// Walk visits dir itself (when present) and every descendant in path order.
// Returning false from fn stops the walk.
func (x *Index) Walk(ctx context.Context, dir string, fn func(*Entry) bool) error {
	return x.walk(ctx, dir, fn, nil)
}

// walk is Walk calling before(pi) ahead of each page it reads. After dir's
// own row it seeks to dir+"/": a page that holds only siblings sorting
// between the two ("dir!", "dir-old/…", "dir.bak/…") is never read, however
// many there are. Every descendant sorts in [dir+"/", dir+"0"), so the first
// row past them ends the walk.
func (x *Index) walk(ctx context.Context, dir string, fn func(*Entry) bool, before func(int)) error {
	it := &Iter{x: x, ctx: ctx, before: before}
	it.seek(dir)
	if dir != "" {
		if it.err != nil {
			return it.err
		}
		// dir's own row is where the seek landed, or nowhere: every later
		// page starts after dir. It is read in place, so no page past it
		// is loaded before the seek to its descendants.
		if it.pos < len(it.page) && it.page[it.pos].Path == dir && !fn(&it.page[it.pos]) {
			return nil
		}
		it.seek(dir + "/")
	}
	for {
		e := it.Next()
		if e == nil {
			return it.Err()
		}
		if !IsUnder(e.Path, dir) {
			return nil
		}
		if !fn(e) {
			return nil
		}
	}
}

// ByIno returns every row for ino (hardlinks give several).
func (x *Index) ByIno(ctx context.Context, ino uint64) ([]InoRow, error) {
	pages := x.Root.InoPages
	i := sort.Search(len(pages), func(i int) bool { return pages[i].FirstIno > ino })
	i = max(i-1, 0)
	var out []InoRow
	for ; i < len(pages); i++ {
		if pages[i].FirstIno > ino {
			break
		}
		rows, err := x.loadInoPage(ctx, i)
		if err != nil {
			return nil, err
		}
		j := sort.Search(len(rows), func(j int) bool { return rows[j].Ino >= ino })
		for ; j < len(rows) && rows[j].Ino == ino; j++ {
			out = append(out, rows[j])
		}
		if j < len(rows) {
			break
		}
	}
	return out, nil
}

// ---- writing ----

// EntryOp is one change to an index: Del removes Path, otherwise Entry is
// inserted or replaces the row at Entry.Path.
type EntryOp struct {
	Del   bool
	Path  string
	Entry *Entry
}

func (o EntryOp) key() string {
	if o.Del {
		return o.Path
	}
	return o.Entry.Path
}

const (
	pageTarget = 256 << 10
	inoTarget  = 256 << 10
)

// WriteIndex applies ops to base, uploads the rewritten pages and returns the
// new index. Pages the ops do not touch are reused as-is, so a small commit
// uploads a few pages whatever the volume size. index.bin itself is not
// uploaded; see SaveIndex.
func WriteIndex(ctx context.Context, st BlockStore, org string, base *Index, ops []EntryOp) (*Index, error) {
	x, ups, err := BuildIndex(ctx, st, org, base, ops)
	if err != nil {
		return nil, err
	}
	if _, err := UploadAll(ctx, st, org, ups, 16); err != nil {
		return nil, err
	}
	return x, nil
}

// BuildIndex is WriteIndex without the uploads: it returns the new index and
// the page uploads it depends on.
func BuildIndex(ctx context.Context, st BlockStore, org string, base *Index, ops []EntryOp) (*Index, []Upload, error) {
	if base == nil {
		base = EmptyIndex(st, org)
	}
	// An entry is only ever written at a clean path: every path the merge
	// and the gateway later act on comes from here, and one with a ".." or
	// an empty component would walk out of its directory there.
	kept := ops[:0:0]
	for _, op := range ops {
		if op.Del || ValidIndexPath(op.Entry.Path) {
			kept = append(kept, op)
		}
	}
	ops = kept
	// Last op per path wins.
	sort.SliceStable(ops, func(i, j int) bool { return ops[i].key() < ops[j].key() })
	dedup := ops[:0:0]
	for i := range ops {
		if n := len(dedup); n > 0 && dedup[n-1].key() == ops[i].key() {
			dedup[n-1] = ops[i]
			continue
		}
		dedup = append(dedup, ops[i])
	}
	ops = dedup

	var inoOps []inoOp
	root := &Root{Flags: base.Root.Flags}
	count := int64(base.Root.EntryCount)
	pages := base.Root.Pages
	var uploads []Upload
	// The pages the ops land in are read ahead, in page order: a commit that
	// touches thousands of pages of a large index waits on a few round trips
	// at a time, not on each one in turn.
	var touched []int
	for pi, oi := 0, 0; pi < len(pages); pi++ {
		if oj := pageOps(pages, ops, pi, oi); oj > oi {
			touched = append(touched, pi)
			oi = oj
		}
	}
	nextPage, stopPages := readAhead(ctx, touched, readAheadPages, base.loadPage)
	defer stopPages()
	oi := 0
	for pi := 0; pi < len(pages) || (pi == 0 && len(pages) == 0 && len(ops) > 0); pi++ {
		oj := pageOps(pages, ops, pi, oi)
		if oj == oi {
			root.Pages = append(root.Pages, pages[pi])
			continue
		}
		var old []Entry
		if len(pages) > 0 {
			p, err := nextPage()
			if err != nil {
				return nil, nil, err
			}
			old = p
		}
		merged, delta, ino := mergeEntries(old, ops[oi:oj])
		count += delta
		inoOps = append(inoOps, ino...)
		for _, chunk := range splitEntries(merged) {
			raw := EncodePage(chunk)
			// The pages are held until they go up, and a scattered delta of
			// a large base rewrites many for few ops: a page that carries
			// base entries counts in the build's hold beside the paths (the
			// cost of a kept path already covers its own share of a page).
			if len(old) > 0 {
				if err := ChargeHeld(ctx, int64(len(raw))); err != nil {
					return nil, nil, err
				}
			}
			ref := PageRef{FirstKey: chunk[0].Path, Sha: Sum(raw), Entries: uint32(len(chunk))}
			uploads = append(uploads, Upload{Kind: KindIdx, Raw: raw})
			root.Pages = append(root.Pages, ref)
			// A copy: chunk is a window of merged, and a delta that lands
			// millions of paths in one page made merged that long. Cached
			// as a window, it kept all of them (and their paths) alive
			// after the build, for as long as the page stayed cached.
			pageCache.put(ref.Sha.String(), slices.Clone(chunk))
		}
		oi = oj
		// A page rebuilt is progress: a warm base's pages come from the
		// page cache, with no store request to count.
		Progressed(ctx)
	}
	root.EntryCount = uint64(max(count, 0))

	inoPages, inoUploads, err := writeInoPages(ctx, base, inoOps)
	if err != nil {
		return nil, nil, err
	}
	root.InoPages = inoPages
	for _, u := range inoUploads {
		uploads = append(uploads, Upload{Kind: KindIdx, Raw: u.raw})
	}
	raw := root.Encode()
	x := &Index{st: st, org: org, vol: base.vol, Root: root, Raw: raw, Sha: Sum(raw).String()}
	cacheRoot(x)
	return x, uploads, nil
}

// pageOps returns the end of the ops, from oi, that land in page pi.
func pageOps(pages []PageRef, ops []EntryOp, pi, oi int) int {
	last := pi+1 >= len(pages)
	oj := oi
	for oj < len(ops) && (last || ops[oj].key() < pages[pi+1].FirstKey) {
		oj++
	}
	return oj
}

// inoOps is pageOps for the ino pages.
func inoOps(pages []InoPageRef, ops []inoOp, pi, oi int) int {
	last := pi+1 >= len(pages)
	oj := oi
	for oj < len(ops) && (last || inoLess(ops[oj].row, InoRow{Ino: pages[pi+1].FirstIno})) {
		oj++
	}
	return oj
}

// readAheadPages bounds the page reads one index build has in flight, and so
// the decoded pages it holds beyond the one it is merging.
const readAheadPages = 16

// readAhead loads the pages at idx, at most n at once, and next hands them
// back in idx order, a load's panic as its error (the loads run outside every
// caller's recover). stop cancels the reads still running and waits for them.
func readAhead[T any](ctx context.Context, idx []int, n int, load func(context.Context, int) (T, error)) (next func() (T, error), stop func()) {
	ctx, cancel := context.WithCancel(ctx)
	type res struct {
		v   T
		err error
	}
	out := make([]chan res, len(idx))
	var wg sync.WaitGroup
	started, taken := 0, 0
	fill := func() {
		for started < len(idx) && started < taken+n {
			c := make(chan res, 1)
			out[started] = c
			i := idx[started]
			wg.Add(1)
			go func() {
				defer wg.Done()
				var v T
				err := Safely(func() (err error) { v, err = load(ctx, i); return err })
				c <- res{v, err}
			}()
			started++
		}
	}
	fill()
	next = func() (T, error) {
		r := <-out[taken]
		out[taken] = nil
		taken++
		fill()
		return r.v, r.err
	}
	stop = func() {
		cancel()
		wg.Wait()
	}
	return next, stop
}

// warmAhead loads the pages at plan (ascending) into the page caches, at
// most readAheadPages at once, ahead of a reader that still reads them
// through the Index: it calls at(pi) before it reads page pi, which waits for
// the planned pages up to pi and lets the next ones start. No result changes:
// a page whose load failed here, or that left the cache before the reader
// came to it, the reader loads itself and reports as before. stop cancels
// the loads still running and waits for them.
func warmAhead[T any](ctx context.Context, plan []int, load func(context.Context, int) (T, error)) (at func(pi int), stop func()) {
	next, stop := readAhead(ctx, plan, readAheadPages, load)
	k := 0
	return func(pi int) {
		for k < len(plan) && plan[k] <= pi {
			_, _ = next() // the reader's own load reports a failure
			k++
		}
	}, stop
}

// pagePlan sorts pis and drops repeats and negatives.
func pagePlan(pis []int) []int {
	sort.Ints(pis)
	out := pis[:0]
	for _, pi := range pis {
		if pi >= 0 && (len(out) == 0 || out[len(out)-1] != pi) {
			out = append(out, pi)
		}
	}
	return out
}

// inoPageOf is the first ino page ByIno reads for ino, -1 when it reads none.
func (x *Index) inoPageOf(ino uint64) int {
	pages := x.Root.InoPages
	return sort.Search(len(pages), func(i int) bool { return pages[i].FirstIno > ino }) - 1
}

// pageOf is the path page Lookup and Seek read for key, -1 when the index
// has none.
func (x *Index) pageOf(key string) int {
	if len(x.Root.Pages) == 0 {
		return -1
	}
	return x.pageFor(key)
}

// SaveIndex writes index.bin into dir.
func SaveIndex(ctx context.Context, st BlockStore, dir string, x *Index) error {
	return st.PutFile(ctx, dir+"/index.bin", x.Raw)
}

type pendingPage struct {
	raw []byte
}

type inoOp struct {
	del bool
	row InoRow
}

// mergeEntries applies sorted, deduplicated ops to one sorted page.
func mergeEntries(old []Entry, ops []EntryOp) ([]Entry, int64, []inoOp) {
	out := make([]Entry, 0, len(old)+len(ops))
	var delta int64
	var ino []inoOp
	i := 0
	for _, op := range ops {
		k := op.key()
		for i < len(old) && old[i].Path < k {
			out = append(out, old[i])
			i++
		}
		exists := i < len(old) && old[i].Path == k
		if exists {
			ino = append(ino, inoOp{del: true, row: InoRow{Ino: old[i].Ino, Igen: old[i].Igen, Path: k}})
			i++
		}
		if op.Del {
			if exists {
				delta--
			}
			continue
		}
		if !exists {
			delta++
		}
		out = append(out, *op.Entry)
		ino = append(ino, inoOp{row: InoRow{Ino: op.Entry.Ino, Igen: op.Entry.Igen, Path: k}})
	}
	out = append(out, old[i:]...)
	return out, delta, ino
}

func splitEntries(es []Entry) [][]Entry {
	var out [][]Entry
	start, size := 0, 0
	for i := range es {
		n := es[i].encodedLen()
		if size > 0 && size+n > pageTarget {
			out = append(out, es[start:i])
			start, size = i, 0
		}
		size += n
	}
	if start < len(es) {
		out = append(out, es[start:])
	}
	return out
}

func writeInoPages(ctx context.Context, base *Index, ops []inoOp) ([]InoPageRef, []pendingPage, error) {
	pages := base.Root.InoPages
	if len(ops) == 0 {
		return pages, nil, nil
	}
	// Deletes of a row that is re-added (same ino and path) cancel out.
	sort.SliceStable(ops, func(i, j int) bool { return inoLess(ops[i].row, ops[j].row) })
	var out []InoPageRef
	var uploads []pendingPage
	var touched []int
	for pi, oi := 0, 0; pi < len(pages); pi++ {
		if oj := inoOps(pages, ops, pi, oi); oj > oi {
			touched = append(touched, pi)
			oi = oj
		}
	}
	nextPage, stopPages := readAhead(ctx, touched, readAheadPages, base.loadInoPage)
	defer stopPages()
	oi := 0
	for pi := 0; pi < len(pages) || (pi == 0 && len(pages) == 0); pi++ {
		oj := inoOps(pages, ops, pi, oi)
		if oj == oi {
			if pi < len(pages) {
				out = append(out, pages[pi])
			}
			continue
		}
		var rows []InoRow
		if len(pages) > 0 {
			r, err := nextPage()
			if err != nil {
				return nil, nil, err
			}
			rows = r
		}
		set := make(map[InoRow]bool, len(rows))
		for _, r := range rows {
			set[r] = true
		}
		for _, op := range ops[oi:oj] {
			if op.del {
				delete(set, op.row)
			} else {
				set[op.row] = true
			}
		}
		merged := make([]InoRow, 0, len(set))
		for r := range set {
			merged = append(merged, r)
		}
		sort.Slice(merged, func(i, j int) bool { return inoLess(merged[i], merged[j]) })
		start, size := 0, 0
		flush := func(end int) {
			if end <= start {
				return
			}
			chunk := merged[start:end]
			raw := EncodeInoPage(chunk)
			ref := InoPageRef{FirstIno: chunk[0].Ino, Sha: Sum(raw)}
			uploads = append(uploads, pendingPage{raw: raw})
			out = append(out, ref)
			inoPageCache.put(ref.Sha.String(), slices.Clone(chunk)) // a window of merged, as above
		}
		for i := range merged {
			n := 14 + len(merged[i].Path)
			// Never split rows of one ino across pages, so ByIno stays simple.
			if size > 0 && size+n > inoTarget && merged[i].Ino != merged[i-1].Ino {
				flush(i)
				start, size = i, 0
			}
			size += n
		}
		flush(len(merged))
		oi = oj
		Progressed(ctx) // as BuildIndex's pages
	}
	return out, uploads, nil
}

// LostFound is mkfs's directory at the root of every volume image. It stays
// on the image (the guest's fsck needs it) but is not the volume's content:
// the files API hides it and file counts leave it out.
const LostFound = "lost+found"

// EntryFileCount is a commit's file count: the paths of its index, as a
// listing shows them, less the root and lost+found. The in-use inode count
// statfs reports is not that: it counts a hard link once, and a guest kernel
// and pt-volfs update the superblock's free-inode count at different points,
// so identical trees committed by a mount and by the gateway differed.
func EntryFileCount(x *Index, hasLostFound bool) int64 {
	n := int64(x.Root.EntryCount) - 1
	if hasLostFound {
		n--
	}
	return max(n, 0)
}
