package volimg

import (
	"context"
	"fmt"
	"math/rand/v2"
	"runtime"
	"slices"
	"sync/atomic"
	"testing"
)

// densePage is a page of the shortest entries a page holds (the most of
// them, so the most decoded bytes per encoded byte), longPage one of longer
// paths with an extent each, as a tree of small files has.
func densePage() []Entry {
	var es []Entry
	for i := 0; ; i++ {
		es = append(es, Entry{Path: fmt.Sprintf("%06x", i), Type: TypeFile, Mode: 0o644, Ino: uint64(i + 2), Nlink: 1})
		if len(EncodePage(es)) > pageTarget {
			return es[:len(es)-1]
		}
	}
}

func longPage() []Entry {
	var es []Entry
	for i := 0; ; i++ {
		es = append(es, Entry{Path: fmt.Sprintf("w%02d/small-%06d.txt", i%23, i), Type: TypeFile, Mode: 0o100644, Size: 1024,
			Ino: uint64(1000 + i), Nlink: 1, Extents: []Extent{{FileOff: 0, ImageOff: uint64(i) * 4096, Len: 4096}}})
		if len(EncodePage(es)) > pageTarget {
			return es[:len(es)-1]
		}
	}
}

func liveHeap() uint64 {
	runtime.GC()
	runtime.GC()
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	return ms.HeapAlloc
}

// Filled far past their bounds with decoded pages, rows and roots, the
// caches keep what they count: the heap they hold stays under their byte
// bounds (count bounds held 384 pages, 128 ino pages and 512 roots,
// whatever each weighed).
func TestDecodedIndexCachesHoldTheirBytes(t *testing.T) {
	prevP, prevI, prevR := pageCache, inoPageCache, rootCache
	t.Cleanup(func() { pageCache, inoPageCache, rootCache = prevP, prevI, prevR })
	base := liveHeap()
	pageCache = newWeightedLRU(pageCacheBytes, entriesBytes)
	inoPageCache = newWeightedLRU(inoPageCacheBytes, inoRowsBytes)
	rootCache = newWeightedLRU(rootCacheBytes, (*Index).heldBytes)

	dense, long := EncodePage(densePage()), EncodePage(longPage())
	var rows []InoRow
	for i := 0; i < 8000; i++ {
		rows = append(rows, InoRow{Ino: uint64(i + 2), Path: fmt.Sprintf("w%02d/small-%06d.txt", i%23, i)})
	}
	root := &Root{}
	for i := 0; i < 4000; i++ {
		root.Pages = append(root.Pages, PageRef{FirstKey: fmt.Sprintf("w%02d/small-%06d.txt", i%23, i), Entries: 2000})
	}
	rootRaw := root.Encode()
	for i := 0; i < 1000; i++ {
		raw := dense
		if i%2 == 1 {
			raw = long
		}
		p, err := DecodePage(raw)
		if err != nil {
			t.Fatal(err)
		}
		pageCache.put(fmt.Sprintf("p%d", i), p)
		inoPageCache.put(fmt.Sprintf("i%d", i), slices.Clone(rows))
		r, err := DecodeRoot(rootRaw)
		if err != nil {
			t.Fatal(err)
		}
		rootCache.put(fmt.Sprintf("r%d", i), &Index{Root: r, Raw: slices.Clone(rootRaw)})
	}
	held := int64(liveHeap()) - int64(base)
	bound := int64(pageCacheBytes + inoPageCacheBytes + rootCacheBytes)
	t.Logf("held %d MiB for a bound of %d MiB: %d pages, %d ino pages, %d roots", held>>20, bound>>20,
		pageCache.ll.Len(), inoPageCache.ll.Len(), rootCache.ll.Len())
	if held > bound+bound/10 {
		t.Fatalf("the caches hold %d MiB, over their %d MiB", held>>20, bound>>20)
	}
	for _, c := range []struct {
		name      string
		used, max int
	}{{"page", pageCache.used, pageCache.max}, {"ino page", inoPageCache.used, inoPageCache.max}, {"root", rootCache.used, rootCache.max}} {
		if c.used > c.max {
			t.Fatalf("%s cache counts %d bytes over its %d", c.name, c.used, c.max)
		}
	}
}

// How heavy a page decodes, the dense and the long kind: the numbers the
// bound's comment and its hit rates rest on.
func TestDecodedPageWeights(t *testing.T) {
	for _, c := range []struct {
		name string
		es   []Entry
	}{{"dense", densePage()}, {"long", longPage()}} {
		p, err := DecodePage(EncodePage(c.es))
		if err != nil {
			t.Fatal(err)
		}
		w := entriesBytes(p)
		t.Logf("%s page: %d entries, %d KiB encoded, %d KiB decoded", c.name, len(p), len(EncodePage(c.es))>>10, w>>10)
		if w < 256<<10 {
			t.Fatalf("a %s page weighs %d bytes, under its encoded size", c.name, w)
		}
	}
}

