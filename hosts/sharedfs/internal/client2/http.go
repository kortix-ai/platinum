package client2

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	mrand "math/rand"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// store is the HTTP content-store client (seqd :7401).
type store struct {
	base string
	alt  []string // other metads' chunk HTTP (comma list in -http): read fallback
	vol  string
	oq   atomic.Pointer[string] // "?o=<org>": the org whose store holds the volume's chunks ("" none)
	hc   *http.Client
	// cred: the control plane's credential, as the hello carries it ("" or
	// nil: none), sent with every chunk request (wire2.AccessHeader). A
	// metad that predates it ignores the header.
	cred func() string

	bytesFetched  atomic.Int64
	chunksFetched atomic.Int64
	bytesSent     atomic.Int64
	treesFetched  atomic.Int64
	lastPut       atomic.Int64 // unix ns of the last chunk PUT that succeeded (progressCtx)
	deltaRefused  atomic.Int64 // delta PUTs refused (sent whole instead)

	// attempt bounds one missing-check or GET attempt (Config.ReqTimeout:
	// a store that takes longer is stalled, not restarting). outage bounds
	// how long an unavailable store is waited for (putMax). 0 = no bound
	// beyond the caller's context.
	attempt, outage time.Duration
	// downSince: unix ns of the first chunk request no metad could take
	// since one last did (0 = available); see retry
	downSince atomic.Int64
	// puts: the chunk PUTs of this client's publishes, each holding its
	// chunk's bytes (putWidth, as many as the transport sends at once).
	// Per upload instead, concurrent publishes of big files each held 64
	// chunks, read and encoded, waiting for one of the same 64 connections.
	puts chan struct{}
}

// newStore: addr is a comma list of chunk HTTP addresses, one per metad in
// the same order as the ops list. A client starts on the metad its ops
// connection starts on (wire.StartIndex of its id), so clients spread over
// the metads instead of all writing chunks to the first; the others follow
// in list order as fallbacks.
func newStore(addr, vol, org, id string) *store {
	var bases []string
	for _, a := range wire.Addrs(addr) {
		if !strings.HasPrefix(a, "http") {
			a = "http://" + a
		}
		bases = append(bases, strings.TrimRight(a, "/"))
	}
	if len(bases) == 0 {
		bases = []string{"http://" + addr}
	}
	if i := wire.StartIndex(id, len(bases)); i > 0 {
		bases = append(append([]string{}, bases[i:]...), bases[:i]...)
	}
	tr := &http.Transport{MaxIdleConnsPerHost: putWidth, MaxConnsPerHost: putWidth, IdleConnTimeout: 90 * time.Second}
	st := &store{base: bases[0], alt: bases[1:], vol: vol, hc: &http.Client{Transport: tr, Timeout: 120 * time.Second},
		puts: make(chan struct{}, putWidth)}
	st.setOrg(org)
	return st
}

// setOrg names the org whose store the chunk requests go to.
func (s *store) setOrg(org string) {
	q := ""
	if org != "" {
		q = "?o=" + url.QueryEscape(org)
	}
	s.oq.Store(&q)
}

// orgQ is the chunk requests' org query ("" or "?o=<org>").
func (s *store) orgQ() string {
	if q := s.oq.Load(); q != nil {
		return *q
	}
	return ""
}

// auth adds the credential to a chunk request.
func (s *store) auth(req *http.Request) {
	if s.cred != nil {
		if tok := s.cred(); tok != "" {
			req.Header.Set(wire2.AccessHeader, tok)
		}
	}
}

