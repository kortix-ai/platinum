package metad

import (
	"bytes"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
)

// shortSolo: test timings for the solo switch (peerdown.go).
func shortSolo(t *testing.T) {
	w, p, d := peerWait.get(), peerProbe.get(), peerDial.get()
	peerWait.set(time.Second)
	peerProbe.set(100 * time.Millisecond)
	peerDial.set(500 * time.Millisecond)
	t.Cleanup(func() { peerWait.set(w); peerProbe.set(p); peerDial.set(d) })
}

func recipeKey(sha string) string { return "t/recipes/" + sha[:2] + "/" + sha }

// The peer is down: a PUT is answered 200 once the chunk is in S3, soon,
// and the next ones do not try the peer. With the peer back the node pairs
// again and the next PUT is on both nodes.
func TestPairSoloWhilePeerDown(t *testing.T) {
	for _, d := range []string{"s3", "peer"} {
		t.Run(d, func(t *testing.T) {
			shortSolo(t)
			shortPair(t)
			f, u := newFakeS3(t)
			e := newPair(t, pairOpts{durability: d, s3: [2]string{u, u}})
			cs0 := e.s[0].chunks
			e.s[1].Close()
			for i := range 3 {
				raw := randChunk(256 << 10)
				sha := shaHex(raw)
				t0 := time.Now()
				if st, msg := pairPut(t, e.http[0], sha, dedupe.Encode(raw), codec); st != 200 {
					t.Fatalf("PUT %d with the peer down: %d %s", i, st, msg)
				}
				if el := time.Since(t0); el > 3*time.Second {
					t.Fatalf("PUT %d with the peer down took %v", i, el)
				}
				if !f.has(recipeKey(sha)) {
					t.Fatalf("PUT %d acked alone before S3 had it", i)
				}
			}
			// what the ack says it is: in S3
			raw := randChunk(4 << 10)
			req, _ := http.NewRequest(http.MethodPut, "http://"+e.http[0]+"/chunk/"+shaHex(raw), bytes.NewReader(dedupe.Encode(raw)))
			req.Header.Set("X-Sfs-Codec", "1")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			if resp.StatusCode != 200 || resp.Header.Get("X-Sfs-Durability") != "s3" {
				t.Fatalf("solo ack: %d, durability %q", resp.StatusCode, resp.Header.Get("X-Sfs-Durability"))
			}
			resp.Body.Close()
			st := cs0.Stats()
			if st["pair_solo"] != 1 || st["pair_solo_switches"] != 1 || st["pair_solo_puts"] != 4 {
				t.Fatalf("solo %d, switches %d, solo puts %d", st["pair_solo"], st["pair_solo_switches"], st["pair_solo_puts"])
			}
			if n := cs0.peerFails.Load() + cs0.pairStreamFails.Load(); n > 2 {
				t.Fatalf("%d failed peer copies: the PUTs after the switch tried the peer", n)
			}

			e.restart(t, 1)
			waitFor(t, "paired again", func() bool { return !cs0.alone() })
			raw = randChunk(256 << 10)
			sha := shaHex(raw)
			if st, msg := pairPut(t, e.http[0], sha, dedupe.Encode(raw), codec); st != 200 {
				t.Fatalf("PUT once the peer is back: %d %s", st, msg)
			}
			if !e.s[1].chunks.Has(sha) {
				t.Fatal("paired again, but the peer has no copy")
			}
			if st := cs0.Stats(); st["pair_solo"] != 0 || st["pair_solo_backs"] != 1 || st["pair_solo_puts"] != 4 {
				t.Fatalf("solo %d, backs %d, solo puts %d", st["pair_solo"], st["pair_solo_backs"], st["pair_solo_puts"])
			}
		})
	}
}

