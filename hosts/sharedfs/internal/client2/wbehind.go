package client2

// Write-behind chunks (exp "wbehind"). A large file written front to back
// (a git pack, dd, a tarball) used to be hashed and uploaded only when it was
// closed or fsynced, all of it inside that one FLUSH/FSYNC. Here a 1 MiB
// chunk is hashed and PUT in the background as soon as a write reaches its
// end; any later write or truncate that touches the chunk forgets that work,
// and the publish then hashes the chunk as before. A publish only waits for
// the chunks still in flight. Chunks are content addressed, so an upload
// whose chunk is later rewritten is just an unreferenced chunk (as when a
// publish fails today).

import (
	"context"
	"sync"
)

// wbWorkers keeps putWidth PUTs in flight: with the chunk store acking only
// once a chunk is in S3 or on a second node (~60 ms a PUT), two workers
// stored ~30 MiB/s and a writer outran them, leaving the rest to the fsync.
const (
	wbWorkers  = putWidth
	wbMaxBytes = putWidth << 20 // chunk copies queued or in flight, per process
)

type preChunk struct {
	sha  string
	done chan struct{}
	err  error
}

var (
	wbMu    sync.Mutex
	wbBytes int64
	wbQ     chan func()
	wbOnce  sync.Once
)

func wbStart() {
	wbOnce.Do(func() {
		wbQ = make(chan func(), 256)
		for i := 0; i < wbWorkers; i++ {
			go func() {
				for f := range wbQ {
					f()
				}
			}()
		}
	})
}

// wbAfterWrite: chunks [i0, i1] were written, the write ending at end.
// fd.mu held.
func (fd *fileData) wbAfterWrite(i0, i1 int, end int64) {
	if !fd.c.exp("wbehind") {
		return
	}
	for i := i0; i <= i1; i++ {
		delete(fd.pre, i) // rewritten: earlier work (if any) is stale
	}
	// only a write at the end of the file (written front to back): an
	// overwrite inside the file (a database page) that happens to end on a
	// chunk boundary would store a 1 MiB chunk the next write replaces
	if end < fd.size {
		return
	}
	// chunks the write completed (it reached their end); a partial tail
	// chunk is left to the publish
	for i := i0; i <= i1; i++ {
		if int64(i+1)*cs > end {
			break
		}
		fd.wbQueue(i)
	}
}

func (fd *fileData) wbQueue(i int) {
	if fd.unfilled[i] {
		return // the cache holds only part of it (merge.go)
	}
	wbMu.Lock()
	if wbBytes+cs > wbMaxBytes {
		wbMu.Unlock()
		return // busy: the publish does it
	}
	wbBytes += cs
	wbMu.Unlock()
	buf := make([]byte, cs)
	if _, err := fd.fh().ReadAt(buf, int64(i)*cs); err != nil {
		wbMu.Lock()
		wbBytes -= cs
		wbMu.Unlock()
		return
	}
	p := &preChunk{done: make(chan struct{})}
	if fd.pre == nil {
		fd.pre = map[int]*preChunk{}
	}
	fd.pre[i] = p
	c := fd.c
	wbStart()
	work := func() {
		defer func() {
			wbMu.Lock()
			wbBytes -= cs
			wbMu.Unlock()
			close(p.done)
		}()
		defer track("c:wbehind").done()
		p.sha = shaHexB(buf)
		ctx, cancel := c.reqCtx()
		defer cancel()
		miss, err := c.st.missing(ctx, []string{p.sha})
		if err == nil && len(miss) > 0 {
			err = c.st.putChunk(ctx, p.sha, buf)
		}
		p.err = err
	}
	select {
	case wbQ <- work:
	default:
		delete(fd.pre, i)
		wbMu.Lock()
		wbBytes -= cs
		wbMu.Unlock()
	}
}

// wbTake: the stored sha of chunk i if a background upload of exactly its
// current bytes finished (waiting for one in flight, fd.mu held: the upload
// works on its own copy and never takes fd.mu).
func (fd *fileData) wbTake(i int) (string, bool) {
	p := fd.pre[i]
	if p == nil {
		return "", false
	}
	<-p.done
	delete(fd.pre, i)
	return p.sha, p.err == nil
}

var _ = context.Background
