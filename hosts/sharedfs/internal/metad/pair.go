package metad

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A peer pair: two metads started with -peer naming each other. Every chunk
// a client PUTs to one (the primary) is also stored by the other (the
// replica) before the PUT is answered, and both serve it.
//
// Streamed peer copy. The replica PUT starts when the client's PUT does,
// and its body is the client's body as it arrives (a delta PUT's ranges
// too, with their base): the replica receives, checks against the name and
// stores the chunk while the primary does, instead of after. The PUT is
// still answered only once both copies are durable (and with -durability
// s3 once S3 has it). The primary never waits for the replica while it
// reads its body (streamBuf), so a slow or dead peer only fails its own
// request; when that streamed copy fails, the primary sends the stored
// chunk again as before, and its result is the PUT's.
//
// One S3 upload per pair. Both nodes used to cut, pack and upload every
// chunk: two packs of the same bytes, one of them named by no recipe
// until the sweep took it. Now one node of the pair uploads a chunk: with
// -durability s3 the primary (its ack waits on that upload), otherwise the
// replica (each node's link then carries one copy out: the primary's to
// the peer, the replica's to S3). The other keeps its copy unconfirmed and
// asks the uploader (POST /chunks/uploaded) until the uploader has it in
// S3, then marks its own copy confirmed with the uploader's time. Whenever
// that cannot be settled (the uploader does not hold the chunk, is
// deferring it too or has it stuck, pairHold.get() after it was deferred; it
// cannot be reached for pairErrGrace.get(); it is a build without the endpoint)
// the node uploads the chunk itself,
// claiming an existing copy first (claimChunk: the recipe and every pack
// it names, as any dedupe hit), so S3 gets it either way and a copy the
// other already stored is not stored twice. Recipes and packs are written
// and claimed by the same rules as before; the sweep sees nothing new.

const (
	replicaStored = "1"      // X-Sfs-Replica: the body is the primary's stored form
	replicaStream = "stream" // X-Sfs-Replica: the body is the client's (codec and delta headers as sent)
)

// ---- streamed peer copy ----

// streamBuf is a chunk PUT's body as it arrives: the handler reads into b,
// the replica PUT reads b[:n] as n grows.
type streamBuf struct {
	mu   sync.Mutex
	cond sync.Cond
	b    []byte
	n    int
	err  error // the read failed: the replica PUT is cut off
	done bool
}

func newStreamBuf(n int) *streamBuf {
	sb := &streamBuf{b: make([]byte, n)}
	sb.cond.L = &sb.mu
	return sb
}

// readFrom reads the whole body (exactly len(b) bytes) into b.
func (sb *streamBuf) readFrom(body io.Reader) ([]byte, error) {
	pos := 0
	for pos < len(sb.b) {
		k, err := body.Read(sb.b[pos:])
		if k > 0 {
			pos += k
			sb.mu.Lock()
			sb.n = pos
			sb.cond.Broadcast()
			sb.mu.Unlock()
		}
		if err != nil {
			if err == io.EOF && pos == len(sb.b) {
				break
			}
			if err == io.EOF {
				err = io.ErrUnexpectedEOF
			}
			sb.fail(err)
			return nil, err
		}
	}
	sb.mu.Lock()
	sb.done = true
	sb.cond.Broadcast()
	sb.mu.Unlock()
	return sb.b, nil
}

// fail cuts the replica PUT off (a no-op once the body is complete).
func (sb *streamBuf) fail(err error) {
	sb.mu.Lock()
	if !sb.done && sb.err == nil {
		sb.err = err
	}
	sb.cond.Broadcast()
	sb.mu.Unlock()
}

type streamReader struct {
	sb  *streamBuf
	off int
}

func (r *streamReader) Read(p []byte) (int, error) {
	sb := r.sb
	sb.mu.Lock()
	defer sb.mu.Unlock()
	for r.off == sb.n && !sb.done && sb.err == nil {
		sb.cond.Wait()
	}
	if sb.err != nil {
		return 0, sb.err
	}
	if r.off == sb.n {
		return 0, io.EOF
	}
	k := copy(p, sb.b[r.off:sb.n])
	r.off += k
	return k, nil
}

var errPutEnded = errors.New("chunk PUT ended before its body was read")

// peerStream: the replica PUT of a chunk whose body is still arriving.
type peerStream struct {
	sb     *streamBuf
	res    chan error
	cancel context.CancelFunc
}

// noPeerStream: tests only (the replica copy sent after the local store).
var noPeerStream atomic.Bool

