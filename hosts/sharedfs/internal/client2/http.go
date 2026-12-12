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
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/sfstls"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// store is the HTTP content-store client (seqd :7401).
type store struct {
	// bases: every metad's chunk HTTP (comma list in -http), in the ops
	// list's order. home: the one chunk requests go to first, the metad
	// the ops connection is on (follow); the others are fallbacks.
	bases []string
	home  atomic.Int32
	// bmu guards gone and until, per metad of bases. gone ends (and is
	// replaced) when that metad stopped answering (lost): the requests in
	// flight to it end with it and move on to another. until (unix ns): it
	// stopped answering lately, so it is tried after the others until then.
	bmu   sync.Mutex
	gone  []context.Context
	end   []context.CancelCauseFunc
	until []int64
	// answered: unix ns of the last chunk request each metad answered
	// (any status): one answering others is slow, not hung (stalled)
	answered []atomic.Int64
	vol      string
	oq       atomic.Pointer[string] // "?o=<org>": the org whose store holds the volume's chunks ("" none)
	hc       *http.Client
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
func newStore(addr, vol, org, id string) *store { return newStoreTLS(addr, vol, org, id, nil) }

// newStoreTLS is newStore over TLS with pins (sfstls): every base is
// https:// whatever scheme it was given, so no chunk goes out in clear.
func newStoreTLS(addr, vol, org, id string, pins *sfstls.Pins) *store {
	var bases []string
	for _, a := range wire.Addrs(addr) {
		bases = append(bases, strings.TrimRight(sfstls.HTTPBase(a, pins != nil), "/"))
	}
	if len(bases) == 0 {
		bases = []string{sfstls.HTTPBase(addr, pins != nil)}
	}
	// a metad that does not even take the connection is not waited for
	// longer than the ops connection waits for it (conn.dial); with TLS the
	// handshake has as long again. No ALPN: HTTP/1.1, one request per
	// connection at a time, as in plaintext.
	d := &net.Dialer{Timeout: 5 * time.Second, KeepAlive: 2 * time.Second}
	tr := &http.Transport{DialContext: d.DialContext, MaxIdleConnsPerHost: putWidth, MaxConnsPerHost: putWidth, IdleConnTimeout: 90 * time.Second}
	if pins != nil {
		tr.DialTLSContext = pins.DialTLS(d.DialContext, 5*time.Second)
	}
	st := &store{bases: bases, vol: vol, hc: &http.Client{Transport: tr, Timeout: 120 * time.Second},
		puts: make(chan struct{}, putWidth), until: make([]int64, len(bases)),
		answered: make([]atomic.Int64, len(bases))}
	for range bases {
		g, end := context.WithCancelCause(context.Background())
		st.gone, st.end = append(st.gone, g), append(st.end, end)
	}
	st.home.Store(int32(wire.StartIndex(id, len(bases))))
	st.setOrg(org)
	return st
}

// follow: the ops connection is on metad i of n (it answered its hello):
// chunk requests go there first. A store whose list does not match the
// ops list (an -http of another length) keeps its home.
func (s *store) follow(i, n int) {
	if s == nil || n != len(s.bases) || i < 0 || i >= n {
		return
	}
	s.home.Store(int32(i))
	s.bmu.Lock()
	s.until[i] = 0
	s.bmu.Unlock()
}

// lost: metad i of n stopped answering (the ops connection heard nothing
// from it for its silence limit: hung or cut off, not refusing). The chunk
// requests in flight to it end and go to another metad, and it is tried
// last for a while (demote).
func (s *store) lost(i, n int, why error) {
	if s == nil || n != len(s.bases) || i < 0 || i >= n {
		return
	}
	g, end := context.WithCancelCause(context.Background())
	s.bmu.Lock()
	old := s.end[i]
	s.gone[i], s.end[i] = g, end
	s.bmu.Unlock()
	old(why)
	s.demote(i)
}

// demote: metad i did not answer a chunk request in time (or at all): it
// is tried after the others for twice the request deadline. The ops
// connection moving back to it (follow) ends that at once.
func (s *store) demote(i int) {
	d := 2 * s.attempt
	if d <= 0 {
		d = 30 * time.Second
	}
	s.bmu.Lock()
	s.until[i] = time.Now().Add(d).UnixNano()
	s.bmu.Unlock()
}

// order: the metads to try, by index into bases: home first, then the
// others in list order after it; those that stopped answering lately last.
func (s *store) order() []int {
	n := len(s.bases)
	h := int(s.home.Load())
	now := time.Now().UnixNano()
	out := make([]int, 0, n)
	var late []int
	s.bmu.Lock()
	for k := 0; k < n; k++ {
		i := (h + k) % n
		if s.until[i] > now {
			late = append(late, i)
		} else {
			out = append(out, i)
		}
	}
	s.bmu.Unlock()
	return append(out, late...)
}

// attemptCtx: the context of one chunk request to metad i: it ends lim
// after the request got its connection (0: no limit beyond ctx; the wait
// for one of the transport's putWidth connections, behind this client's
// other chunk requests, is not counted, and the dial has its own timeout),
// or when that metad is given up on (lost).
func (s *store) attemptCtx(ctx context.Context, i int, lim time.Duration) (context.Context, context.CancelFunc) {
	s.bmu.Lock()
	gone := s.gone[i]
	s.bmu.Unlock()
	actx, cancel := context.WithCancelCause(ctx)
	stop := context.AfterFunc(gone, func() { cancel(context.Cause(gone)) })
	var mu sync.Mutex
	var timer *time.Timer
	done := false
	actx = httptrace.WithClientTrace(actx, &httptrace.ClientTrace{
		GotConn: func(httptrace.GotConnInfo) {
			mu.Lock()
			if lim > 0 && timer == nil && !done {
				timer = time.AfterFunc(lim, func() { cancel(errNoAnswer) })
			}
			mu.Unlock()
		},
		GotFirstResponseByte: func() { s.answered[i].Store(time.Now().UnixNano()) },
	})
	return actx, func() {
		stop()
		mu.Lock()
		done = true
		if timer != nil {
			timer.Stop()
		}
		mu.Unlock()
		cancel(nil)
	}
}

// errNoAnswer: a chunk request's connection got no answer within its
// attempt's limit.
var errNoAnswer = fmt.Errorf("no answer in time: %w", context.DeadlineExceeded)

// stalled: a request to metad i got no answer within lim. It is tried last
// for a while (demote) unless it answered another request within lim: a
// metad that answers others is busy, not hung, and stays where it is.
func (s *store) stalled(i int, lim time.Duration) {
	if time.Since(time.Unix(0, s.answered[i].Load())) > lim {
		s.demote(i)
	}
}

// attemptLimit: how long one request to a metad may go unanswered. One
// that hangs (stopped, not refusing: it takes the connection and never
// answers) must not use up ctx: while another metad is left to try, an
// attempt gets at most half of what ctx has left.
func attemptLimit(ctx context.Context, lim time.Duration, more bool) time.Duration {
	if dl, ok := ctx.Deadline(); ok && more {
		if r := time.Until(dl) / 2; lim <= 0 || r < lim {
			lim = max(r, time.Millisecond)
		}
	}
	return lim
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
// another, waiting out a restart (retry). One attempt is bounded as a GET
// is (s.attempt: one chunk, answered once durable); a metad that answers
// none in that is hung, and the PUT goes to another.
func (s *store) putChunk(ctx context.Context, sha string, raw []byte) error {
	data := dedupe.Encode(raw)
	return s.retry(ctx, s.attempt, func(ctx context.Context, base string) error {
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
// (wire2/delta.go), on the first metad of order only, once. false: not stored that
// way (refused: the base is not there or the result does not hash to sha;
// any failure): the caller PUTs it whole. old: the metad predates deltas
// (it took the body for the chunk and answered 400).
func (s *store) putDelta(ctx context.Context, sha string, d chunkDelta, raw []byte) (ok, old bool) {
	body := wire2.EncodeDelta(raw, d.spans)
	i := s.order()[0]
	lim := attemptLimit(ctx, s.attempt, true)
	actx, cancel := s.attemptCtx(ctx, i, lim)
	defer cancel()
	req, err := http.NewRequestWithContext(actx, "PUT", s.bases[i]+"/chunk/"+sha+s.orgQ(), bytes.NewReader(body))
	if err != nil {
		return false, false
	}
	req.Header.Set(wire2.DeltaBaseHeader, d.base)
	s.auth(req)
	resp, err := s.hc.Do(req)
	if err != nil {
		if errors.Is(context.Cause(actx), errNoAnswer) {
			s.stalled(i, lim) // the whole-chunk PUT that follows starts elsewhere
		}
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

// retry sends one chunk request (f, idempotent) to the metads, own first
// (order), until one takes it. While none does (errUnavailable from each:
// a metad restarting, killed or hung, with no other up) it waits and sends
// it again, 50 ms doubling to 1 s, jittered, as the ops connection
// reconnects (conn.loop). It gives up when ctx ends, or once the store has
// been unavailable for s.outage: then the error wraps
// context.DeadlineExceeded (the publish answers ETIMEDOUT, as an ops
// request past its deadline does). Any other failure is final for that
// metad and the next is tried; when every metad answered so, the first
// such error is returned (507 wins: the caller answers ENOSPC).
//
// One attempt waits at most attempt, and at most half of what ctx has left
// while another metad remains (attemptLimit), and ends when its metad is
// given up on (lost). A metad that did not answer in that is hung, not
// refusing: unavailable, tried last for a while (demote), and the request
// goes on to the next one while ctx lasts.
func (s *store) retry(ctx context.Context, attempt time.Duration, f func(ctx context.Context, base string) error) error {
	back := 50 * time.Millisecond
	for {
		var final, last error
		order := s.order()
		for n, i := range order {
			lim := attemptLimit(ctx, attempt, n < len(order)-1)
			actx, cancel := s.attemptCtx(ctx, i, lim)
			err := f(actx, s.bases[i])
			cut := err != nil && actx.Err() != nil
			cause := context.Cause(actx)
			cancel()
			if err == nil {
				s.downSince.Store(0)
				return nil
			}
			if ctx.Err() != nil {
				return fmt.Errorf("%w (%w)", err, context.Cause(ctx))
			}
			if cut {
				if errors.Is(cause, errNoAnswer) {
					s.stalled(i, lim)
					cause = fmt.Errorf("no answer in %v", lim.Round(time.Millisecond))
				}
				err = unavailable(fmt.Errorf("%s: %w", s.bases[i], cause))
			}
			if !errors.Is(err, errUnavailable) {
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