// A peer that is gone without refusing (packets dropped: the connection
// is taken and never answered) holds a PUT at most peerWait, then the node
// writes alone: the PUT is acked once the chunk is here and in S3. While the
// peer stays silent the node stays alone.
func TestPairSoloBlackholedPeer(t *testing.T) {
	shortSolo(t)
	shortPair(t)
	f, u := newFakeS3(t)
	var hole atomic.Bool
	var prox *httptest.Server
	hung := make(chan struct{})
	e := newPair(t, pairOpts{durability: "s3", s3: [2]string{u, u}, proxy0: func(next string) string {
		nu, _ := url.Parse(next)
		rp := httputil.NewSingleHostReverseProxy(nu)
		prox = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if hole.Load() {
				io.Copy(io.Discard, r.Body)
				select { // no answer
				case <-r.Context().Done():
				case <-hung:
				}
				return
			}
			rp.ServeHTTP(w, r)
		}))
		return prox.URL
	}})
	defer prox.Close()
	defer close(hung)
	cs0 := e.s[0].chunks
	raw := randChunk(256 << 10)
	if st, _ := pairPut(t, e.http[0], shaHex(raw), dedupe.Encode(raw), codec); st != 200 {
		t.Fatalf("paired PUT: %d", st)
	}
	hole.Store(true)
	raw = randChunk(256 << 10)
	sha := shaHex(raw)
	t0 := time.Now()
	if st, msg := pairPut(t, e.http[0], sha, dedupe.Encode(raw), codec); st != 200 {
		t.Fatalf("PUT with the peer silent: %d %s", st, msg)
	}
	if el := time.Since(t0); el < peerWait.get() || el > peerWait.get()+2*time.Second {
		t.Fatalf("PUT with the peer silent took %v (peerWait %v)", el, peerWait.get())
	}
	if !cs0.alone() || !f.has(recipeKey(sha)) {
		t.Fatalf("solo %v, in S3 %v", cs0.alone(), f.has(recipeKey(sha)))
	}
	// alone: the next PUT does not wait for the peer at all
	raw = randChunk(256 << 10)
	t0 = time.Now()
	if st, _ := pairPut(t, e.http[0], shaHex(raw), dedupe.Encode(raw), codec); st != 200 || time.Since(t0) > peerWait.get()/2 {
		t.Fatalf("solo PUT: %d in %v", st, time.Since(t0))
	}
	// still silent: the prober does not pair again
	time.Sleep(5 * peerProbe.get())
	if !cs0.alone() {
		t.Fatal("paired again with a peer that does not answer")
	}
	hole.Store(false)
	waitFor(t, "paired again", func() bool { return !cs0.alone() })
}

// With -durability peer the primary leaves its uploads to the replica.
// When the replica goes down they are uploaded here at once, not after the
// question's grace.
func TestPairSoloTakesOverDeferred(t *testing.T) {
	shortSolo(t)
	shortPair(t)
	pairErrGrace.set(time.Hour) // only the switch may take them over
	f, u := newFakeS3(t)
	f.down.Store(true) // the replica's uploads hang: the primary's chunks stay deferred
	e := newPair(t, pairOpts{durability: "peer", s3: [2]string{u, u}})
	cs0 := e.s[0].chunks
	var shas []string
	for range 4 {
		raw := randChunk(64 << 10)
		shas = append(shas, shaHex(raw))
		if st, msg := pairPut(t, e.http[0], shaHex(raw), dedupe.Encode(raw), codec); st != 200 {
			t.Fatalf("%d %s", st, msg)
		}
	}
	if n := cs0.Stats()["pair_deferred"]; n != 4 {
		t.Fatalf("%d deferred", n)
	}
	e.s[1].Close()
	f.down.Store(false)
	raw := randChunk(64 << 10) // finds the peer down
	if st, msg := pairPut(t, e.http[0], shaHex(raw), dedupe.Encode(raw), codec); st != 200 {
		t.Fatalf("%d %s", st, msg)
	}
	waitFor(t, "the deferred chunks uploaded here", func() bool {
		for _, sha := range shas {
			if !f.has(recipeKey(sha)) {
				return false
			}
		}
		return true
	})
	// the four, and the PUT that found the peer down (deferred before it did)
	if n := cs0.Stats()["pair_deferred"]; n != 0 || cs0.pairTaken.Load() != 5 {
		t.Fatalf("%d still deferred, %d taken over", n, cs0.pairTaken.Load())
	}
}

// A peer that refuses the copy is not a peer down: a full disk (507) or a
// refusal of this node (401: a credential mismatch, which writing alone
// would hide). The PUT is refused as before and the node stays paired.
func TestPairSoloNotForRefusingPeer(t *testing.T) {
	for code, want := range map[int]int{http.StatusInsufficientStorage: 507, http.StatusUnauthorized: 503} {
		t.Run(http.StatusText(code), func(t *testing.T) {
			shortSolo(t)
			_, u := newFakeS3(t)
			var prox *httptest.Server
			e := newPair(t, pairOpts{durability: "s3", s3: [2]string{u, u}, proxy0: func(next string) string {
				prox = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					io.Copy(io.Discard, r.Body)
					http.Error(w, "refused", code)
				}))
				return prox.URL
			}})
			defer prox.Close()
			raw := randChunk(64 << 10)
			if st, _ := pairPut(t, e.http[0], shaHex(raw), dedupe.Encode(raw), codec); st != want {
				t.Fatalf("peer answering %d: PUT %d", code, st)
			}
			if e.s[0].chunks.alone() {
				t.Fatalf("a peer answering %d made the node solo", code)
			}
		})
	}
}

