package volimg

import (
	"bufio"
	"container/heap"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"slices"
	"sort"
	"strings"
	"sync/atomic"
)

// A full index without holding the tree.
//
// FullIndex returns every entry of an image as ops, and BuildIndex sorts,
// merges and pages them: the whole tree is in memory at once, about 1.4 KB a
// path (walkcap.go), so a full index of 10M files peaked at 13.6 GB and one of
// 100M files could not be built on any host. A full index is needed for an
// image with none, a rebuild, and the full rescan a delta falls back to.
//
// StreamFullIndex walks the image in index order (the byte order of paths)
// and WriteSortedIndex pages the entries as they come, so what is held is the
// directories on the path being walked and the index's ino rows (one compact
// row a path: ino, generation and the path's bytes). The pages, the ino pages
// and index.bin are the ones BuildIndex writes for the same entries over an
// empty base, byte for byte: same order, same cuts.
//
// The ino rows are sorted by ino at the end, so they are the one thing held
// for the whole walk: ~24 bytes and the path a row, ~5 GB at 10M files with
// the walk's own garbage. Past inoSpillBytes they are sorted and written out
// as a run to a file under SetSpillDir, and Finish merges the runs: what is
// held is one run's worth and a read buffer a run, whatever the file count.
// The rows come out in the same order (ino, then path; a path is one row), so
// the ino pages are the same.

// StreamFullIndex calls emit with every entry of the image, the root first,
// in index order, each carrying vid. Paths too long for the index are left
// out with their subtrees, as FullIndex leaves them.
func StreamFullIndex(ctx context.Context, fs *Volfs, vid [16]byte, emit func(*Entry) error) error {
	root, err := fs.Stat("")
	if err != nil {
		return err
	}
	root.Vid = vid
	if err := emit(root); err != nil {
		return err
	}
	seen := map[uint32]bool{uint32(root.Ino): true}
	// A directory's subtree sorts as one run right after name+"/": every key
	// in it starts with that, and '/' is the only byte a name cannot hold.
	// So a directory's children are its entries keyed by name and its
	// subdirectories' subtrees keyed by name+"/", in byte order.
	type item struct {
		key string
		e   *Entry // the child's own entry (nil for a subtree)
		ino uint32 // the subtree's directory
	}
	var walk func(dir string, ino uint32) error
	walk = func(dir string, ino uint32) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		des, err := fs.ReadDir(ino)
		if err != nil {
			return err
		}
		inos := make([]uint32, len(des))
		for i, d := range des {
			inos[i] = d.Ino
		}
		ents, err := fs.IGetN(inos)
		if err != nil {
			return err
		}
		Progressed(ctx)
		items := make([]item, 0, len(des)+len(des)/8)
		for i, d := range des {
			e := ents[i]
			if e == nil || joinLen(dir, d.Name) > MaxPathLen {
				continue
			}
			items = append(items, item{key: d.Name, e: e})
			if e.Type == TypeDir && !seen[d.Ino] {
				seen[d.Ino] = true
				items = append(items, item{key: d.Name + "/", ino: d.Ino})
			}
		}
		ents = nil
		sort.Slice(items, func(i, j int) bool { return items[i].key < items[j].key })
		for i := range items {
			it := &items[i]
			if it.e == nil {
				if err := walk(Join(dir, strings.TrimSuffix(it.key, "/")), it.ino); err != nil {
					return err
				}
				continue
			}
			e := it.e
			it.e = nil // emitted: not held while the rest of the directory is walked
			e.Path, e.Vid = Join(dir, it.key), vid
			if err := emit(e); err != nil {
				return err
			}
		}
		return nil
	}
	return walk("", uint32(root.Ino))
}

// SortedIndexWriter pages entries given in index order (WriteSortedIndex).
type SortedIndexWriter struct {
	ctx   context.Context
	st    BlockStore
	org   string
	root  Root
	page  []Entry
	size  int
	last  string
	any   bool
	ino   inoArena
	ups   *group
	Pages int // pages written, ino pages included
	Bytes int64
}

// NewSortedIndexWriter starts an index over an empty base.
func NewSortedIndexWriter(ctx context.Context, st BlockStore, org string) *SortedIndexWriter {
	g, gctx := newGroup(ctx, 16)
	return &SortedIndexWriter{ctx: gctx, st: st, org: org, ups: g}
}

func (w *SortedIndexWriter) put(raw []byte) SHA {
	sha := Sum(raw)
	w.Pages++
	w.Bytes += int64(len(raw))
	w.ups.Go(func() error {
		_, _, err := w.st.PutMeta(w.ctx, KindIdx, w.org, raw)
		return err
	})
	return sha
}