// startPeerStream starts the replica PUT of the chunk r is PUTting, fed by
// the body the handler reads through ps.sb (nil: no peer, or a body of no
// known size; the copy then goes after the local store).
func (s *ChunkStore) startPeerStream(sha string, r *http.Request) *peerStream {
	n := r.ContentLength
	if s.peer == "" || n <= 0 || n > dedupe.MaxStored || noPeerStream.Load() || s.alone() {
		return nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	ps := &peerStream{sb: newStreamBuf(int(n)), res: make(chan error, 1), cancel: cancel}
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, s.peerURL(sha, ""), &streamReader{sb: ps.sb})
	if err != nil {
		cancel()
		return nil
	}
	req.ContentLength = n
	req.Header.Set("X-Sfs-Replica", replicaStream)
	for _, h := range []string{"X-Sfs-Codec", wire2.DeltaBaseHeader} {
		if v := r.Header.Get(h); v != "" {
			req.Header.Set(h, v)
		}
	}
	s.setAuth(req)
	go func() { ps.res <- s.peerDo(req) }()
	return ps
}

// wait: the streamed copy's result (nil: the peer holds the chunk durably),
// errPeerSlow when there is none within d (the copy is cut off).
func (ps *peerStream) wait(d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case err := <-ps.res:
		ps.cancel()
		return err
	case <-t.C:
		ps.sb.fail(errPeerSlow)
		ps.cancel()
		return errPeerSlow
	}
}

// stop ends a stream the PUT did not wait for (it failed here first).
func (ps *peerStream) stop() {
	if ps != nil {
		ps.sb.fail(errPutEnded)
		ps.cancel()
	}
}

// peerDo sends a replica PUT and maps its answer (507: ErrDiskLow).
func (s *ChunkStore) peerDo(req *http.Request) error {
	resp, err := s.client.Do(req)
	if err != nil {
		return fmt.Errorf("peer put: %w", err)
	}
	io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	if resp.StatusCode == http.StatusInsufficientStorage {
		return fmt.Errorf("peer put: %w", ErrDiskLow)
	}
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("peer put: %w", &peerStatusErr{resp.StatusCode, resp.Status})
	}
	return nil
}

// peerPut stores the chunk's stored form on the peer, after the local copy
// (within peerWaitFor: peerdown.go).
func (s *ChunkStore) peerPut(sha string, data []byte) error {
	ctx, cancel := context.WithTimeout(context.Background(), s.peerWaitFor())
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodPut, s.peerURL(sha, ""), bytes.NewReader(data))
	req.Header.Set("X-Sfs-Replica", replicaStored)
	s.setAuth(req)
	if err := s.peerDo(req); err != nil {
		s.peerFails.Add(1)
		return err
	}
	s.peerPuts.Add(1)
	return nil
}

// peerCopy: the peer holds the chunk durably, by the streamed copy (ps,
// nil: none) or else by a PUT of its stored form now.
func (s *ChunkStore) peerCopy(sha string, data []byte, ps *peerStream) error {
	if ps != nil {
		err := ps.wait(s.peerWaitFor())
		if err == nil {
			s.peerPuts.Add(1)
			s.pairStreamed.Add(1)
			return nil
		}
		s.pairStreamFails.Add(1)
		// full, or not answering at all (a box that is gone): sending the
		// chunk again would only wait as long again
		if errors.Is(err, ErrDiskLow) || errors.Is(err, errPeerSlow) {
			s.peerFails.Add(1)
			return err
		}
	}
	return s.peerPut(sha, data)
}

// ---- one S3 upload per pair ----

// Timings of the deferred uploads; tests shorten them (atomic: a store's
// checker reads them while a test restores them).
var (
	// pairFirstCheck.get(): how long after storing a deferred chunk the node
	// first asks the uploader (its write-behind batches within a second)
	pairFirstCheck = newDur(2 * time.Second)
	// pairErrGrace.get(): how long the uploader may be unreachable (a restart)
	// before the node uploads its deferred chunks itself
	pairErrGrace = newDur(30 * time.Second)
	// pairHold.get(): how long a deferred chunk the peer does not hold waits for
	// it to (the peer's copy of the PUT may still be on its way: past both
	// of a PUT's peer attempts, 30 s each at most), and how long a primary's deferred
	// chunk waits unasked while its PUT still runs (its end asks sooner,
	// armPairWait)
	pairHold = newDur(2 * time.Minute)
)

type dur struct{ v atomic.Int64 }

func newDur(d time.Duration) *dur  { x := &dur{}; x.v.Store(int64(d)); return x }
func (d *dur) get() time.Duration  { return time.Duration(d.v.Load()) }
func (d *dur) set(v time.Duration) { d.v.Store(int64(v)) }

const (
	pairMaxBackoff = 30 * time.Second
	pairDeferMax   = 1 << 18 // deferred chunks per store; past it, a chunk is uploaded here
	pairCheckBatch = 4096    // chunks per question
)

// noPairDefer: tests only (every node uploads every chunk, as before).
var noPairDefer atomic.Bool

type pairWait struct {
	since, next time.Time // deferred at; asked about next at
	tries       int
}

