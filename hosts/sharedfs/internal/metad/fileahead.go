package metad

import (
	"fmt"
	"log"
	"runtime/debug"
	"sync"
	"sync/atomic"
)

// Read-ahead along a file. A chunk GET carries no file, but a reader asks
// for the file's chunk list (getchunks) before it reads, so metad notes the
// order of the chunks it hands out. When a reader then fetches chunks of a
// list in order, metad fetches the next fileAhead chunks from S3 into its
// local store in the background, many at a time, and the reader's next GETs
// find them here: a cold sequential read runs at metad's parallelism, not
// the reader's few requests in flight. A read at an index away from the
// list's last one starts nothing (a random read pays for no read-ahead).
//
// Concurrent fetches of one chunk from S3 share one fetch (fetchOnce).

const (
	fileAhead      = 64      // chunks fetched ahead of a sequential reader (8 packs of volfmt.PackTarget)
	fileAheadWidth = 32      // read-ahead fetches in flight, process-wide
	fileSeqSlack   = 8       // a read at most this many chunks past the last is sequential
	fileSeqMax     = 1 << 19 // chunk positions remembered (dropped whole when full): 512 GiB of files in order, ~100 bytes each
)

type fileSeq struct {
	list []string
	from int // the list index of list[0] (getchunks From)
	mu   sync.Mutex
	last int // the furthest index read, -1 none
	next int // read-ahead has been started up to here
}

type fileAheader struct {
	mu   sync.Mutex
	pos  map[string]filePos
	sem  chan struct{}
	inFl map[string]*fetchFlight

	fetched atomic.Int64
}

type filePos struct {
	seq *fileSeq
	i   int
}

type fetchFlight struct {
	done chan struct{}
	b    []byte
	err  error
}

// initLocked (fa.mu held): the position map (dropped and remade freely);
// the semaphore and the flights are made once.
func (fa *fileAheader) initLocked() {
	if fa.pos == nil {
		fa.pos = map[string]filePos{}
	}
	if fa.inFl == nil {
		fa.inFl = map[string]*fetchFlight{}
		fa.sem = make(chan struct{}, fileAheadWidth)
	}
}

// noteOrder records the order of a chunk list getchunks handed out.
func (s *ChunkStore) noteOrder(from int, list []string) {
	if s.s3 == nil || len(list) < 2 {
		return
	}
	fa := &s.fa
	fa.mu.Lock()
	defer fa.mu.Unlock()
	fa.initLocked()
	if len(fa.pos)+len(list) > fileSeqMax {
		fa.pos = map[string]filePos{}
	}
	seq := &fileSeq{list: list, from: from, last: -1}
	for i, sha := range list {
		if sha != "" {
			fa.pos[sha] = filePos{seq, i}
		}
	}
}

// noteFetch is called for every chunk a reader GETs: it starts read-ahead
// when the read continues its list.
func (s *ChunkStore) noteFetch(sha string) {
	fa := &s.fa
	fa.mu.Lock()
	p, ok := fa.pos[sha]
	fa.mu.Unlock()
	if !ok {
		return
	}
	q := p.seq
	q.mu.Lock()
	seq := q.last >= 0 && p.i > q.last-fileSeqSlack && p.i <= q.last+fileSeqSlack
	if p.i > q.last {
		q.last = p.i
	}
	from, to := max(q.next, p.i+1), min(p.i+1+fileAhead, len(q.list))
	if seq && from < to {
		q.next = to
	} else {
		seq = false
	}
	q.mu.Unlock()
	if !seq {
		return
	}
	fa.mu.Lock()
	fa.initLocked()
	sem := fa.sem
	fa.mu.Unlock()
	for _, next := range q.list[from:to] {
		if next == "" || s.Has(next) {
			continue
		}
		go func(sha string) {
			sem <- struct{}{}
			defer func() { <-sem }()
			if _, err := s.fetchOnce(sha); err == nil {
				fa.fetched.Add(1)
			}
		}(next)
	}
}

// fetchOnce fetches a chunk from S3 into the local store, one fetch per
// chunk however many readers want it.
func (s *ChunkStore) fetchOnce(sha string) (b []byte, err error) {
	fa := &s.fa
	fa.mu.Lock()
	fa.initLocked()
	if f := fa.inFl[sha]; f != nil {
		fa.mu.Unlock()
		<-f.done
		return f.b, f.err
	}
	f := &fetchFlight{done: make(chan struct{})}
	fa.inFl[sha] = f
	fa.mu.Unlock()
	// the flight ends whatever the fetch does: one that panicked left its
	// entry behind, and every later reader of the chunk waited on it forever
	defer func() {
		if p := recover(); p != nil {
			log.Printf("metad PANIC fetching chunk %q: %v\n%s", sha, p, debug.Stack())
			f.b, f.err = nil, fmt.Errorf("fetch chunk %q: %v", sha, p)
			b, err = f.b, f.err
		}
		fa.mu.Lock()
		delete(fa.inFl, sha)
		fa.mu.Unlock()
		close(f.done)
	}()
	if got, gerr := s.Get(sha); gerr == nil { // landed while we waited for the lock
		f.b = got
	} else {
		f.b, f.err = s.fetchS3(sha)
		if f.err == nil {
			s.putLocalC(sha, f.b, true)
		}
	}
	return f.b, f.err
}
