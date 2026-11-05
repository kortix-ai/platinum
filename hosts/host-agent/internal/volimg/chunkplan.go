package volimg

import (
	"context"
	"errors"
	"fmt"
	"io"
	"runtime"
	"sort"
	"sync"
	"sync/atomic"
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
	// Read reads the new image. It is called from several goroutines at
	// once (planWorkers).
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
	// (raw is only valid during the call), on PlanChunks' goroutine. An
	// error stops the plan.
	New func(idx int, sha SHA, raw []byte) error
	// Ctx stops the plan once it is done (none when nil): its error is the
	// plan's, at the next segment laid out at the latest.
	Ctx context.Context
	// Whole (format 3): every block is one chunk, the whole block, in
	// ascending block order; Files, Base and CDC are not used.
	Whole bool
	// Progress is called once per segment laid out, on PlanChunks'
	// goroutine (optional). A plan whose chunks are all stored already (a
	// retry) calls New for none of them and stores nothing, so this is how
	// a watchdog tells it from a stuck one: a read or a New that never
	// returns stops the calls.
	Progress func()
	// SplitSpans bounds the spans the plan adds to its blocks' recipes by
	// cutting git packs with their ofs-delta distances out of the chunks
	// (planSplitSpans when 0, none when negative). Every span is held until
	// the write ends.
	SplitSpans int64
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

// The plan runs as a pipeline. One goroutine walks the commit in plan order
// (files, then blocks) and decides what each job reads: a file stream's
// units, or a block's units nothing else covers. Each job reads, cuts and
// hashes on its own goroutine, a bounded number ahead. PlanChunks' own
// goroutine takes the jobs' chunks back in plan order and does everything
// that depends on order: it numbers chunks, finds repeats, calls New and
// lays out spans. So the plan, and the New calls, are those of reading the
// commit front to back on one goroutine; only the reading and hashing
// overlap, with each other and with New (which waits on the catalog and on
// uploads). Every goroutine the plan starts turns a panic into the plan's
// error, as the serial planner's caller (vold's runCommit) did for it: a
// guest-written image fails its commit, never the process.

const (
	// planSegBytes: a job hands its chunks back in segments of about this
	// many bytes, so a large file is hashed by several workers at once.
	planSegBytes = 1 << 20
	// planSegsAhead bounds the segments a job cuts past the one PlanChunks
	// is laying out.
	planSegsAhead = 2
	// streamPiece and streamAhead: a file stream is read in pieces, this
	// many at once, so one large fragmented file still keeps several reads
	// in flight.
	streamPiece = 512 << 10
	streamAhead = 4
	// planWorkersMax bounds a plan's workers (and so its jobs ahead) on a
	// large host: past this the plan waits on New, not on reads or hashes.
	planWorkersMax = 16
	// planSplitSpans bounds the spans one plan adds by cutting git packs with
	// their distances out: planSpanBytes each, held with the plan, so a
	// commit of many GiB of packs holds tens of MB for them and cuts the
	// rest of its packs with the distances in.
	planSplitSpans = 2 << 20
	// planSpanBytes is what a span a plan lays out holds until the write ends
	// (its PlanSpan and its place in the recipe being built).
	planSpanBytes = 40
)

// planExtra counts, host-wide, the workers plans run past their first.
// Every plan gets one, as the serial planner had; the rest come out of a
// budget of GOMAXPROCS, so many mounts committing at once (a mass stop)
// share the cores and buffers instead of each taking planWorkersMax.
var planExtra atomic.Int64

// planWorkers is how many hashers a plan runs, and so how many jobs (each
// reading and cutting on its own goroutine) it keeps in flight: workers+2.
// Each job holds up to planSegsAhead+2 segments and streamAhead+1 pieces,
// about 8 MiB: 80 MiB at the bound, about what the writer's batch and pack
// uploads hold, and 24 MiB for a plan that got no extra worker. release
// gives the extra workers back.
func planWorkers() (workers int, release func()) {
	procs := int64(max(runtime.GOMAXPROCS(0), 1))
	want := min(procs, planWorkersMax) - 1
	var got int64
	for want > 0 {
		cur := planExtra.Load()
		got = min(want, procs-cur)
		if got <= 0 {
			got = 0
			break
		}
		if planExtra.CompareAndSwap(cur, cur+got) {
			break
		}
	}
	return 1 + int(got), func() { planExtra.Add(-got) }
}

type planner struct {
	in       ChunkPlanIn
	cdc      *Chunker
	blocks   map[int64]*planBlock
	byS      map[SHA]int
	plan     *ChunkPlan
	hashq    chan *planSeg
	segBuf   sync.Pool // *[]byte
	pieceBuf sync.Pool // *streamBuf
	cdcBuf   sync.Pool // *[]byte, the chunker's working buffer
	// splitLeft is how many spans the plan may still add by taking git pack
	// distances out of chunks (packentry.go).
	splitLeft atomic.Int64
}

type planBlock struct {
	// covered is the producer's alone: the units of the block a source
	// was found for.
	covered planCover
	// spans is PlanChunks' goroutine's alone.
	spans []PlanSpan
}

type planCover [unitsPerBlock / 64]uint64

func (c *planCover) isCovered(u int) bool { return c[u/64]&(1<<(u%64)) != 0 }
func (c *planCover) cover(u int)          { c[u/64] |= 1 << (u % 64) }

// planJob is one stretch of the plan, in plan order: a file stream, or a
// block's inherited spans and pieces.
type planJob struct {
	err  error // the plan stops here
	segs chan *planSeg
	// A block job: inherit gives blk its todo units from rec first.
	block bool
	blk   int64
	todo  []unitRun
	rec   *Recipe
}

// planSeg is some of a job's chunks: their bytes back to back in buf.
type planSeg struct {
	buf   []byte
	items []planItem
	err   error         // after the items: the job stopped here
	done  chan struct{} // closed once the items are hashed
	bufp  *[]byte
}

type planItem struct {
	off, n int
	sha    SHA
	src    []Extent
	piece  bool
	at     uint32 // a piece's offset in its block
}

func (s *planSeg) add(raw []byte, it planItem) {
	it.off, it.n = len(s.buf), len(raw)
	s.buf = append(s.buf, raw...)
	s.items = append(s.items, it)
}

func (s *planSeg) hash() {
	for i := range s.items {
		it := &s.items[i]
		it.sha = Sum(s.buf[it.off : it.off+it.n])
	}
}

func (p *planner) newSeg() *planSeg {
	bp, _ := p.segBuf.Get().(*[]byte)
	if bp == nil {
		b := make([]byte, 0, planSegBytes+p.cdc.p.Max)
		bp = &b
	}
	return &planSeg{buf: (*bp)[:0], bufp: bp}
}

func (p *planner) freeSeg(s *planSeg) {
	*s.bufp = s.buf[:0]
	p.segBuf.Put(s.bufp)
}

// PlanChunks plans one commit.
func PlanChunks(in ChunkPlanIn) (*ChunkPlan, error) {
	if in.Read == nil || in.Dirty == nil {
		return nil, errors.New("volimg: plan needs Read and Dirty")
	}
	if in.Whole {
		return planWhole(in)
	}
	p := &planner{in: in, cdc: in.CDC, blocks: make(map[int64]*planBlock, len(in.Blocks)), byS: map[SHA]int{}, plan: &ChunkPlan{}}
	if p.cdc == nil {
		p.cdc = NewChunker(FileCDC)
	}
	switch {
	case in.SplitSpans == 0:
		p.splitLeft.Store(planSplitSpans)
	case in.SplitSpans > 0:
		p.splitLeft.Store(in.SplitSpans)
	}
	for _, b := range in.Blocks {
		p.blocks[b] = &planBlock{}
	}
	parent := in.Ctx
	if parent == nil {
		parent = context.Background()
	}
	workers, release := planWorkers()
	ctx, cancel := context.WithCancel(parent)
	var wg sync.WaitGroup
	// Deferred: a panic in lay (New, inherit) still stops and waits for
	// every goroutine, so none outlives the plan with its buffers.
	defer func() { cancel(); wg.Wait(); release() }()
	p.hashq = make(chan *planSeg, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-ctx.Done():
					return
				case s := <-p.hashq:
					if err := Safely(func() error { s.hash(); return nil }); err != nil {
						s.items, s.err = nil, err
					}
					close(s.done)
				}
			}
		}()
	}
	jobs := make(chan *planJob, workers)
	wg.Add(1)
	go func() {
		defer wg.Done()
		defer close(jobs)
		if err := Safely(func() error { p.produce(ctx, &wg, jobs); return nil }); err != nil {
			select {
			case jobs <- &planJob{err: err}:
			case <-ctx.Done():
			}
		}
	}()
	err := p.lay(ctx, jobs)
	if err != nil {
		return nil, err
	}
	blocks := append([]int64(nil), in.Blocks...)
	sort.Slice(blocks, func(i, j int) bool { return blocks[i] < blocks[j] })
	for _, blk := range blocks {
		pb := p.blocks[blk]
		p.plan.Blocks = append(p.plan.Blocks, PlannedBlock{Blk: blk, Spans: mergeSpans(pb.spans)})
	}
	return p.plan, nil
}

