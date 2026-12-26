package metad

import (
	"encoding/binary"
	"errors"
	"sync"
	"sync/atomic"

	"github.com/kortix-ai/platinum/hosts/volfmt"
)

// Reads of format 2 frames. A read that needs a good part of a pack (at
// least wholeMin of it) fetches the whole pack, one GET however many of its
// frames are needed, and keeps every frame the pack holds (its footer, at
// the end of the body, lists them): the rest of a file, and the small files
// written beside it, are then read with no GET. A read that needs only a
// few pieces of a pack (pieces an edited chunk reuses from an older one)
// takes them by ranges; so does any read of a pack bigger than
// wholePackMax.
//
// One fetch per pack (or range) is in flight however many readers want its
// frames.

const (
	frameCacheMax = 256 << 20
	wholePackMax  = 12 << 20  // a pack whose frames end within this may be read whole (a full pack: volfmt.PackTarget and its last frame)
	wholeMin      = 128 << 10 // ... when the read needs at least this much of it
)

type frameFlight struct {
	done chan struct{}
	b    []byte
	err  error
}

type readAhead struct {
	mu      sync.Mutex
	flights map[frameID]*frameFlight
	whole   map[volfmt.SHA]chan struct{} // whole-pack GETs in flight: one per pack

	wholeGets, extraFrames atomic.Int64
	// rangeGets: GETs of part of a pack; readPacks: the packs each chunk
	// read from S3 needed, summed (over f2_recipe_reads: the GETs a cold
	// read of a chunk costs before reads share packs)
	rangeGets, readPacks atomic.Int64
}

// claimFrames splits refs' frames into those this caller must fetch (a
// flight is registered for each) and flights already under way.
func (s *ChunkStore) claimFrames(refs []volfmt.ChunkRef) (mine []volfmt.ChunkRef, wait map[frameID]*frameFlight) {
	ra := &s.ra
	wait = map[frameID]*frameFlight{}
	ra.mu.Lock()
	defer ra.mu.Unlock()
	if ra.flights == nil {
		ra.flights = map[frameID]*frameFlight{}
	}
	for _, r := range refs {
		id := frameID{r.Pack, r.Off}
		if _, ok := wait[id]; ok {
			continue
		}
		if f := ra.flights[id]; f != nil {
			wait[id] = f
			continue
		}
		f := &frameFlight{done: make(chan struct{})}
		ra.flights[id] = f
		wait[id] = f
		mine = append(mine, r)
	}
	return mine, wait
}

// landFrame publishes a fetched frame (or the error) to its waiters.
func (s *ChunkStore) landFrame(id frameID, b []byte, err error) {
	ra := &s.ra
	ra.mu.Lock()
	f := ra.flights[id]
	delete(ra.flights, id)
	ra.mu.Unlock()
	if err == nil {
		s.frames.put(id, b)
	}
	if f != nil {
		f.b, f.err = b, err
		close(f.done)
	}
}

// fetchFrames fetches the frames of refs and lands each: a small pack whole
// (keeping its other frames too), a large one by ranges.
func (s *ChunkStore) fetchFrames(refs []volfmt.ChunkRef) {
	byPack := map[volfmt.SHA][]volfmt.ChunkRef{}
	for _, r := range refs {
		byPack[r.Pack] = append(byPack[r.Pack], r)
	}
	var wg sync.WaitGroup
	for pk, rs := range byPack {
		var end, need uint64
		for _, r := range rs {
			end = max(end, r.Off+uint64(r.Stored))
			need += uint64(r.Stored)
		}
		wg.Add(1)
		// whole when the read wants a good share of the pack (its own
		// pieces, a small file): the rest comes free; a few pieces reused
		// from an older pack are a ranged GET (as fast on a small object)
		if end <= wholePackMax && need >= wholeMin {
			go func(pk volfmt.SHA, rs []volfmt.ChunkRef) { defer wg.Done(); s.fetchWhole(pk, rs) }(pk, rs)
			continue
		}
		go func(rs []volfmt.ChunkRef) { defer wg.Done(); s.fetchRanges(rs) }(rs)
	}
	wg.Wait()
}

func (s *ChunkStore) fetchWhole(pk volfmt.SHA, rs []volfmt.ChunkRef) {
	// one GET of a pack however many readers want its frames: a reader of
	// a pack already being fetched waits for it and takes its frames from
	// the cache (by ranges, for any the cache did not keep)
	ra := &s.ra
	ra.mu.Lock()
	if ra.whole == nil {
		ra.whole = map[volfmt.SHA]chan struct{}{}
	}
	if ch := ra.whole[pk]; ch != nil {
		ra.mu.Unlock()
		<-ch
		var miss []volfmt.ChunkRef
		for _, r := range rs {
			id := frameID{r.Pack, r.Off}
			if b := s.frames.get(id); b != nil {
				s.landFrame(id, b, nil)
			} else {
				miss = append(miss, r)
			}
		}
		if len(miss) > 0 {
			s.fetchRanges(miss)
		}
		return
	}
	ch := make(chan struct{})
	ra.whole[pk] = ch
	ra.mu.Unlock()
	release := s3ReadBudget.take(wholePackMax + (1 << 20))
	defer release()
	defer func() {
		ra.mu.Lock()
		delete(ra.whole, pk)
		ra.mu.Unlock()
		close(ch)
	}()
	body, err := s.packRange(pk.String(), -1, wholePackMax+(1<<20))
	if err == nil {
		s.packGets.Add(1)
		s.ra.wholeGets.Add(1)
		s.s3GetBytes.Add(int64(len(body)))
	}
	want := map[frameID]bool{}
	for _, r := range rs {
		id := frameID{r.Pack, r.Off}
		want[id] = true
		if err != nil {
			s.landFrame(id, nil, err)
			continue
		}
		if r.Off > uint64(len(body)) || uint64(r.Stored) > uint64(len(body))-r.Off {
			s.landFrame(id, nil, errors.New("pack shorter than its recipe says"))
			continue
		}
		fr, ferr := volfmt.DecodeFrame(r, body[r.Off:r.Off+uint64(r.Stored)])
		s.landFrame(id, fr, ferr)
	}
	if err != nil {
		return
	}
	// the pack's other frames, from its footer: the rest of what was
	// written with these
	refs, ferr := footerRefs(pk, footerOf(body))
	if ferr != nil {
		return
	}
	seen := map[uint64]bool{}
	for _, r := range refs {
		id := frameID{pk, r.Off}
		if want[id] || seen[r.Off] || s.frames.get(id) != nil {
			continue
		}
		seen[r.Off] = true
		if r.Off > uint64(len(body)) || uint64(r.Stored) > uint64(len(body))-r.Off {
			continue
		}
		if fr, err := volfmt.DecodeFrame(r, body[r.Off:r.Off+uint64(r.Stored)]); err == nil {
			s.frames.put(id, fr)
			s.ra.extraFrames.Add(1)
		}
	}
}

