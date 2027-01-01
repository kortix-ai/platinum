package metad

import (
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Lease batches that name chunks still on their way (ReqL.Needs).
//
// A client used to send the lease batch carrying a publish only after the
// PUTs of the publish's new chunks were answered: the batch then names only
// stored chunks. A client told ChunkWait (HelloOK) sends both at once, and
// the batch carries the names of the chunks it PUTs (Needs). metad commits
// such a batch only once every chunk it needs was stored by a PUT this
// store answered (acked: as durable as that answer says, -durability s3:
// in S3), so the batch's transaction (read version, reads, its ops) runs
// while the chunks upload and only its commit waits for them. What a
// committed batch names is stored exactly as before; only the waiting
// moved from the client to metad, beside the work it overlaps.
//
// Where: in the transaction, just before it commits (FoundationDB: a
// transaction holds no locks while it waits; at most needsInTxn, less with
// company in a group commit). A batch whose chunks are not there by then
// is taken out of the group (nothing of it commits), waits outside any
// transaction (needsWait), and runs again. A chunk never acked here within
// that (a PUT through another metad, or a PUT that failed and the client
// gave up on) is asked of the store itself: S3 for -durability s3
// (storedNow, which also claims it, as a PUT does), else the local copy. Not there: the
// batch fails with a transient error and the client resends it (its
// uploads, which it retries until they succeed, are waited for first).

const (
	ackKeep      = 1 << 16 // acked chunk names kept per store
	needsInTxn   = 500 * time.Millisecond
	needsInGroup = 20 * time.Millisecond
	needsWait    = 30 * time.Second
)

type ackSet struct {
	mu      sync.Mutex
	m       map[string]struct{}
	ring    []string
	pos     int
	waiters map[string][]chan struct{}
}

// noteAcked: a PUT of sha to this store was answered success.
func (s *ChunkStore) noteAcked(sha string) {
	a := &s.acked
	a.mu.Lock()
	if a.m == nil {
		a.m = map[string]struct{}{}
		a.ring = make([]string, ackKeep)
	}
	if _, ok := a.m[sha]; !ok {
		if old := a.ring[a.pos]; old != "" {
			delete(a.m, old)
		}
		a.ring[a.pos] = sha
		a.pos = (a.pos + 1) % ackKeep
		a.m[sha] = struct{}{}
	}
	ws := a.waiters[sha]
	delete(a.waiters, sha)
	a.mu.Unlock()
	for _, w := range ws {
		close(w)
	}
}

// awaitAcked: every chunk of shas was acked by this store, waiting until
// deadline for those not yet.
func (s *ChunkStore) awaitAcked(shas []string, deadline time.Time) bool {
	a := &s.acked
	for _, sha := range shas {
		a.mu.Lock()
		if _, ok := a.m[sha]; ok {
			a.mu.Unlock()
			continue
		}
		if a.waiters == nil {
			a.waiters = map[string][]chan struct{}{}
		}
		w := make(chan struct{})
		a.waiters[sha] = append(a.waiters[sha], w)
		a.mu.Unlock()
		t := time.NewTimer(time.Until(deadline))
		select {
		case <-w:
			t.Stop()
		case <-t.C:
			a.mu.Lock()
			ws := a.waiters[sha]
			for i, x := range ws {
				if x == w {
					a.waiters[sha] = append(ws[:i], ws[i+1:]...)
					break
				}
			}
			if len(a.waiters[sha]) == 0 {
				delete(a.waiters, sha)
			}
			a.mu.Unlock()
			return false
		}
	}
	return true
}

// storedNow: sha is stored as durably as a PUT's answer says, asked of
// the store (the slow path: a chunk not acked here).
//
// -durability s3: a chunk this metad has no copy of may have been PUT
// through another metad of the store (the client's own metad, while the
// batch came here after its ops connection failed over). Missing answers
// such a chunk "missing" without asking S3 (a client then PUTs it again,
// which costs bytes, not correctness); here that answer held the batch
// until its lease was recalled and broken. S3 is asked (claimChunk, which
// also claims it, as a PUT does).
func (s *ChunkStore) storedNow(sha string) bool {
	if !validSha(sha) {
		return false
	}
	if s.s3 != nil && s.durability == "s3" {
		miss, err := s.Missing([]string{sha})
		if err != nil {
			return false
		}
		if len(miss) == 0 {
			return true
		}
		ok, err := s.claimChunk(mustSHA(sha))
		return err == nil && ok
	}
	s.mu.Lock()
	e := s.ents[sha]
	s.mu.Unlock()
	return e != nil && !s.storing(sha)
}

// needsStored: the chunks of a batch's Needs are all stored (waiting up to
// d for their PUTs; then asking the store).
func (s *ChunkStore) needsStored(shas []string, d time.Duration) bool {
	if s.awaitAcked(shas, time.Now().Add(d)) {
		return true
	}
	// asked together (recipePutPar at once, as Missing claims): a batch
	// whose chunks went through another metad asks S3 about each
	var wg sync.WaitGroup
	var bad atomic.Bool
	sem := make(chan struct{}, recipePutPar)
	for _, sha := range shas {
		sem <- struct{}{}
		wg.Add(1)
		go func(sha string) {
			defer func() { <-sem; wg.Done() }()
			if bad.Load() {
				return
			}
			if s.storedNow(sha) {
				s.noteAcked(sha) // stored: the batch's next transaction need not ask again
			} else {
				bad.Store(true)
			}
		}(sha)
	}
	wg.Wait()
	return !bad.Load()
}

// needsFailed: a batch whose chunks are not stored (transient: the client
// resends it once its uploads are done).
func needsFailed() *wire2.RespL {
	return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EIO, Detail: needsResp.Detail}}
}

// needsResp: the answer of a batch taken out of its group to wait for its
// chunks (identity marks it: batch() waits and runs it again).
var needsResp = &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EIO, Detail: "chunks not yet stored"}}

// waitsInTxn: the store's transactions hold nothing while open
// (FoundationDB, kv_fdb.go), so a batch may wait for its chunks inside
// its transaction; others wait before it. Overridden by tests.
type waitsInTxn interface{ waitInTxn() bool }

func needsWaitTxn(kv KV) bool {
	if testNeedsInTxn.Load() {
		return true
	}
	w, ok := kv.(waitsInTxn)
	return ok && w.waitInTxn()
}

var testNeedsInTxn atomic.Bool

// SetTestNeedsInTxn makes batches wait for their chunks inside their
// transaction on any store (tests of other packages; set before serving).
func SetTestNeedsInTxn(on bool) { testNeedsInTxn.Store(on) }

// testPutHold: tests of other packages hold a chunk PUT before it is
// stored (SetTestPutHold).
var testPutHold atomic.Pointer[func(sha string)]

// SetTestPutHold installs (nil: removes) a hook every chunk PUT runs
// before it is stored. Tests only.
func SetTestPutHold(f func(sha string)) {
	if f == nil {
		testPutHold.Store(nil)
		return
	}
	testPutHold.Store(&f)
}