// lay takes the jobs' chunks back in plan order (PlanChunks' goroutine).
// It waits on ctx as well as on the jobs: once ctx is done the hashers stop,
// and a segment queued to none of them never comes back hashed.
func (p *planner) lay(ctx context.Context, jobs <-chan *planJob) error {
	for {
		var j *planJob
		var ok bool
		select {
		case j, ok = <-jobs:
		case <-ctx.Done():
			return ctx.Err()
		}
		if !ok {
			// A producer stopped by ctx closes jobs too: that end is ctx's
			// error, not a finished plan.
			return ctx.Err()
		}
		if j.err != nil {
			return j.err
		}
		if j.block && len(j.todo) > 0 {
			p.inherit(j.blk, j.todo, j.rec)
		}
		if err := p.laySegs(ctx, j); err != nil {
			return err
		}
	}
}

// laySegs lays out one job's segments, in order.
func (p *planner) laySegs(ctx context.Context, j *planJob) error {
	for {
		var s *planSeg
		var ok bool
		select {
		case s, ok = <-j.segs:
		case <-ctx.Done():
			return ctx.Err()
		}
		if !ok {
			return ctx.Err() // a job stopped by ctx closes its segs without its error
		}
		if s.done != nil {
			select {
			case <-s.done:
			case <-ctx.Done():
				return ctx.Err() // a hasher may still hold s: it is not freed
			}
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		for _, it := range s.items {
			raw := s.buf[it.off : it.off+it.n]
			idx, err := p.chunk(it.sha, raw, it.src)
			if err != nil {
				return err
			}
			if it.piece {
				pb := p.blocks[j.blk]
				pb.spans = append(pb.spans, PlanSpan{Off: it.at, Len: uint32(it.n), Chunk: idx})
				p.plan.Stats.PieceBytes += int64(it.n)
				p.plan.Stats.Pieces++
				continue
			}
			p.plan.Stats.FileBytes += int64(it.n)
			p.plan.Stats.FileChunks++
			var at uint32
			for _, x := range it.src {
				p.layout(int64(x.ImageOff), int64(x.Len), idx, at)
				at += uint32(x.Len)
			}
		}
		err := s.err
		p.freeSeg(s)
		if err != nil {
			return err
		}
		if p.in.Progress != nil {
			p.in.Progress()
		}
	}
}

// produce walks the commit in plan order and starts its jobs, at most a
// channel's worth ahead of lay.
func (p *planner) produce(ctx context.Context, wg *sync.WaitGroup, jobs chan<- *planJob) {
	send := func(j *planJob, run func(*planJob)) bool {
		if run != nil {
			j.segs = make(chan *planSeg, planSegsAhead)
			wg.Add(1)
			go func() {
				defer wg.Done()
				defer close(j.segs)
				if err := Safely(func() error { run(j); return nil }); err != nil {
					s := p.newSeg()
					s.err = err
					p.emit(ctx, j, s)
				}
			}()
		}
		select {
		case jobs <- j:
			return j.err == nil
		case <-ctx.Done():
			return false
		}
	}
	if !p.files(func(runs []unitRun) bool {
		return send(&planJob{}, func(j *planJob) { p.cutStream(ctx, j, runs) })
	}) {
		return
	}
	blocks := append([]int64(nil), p.in.Blocks...)
	sort.Slice(blocks, func(i, j int) bool { return blocks[i] < blocks[j] })
	// Only a block with unchanged units it has no source for needs its
	// base; files() covered what it will, and each block's own inherit and
	// pieces change nothing of another's.
	todo := make([][]unitRun, len(blocks))
	var want []int
	if p.in.Base != nil {
		for i, blk := range blocks {
			if todo[i] = p.unchanged(blk); len(todo[i]) > 0 {
				want = append(want, i)
			}
		}
	}
	nextBase, stop := readAhead(ctx, want, baseAhead, func(_ context.Context, i int) (*Recipe, error) {
		return p.in.Base(blocks[i])
	})
	defer stop()
	for i, blk := range blocks {
		j := &planJob{block: true, blk: blk, todo: todo[i]}
		cov := p.blocks[blk].covered
		if len(todo[i]) > 0 {
			rec, err := nextBase()
			if err != nil {
				send(&planJob{err: fmt.Errorf("base recipe of block %d: %w", blk, err)}, nil)
				return
			}
			j.rec = rec
			if inheritable(rec) {
				for _, r := range todo[i] {
					for u := r.u; u < r.u+r.n; u++ {
						cov.cover(int(u - blk*unitsPerBlock))
					}
				}
			}
		}
		if !send(j, func(j *planJob) { p.pieces(ctx, j, cov) }) {
			return
		}
	}
}

// emit hands a job's segment to the hashers and to lay; false when the
// plan stopped. A segment goes to the hashers once: a stopped plan can emit
// the same segment again (its error), and a second done channel under a
// hasher still working on the first closed it twice.
func (p *planner) emit(ctx context.Context, j *planJob, s *planSeg) bool {
	if len(s.items) > 0 && s.done == nil {
		s.done = make(chan struct{})
		select {
		case p.hashq <- s:
		case <-ctx.Done():
			s.done = nil // never queued: no hasher holds it
			return false
		}
	}
	select {
	case j.segs <- s:
		return true
	case <-ctx.Done():
		return false
	}
}

// eligible: a unit of a changed block that changed and has no source yet.
func (p *planner) eligible(u int64) (*planBlock, int, bool) {
	pb := p.blocks[u/unitsPerBlock]
	if pb == nil {
		return nil, 0, false
	}
	i := int(u % unitsPerBlock)
	if pb.covered.isCovered(i) || !p.in.Dirty(u) {
		return nil, 0, false
	}
	return pb, i, true
}

// unitRun is n consecutive image units starting at u.
type unitRun struct{ u, n int64 }

// files finds the changed units of every changed file, stream by stream,
// and hands each stream to cut; false from cut stops it.
func (p *planner) files(cut func([]unitRun) bool) bool {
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
		flush := func() bool {
			if len(stream) == 0 {
				return true
			}
			s := stream
			stream = nil
			return cut(s)
		}
		for _, e := range ex {
			if e.Len == 0 || e.FileOff%UnitSize != 0 || e.ImageOff%UnitSize != 0 {
				if !flush() {
					return false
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
					if !flush() {
						return false
					}
				}
				if !ok {
					nextFileU = -1
					continue
				}
				pb.covered.cover(i) // claimed now: a unit two files report goes to the first
				if l := len(stream); l > 0 && stream[l-1].u+stream[l-1].n == iu+k {
					stream[l-1].n++
				} else {
					stream = append(stream, unitRun{u: iu + k, n: 1})
				}
				nextFileU = fu + k + 1
			}
		}
		if !flush() {
			return false
		}
	}
	return true
}

