package volimg

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"runtime"
	"sort"
	"sync"
	"testing"
	"time"
)

// memCatalog is the control plane's chunk catalog in memory, with its
// rules: the first claim of a chunk owns storing it, the first Stored wins,
// rows naming a gone pack are dropped.
type memCatalog struct {
	mu     sync.Mutex
	rows   map[SHA]*memCatRow
	claims int
	fail   bool
}

type memCatRow struct {
	state string
	owner string
	ref   ChunkRef
}

func newMemCatalog() *memCatalog { return &memCatalog{rows: map[SHA]*memCatRow{}} }

func (c *memCatalog) Claim(_ context.Context, org, vol, upload string, chunks []CatalogChunk, gone []SHA) ([]CatalogEntry, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.claims++
	if c.fail {
		return nil, errors.New("catalog down")
	}
	g := map[SHA]bool{}
	for _, p := range gone {
		g[p] = true
	}
	for s, r := range c.rows {
		if r.state == CatalogStored && g[r.ref.Pack] {
			delete(c.rows, s)
		}
	}
	var out []CatalogEntry
	for _, ch := range chunks {
		r := c.rows[ch.Sha]
		if r == nil {
			r = &memCatRow{state: CatalogPending, owner: upload}
			c.rows[ch.Sha] = r
		}
		switch {
		case r.state == CatalogStored:
			out = append(out, CatalogEntry{Sha: ch.Sha, State: CatalogStored, Ref: r.ref})
		case r.owner == upload:
			out = append(out, CatalogEntry{Sha: ch.Sha, State: CatalogMine})
		default:
			out = append(out, CatalogEntry{Sha: ch.Sha, State: CatalogPending})
		}
	}
	return out, nil
}

func (c *memCatalog) Stored(_ context.Context, org, vol, upload string, refs []ChunkRef) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, r := range refs {
		row := c.rows[r.Sha]
		if row == nil {
			row = &memCatRow{}
			c.rows[r.Sha] = row
		}
		if row.state != CatalogStored {
			row.state, row.owner, row.ref = CatalogStored, upload, r
		}
	}
	return nil
}

// synthImage is a reference image and the files on it.
type synthImage struct {
	img   []byte
	files map[uint64]*synthFile
	owner map[int64]uint64 // unit -> ino of the file using it (0: free or metadata)
	r     *rand.Rand
	next  uint64
}

type synthFile struct {
	ino   uint64
	units []int64 // image unit of each file unit (-1: a hole)
}

func newSynth(blocks int, seed uint64) *synthImage {
	return &synthImage{img: make([]byte, blocks*BlockSize), files: map[uint64]*synthFile{}, owner: map[int64]uint64{},
		r: rand.New(rand.NewPCG(seed, seed+1)), next: 1}
}

func (s *synthImage) nunits() int64 { return int64(len(s.img) / UnitSize) }

// alloc finds n free units, in a few fragments.
func (s *synthImage) alloc(n int) []int64 {
	var out []int64
	for len(out) < n {
		u := s.r.Int64N(s.nunits())
		run := 1 + s.r.IntN(64)
		for k := 0; k < run && len(out) < n; k++ {
			v := u + int64(k)
			if v >= s.nunits() || s.owner[v] != 0 {
				break
			}
			s.owner[v] = ^uint64(0) // reserved below
			out = append(out, v)
		}
	}
	return out
}

func (s *synthImage) content(n int) []byte {
	if s.r.IntN(2) == 0 {
		return textData(s.r.Uint64(), n)
	}
	return cdcData(s.r.Uint64(), n)
}

// write puts data at file f's units (allocating them) and marks them dirty.
func (s *synthImage) writeFile(f *synthFile, data []byte, dirty map[int64]bool) {
	n := (len(data) + UnitSize - 1) / UnitSize
	for len(f.units) < n {
		f.units = append(f.units, -1)
	}
	unit := func(i int) []byte {
		buf := make([]byte, UnitSize)
		copy(buf, data[i*UnitSize:min((i+1)*UnitSize, len(data))])
		return buf
	}
	var need []int
	for i := 0; i < n; i++ {
		// A zero unit nothing was allocated for stays a hole (a sparse file).
		if f.units[i] < 0 && !IsZero(unit(i)) {
			need = append(need, i)
		}
	}
	got := s.alloc(len(need))
	for k, i := range need {
		f.units[i] = got[k]
	}
	for i := 0; i < n; i++ {
		u := f.units[i]
		if u < 0 {
			continue
		}
		s.owner[u] = f.ino
		copy(s.img[u*UnitSize:], unit(i))
		dirty[u] = true
	}
}

