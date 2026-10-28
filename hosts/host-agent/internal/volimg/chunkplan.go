package volimg

import (
	"context"
	"errors"
	"fmt"
	"io"
	"sort"
)

// The format 2 commit planner: which chunks make up each changed block.
//
// Every 4 KiB unit of a changed block gets exactly one source, in this order:
//
//  1. File data. Each changed regular file's units that changed are read in
//     file order and cut with FastCDC, across 1 MiB block boundaries, so the
//     same file content cuts into the same chunks in any image. A chunk that
//     spans several image extents is referenced by a span for each.
//  2. Unchanged units of a block whose base is chunked: the base recipe's
//     spans for them, as they are (nothing is read or stored again).
//  3. Everything else that is not zero (ext4 metadata, a file that did not
//     report extents): pieces of the units' bytes, cut at 64 KiB-aligned
//     image offsets, so identical metadata regions make identical pieces.
//
// Zero units get no span. The planner only reads the image; the writer
// (chunkwrite.go) decides where each new chunk is stored.

// UnitSize is the planner's unit: the ext4 block.
const UnitSize = FSBlockSize

const (
	unitsPerBlock = BlockSize / UnitSize
	// PieceSize aligns and bounds a metadata piece.
	PieceSize     = 64 << 10
	unitsPerPiece = PieceSize / UnitSize
	// maxInheritPacks: a base recipe already spread over more packs than
	// this is not sliced further; its unchanged units are stored again as
	// pieces, so a cold read of a block stays a few requests.
	maxInheritPacks = 16
	// baseAhead bounds the base recipes a plan fetches at once. One at a
	// time, a commit of many partly rewritten blocks waits a store round
	// trip per block before it reads a byte of the next.
	baseAhead = 32
)

// FileExtents is one regular file's data: its extents (file offset, image
// offset, length), in any order.
type FileExtents struct {
	Ino     uint64
	Extents []Extent
}

// ChunkPlanIn is what the planner needs about one commit.
type ChunkPlanIn struct {
	// Blocks are the changed blocks that are not all zero.
	Blocks []int64
	// Read reads the new image.
	Read func(off int64, p []byte) error
	// Dirty reports a unit the commit changed (written or zeroed). Units of
	// a changed block it does not report are the base's.
	Dirty func(unit int64) bool
	// Base returns the recipe the base image stores block blk with, or nil
	// when the base block is not chunked (format 1, or a hole). It is
	// called from several goroutines at once (baseAhead).
	Base func(blk int64) (*Recipe, error)
	// Files are the commit's changed regular files.
	Files []FileExtents
	// CDC cuts file data (FileCDC when nil).
	CDC *Chunker
	// New receives each new chunk once, in the order the plan first uses it
	// (raw is only valid during the call). An error stops the plan.
	New func(idx int, sha SHA, raw []byte) error
}

// PlanChunk is one chunk a plan uses. A chunk from a base recipe has Ref
// (Inherited); a new one has Src, the image ranges whose bytes it is, in
// order, so its bytes can be read again.
type PlanChunk struct {
	Sha       SHA
	Raw       uint32
	Inherited bool
	Ref       ChunkRef
	Src       []Extent
}

// PlanSpan is a RecipeSpan whose Chunk indexes Plan.Chunks.
type PlanSpan struct {
	Off, Len uint32
	Chunk    int
	ChunkOff uint32
}

// PlannedBlock is one block's spans, sorted and merged.
type PlannedBlock struct {
	Blk   int64
	Spans []PlanSpan
}

// ChunkPlanStats describes what a plan read and cut.
type ChunkPlanStats struct {
	FileBytes, InheritedBytes, PieceBytes int64
	FileChunks, Pieces                    int
	Inherited                             int
}

// ChunkPlan is a commit's chunking.
type ChunkPlan struct {
	Chunks []PlanChunk
	Blocks []PlannedBlock
	Stats  ChunkPlanStats
}

type planner struct {
	in      ChunkPlanIn
	cdc     *Chunker
	blocks  map[int64]*planBlock
	byS     map[SHA]int
	plan    *ChunkPlan
	readBuf []byte
}

type planBlock struct {
	covered [unitsPerBlock / 64]uint64
	spans   []PlanSpan
}

func (b *planBlock) isCovered(u int) bool { return b.covered[u/64]&(1<<(u%64)) != 0 }
func (b *planBlock) cover(u int)          { b.covered[u/64] |= 1 << (u % 64) }