// streamMap maps a stream's bytes onto the image: start[i] is the stream
// offset of runs[i].
type streamMap struct {
	runs  []unitRun
	start []int64
	size  int64
}

func newStreamMap(runs []unitRun) *streamMap {
	m := &streamMap{runs: runs, start: make([]int64, len(runs))}
	for i, r := range runs {
		m.start[i] = m.size
		m.size += r.n * UnitSize
	}
	return m
}

// run is the index of the run that holds stream offset pos.
func (m *streamMap) run(pos int64) int {
	return sort.Search(len(m.runs), func(i int) bool { return m.start[i]+m.runs[i].n*UnitSize > pos })
}

// read reads stream bytes [pos, pos+len(b)).
func (m *streamMap) read(read func(int64, []byte) error, pos int64, b []byte) error {
	for i := m.run(pos); len(b) > 0; i++ {
		in := pos - m.start[i]
		n := min(int64(len(b)), m.runs[i].n*UnitSize-in)
		if err := read(m.runs[i].u*UnitSize+in, b[:n]); err != nil {
			return err
		}
		b = b[n:]
		pos += n
	}
	return nil
}

// extents maps stream bytes [pos, pos+n) back onto image ranges.
func (m *streamMap) extents(pos, n int64) []Extent {
	var out []Extent
	for i := m.run(pos); i < len(m.runs) && m.start[i] < pos+n; i++ {
		r, base := m.runs[i], m.start[i]
		lo := max(pos, base)
		hi := min(pos+n, base+r.n*UnitSize)
		img := r.u*UnitSize + (lo - base)
		if l := len(out); l > 0 && int64(out[l-1].ImageOff+out[l-1].Len) == img {
			out[l-1].Len += uint64(hi - lo)
		} else {
			out = append(out, Extent{ImageOff: uint64(img), Len: uint64(hi - lo)})
		}
	}
	return out
}