func (w *SortedIndexWriter) flush() {
	if len(w.page) == 0 {
		return
	}
	raw := EncodePage(w.page)
	w.root.Pages = append(w.root.Pages, PageRef{FirstKey: w.page[0].Path, Sha: w.put(raw), Entries: uint32(len(w.page))})
	w.page, w.size = w.page[:0], 0
}

// Add appends one entry. Entries must come in index order; a path the index
// cannot hold is skipped, as BuildIndex skips it.
func (w *SortedIndexWriter) Add(e *Entry) error {
	if !ValidIndexPath(e.Path) {
		return nil
	}
	if w.any && e.Path <= w.last {
		return fmt.Errorf("volimg: sorted index: %q after %q", e.Path, w.last)
	}
	w.any, w.last = true, e.Path
	if n := e.encodedLen(); w.size > 0 && w.size+n > pageTarget {
		w.flush()
	}
	w.size += e.encodedLen()
	w.page = append(w.page, *e)
	w.root.EntryCount++
	w.ino.add(e.Ino, e.Igen, e.Path)
	if w.ino.err == nil && w.ino.held() > inoSpillBytes {
		w.ino.err = w.ino.spill()
	}
	return w.ino.err
}

// Finish writes the last page and the ino pages, waits for every upload and
// returns the index (index.bin is not uploaded; see SaveIndex).
func (w *SortedIndexWriter) Finish(st BlockStore) (*Index, error) {
	w.flush()
	defer w.ino.close()
	var rows []InoRow
	size := 0
	flush := func() {
		if len(rows) == 0 {
			return
		}
		raw := EncodeInoPage(rows)
		w.root.InoPages = append(w.root.InoPages, InoPageRef{FirstIno: rows[0].Ino, Sha: w.put(raw)})
		rows, size = rows[:0], 0
	}
	var prev uint64
	if err := w.ino.each(func(r InoRow) {
		n := 14 + len(r.Path)
		// Never split rows of one ino across pages (writeInoPages).
		if size > 0 && size+n > inoTarget && r.Ino != prev {
			flush()
		}
		size += n
		rows = append(rows, r)
		prev = r.Ino
	}); err != nil {
		_ = w.ups.Wait()
		return nil, fmt.Errorf("volimg: sorted index: ino rows: %w", err)
	}
	flush()
	w.ino.close()
	w.ino = inoArena{}
	if err := w.ups.Wait(); err != nil {
		return nil, err
	}
	raw := w.root.Encode()
	return &Index{st: st, org: w.org, Root: &w.root, Raw: raw, Sha: Sum(raw).String()}, nil
}

// inoArena holds the ino rows compactly until they are sorted: 24 bytes a
// row and the path's bytes, where an InoRow is 40 and its own string. Past
// inoSpillBytes they go to a sorted run on disk (spill).
type inoArena struct {
	recs  []inoRec
	bytes []byte
	runs  []*os.File
	err   error // a spill that failed: Finish returns it
}

// inoSpillBytes: the ino rows held before they are spilled as a sorted run.
// A var for the tests.
var inoSpillBytes int64 = 64 << 20

var spillDir atomic.Pointer[string]

// SetSpillDir is where a full index spills its ino rows (a local disk; ""
// is the system's temp directory). The host sets its data disk.
func SetSpillDir(dir string) { spillDir.Store(&dir) }

func (a *inoArena) held() int64 { return int64(len(a.recs))*24 + int64(len(a.bytes)) }

// spill writes the rows held as one sorted run and forgets them.
func (a *inoArena) spill() error {
	a.sort()
	dir := ""
	if p := spillDir.Load(); p != nil {
		dir = *p
	}
	if dir != "" {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
	}
	f, err := os.CreateTemp(dir, "pt-ino-run-*")
	if err != nil {
		return err
	}
	// Unlinked at once: the run lives as long as its descriptor, and a
	// process that dies leaves nothing behind.
	_ = os.Remove(f.Name())
	bw := bufio.NewWriterSize(f, 1<<20)
	var hdr [16]byte
	for _, r := range a.recs {
		binary.LittleEndian.PutUint64(hdr[0:], r.ino)
		binary.LittleEndian.PutUint32(hdr[8:], r.igen)
		binary.LittleEndian.PutUint32(hdr[12:], r.plen)
		if _, err := bw.Write(hdr[:]); err != nil {
			f.Close()
			return err
		}
		if _, err := bw.Write(a.bytes[r.off : r.off+int64(r.plen)]); err != nil {
			f.Close()
			return err
		}
	}
	if err := bw.Flush(); err != nil {
		f.Close()
		return err
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		f.Close()
		return err
	}
	a.runs = append(a.runs, f)
	a.recs, a.bytes = a.recs[:0], a.bytes[:0]
	return nil
}

