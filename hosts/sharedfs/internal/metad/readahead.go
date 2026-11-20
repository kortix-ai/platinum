package metad

import (
	"encoding/binary"
	"errors"
	"sort"
	"sync"
	"sync/atomic"

	"github.com/kortix-ai/platinum/hosts/volfmt"
)

// Reads of format 2 pieces: one GET per frame range in flight (concurrent
// readers of a frame wait for it), and read-ahead along a pack.
//
// A ranged GET into a pack answers slower than a GET of a small whole
// object (measured on the rig's store: ~34 ms for 1 MiB out of a 32 MiB
// pack, ~18 ms for a 1 MiB object), so a reader that fetched chunk after
// chunk would read at about half the old rate. But a pack holds what was
// written together in the order it was written: a file's chunks, a
// directory's small files. So once reads of a pack walk forward, the frames
// after them are fetched ahead (prefetchBytes, as many parallel ranges)
// from the pack's footer, which is read once per pack and kept. A reader
// then finds its next chunks' frames already here or on the way. A random
// read does not prefetch: the first read of a pack, or one away from where
// the furthest one ended, starts no read-ahead.

const (
	frameCacheMax  = 256 << 20
	prefetchBytes  = 32 << 20 // read-ahead window along a pack (a whole pack)
	prefetchFirst  = 4 << 20  // read-ahead from a pack's first read at its start
	prefetchRange  = 1 << 20  // bytes per read-ahead GET (several run at once)
	prefetchWidth  = 32       // read-ahead GETs in flight, process-wide
	footerCacheMax = 4096     // pack footers kept
	seqSlack       = 1 << 20  // a read starting at most this far past the furthest read is sequential
	seqWindow      = 8 << 20  // ... and so is one at most this far behind it
)

type frameFlight struct {
	done chan struct{}
	b    []byte
	err  error
}

type readAhead struct {
	mu       sync.Mutex
	flights  map[frameID]*frameFlight
	footers  map[volfmt.SHA][]volfmt.ChunkRef // frames of a pack by offset (one ref per frame)
	fOrder   []volfmt.SHA
	fLoading map[volfmt.SHA]bool
	next     map[volfmt.SHA]uint64 // per pack: the end of the furthest read
	sem      chan struct{}

	prefetched, prefetchHits, footerGets atomic.Int64
}

func (ra *readAhead) init() {
	ra.mu.Lock()
	defer ra.mu.Unlock()
	if ra.flights == nil {
		ra.flights = map[frameID]*frameFlight{}
		ra.footers = map[volfmt.SHA][]volfmt.ChunkRef{}
		ra.fLoading = map[volfmt.SHA]bool{}
		ra.next = map[volfmt.SHA]uint64{}
		ra.sem = make(chan struct{}, prefetchWidth)
	}
}

