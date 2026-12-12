package metad

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/sfstls"
)

// A paired metad whose peer is down writes alone.
//
// A pair (-peer) answers a chunk PUT once both nodes hold the chunk. With
// the peer down that never happens, so every PUT used to fail (503) until
// the peer was back, and a client gave up on a write after 60 s. Now:
//
//   - Detection. A peer request is bounded: a connection in peerDial, a
//     replica copy in peerWait once the local copy is stored. A copy that
//     fails for want of the peer (refused, no answer, a 5xx) makes the node
//     solo, at once: the first failed PUT is the detection. A refusal is
//     not a peer down and is answered as before: its disk is full (507), or
//     it refuses this node (a 4xx: a credential or config mismatch, which
//     writing alone would hide).
//   - Solo. A PUT is acked once the chunk is stored here and in S3 (as
//     -durability s3 unpaired): no peer copy is tried, no upload is left to
//     the peer, and reads skip the peer. The PUT that found the peer down
//     ends the same way: its local copy is uploaded and waited for, so it
//     is answered 200 rather than 503. Without S3 there is nothing to fall
//     back to: such a store answers 503 as before.
//   - Chunks left to the peer to upload (pair.go) are uploaded here at the
//     switch, claiming a copy already in S3 first.
//   - Back. While solo the node asks the peer every peerProbe (a HEAD of a
//     chunk on its chunk port, peerDial bounded); peerBackAfter answers in a
//     row (404 or 200) and it is paired again. Chunks acked while solo are in
//     S3; the peer reads them from there. A peer that answers the probe but
//     not copies (a stalled disk) would flip the node back and forth, each
//     time costing the PUTs in flight peerWait: going solo again within
//     peerFlap of pairing again doubles the answers it takes (up to
//     peerBackMax).
//
// In-flight copies at the switch: a PUT whose copy is still on its way ends
// it within peerWait and then writes alone. A crash anywhere in between
// leaves at most an unconfirmed local copy (queued again at start, claiming
// first) and no ack: the client sends the PUT again.
//
// One state per peer, shared by the base store and every org store: a
// failure seen by one store's PUT makes all of them solo.

var (
	// peerDial: the longest a connection to the peer may take (a box that
	// is gone answers nothing; without it the dial waited 30 s)
	peerDial = newDur(2 * time.Second)
	// peerWait: how long a PUT waits for the peer's copy once its own is
	// stored (both copies of a chunk are a few MiB on a private link)
	peerWait = newDur(5 * time.Second)
	// peerProbe: how often a solo node asks whether its peer is back
	peerProbe = newDur(time.Second)
)

const (
	peerBackAfter = 2                // answers in a row that end solo mode
	peerBackMax   = 64               // ... at most, for a peer that keeps failing copies
	peerFlap      = 30 * time.Second // solo again this soon after pairing again: a flap
)

// peerWaitFor: how long a PUT waits for the peer's copy. A store without
// S3 cannot write alone: it waits as long as its peer client does.
func (s *ChunkStore) peerWaitFor() time.Duration {
	if s.link == nil || s.s3 == nil {
		return s.client.Timeout
	}
	return peerWait.get()
}

// peerStatusErr: the peer answered a copy with this status.
type peerStatusErr struct {
	code   int
	status string
}

func (e *peerStatusErr) Error() string { return e.status }

var errPeerSlow = errors.New("peer copy: no answer in time")

// peerLink: this node's view of its peer, shared by its stores.
type peerLink struct {
	url    string
	client *http.Client // the prober's

	solo atomic.Bool

	mu       sync.Mutex
	since    time.Time // solo since (mu)
	lastBack time.Time // paired again at (mu)
	need     int       // answers in a row the current solo period needs (mu)
	stores   []*ChunkStore
	quit     <-chan struct{}
	soloTime time.Duration // ended solo periods (mu)

	switches, backs, soloPuts, probes atomic.Int64
}

func newPeerLink(peer string, peerTLS *sfstls.Pins) *peerLink {
	timeout := peerDial.get() + time.Second
	if peerTLS != nil {
		timeout += peerDial.get() // the handshake's round trip on top of the connect
	}
	return &peerLink{url: peer, client: &http.Client{Timeout: timeout, Transport: peerTransport(2, 30*time.Second, peerTLS)}}
}

// peerTransport: the transport of a peer client; with pins an https://
// peer is reached through a pinned handshake bounded as the connect is
// (peerDial), closing as a plaintext connection does.
func peerTransport(idle int, idleFor time.Duration, pins *sfstls.Pins) *http.Transport {
	tr := &http.Transport{DialContext: peerDialer(), MaxIdleConnsPerHost: idle, IdleConnTimeout: idleFor}
	if pins != nil {
		tr.DialTLSContext = pins.DialTLS(peerDialer(), peerDial.get())
	}
	return tr
}