// extentsOf maps the stream ranges of one chunk, in order, back onto image
// ranges.
func (m *streamMap) extentsOf(from []StreamRange) []Extent {
	if len(from) == 1 {
		return m.extents(from[0].Off, from[0].Len)
	}
	var out []Extent
	for _, f := range from {
		for _, e := range m.extents(f.Off, f.Len) {
			if l := len(out); l > 0 && out[l-1].ImageOff+out[l-1].Len == e.ImageOff {
				out[l-1].Len += e.Len
				continue
			}
			out = append(out, e)
		}
	}
	return out
}

// pieceReader hands back a stream's pieces in order, read streamAhead at
// once.
type pieceReader struct {
	next func() (*streamBuf, error)
	free func(*streamBuf)
	n, i int
	held *streamBuf
	cur  []byte
}

// streamBuf is one piece of a stream: its bytes are b[:n].
type streamBuf struct {
	b [streamPiece]byte
	n int
}

func (p *planner) streamBuf() *streamBuf {
	if b, ok := p.pieceBuf.Get().(*streamBuf); ok {
		return b
	}
	return new(streamBuf)
}

func (r *pieceReader) Read(b []byte) (int, error) {
	for len(r.cur) == 0 {
		if r.held != nil {
			r.free(r.held)
			r.held = nil
		}
		if r.i >= r.n {
			return 0, io.EOF
		}
		p, err := r.next()
		if err != nil {
			return 0, err
		}
		r.i++
		r.held, r.cur = p, p.b[:p.n]
	}
	n := copy(b, r.cur)
	r.cur = r.cur[n:]
	return n, nil
}