// countStore counts the index reads that miss the decoded caches.
type countStore struct {
	*MemStore
	meta, files atomic.Int64
}

func (s *countStore) GetMeta(ctx context.Context, kind Kind, org, sha string) ([]byte, error) {
	s.meta.Add(1)
	return s.MemStore.GetMeta(ctx, kind, org, sha)
}

func (s *countStore) GetFile(ctx context.Context, key string) ([]byte, error) {
	s.files.Add(1)
	return s.MemStore.GetFile(ctx, key)
}

// A page the cache evicted reads back from the store as it was.
func TestEvictedIndexPagesReadBackTheSame(t *testing.T) {
	prevP, prevR := pageCache, rootCache
	t.Cleanup(func() { pageCache, rootCache = prevP, prevR })
	pageCache = newWeightedLRU(4<<20, entriesBytes)
	rootCache = newWeightedLRU(1<<20, (*Index).heldBytes)
	ctx := context.Background()
	st := &countStore{MemStore: NewMemStore()}
	vid := VidOf("vc_01J00000000000000000000001")
	var ops []EntryOp
	for i := 0; i < 40000; i++ {
		ops = append(ops, EntryOp{Entry: &Entry{Path: fmt.Sprintf("d%02d/f%06d", i%17, i), Type: TypeFile, Mode: 0o644, Size: uint64(i),
			Ino: uint64(i + 2), Nlink: 1, Vid: vid, Extents: []Extent{{ImageOff: uint64(i) << 12, Len: 4096}}}})
	}
	x, err := WriteIndex(ctx, st, "org_t", nil, ops)
	if err != nil {
		t.Fatal(err)
	}
	if len(x.Root.Pages) < 8 {
		t.Fatalf("%d pages: too few to evict", len(x.Root.Pages))
	}
	check := func(round string) {
		for i := 0; i < len(ops); i += 37 { // a sample from every page
			op := ops[i]
			e, ok, err := x.Lookup(ctx, op.Entry.Path)
			if err != nil || !ok {
				t.Fatalf("%s: %s: found %v, %v", round, op.Entry.Path, ok, err)
			}
			if e.Path != op.Entry.Path || e.Size != op.Entry.Size || e.Ino != op.Entry.Ino || len(e.Extents) != 1 || e.Extents[0] != op.Entry.Extents[0] {
				t.Fatalf("%s: %s read back as %+v", round, op.Entry.Path, e)
			}
		}
	}
	check("first")
	before := st.meta.Load()
	check("after eviction")
	if st.meta.Load() == before {
		t.Fatal("no page was read again: the cache held the whole index, so nothing was evicted")
	}
	if pageCache.used > pageCache.max {
		t.Fatalf("page cache counts %d bytes over its %d", pageCache.used, pageCache.max)
	}
}

// A replay of what fills the agent's caches on a busy host: commits to many
// volumes (one hot shared volume, the rest busy at random), each built from
// its base (a merge), its head read back by every replica's sync and the
// mounts' change-log runs, and the stream's lookups of recent paths. It
// reports the share of page and root reads the caches answered, with the
// count bounds and with the byte bounds:
//
//	go test -run '^$' -bench BenchmarkIndexCacheReplay -benchtime 1x ./internal/volimg
func BenchmarkIndexCacheReplay(b *testing.B) {
	for _, cfg := range []struct {
		name  string
		pages func() *countLRU[[]Entry]
		roots func() *countLRU[*Index]
	}{
		{"count", func() *countLRU[[]Entry] { return newCountLRU[[]Entry](384) }, func() *countLRU[*Index] { return newCountLRU[*Index](512) }},
		{"bytes", func() *countLRU[[]Entry] { return newWeightedLRU(pageCacheBytes, entriesBytes) },
			func() *countLRU[*Index] { return newWeightedLRU(rootCacheBytes, (*Index).heldBytes) }},
	} {
		// The rig's shape (200 volumes, one hot one of 50,000 files), and a
		// host of the fleet with a thousand volumes and no hot one.
		for _, shape := range []struct {
			name                   string
			vols, minFiles, spread int
		}{{"rig", 200, 2000, 8000}, {"fleet", 1000, 1000, 3000}} {
			b.Run(cfg.name+"/"+shape.name, func(b *testing.B) {
				prevP, prevR := pageCache, rootCache
				defer func() { pageCache, rootCache = prevP, prevR }()
				for n := 0; n < b.N; n++ {
					pageCache, rootCache = cfg.pages(), cfg.roots()
					pages, pageMiss, roots, rootMiss, heap := replay(b, shape.vols, shape.minFiles, shape.spread)
					b.ReportMetric(100*float64(pages-pageMiss)/float64(pages), "page-hit-%")
					b.ReportMetric(100*float64(roots-rootMiss)/float64(roots), "root-hit-%")
					b.ReportMetric(float64(heap>>20), "cache-MiB")
					b.ReportMetric(float64(pageMiss), "page-misses")
					b.ReportMetric(float64(pages), "page-reads")
				}
			})
		}
	}
}

