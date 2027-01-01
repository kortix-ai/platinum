package client2

// Chunk fetches that READs never hold fd.mu across.
//
// A READ of an absent chunk registers (or joins) an in-flight fetch of that
// chunk under fd.mu, releases the lock, waits for that chunk only, and
// re-checks under the lock. The fetch goroutine GETs the chunk with no lock
// held and lands it under fd.mu, only if the chunk is still absent, clean and
// still named by the same sha (content addressed: the bytes are correct for
// any version that names that sha), so a version adopted, a write or a
// truncate meanwhile simply makes the landing a no-op.
//
// Read-ahead is speculative: up to raStreams streams per file (a player and
// a thumbnailer on one file each keep theirs). A stream starts with no
// read-ahead, gets raMinWin chunks on its second in-order READ and doubles
// each time it crosses a chunk boundary, up to raMaxWin. A READ that
// matches no stream starts a new one (replacing the least recently used),
// so random access never prefetches; a READ that jumps into a stream's
// prefetched range ahead of it halves that window, and so does a client
// over specBudget speculative fetches. Speculative GETs take one of
// specSlots per client; demand GETs never wait for a slot, and a
// demand READ that joins a speculative fetch still queued for a slot
// promotes it past the queue.
//
// The same chunk sha needed by two inodes (dedupe) is fetched once per
// client (shaFlight).

import (
	"sync"
	"sync/atomic"
)

const (
	raStreams    = 4
	raMinWin     = 4  // chunks
	raMaxWin     = 64 // chunks (64 MiB)
	specSlots    = 32 // concurrent speculative GETs per client
	specBudget   = 512
	readRestarts = 8 // re-checks after waits before falling back to fetch under the lock
)

const (
	kindDemand = iota
	kindAhead
	kindReplay
)

type chunkFetch struct {
	sha     string
	kind    int
	done    chan struct{}
	promote chan struct{}
	once    sync.Once
	joined  atomic.Bool // a demand READ waited for it
	err     error
}

func (f *chunkFetch) promoteNow() {
	f.joined.Store(true)
	f.once.Do(func() { close(f.promote) })
}

type raStream struct {
	next  int64 // offset the next in-order READ starts at
	win   int   // window in chunks (0: none yet)
	ahead int   // highest chunk index scheduled
	used  uint64
	live  bool
}

type shaFlight struct {
	done chan struct{}
	b    []byte
	err  error
}

type fetchSched struct {
	slots   chan struct{}
	pending atomic.Int64 // speculative fetches started and not finished

	mu     sync.Mutex
	flight map[string]*shaFlight

	coalesced atomic.Int64
	aheadLand atomic.Int64 // landed while still speculative
	aheadUsed atomic.Int64 // of those, later read by a demand READ
	aheadJoin atomic.Int64 // demand READ joined it in flight
	replLand  atomic.Int64
	replUsed  atomic.Int64
	replJoin  atomic.Int64
	discarded atomic.Int64 // landed into a chunk no longer absent / renamed
	waits     atomic.Int64 // demand READs that waited for a fetch
}

func newFetchSched() *fetchSched {
	return &fetchSched{slots: make(chan struct{}, specSlots), flight: map[string]*shaFlight{}}
}

func (s *fetchSched) stats() map[string]any {
	return map[string]any{
		"chunk_coalesced": s.coalesced.Load(), "ahead_landed": s.aheadLand.Load(), "ahead_used": s.aheadUsed.Load(),
		"ahead_joined": s.aheadJoin.Load(), "replay_landed": s.replLand.Load(), "replay_used": s.replUsed.Load(),
		"replay_joined": s.replJoin.Load(), "spec_discarded": s.discarded.Load(), "demand_waits": s.waits.Load(),
		"spec_pending": s.pending.Load(),
	}
}

// getChunkShared: one GET per sha per client at a time. The bytes are
// shared by the callers: never modify them.
func (c *Client) getChunkShared(sha string) ([]byte, error) {
	if sha == "" || sha == zeroSha(cs) {
		// a list hole, or a whole chunk of zeros (a file grown by
		// ftruncate before many writers fill it): nothing to fetch
		return make([]byte, cs), nil
	}
	s := c.fs
	s.mu.Lock()
	if f := s.flight[sha]; f != nil {
		s.mu.Unlock()
		s.coalesced.Add(1)
		<-f.done
		return f.b, f.err
	}
	f := &shaFlight{done: make(chan struct{})}
	s.flight[sha] = f
	s.mu.Unlock()
	ctx, cancel := c.reqCtx()
	f.b, f.err = c.st.getChunk(ctx, sha)
	cancel()
	s.mu.Lock()
	delete(s.flight, sha)
	s.mu.Unlock()
	close(f.done)
	return f.b, f.err
}