// PlanChunks plans one commit.
func PlanChunks(in ChunkPlanIn) (*ChunkPlan, error) {
	if in.Read == nil || in.Dirty == nil {
		return nil, errors.New("volimg: plan needs Read and Dirty")
	}
	p := &planner{in: in, cdc: in.CDC, blocks: make(map[int64]*planBlock, len(in.Blocks)), byS: map[SHA]int{}, plan: &ChunkPlan{}}
	if p.cdc == nil {
		p.cdc = NewChunker(FileCDC)
	}
	for _, b := range in.Blocks {
		p.blocks[b] = &planBlock{}
	}
	if err := p.files(); err != nil {
		return nil, err
	}
	blocks := append([]int64(nil), in.Blocks...)
	sort.Slice(blocks, func(i, j int) bool { return blocks[i] < blocks[j] })
	// Only a block with unchanged units it has no source for needs its
	// base; files() covered what it will, and each block's own inherit and
	// pieces change nothing of another's.
	todo := make([][]unitRun, len(blocks))
	var want []int
	if in.Base != nil {
		for i, blk := range blocks {
			if todo[i] = p.unchanged(blk); len(todo[i]) > 0 {
				want = append(want, i)
			}
		}
	}
	nextBase, stop := readAhead(context.Background(), want, baseAhead, func(_ context.Context, i int) (*Recipe, error) {
		return in.Base(blocks[i])
	})
	defer stop()
	for i, blk := range blocks {
		if len(todo[i]) > 0 {
			rec, err := nextBase()
			if err != nil {
				return nil, fmt.Errorf("base recipe of block %d: %w", blk, err)
			}
			p.inherit(blk, todo[i], rec)
		}
		if err := p.pieces(blk); err != nil {
			return nil, err
		}
	}
	for _, blk := range blocks {
		pb := p.blocks[blk]
		p.plan.Blocks = append(p.plan.Blocks, PlannedBlock{Blk: blk, Spans: mergeSpans(pb.spans)})
	}
	return p.plan, nil
}

// eligible: a unit of a changed block that changed and has no source yet.
func (p *planner) eligible(u int64) (*planBlock, int, bool) {
	pb := p.blocks[u/unitsPerBlock]
	if pb == nil {
		return nil, 0, false
	}
	i := int(u % unitsPerBlock)
	if pb.isCovered(i) || !p.in.Dirty(u) {
		return nil, 0, false
	}
	return pb, i, true
}

// unitRun is n consecutive image units starting at u.
type unitRun struct{ u, n int64 }

// files cuts the changed units of every changed file.
func (p *planner) files() error {
	files := append([]FileExtents(nil), p.in.Files...)
	sort.SliceStable(files, func(i, j int) bool { return files[i].Ino < files[j].Ino })
	var lastIno uint64
	for fi, f := range files {
		if fi > 0 && f.Ino == lastIno && f.Ino != 0 {
			continue // a hard link: the same data
		}
		lastIno = f.Ino
		ex := append([]Extent(nil), f.Extents...)
		sort.Slice(ex, func(i, j int) bool { return ex[i].FileOff < ex[j].FileOff })
		var stream []unitRun
		nextFileU := int64(-1)
		flush := func() error {
			if len(stream) == 0 {
				return nil
			}
			s := stream
			stream = nil
			return p.cutStream(s)
		}
		for _, e := range ex {
			if e.Len == 0 || e.FileOff%UnitSize != 0 || e.ImageOff%UnitSize != 0 {
				if err := flush(); err != nil {
					return err
				}
				nextFileU = -1
				continue
			}
			fu := int64(e.FileOff / UnitSize)
			iu := int64(e.ImageOff / UnitSize)
			n := int64((e.Len + UnitSize - 1) / UnitSize)
			for k := int64(0); k < n; k++ {
				pb, i, ok := p.eligible(iu + k)
				if !ok || fu+k != nextFileU && nextFileU >= 0 {
					if err := flush(); err != nil {
						return err
					}
				}
				if !ok {
					nextFileU = -1
					continue
				}
				pb.cover(i) // claimed now: a unit two files report goes to the first
				if l := len(stream); l > 0 && stream[l-1].u+stream[l-1].n == iu+k {
					stream[l-1].n++
				} else {
					stream = append(stream, unitRun{u: iu + k, n: 1})
				}
				nextFileU = fu + k + 1
			}
		}
		if err := flush(); err != nil {
			return err
		}
	}
	return nil
}