func (s *synthImage) newFile(data []byte, dirty map[int64]bool) *synthFile {
	f := &synthFile{ino: s.next}
	s.next++
	s.files[f.ino] = f
	s.writeFile(f, data, dirty)
	return f
}

func (s *synthImage) fileData(f *synthFile) []byte {
	var out []byte
	for _, u := range f.units {
		if u < 0 {
			out = append(out, make([]byte, UnitSize)...)
			continue
		}
		out = append(out, s.img[u*UnitSize:(u+1)*UnitSize]...)
	}
	return out
}

// extents reports f the way pt-volfs does: runs of contiguous units.
func (s *synthImage) extents(f *synthFile) FileExtents {
	fe := FileExtents{Ino: f.ino}
	for i, u := range f.units {
		if u < 0 {
			continue
		}
		if l := len(fe.Extents); l > 0 {
			e := &fe.Extents[l-1]
			if e.FileOff+e.Len == uint64(i*UnitSize) && e.ImageOff+e.Len == uint64(u*UnitSize) {
				e.Len += UnitSize
				continue
			}
		}
		fe.Extents = append(fe.Extents, Extent{FileOff: uint64(i * UnitSize), ImageOff: uint64(u * UnitSize), Len: UnitSize})
	}
	// pt-volfs may list them in any order.
	s.r.Shuffle(len(fe.Extents), func(i, j int) { fe.Extents[i], fe.Extents[j] = fe.Extents[j], fe.Extents[i] })
	return fe
}

func (s *synthImage) metadata(n int, dirty map[int64]bool) {
	for i := 0; i < n; i++ {
		u := s.r.Int64N(s.nunits())
		if s.owner[u] != 0 && s.owner[u] != ^uint64(0) {
			continue
		}
		copy(s.img[u*UnitSize:(u+1)*UnitSize], s.content(UnitSize))
		dirty[u] = true
	}
}

// commit writes the dirty blocks of s in format 2 over the previous commit's
// recipes and checks every block of the image reads back.
type synthCommit struct {
	t    *testing.T
	fail func(format string, a ...any) // t.Fatalf unless set
	st   *MemStore
	// store, when set, is the write's store in place of st (st still reads).
	store   ChunkWriteStore
	cat     ChunkCatalog
	org     string
	shas    map[int64]SHA // the current image's blocks (zero: hole)
	n       int
	lastRes ChunkedResult
	cdc     *Chunker
	// reported: ChunkedWrite.Reported (nil: the write waits for its reports).
	reported func(wait func() int)
	// ctx is the write's context (nil: Background).
	ctx context.Context
	// pendingWait: ChunkedWrite.PendingWait (0: 2 s).
	pendingWait time.Duration
	// splitSpans: ChunkPlanIn.SplitSpans.
	splitSpans int64
}

func (c *synthCommit) commit(s *synthImage, dirty map[int64]bool, changed []*synthFile) {
	c.t.Helper()
	fail := c.fail
	if fail == nil {
		fail = c.t.Fatalf
	}
	ctx := c.ctx
	if ctx == nil {
		ctx = context.Background()
	}
	blocks := map[int64]bool{}
	for u := range dirty {
		blocks[u/unitsPerBlock] = true
	}
	var plan []int64
	newShas := map[int64]SHA{}
	for blk := range blocks {
		b := s.img[blk*BlockSize : (blk+1)*BlockSize]
		if IsZero(b) {
			newShas[blk] = SHA{}
			continue
		}
		newShas[blk] = Sum(b)
		plan = append(plan, blk)
	}
	var files []FileExtents
	for _, f := range changed {
		files = append(files, s.extents(f))
	}
	base := c.shas
	pendingWait := c.pendingWait
	if pendingWait == 0 {
		pendingWait = 2 * time.Second
	}
	var store ChunkWriteStore = c.st
	if c.store != nil {
		store = c.store
	}
	res, err := WriteChunked(ctx, ChunkedWrite{
		Org: c.org, VolumeID: "vol", Upload: fmt.Sprintf("vc_%d_%p", c.n, c), Store: store, Catalog: c.cat, Shas: newShas,
		PendingWait: pendingWait, Logf: testLogf(c.t), Reported: c.reported,
		Plan: ChunkPlanIn{
			Blocks: plan, CDC: c.cdc, SplitSpans: c.splitSpans,
			Read:  func(off int64, p []byte) error { copy(p, s.img[off:]); return nil },
			Dirty: func(u int64) bool { return dirty[u] },
			Base: func(blk int64) (*Recipe, error) {
				sha := base[blk]
				if sha.IsZero() {
					return nil, nil
				}
				r, err := c.st.GetRecipe(ctx, c.org, sha.String())
				if errors.Is(err, ErrNotFound) {
					return nil, nil
				}
				return r, err
			},
			Files: files,
		},
	})
	if err != nil {
		fail("commit %d: %v", c.n, err)
	}
	if res.RawBlocks != 0 {
		fail("commit %d: %d blocks failed their check", c.n, res.RawBlocks)
	}
	c.lastRes = res
	for blk, sha := range newShas {
		c.shas[blk] = sha
	}
	c.n++
	for blk, sha := range c.shas {
		if sha.IsZero() {
			continue
		}
		got, err := c.st.Get(ctx, c.org, sha.String())
		if err != nil {
			fail("commit %d: read block %d: %v", c.n, blk, err)
		}
		if !bytes.Equal(got, s.img[blk*BlockSize:(blk+1)*BlockSize]) {
			fail("commit %d: block %d differs from the reference", c.n, blk)
		}
	}
}

