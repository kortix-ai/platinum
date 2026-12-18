package fileapi

// Read-ahead of one file GET. The chunks a read still has to send are
// fetched from metad a few at a time and written in order, so a large read
// is not one chunk round trip after another (fetch, check its sha, write,
// fetch the next).

import (
	"context"
	"net/http"
	"time"
)

const (
	// aheadChunks: chunks one read has fetched or in flight at once, the
	// one it writes next included. metad's own read-ahead from S3 follows a
	// reader whose fetches stay within this of each other (metad
	// fileSeqSlack): wider and it would take the read for a random one.
	aheadChunks = 8
	// aheadMax: chunks every read of this process together holds beyond
	// the one each writes next (1 MiB each). With none left a read goes on
	// one chunk at a time, so slow readers cost others speed, not answers.
	aheadMax = 128
)

// chunkFetch is one chunk of a read: b and err are set once done closes.
type chunkFetch struct {
	done chan struct{}
	b    []byte
	err  error
	held bool // holds one of API.ahead
}

// eachChunk calls f with the bytes of every chunk of shas, in order (nil for
// a hole), fetching up to aheadChunks at once. It returns once no fetch of
// its own is left running.
func (a *API) eachChunk(ctx context.Context, org string, shas []string, f func(i int, b []byte) error) error {
	ctx, cancel := context.WithCancel(ctx)
	var q []*chunkFetch // chunks [i, i+len(q)) of shas
	defer func() {
		cancel()
		for _, c := range q {
			<-c.done
			a.endFetch(c)
		}
	}()
	for i := range shas {
		// the first chunk goes alone: fetches beside it would hold up the
		// answer's first byte
		width := aheadChunks
		if i == 0 {
			width = 1
		}
		for len(q) < width && i+len(q) < len(shas) {
			c := a.startFetch(ctx, org, shas[i+len(q)], len(q) == 0)
			if c == nil {
				break
			}
			q = append(q, c)
		}
		c := q[0]
		<-c.done
		err := c.err
		if err == nil {
			err = f(i, c.b)
		}
		if err != nil {
			return err
		}
		a.endFetch(c)
		q = q[1:]
	}
	return nil
}

// startFetch fetches sha in the background. nil: there is no room to fetch
// ahead; the chunk the read needs next (now) always goes.
func (a *API) startFetch(ctx context.Context, org, sha string, now bool) *chunkFetch {
	c := &chunkFetch{done: make(chan struct{})}
	if sha == "" { // a hole
		close(c.done)
		return c
	}
	if !now {
		select {
		case a.ahead <- struct{}{}:
			c.held = true
		default:
			return nil
		}
	}
	go func() {
		defer close(c.done)
		c.b, c.err = a.getChunk(ctx, org, sha)
	}()
	return c
}

// endFetch gives back what c held; its fetch has ended.
func (a *API) endFetch(c *chunkFetch) {
	c.b = nil
	if c.held {
		c.held = false
		<-a.ahead
	}
}

// readStall: how long one piece of a GET's body may wait for the reader to
// take it. A reader that stops reading would otherwise keep the chunks its
// read fetched ahead (aheadMax between every read) for as long as its
// connection stays open; one that reads, however slowly, is never cut.
var readStall = 30 * time.Second

// stallPiece: the body is written in pieces this long, each with its own
// deadline, so a slow reader only has to take 64 KiB per readStall.
const stallPiece = 64 << 10

// testBeforeWrite: tests only (called with the read's path and the bytes it
// wrote so far, before each piece).
var testBeforeWrite func(path string, written int64)

type stalledWriter struct {
	w    http.ResponseWriter
	rc   *http.ResponseController
	path string
	n    int64 // written
}

// stallWriter writes a GET's body to w, each piece within readStall.
func stallWriter(w http.ResponseWriter, path string) *stalledWriter {
	return &stalledWriter{w: w, rc: http.NewResponseController(w), path: path}
}

// done clears the deadline: the connection may serve another request.
func (s *stalledWriter) done() { s.rc.SetWriteDeadline(time.Time{}) }

func (s *stalledWriter) Write(b []byte) (int, error) {
	n := 0
	for n < len(b) {
		p := b[n:min(len(b), n+stallPiece)]
		if h := testBeforeWrite; h != nil {
			h(s.path, s.n)
		}
		s.rc.SetWriteDeadline(time.Now().Add(readStall)) // a writer without deadlines: none
		k, err := s.w.Write(p)
		n += k
		s.n += int64(k)
		if err != nil {
			return n, err
		}
	}
	return n, nil
}