func (a *inoArena) close() {
	for _, f := range a.runs {
		f.Close()
	}
	a.runs = nil
}

// runReader reads one spilled run, a row at a time.
type runReader struct {
	r   *bufio.Reader
	row InoRow
}

func (rr *runReader) next() (bool, error) {
	var hdr [16]byte
	if _, err := io.ReadFull(rr.r, hdr[:]); err != nil {
		if errors.Is(err, io.EOF) {
			return false, nil
		}
		return false, err
	}
	p := make([]byte, binary.LittleEndian.Uint32(hdr[12:]))
	if _, err := io.ReadFull(rr.r, p); err != nil {
		return false, err
	}
	rr.row = InoRow{Ino: binary.LittleEndian.Uint64(hdr[0:]), Igen: binary.LittleEndian.Uint32(hdr[8:]), Path: string(p)}
	return true, nil
}

func rowLess(x, y *InoRow) bool {
	if x.Ino != y.Ino {
		return x.Ino < y.Ino
	}
	return x.Path < y.Path
}

type runHeap []*runReader

func (h runHeap) Len() int           { return len(h) }
func (h runHeap) Less(i, j int) bool { return rowLess(&h[i].row, &h[j].row) }
func (h runHeap) Swap(i, j int)      { h[i], h[j] = h[j], h[i] }
func (h *runHeap) Push(x any)        { *h = append(*h, x.(*runReader)) }
func (h *runHeap) Pop() any {
	old := *h
	x := old[len(old)-1]
	*h = old[:len(old)-1]
	return x
}

// each calls fn with every row in (ino, path) order, equal rows once: the
// rows held, or the merge of the spilled runs.
func (a *inoArena) each(fn func(InoRow)) error {
	if a.err != nil {
		return a.err
	}
	if len(a.runs) == 0 {
		a.sort()
		for i := range a.recs {
			fn(a.row(i))
		}
		return nil
	}
	if len(a.recs) > 0 {
		if err := a.spill(); err != nil {
			return err
		}
	}
	h := make(runHeap, 0, len(a.runs))
	for _, f := range a.runs {
		rr := &runReader{r: bufio.NewReaderSize(f, 64<<10)}
		ok, err := rr.next()
		if err != nil {
			return err
		}
		if ok {
			h = append(h, rr)
		}
	}
	heap.Init(&h)
	var last InoRow
	first := true
	for len(h) > 0 {
		rr := h[0]
		r := rr.row
		if first || r != last {
			fn(r)
		}
		first, last = false, r
		ok, err := rr.next()
		if err != nil {
			return err
		}
		if ok {
			heap.Fix(&h, 0)
		} else {
			heap.Pop(&h)
		}
	}
	return nil
}

type inoRec struct {
	ino  uint64
	igen uint32
	plen uint32
	off  int64
}

func (a *inoArena) add(ino uint64, igen uint32, path string) {
	a.recs = append(a.recs, inoRec{ino: ino, igen: igen, plen: uint32(len(path)), off: int64(len(a.bytes))})
	a.bytes = append(a.bytes, path...)
}

func (a *inoArena) path(r inoRec) string { return string(a.bytes[r.off : r.off+int64(r.plen)]) }

func (a *inoArena) sort() {
	slices.SortFunc(a.recs, func(x, y inoRec) int {
		if x.ino != y.ino {
			if x.ino < y.ino {
				return -1
			}
			return 1
		}
		return strings.Compare(string(a.bytes[x.off:x.off+int64(x.plen)]), string(a.bytes[y.off:y.off+int64(y.plen)]))
	})
	// Equal rows (one path twice) are one row, as writeInoPages's set makes them.
	out := a.recs[:0]
	for i, r := range a.recs {
		if i > 0 {
			p := out[len(out)-1]
			if p.ino == r.ino && p.igen == r.igen && a.path(p) == a.path(r) {
				continue
			}
		}
		out = append(out, r)
	}
	a.recs = out
}

func (a *inoArena) row(i int) InoRow {
	r := a.recs[i]
	return InoRow{Ino: r.ino, Igen: r.igen, Path: a.path(r)}
}

// WriteSortedIndex is the full index of an image built as it is walked
// (StreamFullIndex into a SortedIndexWriter): the same index as
// WriteIndex(nil, FullIndex(...)) without holding its paths.
func WriteSortedIndex(ctx context.Context, st BlockStore, org string, fs *Volfs, vid [16]byte) (*Index, error) {
	w := NewSortedIndexWriter(ctx, st, org)
	if err := StreamFullIndex(ctx, fs, vid, w.Add); err != nil {
		_ = w.ups.Wait()
		return nil, err
	}
	return w.Finish(st)
}