// A pair without S3 cannot write alone: it waits for its peer as long as
// before (the peer client's 30 s), not peerWait.
func TestPairNoS3WaitsAsBefore(t *testing.T) {
	shortSolo(t)
	e := newPair(t, pairOpts{durability: "peer"})
	if cs := e.s[0].chunks; cs.peerWaitFor() != cs.client.Timeout || cs.peerWaitFor() == peerWait.get() {
		t.Fatalf("no S3: waits %v", cs.peerWaitFor())
	}
}

// A peer that answers the probe but fails every copy (a stalled disk): the
// node pairs again, finds it failing again, and each such flap doubles the
// answers the next pairing takes.
func TestPairSoloFlapBacksOff(t *testing.T) {
	shortSolo(t)
	_, u := newFakeS3(t)
	var prox *httptest.Server
	e := newPair(t, pairOpts{durability: "s3", s3: [2]string{u, u}, proxy0: func(next string) string {
		prox = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			io.Copy(io.Discard, r.Body)
			if r.Method == http.MethodHead {
				w.WriteHeader(404) // alive
				return
			}
			http.Error(w, "disk stalled", 503)
		}))
		return prox.URL
	}})
	defer prox.Close()
	cs0, l := e.s[0].chunks, e.s[0].chunks.link
	for i, want := range []int{peerBackAfter, 2 * peerBackAfter, 4 * peerBackAfter} {
		raw := randChunk(64 << 10)
		if st, msg := pairPut(t, e.http[0], shaHex(raw), dedupe.Encode(raw), codec); st != 200 {
			t.Fatalf("flap %d: %d %s", i, st, msg)
		}
		l.mu.Lock()
		need := l.need
		l.mu.Unlock()
		if !cs0.alone() || need != want {
			t.Fatalf("flap %d: solo %v, needs %d answers, want %d", i, cs0.alone(), need, want)
		}
		waitFor(t, "paired again", func() bool { return !cs0.alone() })
	}
	if st := cs0.Stats(); st["pair_solo_switches"] != 3 || st["pair_solo_backs"] != 3 {
		t.Fatalf("switches %d, backs %d", st["pair_solo_switches"], st["pair_solo_backs"])
	}
}

// One solo state per peer: a PUT to the base store finding the peer down
// makes an org store write alone too.
func TestPairSoloSharedByOrgStores(t *testing.T) {
	shortSolo(t)
	_, u := newFakeS3(t)
	e := newPair(t, pairOpts{durability: "s3", s3: [2]string{u, u}})
	for i := range 2 {
		e.s[i].orgs.volRoot = "v"
	}
	org, err := e.s[0].orgs.For("org_a")
	if err != nil {
		t.Fatal(err)
	}
	if org.link != e.s[0].chunks.link {
		t.Fatal("the org store has its own peer state")
	}
	e.s[1].Close()
	raw := randChunk(64 << 10)
	if st, _ := pairPut(t, e.http[0], shaHex(raw), dedupe.Encode(raw), codec); st != 200 {
		t.Fatalf("%d", st)
	}
	if !org.alone() {
		t.Fatal("the org store still writes paired")
	}
}

// The probe: 404 or 200 from the chunk port is alive; a refused
// connection or another status is not.
func TestPeerLinkAlive(t *testing.T) {
	shortSolo(t)
	code := atomic.Int32{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(int(code.Load()))
	}))
	defer srv.Close()
	l := newPeerLink(srv.URL, nil)
	cs := &ChunkStore{}
	l.join(cs)
	for c, want := range map[int32]bool{404: true, 200: true, 503: false, 401: false} {
		code.Store(c)
		if got := l.alive(); got != want {
			t.Fatalf("%d: alive %v", c, got)
		}
	}
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	addr := ln.Addr().String()
	ln.Close()
	l = newPeerLink("http://"+addr, nil)
	l.join(cs)
	if l.alive() {
		t.Fatal("a refused connection is alive")
	}
}