func shaHex(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

func (s *store) get(ctx context.Context, url string) ([]byte, int, error) {
	return s.getFrom(ctx, s.base, url)
}

func (s *store) getFrom(ctx context.Context, base, url string) ([]byte, int, error) {
	req, err := http.NewRequestWithContext(ctx, "GET", base+url, nil)
	if err != nil {
		return nil, 0, err
	}
	s.auth(req)
	resp, err := s.hc.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	if n := resp.ContentLength; n >= 0 && n <= dedupe.MaxStored {
		// a chunk's length is known: read it into one buffer, not one
		// that doubles its way up to 1 MiB (eight copies and allocations)
		b := make([]byte, n)
		_, err := io.ReadFull(resp.Body, b)
		return b, resp.StatusCode, err
	}
	b, err := io.ReadAll(resp.Body)
	return b, resp.StatusCode, err
}

// getChunk reads from the own metad, then from the others (content
// addressed: any copy is correct), waiting out a restart (retry).
func (s *store) getChunk(ctx context.Context, sha string) ([]byte, error) {
	var raw []byte
	err := s.retry(ctx, s.attempt, func(ctx context.Context, base string) error {
		b, code, err := s.getFrom(ctx, base, "/chunk/"+sha+s.orgQ())
		if err != nil {
			return unavailable(err)
		}
		if code != 200 {
			return httpErr(fmt.Sprintf("GET chunk %s", sha), code, nil)
		}
		if raw, err = dedupe.Verify(sha, b); err != nil {
			return fmt.Errorf("chunk %s: %v", sha, err)
		}
		s.bytesFetched.Add(int64(len(b)))
		s.chunksFetched.Add(1)
		return nil
	})
	return raw, err
}

// writeBases: where chunks are stored: the own metad, then the others when
// it cannot be reached (a metad killed or restarting). Content addressed:
// any metad's copy serves (reads fall back across them too), so a publish
// need not fail while its metad is away.
func (s *store) writeBases() []string { return append([]string{s.base}, s.alt...) }

func (s *store) missing(ctx context.Context, shas []string) ([]string, error) {
	js, _ := json.Marshal(shas)
	var out []string
	err := s.retry(ctx, s.attempt, func(ctx context.Context, base string) error {
		req, err := http.NewRequestWithContext(ctx, "POST", base+"/chunks/missing"+s.orgQ(), bytes.NewReader(js))
		if err != nil {
			return err
		}
		req.Header.Set("Content-Type", "application/json")
		s.auth(req)
		resp, err := s.hc.Do(req)
		if err != nil {
			return unavailable(err)
		}
		defer resp.Body.Close()
		b, err := io.ReadAll(resp.Body)
		if err != nil {
			return unavailable(err)
		}
		if resp.StatusCode != 200 {
			return httpErr("POST /chunks/missing", resp.StatusCode, b)
		}
		return json.Unmarshal(b, &out)
	})
	return out, err
}

// errNoSpace: the chunk store is below its free-space reserve (HTTP 507).
var errNoSpace = errors.New("chunk store out of space")

// putChunk stores raw chunk bytes under their sha (sent in the codec's
// stored form: zstd in an envelope when it pays), on the own metad or
// another, waiting out a restart (retry). One attempt is bounded only by
// ctx: a PUT may queue behind the client's other PUTs (putMax).
func (s *store) putChunk(ctx context.Context, sha string, raw []byte) error {
	data := dedupe.Encode(raw)
	return s.retry(ctx, 0, func(ctx context.Context, base string) error {
		req, err := http.NewRequestWithContext(ctx, "PUT", base+"/chunk/"+sha+s.orgQ(), bytes.NewReader(data))
		if err != nil {
			return err
		}
		req.Header.Set("X-Sfs-Codec", "1") // already encoded (bare = did not compress)
		s.auth(req)
		resp, err := s.hc.Do(req)
		if err != nil {
			return unavailable(err)
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode/100 != 2 {
			return httpErr(fmt.Sprintf("PUT chunk %s", sha), resp.StatusCode, b)
		}
		s.bytesSent.Add(int64(len(data)))
		s.lastPut.Store(time.Now().UnixNano())
		return nil
	})
}

// putDelta stores the chunk raw as the ranges d.spans over chunk d.base
// (wire2/delta.go), on the own metad only, once. false: not stored that
// way (refused: the base is not there or the result does not hash to sha;
// any failure): the caller PUTs it whole. old: the metad predates deltas
// (it took the body for the chunk and answered 400).
func (s *store) putDelta(ctx context.Context, sha string, d chunkDelta, raw []byte) (ok, old bool) {
	body := wire2.EncodeDelta(raw, d.spans)
	req, err := http.NewRequestWithContext(ctx, "PUT", s.base+"/chunk/"+sha+s.orgQ(), bytes.NewReader(body))
	if err != nil {
		return false, false
	}
	req.Header.Set(wire2.DeltaBaseHeader, d.base)
	s.auth(req)
	resp, err := s.hc.Do(req)
	if err != nil {
		return false, false
	}
	io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		s.deltaRefused.Add(1)
		return false, resp.StatusCode == http.StatusBadRequest
	}
	s.bytesSent.Add(int64(len(body)))
	s.lastPut.Store(time.Now().UnixNano())
	return true, false
}

// errUnavailable: a chunk request a metad did not take: it could not be
// reached (connection refused or reset: metad restarting, killed or failing
// over) or answered 5xx (its chunk store or durability target failing).
// Nothing was done, and chunk requests are idempotent: retry sends it again.
var errUnavailable = errors.New("chunk store unavailable")

func unavailable(err error) error { return fmt.Errorf("%w: %w", errUnavailable, err) }

// httpErr: a status other than success. 507 is errNoSpace, any other 5xx
// errUnavailable, a 4xx final.
func httpErr(what string, code int, body []byte) error {
	switch {
	case code == http.StatusInsufficientStorage:
		return fmt.Errorf("%s: %w", what, errNoSpace)
	case code/100 == 5:
		return unavailable(fmt.Errorf("%s: HTTP %d: %s", what, code, bytes.TrimSpace(body)))
	}
	return fmt.Errorf("%s: HTTP %d: %s", what, code, bytes.TrimSpace(body))
}

// retry sends one chunk request (f, idempotent) to the metads, own first,
// until one takes it. While none does (errUnavailable from each: a metad
// restarting, or killed with no other up) it waits and sends it again, 50
// ms doubling to 1 s, jittered, as the ops connection reconnects
// (conn.loop). It gives up when ctx ends, or once the store has been
// unavailable for s.outage: then the error wraps context.DeadlineExceeded
// (the publish answers ETIMEDOUT, as an ops request past its deadline
// does). Any other failure is final for that metad and the next is tried;
// when every metad answered so, the first such error is returned (507
// wins: the caller answers ENOSPC). An attempt past s.attempt is a stalled
// store, not a restarting one: final too.
func (s *store) retry(ctx context.Context, attempt time.Duration, f func(ctx context.Context, base string) error) error {
	back := 50 * time.Millisecond
	for {
		var final, last error
		for _, b := range s.writeBases() {
			actx, cancel := ctx, context.CancelFunc(func() {})
			if attempt > 0 {
				actx, cancel = context.WithTimeout(ctx, attempt)
			}
			err := f(actx, b)
			stalled := err != nil && actx.Err() != nil
			cancel()
			if err == nil {
				s.downSince.Store(0)
				return nil
			}
			if ctx.Err() != nil {
				return fmt.Errorf("%w (%w)", err, context.Cause(ctx))
			}
			if stalled {
				err = fmt.Errorf("%w (no answer in %v)", err, attempt)
			}
			if stalled || !errors.Is(err, errUnavailable) {
				if final == nil || errors.Is(err, errNoSpace) && !errors.Is(final, errNoSpace) {
					final = err
				}
				continue
			}
			last = err
		}
		if last == nil {
			return final // every metad answered; none took it
		}
		now := time.Now().UnixNano()
		since := s.downSince.Load()
		if since == 0 {
			s.downSince.CompareAndSwap(0, now)
			since = now
		}
		if down := time.Duration(now - since); s.outage > 0 && down >= s.outage {
			return fmt.Errorf("%w (store unavailable for %v: %w)", last, down.Round(time.Millisecond), context.DeadlineExceeded)
		}
		t := time.NewTimer(back/2 + time.Duration(mrand.Int63n(int64(back))))
		select {
		case <-ctx.Done():
			t.Stop()
			return fmt.Errorf("%w (%w)", last, context.Cause(ctx))
		case <-t.C:
		}
		back = min(2*back, time.Second)
	}
}

// unavailableFor: how long chunk requests have found no metad to take
// them (0 = one did since).
func (s *store) unavailableFor() time.Duration {
	if t := s.downSince.Load(); t != 0 {
		return time.Since(time.Unix(0, t))
	}
	return 0
}

// uploadFile chunks f (fixed ChunkSize), uploads the chunks the store lacks
// (8-wide) and returns the chunk list.
func (s *store) uploadFile(ctx context.Context, f *os.File, size int64) ([]string, error) {
	n := int((size + wire.ChunkSize - 1) / wire.ChunkSize)
	shas := make([]string, n)
	buf := make([]byte, wire.ChunkSize)
	for i := 0; i < n; i++ {
		ln := int64(wire.ChunkSize)
		if rem := size - int64(i)*wire.ChunkSize; rem < ln {
			ln = rem
		}
		if _, err := f.ReadAt(buf[:ln], int64(i)*wire.ChunkSize); err != nil && err != io.EOF {
			return nil, err
		}
		shas[i] = shaHex(buf[:ln])
	}
	miss, err := s.missing(ctx, shas)
	if err != nil {
		return nil, err
	}
	need := map[string]bool{}
	for _, m := range miss {
		need[m] = true
	}
	type job struct {
		i   int
		sha string
	}
	jobs := make(chan job)
	var wg sync.WaitGroup
	var errMu sync.Mutex
	var firstErr error
	for w := 0; w < 8; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			b := make([]byte, wire.ChunkSize)
			for j := range jobs {
				ln := int64(wire.ChunkSize)
				if rem := size - int64(j.i)*wire.ChunkSize; rem < ln {
					ln = rem
				}
				_, err := f.ReadAt(b[:ln], int64(j.i)*wire.ChunkSize)
				if err == nil || err == io.EOF {
					if shaHex(b[:ln]) != j.sha {
						err = fmt.Errorf("file changed during upload")
					} else {
						err = s.putChunk(ctx, j.sha, b[:ln])
					}
				}
				if err != nil {
					errMu.Lock()
					if firstErr == nil {
						firstErr = err
					}
					errMu.Unlock()
				}
			}
		}()
	}
	for i, sha := range shas {
		if need[sha] {
			need[sha] = false
			jobs <- job{i, sha}
		}
	}
	close(jobs)
	wg.Wait()
	return shas, firstErr
}