// Random workloads over several commits: every block reads back as the
// reference image holds it, whatever mix of new chunks, inherited spans and
// pieces made it.
func TestChunkedRandomWorkloads(t *testing.T) {
	for seed := uint64(1); seed <= 3; seed++ {
		t.Run(fmt.Sprint(seed), func(t *testing.T) {
			s := newSynth(24, seed)
			c := &synthCommit{t: t, st: NewMemStore(), cat: newMemCatalog(), org: "org", shas: map[int64]SHA{}}
			if seed%2 == 0 {
				c.cdc = NewChunker(CDCParams{Min: 512, Avg: 2048, Max: 8192}) // many chunks, many straddles
			}
			dirty := map[int64]bool{}
			var changed []*synthFile
			for i := 0; i < 20; i++ {
				changed = append(changed, s.newFile(s.content(s.r.IntN(512<<10)), dirty))
			}
			// A duplicate of an existing file, elsewhere.
			changed = append(changed, s.newFile(s.fileData(changed[0]), dirty))
			s.metadata(200, dirty)
			c.commit(s, dirty, changed)
			for round := 0; round < 4; round++ {
				dirty = map[int64]bool{}
				changed = nil
				ids := make([]uint64, 0, len(s.files))
				for ino := range s.files {
					ids = append(ids, ino)
				}
				sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
				for k := 0; k < 5; k++ {
					f := s.files[ids[s.r.IntN(len(ids))]]
					d := s.fileData(f)
					switch s.r.IntN(4) {
					case 0: // overwrite in place
						if len(d) > 0 {
							at := s.r.IntN(len(d))
							copy(d[at:], s.content(min(len(d)-at, 1+s.r.IntN(64<<10))))
						}
					case 1: // append
						d = append(d, s.content(1+s.r.IntN(200<<10))...)
					case 2: // insert in the middle (a new version, written whole)
						at := s.r.IntN(len(d) + 1)
						d = append(append(append([]byte(nil), d[:at]...), s.content(1+s.r.IntN(5000))...), d[at:]...)
					case 3: // sparse: write past a hole
						f.units = append(f.units, -1, -1, -1)
						d = append(d, make([]byte, 3*UnitSize)...)
						d = append(d, s.content(1+s.r.IntN(30<<10))...)
					}
					s.writeFile(f, d, dirty)
					changed = append(changed, f)
				}
				changed = append(changed, s.newFile(s.content(s.r.IntN(300<<10)), dirty))
				s.metadata(30, dirty)
				// Discard: a few units become zero.
				for k := 0; k < 10; k++ {
					u := s.r.Int64N(s.nunits())
					clear(s.img[u*UnitSize : (u+1)*UnitSize])
					dirty[u] = true
				}
				c.commit(s, dirty, changed)
			}
		})
	}
}