func replay(b *testing.B, vols, minFiles, spread int) (pages, pageMiss, roots, rootMiss int64, heap uint64) {
	ctx := context.Background()
	st := &countStore{MemStore: NewMemStore()}
	rng := rand.New(rand.NewPCG(1, 2))
	const org = "org_r"
	type vol struct {
		id    string
		head  *Index
		ref   string
		files int
		seq   int
	}
	vs := make([]*vol, vols)
	vid := VidOf("vc_01J00000000000000000000001")
	entry := func(p string, i int) *Entry {
		return &Entry{Path: p, Type: TypeFile, Mode: 0o100644, Size: 1024, Ino: uint64(i + 2), Nlink: 1, Vid: vid,
			Extents: []Extent{{ImageOff: uint64(i) << 12, Len: 4096}}}
	}
	path := func(i int) string { return fmt.Sprintf("w%02d/small-%06d.txt", i%23, i) }
	save := func(v *vol, x *Index) {
		v.seq++
		v.ref = fmt.Sprintf("vc_%s_%06d", v.id, v.seq)
		if err := SaveIndex(ctx, st, CommitDir(org, v.id, v.ref), x); err != nil {
			b.Fatal(err)
		}
		v.head = x
	}
	for i := range vs {
		v := &vol{id: fmt.Sprintf("vol_%04d", i), files: minFiles + rng.IntN(spread)}
		if i == 0 && vols < 1000 {
			v.files = 50000 // the shared volume the rig's writers filled
		}
		ops := make([]EntryOp, v.files)
		for j := range ops {
			ops[j] = EntryOp{Entry: entry(path(j), j)}
		}
		x, err := WriteIndex(ctx, st, org, nil, ops)
		if err != nil {
			b.Fatal(err)
		}
		save(v, x)
		vs[i] = v
	}
	readHead := func(v *vol) *Index {
		roots++
		before := st.files.Load()
		x, err := LoadIndexAt(ctx, st, org, CommitDir(org, v.id, v.ref), v.head.Sha)
		if err != nil {
			b.Fatal(err)
		}
		rootMiss += st.files.Load() - before
		return x
	}
	look := func(x *Index, p string) {
		pages++
		before := st.meta.Load()
		if _, _, err := x.Lookup(ctx, p); err != nil {
			b.Fatal(err)
		}
		pageMiss += st.meta.Load() - before
	}
	pages, roots = 0, 0
	pageMiss, rootMiss = 0, 0
	for step := 0; step < 2000; step++ {
		v := vs[0]
		if step%2 == 1 || vols >= 1000 {
			v = vs[1+rng.IntN(vols-1)]
		}
		base := v.head
		// A commit: one writer's 20 new files and 5 rewrites anywhere, merged
		// onto its base.
		var ops []EntryOp
		var changed []string
		w := rng.IntN(23)
		for k := 0; k < 25; k++ {
			p := fmt.Sprintf("w%02d/new-%06d.txt", w, step*25+k)
			j := v.files
			if k >= 20 {
				j = rng.IntN(v.files)
				p = path(j)
			} else {
				v.files++
			}
			ops = append(ops, EntryOp{Entry: entry(p, j)})
			changed = append(changed, p)
		}
		x, err := WriteIndex(ctx, st, org, base, ops)
		if err != nil {
			b.Fatal(err)
		}
		save(v, x)
		// Each replica's sync (the shared volume has replicas on 2 hosts, one
		// here) and each mount's change-log run read the head and the base.
		readers := 1
		if v == vs[0] {
			readers = 3
		}
		for r := 0; r < readers; r++ {
			h := readHead(v)
			for _, p := range changed {
				look(h, p)
				look(base, p)
			}
		}
		// The stream's base lookups: recent paths of the committed index.
		for _, p := range changed[:10] {
			look(v.head, p)
		}
	}
	// What the two caches hold at the end, weighed as the byte bound weighs.
	for e := pageCache.ll.Front(); e != nil; e = e.Next() {
		heap += uint64(entriesBytes(e.Value.(countItem[[]Entry]).v))
	}
	for e := rootCache.ll.Front(); e != nil; e = e.Next() {
		heap += uint64(e.Value.(countItem[*Index]).v.heldBytes())
	}
	return
}