// runReader reads the image bytes of a list of unit runs in order.
type runReader struct {
	p    *planner
	runs []unitRun
	i    int
	off  int64 // within runs[i], in bytes
}

func (r *runReader) Read(b []byte) (int, error) {
	for r.i < len(r.runs) && r.off >= r.runs[r.i].n*UnitSize {
		r.i++
		r.off = 0
	}
	if r.i >= len(r.runs) {
		return 0, io.EOF
	}
	run := r.runs[r.i]
	n := min(int64(len(b)), run.n*UnitSize-r.off)
	if err := r.p.in.Read(run.u*UnitSize+r.off, b[:n]); err != nil {
		return 0, err
	}
	r.off += n
	return int(n), nil
}

// cutStream chunks one file stream and lays the chunks onto the image.
func (p *planner) cutStream(runs []unitRun) error {
	var pos int64 // stream offset of the next chunk
	return p.cdc.Stream(&runReader{p: p, runs: runs}, func(c []byte) error {
		src := streamExtents(runs, pos, int64(len(c)))
		idx, err := p.chunk(c, src)
		if err != nil {
			return err
		}
		p.plan.Stats.FileBytes += int64(len(c))
		p.plan.Stats.FileChunks++
		var at uint32
		for _, x := range src {
			p.layout(int64(x.ImageOff), int64(x.Len), idx, at)
			at += uint32(x.Len)
		}
		pos += int64(len(c))
		return nil
	})
}

// streamExtents maps stream bytes [pos, pos+n) back onto image ranges.
func streamExtents(runs []unitRun, pos, n int64) []Extent {
	var out []Extent
	var base int64
	for _, r := range runs {
		rlen := r.n * UnitSize
		if pos < base+rlen && pos+n > base {
			lo := max(pos, base)
			hi := min(pos+n, base+rlen)
			img := r.u*UnitSize + (lo - base)
			if l := len(out); l > 0 && int64(out[l-1].ImageOff+out[l-1].Len) == img {
				out[l-1].Len += uint64(hi - lo)
			} else {
				out = append(out, Extent{ImageOff: uint64(img), Len: uint64(hi - lo)})
			}
		}
		base += rlen
		if base >= pos+n {
			break
		}
	}
	return out
}

// chunk registers a new chunk (or finds it in the plan) and returns its index.
func (p *planner) chunk(raw []byte, src []Extent) (int, error) {
	sha := Sum(raw)
	if i, ok := p.byS[sha]; ok {
		return i, nil
	}
	i := len(p.plan.Chunks)
	p.plan.Chunks = append(p.plan.Chunks, PlanChunk{Sha: sha, Raw: uint32(len(raw)), Src: src})
	p.byS[sha] = i
	if p.in.New != nil {
		if err := p.in.New(i, sha, raw); err != nil {
			return 0, err
		}
	}
	return i, nil
}

// layout adds spans for image bytes [off, off+n) that are chunk idx's bytes
// from chunkOff on, split at block boundaries.
func (p *planner) layout(off, n int64, idx int, chunkOff uint32) {
	for n > 0 {
		blk := off / BlockSize
		in := off % BlockSize
		l := min(n, BlockSize-in)
		if pb := p.blocks[blk]; pb != nil {
			pb.spans = append(pb.spans, PlanSpan{Off: uint32(in), Len: uint32(l), Chunk: idx, ChunkOff: chunkOff})
		}
		off += l
		n -= l
		chunkOff += uint32(l)
	}
}

// unchanged lists the unchanged, uncovered units of blk.
func (p *planner) unchanged(blk int64) []unitRun {
	pb := p.blocks[blk]
	var todo []unitRun
	for i := 0; i < unitsPerBlock; i++ {
		u := blk*unitsPerBlock + int64(i)
		if pb.isCovered(i) || p.in.Dirty(u) {
			continue
		}
		if l := len(todo); l > 0 && todo[l-1].u+todo[l-1].n == u {
			todo[l-1].n++
		} else {
			todo = append(todo, unitRun{u: u, n: 1})
		}
	}
	return todo
}