func peerDialer() func(ctx context.Context, network, addr string) (net.Conn, error) {
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		d := net.Dialer{Timeout: peerDial.get(), KeepAlive: 15 * time.Second}
		return d.DialContext(ctx, network, addr)
	}
}

// join: s (with S3 on) writes alone with the others while the peer is down.
func (l *peerLink) join(s *ChunkStore) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.stores = append(l.stores, s)
	if l.quit == nil {
		l.quit = s.quit
	}
}

// alone: this store writes alone (its peer is down, and it has S3).
func (s *ChunkStore) alone() bool {
	return s.link != nil && s.s3 != nil && s.link.solo.Load()
}

// canWriteAlone: a failed peer copy may be answered by the S3 upload.
func (s *ChunkStore) canWriteAlone(err error) bool {
	if s.link == nil || s.s3 == nil || errors.Is(err, ErrDiskLow) {
		return false
	}
	var se *peerStatusErr
	return !errors.As(err, &se) || se.code/100 != 4
}

// peerLost: a peer copy failed with err; the node writes alone.
func (s *ChunkStore) peerLost(err error) {
	l := s.link
	l.mu.Lock()
	if !l.solo.CompareAndSwap(false, true) {
		l.mu.Unlock()
		return
	}
	l.since = time.Now()
	if !l.lastBack.IsZero() && l.since.Sub(l.lastBack) < peerFlap {
		l.need = min(2*l.need, peerBackMax)
	} else {
		l.need = peerBackAfter
	}
	need := l.need
	stores := append([]*ChunkStore(nil), l.stores...)
	quit := l.quit
	l.mu.Unlock()
	l.switches.Add(1)
	n := 0
	for _, cs := range stores {
		n += cs.takeOverDeferred()
	}
	log.Printf("metad pair: peer %s unreachable (%v): writing alone (acks wait for S3); %d chunks left to the peer to upload are uploaded here; paired again after %d answers in a row", l.url, err, n, need)
	go l.probe(quit, need)
}

// takeOverDeferred uploads here every chunk left to the peer to upload.
func (s *ChunkStore) takeOverDeferred() int {
	s.mu.Lock()
	shas := make([]string, 0, len(s.pairWaits))
	for sha := range s.pairWaits {
		shas = append(shas, sha)
		s.undeferLocked(sha)
	}
	s.mu.Unlock()
	for _, sha := range shas {
		s.pairTaken.Add(1)
		s.enqueue(sha)
	}
	return len(shas)
}

// probe asks the peer until it answers need times in a row, then ends solo
// mode.
func (l *peerLink) probe(quit <-chan struct{}, need int) {
	t := time.NewTicker(peerProbe.get())
	defer t.Stop()
	ok := 0
	for {
		select {
		case <-t.C:
		case <-quit:
			return
		}
		if l.alive() {
			ok++
		} else {
			ok = 0
		}
		if ok < need {
			continue
		}
		l.mu.Lock()
		l.lastBack = time.Now()
		d := l.lastBack.Sub(l.since)
		l.soloTime += d
		l.solo.Store(false)
		l.mu.Unlock()
		l.backs.Add(1)
		log.Printf("metad pair: peer %s is back after %v alone (%d chunk PUTs acked alone so far): paired again", l.url, d.Round(time.Millisecond), l.soloPuts.Load())
		return
	}
}

// probeSha: the chunk the prober asks about (no chunk has it: the answer
// is 404 from a live peer).
var probeSha = strings.Repeat("0", 64)

// alive: the peer's chunk port answers.
func (l *peerLink) alive() bool {
	l.probes.Add(1)
	req, err := http.NewRequest(http.MethodHead, l.url+"/chunk/"+probeSha, nil)
	if err != nil {
		return false
	}
	l.mu.Lock()
	base := l.stores[0]
	l.mu.Unlock()
	base.setAuth(req)
	resp, err := l.client.Do(req)
	if err != nil {
		return false
	}
	resp.Body.Close()
	return resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusOK
}

// soloStats: the pair's solo mode in /stats.
func (l *peerLink) soloStats() (solo, ms int64) {
	if l == nil {
		return 0, 0
	}
	l.mu.Lock()
	d := l.soloTime
	if l.solo.Load() {
		solo = 1
		d += time.Since(l.since)
	}
	l.mu.Unlock()
	return solo, d.Milliseconds()
}