// startFetch: the in-flight fetch of base chunk i (fd.mu held, shas known,
// i < len(fd.shas)), started if none is out for its sha.
func (fd *fileData) startFetch(i int, kind int) *chunkFetch {
	sha := fd.shas[i]
	if f := fd.inflight[i]; f != nil && f.sha == sha {
		if kind == kindDemand {
			f.promoteNow()
		}
		return f
	}
	if fd.inflight == nil {
		fd.inflight = map[int]*chunkFetch{}
	}
	f := &chunkFetch{sha: sha, kind: kind, done: make(chan struct{}), promote: make(chan struct{})}
	if kind == kindDemand {
		f.once.Do(func() { close(f.promote) })
	} else {
		fd.c.fs.pending.Add(1)
	}
	fd.inflight[i] = f
	go fd.runFetch(i, f)
	return f
}

func (fd *fileData) runFetch(i int, f *chunkFetch) {
	s := fd.c.fs
	if f.kind != kindDemand {
		defer s.pending.Add(-1)
		select {
		case s.slots <- struct{}{}:
			defer func() { <-s.slots }()
		case <-f.promote:
		}
	}
	b, err := fd.c.getChunkShared(f.sha)
	fd.mu.Lock()
	if err == nil {
		err = fd.land(i, f, b)
	}
	if fd.inflight[i] == f {
		delete(fd.inflight, i)
	}
	f.err = err
	fd.mu.Unlock()
	close(f.done)
}

// land writes fetched bytes of chunk i into the cache file if the chunk is
// still absent and still named by f.sha. fd.mu held.
func (fd *fileData) land(i int, f *chunkFetch, b []byte) error {
	s := fd.c.fs
	if fd.lost || fd.dropped || (fd.gone && fd.opens == 0) || fd.baseInline || !fd.shasKnown ||
		i >= len(fd.present) || fd.present[i] || fd.dirty[i] || i >= len(fd.shas) || fd.shas[i] != f.sha {
		s.discarded.Add(1)
		return nil
	}
	off := int64(i) * cs
	lim := fd.size - off
	if lim <= 0 {
		s.discarded.Add(1)
		return nil
	}
	if int64(len(b)) > lim {
		b = b[:lim]
	}
	if _, err := fd.fhFor(fd.size).WriteAt(b, off); err != nil {
		return err
	}
	fd.present[i] = true
	fd.c.stats.chunkFetch.Add(1)
	switch {
	case f.kind == kindAhead && f.joined.Load():
		s.aheadJoin.Add(1)
	case f.kind == kindReplay && f.joined.Load():
		s.replJoin.Add(1)
	case f.kind != kindDemand:
		if fd.spec == nil {
			fd.spec = map[int]uint8{}
		}
		fd.spec[i] = uint8(f.kind)
		if f.kind == kindAhead {
			s.aheadLand.Add(1)
		} else {
			s.replLand.Add(1)
		}
	}
	return nil
}

// noteUsed: a demand READ covered chunk i (fd.mu held).
func (fd *fileData) noteUsed(i int) {
	if k, ok := fd.spec[i]; ok {
		delete(fd.spec, i)
		if k == kindAhead {
			fd.c.fs.aheadUsed.Add(1)
		} else {
			fd.c.fs.replUsed.Add(1)
		}
	}
}

// readahead updates the stream READ [off, end) belongs to and schedules its
// speculative fetches (fd.mu held, shas known).
func (fd *fileData) readahead(off, end int64) {
	fd.raTick++
	slack := 2 * (end - off)
	if slack < 256<<10 {
		slack = 256 << 10
	}
	var s *raStream
	for k := range fd.streams {
		t := &fd.streams[k]
		if t.live && off >= t.next-slack && off <= t.next+slack {
			s = t
			break
		}
	}
	if s == nil {
		// a new stream; a jump into another stream's prefetched range (a
		// skip, or a second reader starting there) halves that window
		lru := 0
		for k := range fd.streams {
			t := &fd.streams[k]
			if t.live && t.win > 0 && off > t.next && off < int64(t.ahead+1)*cs {
				t.win /= 2
			}
		}
		for k := range fd.streams {
			if !fd.streams[k].live {
				lru = k
				break
			}
			if fd.streams[k].used < fd.streams[lru].used {
				lru = k
			}
		}
		fd.streams[lru] = raStream{next: end, ahead: int((end - 1) / cs), used: fd.raTick, live: true}
		return
	}
	s.used = fd.raTick
	prev := int((s.next - 1) / cs)
	if end > s.next {
		s.next = end
	}
	cur := int((end - 1) / cs)
	switch {
	case s.win == 0:
		s.win = raMinWin
	case cur > prev && s.win < raMaxWin:
		s.win *= 2
		if s.win > raMaxWin {
			s.win = raMaxWin
		}
	}
	if s.win == 0 {
		return
	}
	if fd.c.fs.pending.Load() > specBudget && s.win > raMinWin {
		s.win /= 2
	}
	// refill once half the window is consumed: fewer, larger batches
	if s.ahead-cur > s.win/2 {
		return
	}
	n := len(fd.shas)
	from := s.ahead + 1
	if from <= cur {
		from = cur + 1
	}
	to := cur + s.win
	if to >= n {
		to = n - 1
	}
	for i := from; i <= to && i < n; i++ {
		if fd.absent(i) {
			fd.startFetch(i, kindAhead)
		}
	}
	if to > s.ahead {
		s.ahead = to
	}
}
