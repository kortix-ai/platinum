//go:build linux

package volimg

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// TestChunkStudy measures the storage trade-offs behind format 2 on real
// session images (docs/internal/volume-node-share-plan.md, P5): what S
// independent sessions that wrote the same files store at 1 MiB, 64 KiB and
// 4 KiB fixed windows and with the format 2 planner, how many objects and
// how much index each writes, what a cold read fetches, and what the commit
// costs in CPU.
//
// PT_CHUNK_STUDY names a directory of s<i>.img (the canonical empty image,
// PT_CHUNK_STUDY_EMPTY, after one session's writes through a loop mount),
// s<i>.ext.jsonl (each file's FIEMAP extents: {"ino","size","ext":[[logical,
// physical, length, flags]...]}) and s<i>.journal (debugfs 'blocks <8>').
// Changed units are those that differ from the empty image, as a commit's
// dirty set would.
func TestChunkStudy(t *testing.T) {
	dir := os.Getenv("PT_CHUNK_STUDY")
	if dir == "" {
		t.Skip("PT_CHUNK_STUDY is not set")
	}
	emptyPath := os.Getenv("PT_CHUNK_STUDY_EMPTY")
	empty, err := os.Open(emptyPath)
	if err != nil {
		t.Fatal(err)
	}
	defer empty.Close()
	var sessions []int
	ents, _ := os.ReadDir(dir)
	for _, e := range ents {
		if n, ok := strings.CutSuffix(e.Name(), ".img"); ok && strings.HasPrefix(n, "s") {
			if i, err := strconv.Atoi(n[1:]); err == nil {
				sessions = append(sessions, i)
			}
		}
	}
	sort.Ints(sessions)
	if s := os.Getenv("PT_CHUNK_STUDY_S"); s != "" {
		n, _ := strconv.Atoi(s)
		sessions = sessions[:min(n, len(sessions))]
	}
	cdcs := map[string]CDCParams{
		"cdc4/16/128":  {Min: 4 << 10, Avg: 16 << 10, Max: 128 << 10},
		"cdc8/32/256":  {Min: 8 << 10, Avg: 32 << 10, Max: 256 << 10},
		"cdc16/64/256": {Min: 16 << 10, Avg: 64 << 10, Max: 256 << 10},
	}
	strategies := []*studyStrategy{
		{name: "fixed-1MiB", window: BlockSize},
		{name: "fixed-64KiB", window: 64 << 10},
		{name: "fixed-4KiB", window: 4 << 10},
	}
	var names []string
	for n := range cdcs {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		strategies = append(strategies, &studyStrategy{name: "R-" + n, cdc: NewChunker(cdcs[n])})
	}
	strategies = append(strategies, &studyStrategy{name: "R-cdc4/16/128+deadjournal", cdc: NewChunker(cdcs["cdc4/16/128"]), dropJournal: true})
	for _, f := range []int{128 << 10, 256 << 10, 512 << 10} {
		strategies = append(strategies, &studyStrategy{name: fmt.Sprintf("R-cdc8/32/256+frame%dK", f>>10), cdc: NewChunker(cdcs["cdc8/32/256"]), frame: f})
	}
	for _, s := range strategies {
		s.stored = map[SHA]int64{}
		s.fetch = map[SHA]int64{}
		s.pack = map[SHA]int{}
	}
	var logical int64
	for _, si := range sessions {
		img, err := os.Open(filepath.Join(dir, fmt.Sprintf("s%d.img", si)))
		if err != nil {
			t.Fatal(err)
		}
		files := studyFiles(t, filepath.Join(dir, fmt.Sprintf("s%d.ext.jsonl", si)))
		var lb int64
		if b, err := os.ReadFile(filepath.Join(dir, fmt.Sprintf("s%d.logical", si))); err == nil {
			lb, _ = strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64)
		}
		logical += lb
		journal := studyJournal(t, filepath.Join(dir, fmt.Sprintf("s%d.journal", si)))
		dirty, blocks := studyDirty(t, img, empty)
		for _, s := range strategies {
			s.session(t, img, dirty, blocks, files, journal)
		}
		img.Close()
		t.Logf("session %d: %d changed blocks, %d changed units, %d files", si, len(blocks), len(dirty), len(files))
	}
	n := float64(len(sessions))
	t.Logf("%d sessions, logical %d bytes", len(sessions), logical)
	t.Logf("%-28s %12s %12s %12s %8s %8s %10s %10s %10s %9s %9s %9s", "strategy", "first(B)", "total(B)", "rawtotal(B)", "dedup", "log/sto", "objs/sess", "meta/sess", "rows/sess", "GET/blk", "rdamp4K", "MB/s")
	for _, s := range strategies {
		first := float64(s.firstStored)
		t.Logf("%-28s %12d %12d %12d %8.2f %8.2f %10.0f %10.0f %10.0f %9.2f %9.0f %9.0f", s.name, s.firstStored, s.total(), s.rawTotal,
			n*first/float64(s.total()), float64(logical)/float64(s.total()+s.metaTotal), float64(s.objs)/n, float64(s.metaTotal)/n,
			float64(s.rows)/n, float64(s.gets)/float64(max(s.readBlocks, 1)), float64(s.ampBytes)/float64(max(s.ampUnits, 1)),
			float64(s.cpuBytes)/max(s.cpu.Seconds(), 1e-9)/1e6)
	}
}