func (s *ChunkStore) fetchRanges(refs []volfmt.ChunkRef) {
	for _, pr := range volfmt.PlanReads(refs) {
		release := s3ReadBudget.take(int64(pr.End - pr.Off))
		body, err := s.packRange(pr.Pack.String(), int64(pr.Off), int64(pr.End-pr.Off))
		if err == nil {
			s.packGets.Add(1)
			s.ra.rangeGets.Add(1)
			s.s3GetBytes.Add(int64(len(body)))
		}
		for _, i := range pr.Refs {
			r := refs[i]
			id := frameID{r.Pack, r.Off}
			if err != nil {
				s.landFrame(id, nil, err)
				continue
			}
			if r.Off < pr.Off || r.Off-pr.Off > uint64(len(body)) || uint64(r.Stored) > uint64(len(body))-(r.Off-pr.Off) {
				s.landFrame(id, nil, errors.New("pack range shorter than its recipe says"))
				continue
			}
			fr, ferr := volfmt.DecodeFrame(r, body[r.Off-pr.Off:r.Off-pr.Off+uint64(r.Stored)])
			s.landFrame(id, fr, ferr)
		}
		release()
	}
}

// s3ReadBudget bounds the bytes of S3 GET bodies held at once, across every
// org store: each whole-pack or ranged GET of frames reserves its size
// before it is sent and gives it back once its frames are decoded (a
// frame stored bare is a slice of the body; the frame cache keeps the
// body's other frames beside it, so a cached body is counted there). Without it the bodies in flight grew with the readers (every chunk
// GET a client sends can start one, plus the read-ahead's), up to 13 MiB
// each.
var s3ReadBudget = newByteBudget(s3ReadBudgetMax)

const s3ReadBudgetMax = 256 << 20

// byteBudget is a counting semaphore over bytes. A request larger than the
// whole budget waits for an empty budget and then takes all of it.
type byteBudget struct {
	mu   sync.Mutex
	cond *sync.Cond
	max  int64
	used int64

	waits atomic.Int64 // takes that had to wait (stats)
}

func newByteBudget(max int64) *byteBudget {
	b := &byteBudget{max: max}
	b.cond = sync.NewCond(&b.mu)
	return b
}

// take reserves n bytes, waiting while they do not fit, and returns the
// release (idempotent).
func (b *byteBudget) take(n int64) func() {
	n = min(max(n, 1), b.max)
	b.mu.Lock()
	if b.used+n > b.max {
		b.waits.Add(1)
		for b.used+n > b.max {
			b.cond.Wait()
		}
	}
	b.used += n
	b.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			b.mu.Lock()
			b.used -= n
			b.mu.Unlock()
			b.cond.Broadcast()
		})
	}
}

func (b *byteBudget) inUse() int64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.used
}

// footerOf: the footer and trailer at the end of a pack body ("PTPF" …
// u32 len · "PTPK"); nil if the body does not end with one.
func footerOf(body []byte) []byte {
	if len(body) < 8 || string(body[len(body)-4:]) != "PTPK" {
		return nil
	}
	n := int(binary.LittleEndian.Uint32(body[len(body)-8:])) + 8
	if n > len(body) {
		return nil
	}
	return body[len(body)-n:]
}

// footerRefs decodes a pack footer plus trailer (format 2's pack footer,
// volfmt/chunked.go).
func footerRefs(pk volfmt.SHA, b []byte) ([]volfmt.ChunkRef, error) {
	const ent = 32 + 8 + 4 + 4 + 4 + 4
	if len(b) < 20 || string(b[:4]) != "PTPF" || binary.LittleEndian.Uint16(b[4:]) != 1 {
		return nil, errors.New("bad pack footer")
	}
	cnt := int(binary.LittleEndian.Uint32(b[8:]))
	if 12+cnt*ent+8 != len(b) {
		return nil, errors.New("bad pack footer count")
	}
	out := make([]volfmt.ChunkRef, cnt)
	le := binary.LittleEndian
	for i := range out {
		e := b[12+i*ent:]
		r := volfmt.ChunkRef{Pack: pk}
		copy(r.Sha[:], e[:32])
		r.Off, r.Stored, r.FrameRaw, r.At, r.Raw = le.Uint64(e[32:]), le.Uint32(e[40:]), le.Uint32(e[44:]), le.Uint32(e[48:]), le.Uint32(e[52:])
		if err := r.Validate(); err != nil {
			return nil, err
		}
		out[i] = r
	}
	return out, nil
}