// claimFrames splits refs' frames into those this caller must fetch (a
// flight is registered for each) and flights already under way.
func (s *ChunkStore) claimFrames(refs []volfmt.ChunkRef) (mine []volfmt.ChunkRef, wait map[frameID]*frameFlight) {
	ra := &s.ra
	ra.init()
	wait = map[frameID]*frameFlight{}
	ra.mu.Lock()
	defer ra.mu.Unlock()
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

// fetchFrames GETs the frames of refs (adjacent frames of a pack in one
// range) and lands each.
func (s *ChunkStore) fetchFrames(refs []volfmt.ChunkRef, prefetch bool) {
	var wg sync.WaitGroup
	for _, pr := range volfmt.PlanReads(refs) {
		wg.Add(1)
		go func(pr volfmt.ReadRange) {
			defer wg.Done()
			if prefetch {
				s.ra.sem <- struct{}{}
				defer func() { <-s.ra.sem }()
			}
			body, err := s.packRange(pr.Pack.String(), int64(pr.Off), int64(pr.End-pr.Off))
			if err == nil {
				s.packGets.Add(1)
				s.s3GetBytes.Add(int64(len(body)))
				if prefetch {
					s.ra.prefetched.Add(int64(len(body)))
				}
			}
			for _, i := range pr.Refs {
				r := refs[i]
				id := frameID{r.Pack, r.Off}
				if err != nil {
					s.landFrame(id, nil, err)
					continue
				}
				fr, ferr := volfmt.DecodeFrame(r, body[r.Off-pr.Off:r.Off-pr.Off+uint64(r.Stored)])
				s.landFrame(id, fr, ferr)
			}
		}(pr)
	}
	wg.Wait()
}

// noteRead records a read of [lo, hi) of pack pk and starts read-ahead
// when it continues the pack's furthest read.
func (s *ChunkStore) noteRead(pk volfmt.SHA, lo, hi uint64) {
	ra := &s.ra
	ra.init()
	ra.mu.Lock()
	prev, seen := ra.next[pk]
	// a reader with several chunks in flight lands behind the frontier
	seq := seen && lo+seqWindow >= prev && lo <= prev+seqSlack
	if hi > prev {
		ra.next[pk] = hi
	}
	if len(ra.next) > 1<<16 {
		ra.next = map[volfmt.SHA]uint64{pk: hi}
	}
	ra.mu.Unlock()
	switch {
	case seq:
		go s.prefetch(pk, max(hi, prev), prefetchBytes)
	case !seen && lo == 0:
		// the first read of a pack at its start (where a batch's first
		// chunk goes): a little read-ahead, which also reads the footer
		// before the reader needs it; a random read pays at most this
		go s.prefetch(pk, hi, prefetchFirst)
	}
}

// prefetch fetches the frames of pack pk from offset from on, up to
// window bytes, that are neither cached nor on the way.
func (s *ChunkStore) prefetch(pk volfmt.SHA, from, window uint64) {
	foot := s.footer(pk)
	if foot == nil {
		return
	}
	i := sort.Search(len(foot), func(i int) bool { return foot[i].Off >= from })
	var want []volfmt.ChunkRef
	var n uint64
	for ; i < len(foot) && n < window; i++ {
		r := foot[i]
		n += uint64(r.Stored)
		if b := s.frames.get(frameID{r.Pack, r.Off}); b != nil {
			continue
		}
		want = append(want, r)
	}
	mine, _ := s.claimFrames(want)
	if len(mine) == 0 {
		return
	}
	// ranges of about prefetchRange bytes, fetched in parallel
	var part []volfmt.ChunkRef
	var pn uint64
	var wg sync.WaitGroup
	flush := func() {
		if len(part) == 0 {
			return
		}
		p := part
		wg.Add(1)
		go func() { defer wg.Done(); s.fetchFrames(p, true) }()
		part, pn = nil, 0
	}
	for _, r := range mine {
		part = append(part, r)
		pn += uint64(r.Stored)
		if pn >= prefetchRange {
			flush()
		}
	}
	flush()
	wg.Wait()
}

// footer returns pack pk's frames by offset, reading its footer once (two
// small ranged GETs of its tail) and keeping it; nil while it is being read
// by another caller or when it cannot be read (read-ahead is only a hint).
func (s *ChunkStore) footer(pk volfmt.SHA) []volfmt.ChunkRef {
	ra := &s.ra
	ra.mu.Lock()
	if f, ok := ra.footers[pk]; ok {
		ra.mu.Unlock()
		return f
	}
	if ra.fLoading[pk] {
		ra.mu.Unlock()
		return nil
	}
	ra.fLoading[pk] = true
	ra.mu.Unlock()
	refs, err := s.readFooter(pk)
	ra.mu.Lock()
	defer ra.mu.Unlock()
	delete(ra.fLoading, pk)
	if err != nil {
		return nil
	}
	// one ref per frame, by offset
	seen := map[uint64]bool{}
	var frames []volfmt.ChunkRef
	for _, r := range refs {
		if !seen[r.Off] {
			seen[r.Off] = true
			frames = append(frames, r)
		}
	}
	sort.Slice(frames, func(i, j int) bool { return frames[i].Off < frames[j].Off })
	if len(ra.fOrder) >= footerCacheMax {
		delete(ra.footers, ra.fOrder[0])
		ra.fOrder = ra.fOrder[1:]
	}
	ra.footers[pk] = frames
	ra.fOrder = append(ra.fOrder, pk)
	return frames
}

// readFooter reads a pack's chunk list from its tail.
func (s *ChunkStore) readFooter(pk volfmt.SHA) ([]volfmt.ChunkRef, error) {
	// one GET of the last 64 KiB holds the footer of a pack of up to ~1,100
	// pieces (a full 32 MiB pack of 32 KiB pieces); a bigger one takes two
	key := s.s3.objKey(kPacks, pk.String())
	tail, err := s.s3.getTail(key, 64<<10)
	s.ra.footerGets.Add(1)
	if err != nil {
		return nil, err
	}
	if len(tail) < 8 || string(tail[len(tail)-4:]) != "PTPK" {
		return nil, errors.New("bad pack trailer")
	}
	n := int(binary.LittleEndian.Uint32(tail[len(tail)-8:])) + 8
	if n > len(tail) {
		if tail, err = s.s3.getTail(key, int64(n)); err != nil {
			return nil, err
		}
		s.ra.footerGets.Add(1)
		if len(tail) < n {
			return nil, errors.New("short pack footer")
		}
	}
	return footerRefs(pk, tail[len(tail)-n:])
}

// footerRefs decodes a pack footer plus trailer ("PTPF" … u32 len · "PTPK")
// read from the pack's tail (format 2's pack footer, volfmt/chunked.go).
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