type studyStrategy struct {
	name        string
	window      int
	cdc         *Chunker
	dropJournal bool
	frame       int // >0: new chunks are compressed together in frames of this many raw bytes

	fbuf  []byte
	fshas []SHA
	flens []int
	fetch map[SHA]int64 // stored bytes a read of the chunk fetches (its frame)

	stored      map[SHA]int64 // unique object -> stored bytes
	pack        map[SHA]int   // R: chunk -> pack number, in first-stored order
	packFill    int64
	packs       int
	firstStored int64
	rawTotal    int64
	metaTotal   int64 // recipes, or a 4 KiB map's refs
	objs        int   // objects PUT
	rows        int   // catalog rows
	gets        int   // ranged GETs to read every changed block cold
	readBlocks  int
	ampBytes    int64 // stored bytes fetched for a cold 4 KiB read, summed over units
	ampUnits    int64
	cpu         time.Duration
	cpuBytes    int64
	sessions    int
}

func (s *studyStrategy) total() int64 {
	var n int64
	for _, v := range s.stored {
		n += v
	}
	return n
}

func (s *studyStrategy) store(sha SHA, raw []byte) bool {
	if _, ok := s.stored[sha]; ok {
		return false
	}
	s.rawTotal += int64(len(raw))
	if s.frame > 0 {
		s.stored[sha] = 0
		s.fbuf = append(s.fbuf, raw...)
		s.fshas = append(s.fshas, sha)
		s.flens = append(s.flens, len(raw))
		if len(s.fbuf) >= s.frame {
			s.flushFrame()
		}
		return true
	}
	t0 := time.Now()
	n := int64(len(Encode(raw)))
	s.cpu += time.Since(t0)
	s.stored[sha] = n
	s.fetch[sha] = n
	if s.cdc != nil || s.window < BlockSize {
		if s.packFill+n > PackTarget || s.packs == 0 {
			s.packs++
			s.packFill = 0
			s.objs++
		}
		s.pack[sha] = s.packs
		s.packFill += n
		s.rows++
	} else {
		s.objs++
	}
	return true
}

// flushFrame compresses the pending frame and charges each chunk its share.
func (s *studyStrategy) flushFrame() {
	if len(s.fbuf) == 0 {
		return
	}
	t0 := time.Now()
	n := int64(len(Encode(s.fbuf)))
	s.cpu += time.Since(t0)
	if s.packFill+n > PackTarget || s.packs == 0 {
		s.packs++
		s.packFill = 0
		s.objs++
	}
	s.packFill += n
	var given int64
	for i, sha := range s.fshas {
		share := n * int64(s.flens[i]) / int64(len(s.fbuf))
		if i == len(s.fshas)-1 {
			share = n - given
		}
		given += share
		s.stored[sha] = share
		s.fetch[sha] = n
		s.pack[sha] = s.packs
		s.rows++
	}
	s.fbuf, s.fshas, s.flens = s.fbuf[:0], s.fshas[:0], s.flens[:0]
}