// pairDefers: this node leaves the upload of a chunk it stores as primary
// (or as replica) to its peer.
func (s *ChunkStore) pairDefers(primary bool) bool {
	if s.s3 == nil || s.peer == "" || noPairDefer.Load() || s.alone() {
		return false
	}
	return primary == (s.durability != "s3")
}

// deferUpload: sha (stored here, unconfirmed) waits for the peer's upload;
// false when it is queued here already or too many wait (it is uploaded
// here).
func (s *ChunkStore) deferUpload(sha string, ask time.Duration) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.pairWaits[sha] != nil {
		return true
	}
	if s.queued[sha] || len(s.pairWaits) >= pairDeferMax {
		return false
	}
	if s.pairWaits == nil {
		s.pairWaits = map[string]*pairWait{}
	}
	now := time.Now()
	w := &pairWait{since: now, next: now.Add(ask)}
	s.pairWaits[sha] = w
	if s.pairDue.IsZero() || w.next.Before(s.pairDue) {
		s.pairDue = w.next
	}
	return true
}

// armPairWait: the PUT that deferred sha is answered (the peer holds it,
// or does not and never will from this PUT): ask the peer after
// pairFirstCheck.get(), not pairHold.get().
func (s *ChunkStore) armPairWait(sha string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if w := s.pairWaits[sha]; w != nil && w.tries == 0 {
		w.next = time.Now().Add(pairFirstCheck.get())
		s.notePairDueLocked(w.next)
	}
}

// claimFirstOf claims, several at once, the chunks of an upload batch
// marked to claim a copy already in S3 first (they were deferred to the
// peer, or found unconfirmed at start); those claimed are not uploaded.
func (s *ChunkStore) claimFirstOf(shas []string) map[string]bool {
	var todo []string
	s.mu.Lock()
	for _, sha := range shas {
		if s.claimFirst[sha] {
			delete(s.claimFirst, sha)
			todo = append(todo, sha)
		}
	}
	s.mu.Unlock()
	out := map[string]bool{}
	if len(todo) == 0 {
		return out
	}
	var mu sync.Mutex
	var wg sync.WaitGroup
	sem := make(chan struct{}, recipePutPar)
	for _, sha := range todo {
		wg.Add(1)
		sem <- struct{}{}
		go func(sha string) {
			defer wg.Done()
			defer func() { <-sem }()
			if ok, err := s.claimChunk(mustSHA(sha)); err == nil && ok {
				s.pairClaimed.Add(1)
				mu.Lock()
				out[sha] = true
				mu.Unlock()
			}
		}(sha)
	}
	wg.Wait()
	return out
}

// undefer (s.mu held): sha no longer waits for the peer; its upload here
// claims first.
func (s *ChunkStore) undeferLocked(sha string) {
	if s.pairWaits[sha] == nil {
		return
	}
	delete(s.pairWaits, sha)
	if s.claimFirst == nil {
		s.claimFirst = map[string]bool{}
	}
	s.claimFirst[sha] = true
}

// s3ID names the S3 store a "stored" answer is about: the peer's must be
// this one (same endpoint, region, bucket and prefix) for its upload to
// count here.
func (s *ChunkStore) s3ID() string {
	if s.s3 == nil {
		return ""
	}
	return strings.Join([]string{s.s3.Endpoint, s.s3.Region, s.s3.Bucket, s.s3.Prefix}, "\x00")
}

type pairQuery struct {
	Store string   `json:"store"`
	Shas  []string `json:"shas"`
}

// pairState: of the chunks asked about, those this node has in S3 (with
// the unix ns it confirmed them) and those it is still uploading. Any other
// chunk the asker uploads itself.
type pairState struct {
	Stored  map[string]int64 `json:"stored"`
	Pending []string         `json:"pending"`
}

// UploadState answers POST /chunks/uploaded for the peer.
func (s *ChunkStore) UploadState(q pairQuery) pairState {
	st := pairState{Stored: map[string]int64{}, Pending: []string{}}
	if s.s3 == nil || q.Store != s.s3ID() {
		return st
	}
	fresh := time.Now().Add(-knownTTL).UnixNano()
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, sha := range q.Shas {
		e := s.ents[sha]
		switch {
		case e == nil || s.pairWaits[sha] != nil:
		case e.confirmed:
			// relied on as this node relies on its own (Missing): within
			// knownTTL of being stored or claimed
			if e.conf > fresh {
				st.Stored[sha] = e.conf
			}
		case s.ups[sha] == nil || !s.ups[sha].stuck:
			st.Pending = append(st.Pending, sha)
		}
	}
	return st
}