// inherit gives the units in todo, the unchanged ones of blk, their spans in
// rec, the base recipe of blk.
func (p *planner) inherit(blk int64, todo []unitRun, rec *Recipe) {
	if rec == nil || len(rec.Packs()) > maxInheritPacks {
		return
	}
	pb := p.blocks[blk]
	ci := make([]int, len(rec.Chunks))
	for i := range ci {
		ci[i] = -1
	}
	for _, r := range todo {
		lo := uint32((r.u - blk*unitsPerBlock) * UnitSize)
		hi := lo + uint32(r.n*UnitSize)
		for i := lo / UnitSize; i < hi/UnitSize; i++ {
			pb.cover(int(i))
		}
		// Spans are sorted: find the first that ends past lo.
		j := sort.Search(len(rec.Spans), func(j int) bool { return rec.Spans[j].Off+rec.Spans[j].Len > lo })
		for ; j < len(rec.Spans) && rec.Spans[j].Off < hi; j++ {
			s := rec.Spans[j]
			a, b := max(s.Off, lo), min(s.Off+s.Len, hi)
			if ci[s.Chunk] < 0 {
				ci[s.Chunk] = p.inheritChunk(rec.Chunks[s.Chunk])
			}
			pb.spans = append(pb.spans, PlanSpan{Off: a, Len: b - a, Chunk: ci[s.Chunk], ChunkOff: s.ChunkOff + (a - s.Off)})
			p.plan.Stats.InheritedBytes += int64(b - a)
		}
	}
}

func (p *planner) inheritChunk(ref ChunkRef) int {
	if i, ok := p.byS[ref.Sha]; ok {
		return i // the same bytes, cut again this commit: either copy serves
	}
	i := len(p.plan.Chunks)
	p.plan.Chunks = append(p.plan.Chunks, PlanChunk{Sha: ref.Sha, Raw: ref.Raw, Inherited: true, Ref: ref})
	p.byS[ref.Sha] = i
	p.plan.Stats.Inherited++
	return i
}

// pieces stores the rest of blk's non-zero units, 64 KiB window by window.
func (p *planner) pieces(blk int64) error {
	pb := p.blocks[blk]
	if cap(p.readBuf) < PieceSize {
		p.readBuf = make([]byte, PieceSize)
	}
	buf := p.readBuf[:PieceSize]
	for w := 0; w < unitsPerBlock; w += unitsPerPiece {
		any := false
		for i := w; i < w+unitsPerPiece; i++ {
			if !pb.isCovered(i) {
				any = true
				break
			}
		}
		if !any {
			continue
		}
		woff := blk*BlockSize + int64(w)*UnitSize
		if err := p.in.Read(woff, buf); err != nil {
			return err
		}
		start := -1
		emit := func(end int) error {
			if start < 0 {
				return nil
			}
			raw := buf[(start-w)*UnitSize : (end-w)*UnitSize]
			src := []Extent{{ImageOff: uint64(woff + int64(start-w)*UnitSize), Len: uint64(len(raw))}}
			idx, err := p.chunk(raw, src)
			if err != nil {
				return err
			}
			pb.spans = append(pb.spans, PlanSpan{Off: uint32(start * UnitSize), Len: uint32(len(raw)), Chunk: idx})
			p.plan.Stats.PieceBytes += int64(len(raw))
			p.plan.Stats.Pieces++
			start = -1
			return nil
		}
		for i := w; i < w+unitsPerPiece; i++ {
			u := buf[(i-w)*UnitSize : (i-w+1)*UnitSize]
			if pb.isCovered(i) || IsZero(u) {
				if err := emit(i); err != nil {
					return err
				}
				continue
			}
			pb.cover(i)
			if start < 0 {
				start = i
			}
		}
		if err := emit(w + unitsPerPiece); err != nil {
			return err
		}
	}
	return nil
}

// mergeSpans sorts spans and joins neighbours that continue the same chunk.
func mergeSpans(in []PlanSpan) []PlanSpan {
	sort.Slice(in, func(i, j int) bool { return in[i].Off < in[j].Off })
	var out []PlanSpan
	for _, s := range in {
		if l := len(out); l > 0 {
			last := &out[l-1]
			if last.Chunk == s.Chunk && last.Off+last.Len == s.Off && last.ChunkOff+last.Len == s.ChunkOff {
				last.Len += s.Len
				continue
			}
		}
		out = append(out, s)
	}
	return out
}

func (s ChunkPlanStats) String() string {
	return fmt.Sprintf("file=%dB/%d inherited=%dB/%d pieces=%dB/%d", s.FileBytes, s.FileChunks, s.InheritedBytes, s.Inherited, s.PieceBytes, s.Pieces)
}