func (s *studyStrategy) session(t *testing.T, img *os.File, dirty map[int64]bool, blocks []int64, files []FileExtents, journal map[int64]bool) {
	before := s.total()
	defer func() {
		if s.sessions == 0 {
			s.firstStored = s.total() - before
		}
		s.sessions++
	}()
	read := func(off int64, p []byte) error {
		if _, err := img.ReadAt(p, off); err != nil && err != io.EOF {
			return err
		}
		if s.dropJournal {
			for u := off / UnitSize; u*UnitSize < off+int64(len(p)); u++ {
				if journal[u] {
					lo, hi := max(u*UnitSize, off), min((u+1)*UnitSize, off+int64(len(p)))
					clear(p[lo-off : hi-off])
				}
			}
		}
		return nil
	}
	buf := make([]byte, BlockSize)
	if s.cdc == nil {
		for _, blk := range blocks {
			packs := map[int]bool{}
			if err := read(blk*BlockSize, buf); err != nil {
				t.Fatal(err)
			}
			for w := 0; w < BlockSize; w += s.window {
				changed := false
				for u := w / UnitSize; u < (w+s.window)/UnitSize; u++ {
					if dirty[blk*unitsPerBlock+int64(u)] {
						changed = true
						break
					}
				}
				win := buf[w : w+s.window]
				if !changed || IsZero(win) {
					continue
				}
				t0 := time.Now()
				sha := Sum(win)
				s.cpu += time.Since(t0)
				s.cpuBytes += int64(len(win))
				s.store(sha, win)
				packs[s.pack[sha]] = true
				if s.window < BlockSize {
					s.metaTotal += 32 + 16 // a sha and a location per window in the map
				}
				s.ampBytes += s.fetch[sha] * int64(s.window/UnitSize)
				s.ampUnits += int64(s.window / UnitSize)
			}
			s.readBlocks++
			if s.window == BlockSize {
				s.gets++
			} else {
				s.gets += len(packs) // the map names each window's location
			}
		}
		return
	}
	var nonzero []int64
	for _, blk := range blocks {
		if err := read(blk*BlockSize, buf); err != nil {
			t.Fatal(err)
		}
		if !IsZero(buf) {
			nonzero = append(nonzero, blk)
		}
	}
	t0 := time.Now()
	plan, err := PlanChunks(ChunkPlanIn{
		Blocks: nonzero, Read: read, Dirty: func(u int64) bool { return dirty[u] }, Files: files, CDC: s.cdc,
		New: func(idx int, sha SHA, raw []byte) error {
			s.cpuBytes += int64(len(raw))
			s.store(sha, raw)
			return nil
		},
	})
	s.cpu += time.Since(t0)
	if err != nil {
		t.Fatal(err)
	}
	s.flushFrame()
	for _, b := range plan.Blocks {
		rec := Recipe{}
		ci := map[int]uint32{}
		for _, sp := range b.Spans {
			c := plan.Chunks[sp.Chunk]
			if _, ok := ci[sp.Chunk]; !ok {
				ci[sp.Chunk] = uint32(len(rec.Chunks))
				var pk SHA
				p := s.pack[c.Sha]
				pk[0], pk[1], pk[2] = byte(p), byte(p>>8), byte(p>>16)
				rec.Chunks = append(rec.Chunks, ChunkRef{Sha: c.Sha, Pack: pk, Off: uint64(p), Stored: uint32(max(s.fetch[c.Sha], 1)), Raw: c.Raw})
			}
			rec.Spans = append(rec.Spans, RecipeSpan{Off: sp.Off, Len: sp.Len, Chunk: ci[sp.Chunk], ChunkOff: sp.ChunkOff})
			s.ampBytes += s.fetch[c.Sha] * int64((sp.Len+UnitSize-1)/UnitSize)
			s.ampUnits += int64((sp.Len + UnitSize - 1) / UnitSize)
		}
		enc := Encode(EncodeRecipe(&rec))
		s.metaTotal += int64(len(enc))
		s.objs++ // the recipe PUT
		// A cold read: the recipe, then the chunks, adjacent ones together.
		// Chunk offsets inside a pack are not simulated, so every chunk of a
		// pack is taken to be adjacent: a lower bound for packs, an upper
		// bound for nothing.
		s.gets += 1 + len(rec.Packs())
		s.readBlocks++
	}
}

func studyFiles(t *testing.T, path string) []FileExtents {
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var out []FileExtents
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1<<20), 64<<20)
	for sc.Scan() {
		var r struct {
			Ino uint64     `json:"ino"`
			Ext [][]uint64 `json:"ext"`
		}
		if err := json.Unmarshal(sc.Bytes(), &r); err != nil {
			t.Fatal(err)
		}
		fe := FileExtents{Ino: r.Ino}
		for _, e := range r.Ext {
			fe.Extents = append(fe.Extents, Extent{FileOff: e[0], ImageOff: e[1], Len: e[2]})
		}
		out = append(out, fe)
	}
	return out
}

func studyJournal(t *testing.T, path string) map[int64]bool {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	out := map[int64]bool{}
	for i, w := range strings.Fields(string(b)) {
		if i == 0 {
			continue // the journal superblock stays
		}
		if v, err := strconv.ParseInt(w, 10, 64); err == nil {
			out[v] = true
		}
	}
	return out
}

// studyDirty returns the units of img that differ from empty, and the blocks
// that hold them.
func studyDirty(t *testing.T, img, empty *os.File) (map[int64]bool, []int64) {
	cand := map[int64]bool{}
	for _, f := range []*os.File{img, empty} {
		st, _ := f.Stat()
		for off := int64(0); off < st.Size(); {
			d, err := unix.Seek(int(f.Fd()), off, unix.SEEK_DATA)
			if err != nil {
				break
			}
			h, err := unix.Seek(int(f.Fd()), d, unix.SEEK_HOLE)
			if err != nil {
				h = st.Size()
			}
			for b := d / BlockSize; b*BlockSize < h; b++ {
				cand[b] = true
			}
			off = h
		}
	}
	a, b := make([]byte, BlockSize), make([]byte, BlockSize)
	dirty := map[int64]bool{}
	var blocks []int64
	for blk := range cand {
		if _, err := img.ReadAt(a, blk*BlockSize); err != nil && err != io.EOF {
			t.Fatal(err)
		}
		if _, err := empty.ReadAt(b, blk*BlockSize); err != nil && err != io.EOF {
			t.Fatal(err)
		}
		any := false
		for u := 0; u < unitsPerBlock; u++ {
			x, y := a[u*UnitSize:(u+1)*UnitSize], b[u*UnitSize:(u+1)*UnitSize]
			if string(x) != string(y) {
				dirty[blk*unitsPerBlock+int64(u)] = true
				any = true
			}
		}
		if any {
			blocks = append(blocks, blk)
		}
	}
	sort.Slice(blocks, func(i, j int) bool { return blocks[i] < blocks[j] })
	return dirty, blocks
}