// fetchInto writes the chunks' content into fd at their offsets (8-wide).
// Every chunk but the last is ChunkSize bytes (fixed chunking).
func (s *store) fetchInto(ctx context.Context, fd *os.File, chunks []string) (int64, error) {
	if len(chunks) == 1 {
		b, err := s.getChunk(ctx, chunks[0])
		if err != nil {
			return 0, err
		}
		_, err = fd.WriteAt(b, 0)
		return int64(len(b)), err
	}
	var total atomic.Int64
	idx := make(chan int)
	var wg sync.WaitGroup
	var errMu sync.Mutex
	var firstErr error
	for w := 0; w < 8; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range idx {
				b, err := s.getChunk(ctx, chunks[i])
				if err == nil && i < len(chunks)-1 && len(b) != wire.ChunkSize {
					err = fmt.Errorf("chunk %d of %d has %d bytes", i, len(chunks), len(b))
				}
				if err == nil {
					_, err = fd.WriteAt(b, int64(i)*wire.ChunkSize)
					total.Add(int64(len(b)))
				}
				if err != nil {
					errMu.Lock()
					if firstErr == nil {
						firstErr = err
					}
					errMu.Unlock()
				}
			}
		}()
	}
	for i := range chunks {
		idx <- i
	}
	close(idx)
	wg.Wait()
	return total.Load(), firstErr
}

// putWidth: chunk PUTs one client keeps in flight (the transport's
// MaxConnsPerHost). With -durability s3 or peer a PUT is answered only once
// the chunk is in S3 or on the second metad, so a publish moves at most
// putWidth MiB per ack time: 8 in flight capped an fsync near 80 MiB/s. With
// S3 PUTs of 100 ms metad acked 977 MB/s at 128 and 1497 MB/s at 256
// (metad.TestS3DurablePutThroughput, medians of 3). Each in flight holds its
// 1 MiB chunk here, and on metad until S3 has it (metad bounds what it holds
// across clients: putAdmitMax).
const putWidth = 256