// The same file content cuts into the same chunks wherever it lies: a file
// written again at another place in another image stores nothing new.
func TestChunkedFileAlignedDedup(t *testing.T) {
	st, cat := NewMemStore(), newMemCatalog()
	data := textData(5, 1<<20+777)
	small := cdcData(6, 9000)
	var news []int
	for i, seed := range []uint64{10, 20, 30} {
		s := newSynth(16, seed)
		dirty := map[int64]bool{}
		// Different layouts: other files first, in other amounts.
		var changed []*synthFile
		for k := 0; k < i*3; k++ {
			changed = append(changed, s.newFile(s.content(s.r.IntN(400<<10)), dirty))
		}
		changed = append(changed, s.newFile(data, dirty), s.newFile(small, dirty))
		c := &synthCommit{t: t, st: st, cat: cat, org: "org", shas: map[int64]SHA{}}
		c.commit(s, dirty, changed[len(changed)-2:]) // only the shared files report extents
		news = append(news, c.lastRes.NewChunks)
		if i > 0 && c.lastRes.DedupChunks == 0 {
			t.Fatalf("image %d deduplicated nothing", i)
		}
		t.Logf("image %d: %+v", i, c.lastRes)
	}
	// The other files and their pieces are new; the shared file's chunks
	// never are again. Image 0 stored the shared files: every later image
	// stores only what it has of its own.
	shared := len(NewChunker(FileCDC).Split(data)) + 1
	if news[0] < shared {
		t.Fatalf("image 0 stored %d chunks, fewer than the %d of the shared files", news[0], shared)
	}
}

// Writers that commit the same content at the same moment store it once:
// each stores what it claimed first and waits for the rest.
func TestChunkedConcurrentWritersShareChunks(t *testing.T) {
	st, cat := NewMemStore(), newMemCatalog()
	data := make([][]byte, 12)
	for i := range data {
		data[i] = textData(uint64(100+i), 200<<10+i*1000)
	}
	var wg sync.WaitGroup
	results := make([]ChunkedResult, 4)
	for w := 0; w < 4; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			s := newSynth(16, uint64(500+w))
			dirty := map[int64]bool{}
			var changed []*synthFile
			order := s.r.Perm(len(data))
			for _, i := range order {
				changed = append(changed, s.newFile(data[i], dirty))
			}
			// The wait for another writer's chunks ends when its report
			// lands (polled every pendingPollEvery), so a generous bound
			// costs nothing here. The owner stores its pack before it waits
			// on anything itself, so it always reports; on a loaded runner
			// with -race its plan alone can outlast a few seconds.
			c := &synthCommit{t: t, st: st, cat: cat, org: "org", shas: map[int64]SHA{}, pendingWait: 5 * time.Minute,
				fail: func(f string, a ...any) { t.Errorf(f, a...); runtime.Goexit() }}
			c.commit(s, dirty, changed)
			results[w] = c.lastRes
		}(w)
	}
	wg.Wait()
	var stored, shared int
	for _, r := range results {
		stored += r.NewChunks
		shared += r.DedupChunks
	}
	one := 0
	for _, d := range data {
		one += len(NewChunker(FileCDC).Split(d))
	}
	t.Logf("4 writers stored %d chunks (one copy is %d), found %d stored", stored, one, shared)
	if stored > one+one/4 {
		t.Fatalf("4 concurrent writers stored %d chunks of %d", stored, one)
	}
}

// A catalog that is down costs dedup, never the commit; a pack the catalog
// names that is gone is stored again.
func TestChunkedCatalogFailures(t *testing.T) {
	st, cat := NewMemStore(), newMemCatalog()
	data := textData(9, 2<<20)
	mk := func(seed uint64) *synthCommit {
		s := newSynth(8, seed)
		dirty := map[int64]bool{}
		f := s.newFile(data, dirty)
		c := &synthCommit{t: t, st: st, cat: cat, org: "org", shas: map[int64]SHA{}}
		c.commit(s, dirty, []*synthFile{f})
		return c
	}
	first := mk(1)
	cat.fail = true
	down := mk(2)
	if down.lastRes.CatalogErrors == 0 || down.lastRes.NewChunks < first.lastRes.NewChunks {
		t.Fatalf("with the catalog down: %+v", down.lastRes)
	}
	cat.fail = false
	// Every pack goes; the catalog still names them.
	st.mu.Lock()
	for k := range st.objs {
		if bytes.Contains([]byte(k), []byte("/"+string(KindPacks)+"/")) {
			delete(st.objs, k)
		}
	}
	st.mu.Unlock()
	again := mk(3)
	if again.lastRes.NewChunks == 0 {
		t.Fatalf("chunks of gone packs were not stored again: %+v", again.lastRes)
	}
}