// peerUploaded asks the peer about shas' uploads.
func (s *ChunkStore) peerUploaded(shas []string) (*pairState, error) {
	body, _ := json.Marshal(pairQuery{Store: s.s3ID(), Shas: shas})
	req, err := http.NewRequest(http.MethodPost, s.peerAt("/chunks/uploaded", ""), bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	s.setAuth(req)
	resp, err := s.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusMethodNotAllowed {
		io.Copy(io.Discard, resp.Body)
		return &pairState{}, nil // a build without the endpoint: it uploads everything itself
	}
	if resp.StatusCode != 200 {
		io.Copy(io.Discard, resp.Body)
		return nil, fmt.Errorf("peer uploaded: %s", resp.Status)
	}
	var st pairState
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64<<20)).Decode(&st); err != nil {
		return nil, err
	}
	return &st, nil
}

// pairChecker settles deferred chunks with the peer.
func (s *ChunkStore) pairChecker(quit <-chan struct{}) {
	t := time.NewTicker(pairFirstCheck.get() / 4)
	defer t.Stop()
	for {
		select {
		case <-t.C:
		case <-quit:
			return
		}
		for s.checkPair() {
		}
	}
}

// checkPair asks the peer about the deferred chunks due (one batch): those
// it has in S3 are confirmed here, those it is uploading asked about again
// later, the rest uploaded here. true: more may be due.
func (s *ChunkStore) checkPair() bool {
	now := time.Now()
	var due []string
	s.mu.Lock()
	if len(s.pairWaits) == 0 || now.Before(s.pairDue) {
		s.mu.Unlock()
		return false // nothing due: no walk of the map under the lock
	}
	var soonest time.Time
	for sha, w := range s.pairWaits {
		if !w.next.After(now) {
			if len(due) < pairCheckBatch {
				due = append(due, sha)
			}
		} else if soonest.IsZero() || w.next.Before(soonest) {
			soonest = w.next
		}
	}
	s.pairDue = soonest
	if len(due) == pairCheckBatch {
		s.pairDue = now // the rest of the due ones: next round
	}
	s.mu.Unlock()
	if len(due) == 0 {
		return false
	}
	st, err := s.peerUploaded(due)
	// the grace runs from the first failed answer, not from when each chunk
	// was deferred: a restart of the peer is waited out, chunks the peer
	// still uploads included
	down := false
	if err != nil {
		s.pairErrs.Add(1)
		if s.pairDown.IsZero() {
			s.pairDown = now
		}
		down = now.Sub(s.pairDown) >= pairErrGrace.get()
	} else {
		s.pairDown = time.Time{}
	}
	type conf struct {
		sha string
		at  time.Time
	}
	var confirm []conf
	var take []string
	pending := map[string]bool{}
	if st != nil {
		for _, sha := range st.Pending {
			pending[sha] = true
		}
	}
	s.mu.Lock()
	for _, sha := range due {
		w := s.pairWaits[sha]
		if w == nil {
			continue // uploaded here meanwhile (enqueue)
		}
		if err != nil {
			if !down {
				w.next = now.Add(pairFirstCheck.get())
				s.notePairDueLocked(w.next)
				continue
			}
		} else if at, ok := st.Stored[sha]; ok {
			delete(s.pairWaits, sha)
			// the peer's time, never past this node's clock: a copy is
			// not trusted longer than the uploader trusts it
			confirm = append(confirm, conf{sha, minTime(time.Unix(0, at), now)})
			continue
		} else if pending[sha] || now.Sub(w.since) < pairHold.get() {
			// still uploading there, or not there yet: the other copy of
			// a PUT may still be on its way (the replica's while the
			// primary's PUT runs, the primary's own local store)
			w.tries++
			w.next = now.Add(min(pairFirstCheck.get()<<min(w.tries, 4), pairMaxBackoff))
			s.notePairDueLocked(w.next)
			continue
		}
		s.undeferLocked(sha)
		take = append(take, sha)
	}
	s.mu.Unlock()
	for _, c := range confirm {
		if s.confirmAt(c.sha, c.at) {
			s.pairConfirmed.Add(1)
			s.wake(c.sha, nil)
		}
	}
	for _, sha := range take {
		s.pairTaken.Add(1)
		s.enqueue(sha)
	}
	return len(due) == pairCheckBatch
}

// notePairDueLocked (s.mu held): a deferred chunk is due at t.
func (s *ChunkStore) notePairDueLocked(t time.Time) {
	if s.pairDue.IsZero() || t.Before(s.pairDue) {
		s.pairDue = t
	}
}

func minTime(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}

// peerAt is path's URL on the peer, in this store's org (the peer's store
// for the same org, not its base store).
func (s *ChunkStore) peerAt(path, flag string) string {
	q := url.Values{}
	if s.org != "" {
		q.Set("o", s.org)
	}
	if flag != "" {
		q.Set(flag, "1")
	}
	u := s.peer + path
	if len(q) > 0 {
		u += "?" + q.Encode()
	}
	return u
}