// cutStream chunks one file stream (a job's goroutine).
func (p *planner) cutStream(ctx context.Context, j *planJob, runs []unitRun) {
	m := newStreamMap(runs)
	pieces := make([]int, (m.size+streamPiece-1)/streamPiece)
	for i := range pieces {
		pieces[i] = i
	}
	next, stop := readAhead(ctx, pieces, streamAhead, func(_ context.Context, i int) (*streamBuf, error) {
		pos := int64(i) * streamPiece
		b := p.streamBuf()
		b.n = int(min(streamPiece, m.size-pos))
		return b, m.read(p.in.Read, pos, b.b[:b.n])
	})
	defer stop()
	seg := p.newSeg()
	cb, _ := p.cdcBuf.Get().(*[]byte)
	if cb == nil {
		b := make([]byte, 0, p.cdc.StreamBufLen())
		cb = &b
	}
	defer p.cdcBuf.Put(cb)
	err := p.cdc.StreamPartsBudget(&pieceReader{next: next, free: func(b *streamBuf) { p.pieceBuf.Put(b) }, n: len(pieces)}, *cb, &p.splitLeft, func(c []byte, from []StreamRange) error {
		seg.add(c, planItem{src: m.extentsOf(from)})
		if len(seg.buf) >= planSegBytes {
			if !p.emit(ctx, j, seg) {
				return ctx.Err()
			}
			seg = p.newSeg()
		}
		return nil
	})
	seg.err = err
	p.emit(ctx, j, seg)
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

// chunk registers a new chunk (or finds it in the plan) and returns its index.
func (p *planner) chunk(sha SHA, raw []byte, src []Extent) (int, error) {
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

// unchanged lists the unchanged, uncovered units of blk.
func (p *planner) unchanged(blk int64) []unitRun {
	pb := p.blocks[blk]
	var todo []unitRun
	for i := 0; i < unitsPerBlock; i++ {
		u := blk*unitsPerBlock + int64(i)
		if pb.covered.isCovered(i) || p.in.Dirty(u) {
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

// inheritable: a base recipe whose spans a block takes as they are.
func inheritable(rec *Recipe) bool { return rec != nil && len(rec.Packs()) <= maxInheritPacks }

// inherit gives the units in todo, the unchanged ones of blk, their spans in
// rec, the base recipe of blk. (The producer covered them.)
func (p *planner) inherit(blk int64, todo []unitRun, rec *Recipe) {
	if !inheritable(rec) {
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

// pieces cuts the rest of blk's non-zero units, 64 KiB window by window,
// cov being what has a source already (a job's goroutine).
func (p *planner) pieces(ctx context.Context, j *planJob, cov planCover) {
	seg := p.newSeg()
	wb := p.streamBuf()
	defer p.pieceBuf.Put(wb)
	win := wb.b[:PieceSize]
	for w := 0; w < unitsPerBlock; w += unitsPerPiece {
		any := false
		for i := w; i < w+unitsPerPiece; i++ {
			if !cov.isCovered(i) {
				any = true
				break
			}
		}
		if !any {
			continue
		}
		woff := j.blk*BlockSize + int64(w)*UnitSize
		if err := p.in.Read(woff, win); err != nil {
			seg.err = err
			break
		}
		start := -1
		cut := func(end int) {
			if start < 0 {
				return
			}
			raw := win[(start-w)*UnitSize : (end-w)*UnitSize]
			src := []Extent{{ImageOff: uint64(woff + int64(start-w)*UnitSize), Len: uint64(len(raw))}}
			seg.add(raw, planItem{src: src, piece: true, at: uint32(start * UnitSize)})
			start = -1
		}
		for i := w; i < w+unitsPerPiece; i++ {
			if cov.isCovered(i) || IsZero(win[(i-w)*UnitSize:(i-w+1)*UnitSize]) {
				cut(i)
				continue
			}
			if start < 0 {
				start = i
			}
		}
		cut(w + unitsPerPiece)
	}
	p.emit(ctx, j, seg)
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

// wholeAhead bounds the blocks a whole-block plan reads ahead of New.
const wholeAhead = 8

// planWhole is the format 3 plan: each block whole, one chunk, in ascending
// block order (so a pack holds neighbouring blocks), read wholeAhead at a
// time. A block whose bytes repeat an earlier block's is that chunk again.
func planWhole(in ChunkPlanIn) (*ChunkPlan, error) {
	parent := in.Ctx
	if parent == nil {
		parent = context.Background()
	}
	ctx, cancel := context.WithCancel(parent)
	blocks := append([]int64(nil), in.Blocks...)
	sort.Slice(blocks, func(i, j int) bool { return blocks[i] < blocks[j] })
	type read struct {
		raw  []byte
		err  error
		done chan struct{}
	}
	reads := make([]*read, len(blocks))
	for i := range reads {
		reads[i] = &read{done: make(chan struct{})}
	}
	sem := make(chan struct{}, wholeAhead)
	var wg sync.WaitGroup
	// Stop the reader before waiting for it: it may sit on sem.
	defer func() { cancel(); wg.Wait() }()
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i, blk := range blocks {
			select {
			case sem <- struct{}{}:
			case <-ctx.Done():
				for _, r := range reads[i:] {
					r.err = ctx.Err()
					close(r.done)
				}
				return
			}
			wg.Add(1)
			go func(r *read, blk int64) {
				defer wg.Done()
				defer close(r.done)
				buf := make([]byte, BlockSize)
				r.err = Safely(func() error { return in.Read(blk*BlockSize, buf) })
				r.raw = buf
			}(reads[i], blk)
		}
	}()
	plan := &ChunkPlan{}
	byS := map[SHA]int{}
	for i, blk := range blocks {
		r := reads[i]
		select {
		case <-r.done:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		raw, err := r.raw, r.err
		r.raw = nil
		<-sem
		if err != nil {
			return nil, fmt.Errorf("volimg: plan read block %d: %w", blk, err)
		}
		sha := Sum(raw)
		idx, ok := byS[sha]
		if !ok {
			idx = len(plan.Chunks)
			byS[sha] = idx
			plan.Chunks = append(plan.Chunks, PlanChunk{Sha: sha, Raw: BlockSize, Src: []Extent{{FileOff: 0, ImageOff: uint64(blk * BlockSize), Len: BlockSize}}})
			if in.New != nil {
				if err := in.New(idx, sha, raw); err != nil {
					return nil, err
				}
			}
			plan.Stats.Pieces++
			plan.Stats.PieceBytes += BlockSize
		}
		plan.Blocks = append(plan.Blocks, PlannedBlock{Blk: blk, Spans: []PlanSpan{{Off: 0, Len: BlockSize, Chunk: idx}}})
		if i%SegmentBlocks == SegmentBlocks-1 && in.Progress != nil {
			in.Progress()
		}
	}
	if in.Progress != nil {
		in.Progress()
	}
	return plan, nil
}
