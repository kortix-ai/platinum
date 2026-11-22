package metad

import (
	"encoding/binary"
	"errors"
	"sync"
	"sync/atomic"

	"github.com/kortix-ai/platinum/hosts/volfmt"
)

// Reads of format 2 frames. Packs are small (packTarget, about a chunk):
// the store answers a GET of an object up to ~1.5 MiB as fast as a GET of a
// loose chunk did (~20 ms), and a ranged GET into a larger one about twice
// as slowly (measured on the rig's store: ~35-40 ms for any range of a 4 MiB
// or larger object). So a read fetches the whole pack its frames are in,
// one GET however many of its frames are needed, and keeps every frame the
// pack holds (its footer, at the end of the body, lists them): the rest of
// a chunk, and the small files written beside it, are then read with no GET.
// A read that needs only a few pieces of a pack (pieces an edited chunk
// reuses from an older one) takes them by ranges, as fast on an object this
// small; a pack bigger than wholePackMax (none written now) always is.
//
// One fetch per pack (or range) is in flight however many readers want its
// frames.

const (
	frameCacheMax = 256 << 20
	wholePackMax  = 4 << 20   // a pack whose frames end within this may be read whole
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
		if r.Off+uint64(r.Stored) > uint64(len(body)) {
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
		if fr, err := volfmt.DecodeFrame(r, body[r.Off:r.Off+uint64(r.Stored)]); err == nil {
			s.frames.put(id, fr)
			s.ra.extraFrames.Add(1)
		}
	}
}

func (s *ChunkStore) fetchRanges(refs []volfmt.ChunkRef) {
	for _, pr := range volfmt.PlanReads(refs) {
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
			fr, ferr := volfmt.DecodeFrame(r, body[r.Off-pr.Off:r.Off-pr.Off+uint64(r.Stored)])
			s.landFrame(id, fr, ferr)
		}
	}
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
