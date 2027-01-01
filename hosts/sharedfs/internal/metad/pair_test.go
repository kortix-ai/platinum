package metad

import (
	"bytes"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// pairEnv: two metads peered with each other on one store. s3 gives each
// node its fake S3 URL ("" none); peer, when set, puts a proxy between
// node 0 and node 1 (node 0's -peer is the proxy).
type pairEnv struct {
	s    [2]*Server
	http [2]string
	ops  [2]string
	cfg  [2]Config
	kv   KV
	slow [2]time.Duration
}

type pairOpts struct {
	durability string
	s3         [2]string
	prefix     [2]string
	slowDir    time.Duration
	slowDir1   time.Duration            // node 1 only
	proxy0     func(next string) string // node 0's peer URL, given node 1's
}

func newPair(t *testing.T, o pairOpts) *pairEnv {
	t.Helper()
	kv, prefix := testKV(t)
	var ols, hls [2]net.Listener
	for i := range 2 {
		ols[i], _ = net.Listen("tcp", "127.0.0.1:0")
		hls[i], _ = net.Listen("tcp", "127.0.0.1:0")
	}
	e := &pairEnv{}
	for i := range 2 {
		cfg := DefaultConfig()
		cfg.Prefix, cfg.Chunks, cfg.Fsync = prefix, t.TempDir(), o.slowDir > 0 || o.slowDir1 > 0
		peer := "http://" + hls[1-i].Addr().String()
		if i == 0 && o.proxy0 != nil {
			peer = o.proxy0(peer)
		}
		cfg.Peer = peer
		cfg.Durability = o.durability
		if o.s3[i] != "" {
			p := o.prefix[i]
			if p == "" {
				p = "t/"
			}
			cfg.S3Endpoint, cfg.S3Region, cfg.S3Bucket, cfg.S3Prefix = o.s3[i], "fr-par", "bkt", p
			cfg.S3Access, cfg.S3Secret = "AK", "SK"
		}
		s, err := New(cfg, kv)
		if err != nil {
			t.Fatal(err)
		}
		if d := o.slowDir1; i == 1 && d > 0 {
			s.chunks.syncDir = func(*os.File) error { time.Sleep(d); return nil }
		}
		if o.slowDir > 0 {
			d := o.slowDir
			s.chunks.syncDir = func(*os.File) error { time.Sleep(d); return nil }
		}
		s.Serve(ols[i], hls[i])
		e.s[i], e.http[i], e.ops[i], e.cfg[i] = s, hls[i].Addr().String(), ols[i].Addr().String(), cfg
	}
	e.kv = kv
	t.Cleanup(func() {
		for _, s := range e.s {
			if s != nil {
				s.Close()
			}
		}
		kv.Close()
	})
	return e
}

// restart starts node i again on its addresses and chunk dir (after
// e.s[i].Close()).
func (e *pairEnv) restart(t *testing.T, i int) {
	t.Helper()
	s, err := New(e.cfg[i], e.kv)
	if err != nil {
		t.Fatal(err)
	}
	var ol, hl net.Listener
	for range 100 { // the closed listeners' ports come free
		if ol == nil {
			ol, _ = net.Listen("tcp", e.ops[i])
		}
		if hl == nil {
			hl, _ = net.Listen("tcp", e.http[i])
		}
		if ol != nil && hl != nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if ol == nil || hl == nil {
		t.Fatalf("node %d: its ports did not come free", i)
	}
	s.Serve(ol, hl)
	e.s[i] = s
}

func pairPut(t *testing.T, addr, sha string, body []byte, hdr map[string]string) (int, string) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodPut, "http://"+addr+"/chunk/"+sha, bytes.NewReader(body))
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	return resp.StatusCode, string(b)
}

var codec = map[string]string{"X-Sfs-Codec": "1"}

func halfRandom(n int) []byte {
	b := make([]byte, n)
	copy(b, randChunk(n/2)) // compresses: the encoded form differs from the raw
	return b
}

// A client PUT streams to the peer: acked only once both nodes hold it
// durably, a mismatched body is stored on neither, a delta PUT's ranges are
// applied on the peer too, and a raw body (no codec header) is stored
// encoded on both.
func TestPairStreamedCopy(t *testing.T) {
	e := newPair(t, pairOpts{durability: "peer"})
	for _, n := range []int{100, 1 << 20} {
		raw := halfRandom(n)
		sha := shaHex(raw)
		if st, msg := pairPut(t, e.http[0], sha, dedupe.Encode(raw), codec); st != 200 {
			t.Fatalf("%d bytes: %d %s", n, st, msg)
		}
		for i, s := range e.s {
			got, err := s.chunks.GetRaw(sha)
			if err != nil || !bytes.Equal(got, raw) {
				t.Fatalf("%d bytes: node %d: %v", n, i, err)
			}
		}
	}
	cs0, cs1 := e.s[0].chunks, e.s[1].chunks
	if cs0.pairStreamed.Load() != 2 || cs0.pairStreamFails.Load() != 0 || cs0.peerPuts.Load() != 2 {
		t.Fatalf("streamed %d, stream fails %d, peer puts %d", cs0.pairStreamed.Load(), cs0.pairStreamFails.Load(), cs0.peerPuts.Load())
	}

	// a body that is not its name: refused on both, stored on neither
	name := shaHex([]byte("the name says this"))
	if st, _ := pairPut(t, e.http[0], name, dedupe.Encode([]byte("but the body says that")), codec); st != 400 {
		t.Fatalf("mismatch: %d", st)
	}
	time.Sleep(100 * time.Millisecond)
	if cs0.Has(name) || cs1.Has(name) {
		t.Fatal("a mismatched body was stored")
	}

	// a raw body (no codec header) is stored encoded, as the primary stores it
	raw := halfRandom(64 << 10)
	sha := shaHex(raw)
	if st, msg := pairPut(t, e.http[0], sha, raw, nil); st != 200 {
		t.Fatalf("raw: %d %s", st, msg)
	}
	for i, s := range e.s {
		b, err := s.chunks.Get(sha)
		if err != nil || len(b) >= len(raw) {
			t.Fatalf("node %d stored %d bytes of %d (err %v): not encoded", i, len(b), len(raw), err)
		}
	}

	// a delta PUT: its ranges go to the peer, which applies them to its base
	base := randChunk(1 << 20)
	bsha := shaHex(base)
	if st, _ := pairPut(t, e.http[0], bsha, dedupe.Encode(base), codec); st != 200 {
		t.Fatal("base")
	}
	next := append([]byte(nil), base...)
	copy(next[4096:], randChunk(4096))
	nsha := shaHex(next)
	d := wire2.EncodeDelta(next, [][2]int64{{4096, 8192}})
	if st, msg := pairPut(t, e.http[0], nsha, d, map[string]string{wire2.DeltaBaseHeader: bsha}); st != 200 {
		t.Fatalf("delta: %d %s", st, msg)
	}
	for i, s := range e.s {
		if got, err := s.chunks.GetRaw(nsha); err != nil || !bytes.Equal(got, next) {
			t.Fatalf("delta: node %d: %v", i, err)
		}
	}
	if cs1.deltas.Load() != 1 || cs0.pairStreamFails.Load() != 0 {
		t.Fatalf("peer applied %d deltas, stream fails %d: the delta was not streamed", cs1.deltas.Load(), cs0.pairStreamFails.Load())
	}
}

// The two copies are stored at the same time: with each node's store
// taking 1 s (a slow dir fsync) a PUT takes ~1 s, where storing the peer
// copy after the local one took 2.
func TestPairStreamInParallel(t *testing.T) {
	e := newPair(t, pairOpts{durability: "peer", slowDir: time.Second})
	raw := randChunk(64 << 10)
	t0 := time.Now()
	if st, msg := pairPut(t, e.http[0], shaHex(raw), dedupe.Encode(raw), codec); st != 200 {
		t.Fatalf("%d %s", st, msg)
	}
	if d := time.Since(t0); d >= 1700*time.Millisecond {
		t.Fatalf("PUT took %v: the peer copy waited for the local one", d)
	}
}

// The peer down: the PUT is answered 503 (the client sends it again), soon,
// and is not acknowledged as durable.
func TestPairPeerDown(t *testing.T) {
	e := newPair(t, pairOpts{durability: "peer"})
	e.s[1].Close()
	raw := randChunk(1 << 20)
	t0 := time.Now()
	if st, _ := pairPut(t, e.http[0], shaHex(raw), dedupe.Encode(raw), codec); st != 503 {
		t.Fatalf("peer down: %d", st)
	}
	if d := time.Since(t0); d > 5*time.Second {
		t.Fatalf("a PUT with the peer down took %v", d)
	}
}

// The peer crashes in the middle of a streamed copy: the primary sends the
// stored chunk again once the peer is back, and acks only then; while it
// stays down, the PUT fails.
func TestPairPeerCrashMidStream(t *testing.T) {
	var cut atomic.Int32 // streamed copies to cut off after 64 KiB
	var down atomic.Bool
	var prox *httptest.Server
	e := newPair(t, pairOpts{durability: "peer", proxy0: func(next string) string {
		u, _ := url.Parse(next)
		rp := httputil.NewSingleHostReverseProxy(u)
		prox = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if down.Load() || r.Header.Get("X-Sfs-Replica") == replicaStream && cut.Add(-1) >= 0 {
				io.CopyN(io.Discard, r.Body, 64<<10)
				c, _, _ := w.(http.Hijacker).Hijack() // the peer dies: no answer
				c.Close()
				return
			}
			rp.ServeHTTP(w, r)
		}))
		return prox.URL
	}})
	defer prox.Close()
	cs0, cs1 := e.s[0].chunks, e.s[1].chunks

	cut.Store(1)
	raw := randChunk(1 << 20)
	sha := shaHex(raw)
	if st, msg := pairPut(t, e.http[0], sha, dedupe.Encode(raw), codec); st != 200 {
		t.Fatalf("%d %s", st, msg)
	}
	if !cs1.Has(sha) || cs0.pairStreamFails.Load() != 1 || cs0.peerPuts.Load() != 1 {
		t.Fatalf("peer has it %v, stream fails %d, peer puts %d", cs1.Has(sha), cs0.pairStreamFails.Load(), cs0.peerPuts.Load())
	}

	down.Store(true) // crashed and stays down: not acked
	raw = randChunk(1 << 20)
	sha = shaHex(raw)
	if st, _ := pairPut(t, e.http[0], sha, dedupe.Encode(raw), codec); st != 503 {
		t.Fatalf("peer down mid-stream: %d", st)
	}
	if cs1.Has(sha) {
		t.Fatal("the peer stored a cut-off body")
	}
}

// The primary reads its body without waiting on the replica PUT: a body
// that arrives while nothing reads the stream is read whole, and a reader
// sees exactly the body, or the read's error.
func TestStreamBuf(t *testing.T) {
	body := randChunk(300 << 10)
	sb := newStreamBuf(len(body))
	got, err := sb.readFrom(bytes.NewReader(body)) // no reader yet
	if err != nil || !bytes.Equal(got, body) {
		t.Fatalf("read: %v", err)
	}
	b, err := io.ReadAll(&streamReader{sb: sb})
	if err != nil || !bytes.Equal(b, body) {
		t.Fatalf("stream: %v", err)
	}

	sb = newStreamBuf(len(body))
	done := make(chan []byte)
	go func() { b, _ := io.ReadAll(&streamReader{sb: sb}); done <- b }()
	pr, pw := io.Pipe()
	go func() {
		pw.Write(body[:1000])
		pw.CloseWithError(io.ErrClosedPipe)
	}()
	if _, err := sb.readFrom(pr); err == nil {
		t.Fatal("short body read")
	}
	if b := <-done; len(b) > 1000 {
		t.Fatalf("stream gave %d bytes of a cut-off body", len(b))
	}
}

// Replica requests of an org store, streamed or the upload question, go to
// the peer's store of that org.
func TestPairPeerRequestsCarryOrg(t *testing.T) {
	var mu sync.Mutex
	var qs []string
	peer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		mu.Lock()
		qs = append(qs, r.Method+" "+r.URL.Path+"?"+r.URL.RawQuery)
		mu.Unlock()
		if r.Method == http.MethodPost {
			w.Write([]byte(`{"stored":{},"pending":[]}`))
		}
	}))
	defer peer.Close()
	cs, err := NewChunkStore(t.TempDir(), false, peer.URL)
	if err != nil {
		t.Fatal(err)
	}
	cs.org = "org_a"
	raw := randChunk(1000)
	sha := shaHex(raw)
	r := httptest.NewRequest(http.MethodPut, "/chunk/"+sha, nil)
	r.ContentLength = int64(len(raw))
	ps := cs.startPeerStream(sha, r)
	ps.sb.readFrom(bytes.NewReader(raw))
	if err := ps.wait(peerWait.get()); err != nil {
		t.Fatal(err)
	}
	if _, err := cs.peerUploaded([]string{sha}); err != nil {
		t.Fatal(err)
	}
	want := []string{"PUT /chunk/" + sha + "?o=org_a", "POST /chunks/uploaded?o=org_a"}
	if strings.Join(qs, "|") != strings.Join(want, "|") {
		t.Fatalf("peer requests %q, want %q", qs, want)
	}
}

func shortPair(t *testing.T) {
	f, e, h := pairFirstCheck.get(), pairErrGrace.get(), pairHold.get()
	pairFirstCheck.set(100 * time.Millisecond)
	pairErrGrace.set(300 * time.Millisecond)
	pairHold.set(time.Second)
	t.Cleanup(func() { pairFirstCheck.set(f); pairErrGrace.set(e); pairHold.set(h) })
}

func settled(e *pairEnv) bool {
	for _, s := range e.s {
		if st := s.chunks.S3Status(0); st["unconfirmed"].(int) != 0 || st["pending"].(int64) != 0 {
			return false
		}
	}
	return true
}

// One node of a pair uploads each chunk: with -durability peer the
// replica, the primary confirming its copy from the replica's upload; with
// -durability s3 the primary (the ack waits on it). S3 gets one recipe PUT
// per chunk and one copy of the bytes, and every chunk reads back from S3
// alone.
func TestPairOneUpload(t *testing.T) {
	for _, dur := range []string{"peer", "s3"} {
		t.Run(dur, func(t *testing.T) {
			shortPair(t)
			f, u := newFakeS3(t)
			e := newPair(t, pairOpts{durability: dur, s3: [2]string{u, u}})
			const n = 16
			var raws [][]byte
			for i := range n {
				raw := randChunk(256 << 10)
				raws = append(raws, raw)
				if st, msg := pairPut(t, e.http[i%2], shaHex(raw), dedupe.Encode(raw), codec); st != 200 {
					t.Fatalf("%d %s", st, msg)
				}
			}
			waitFor(t, "both nodes confirm every chunk", func() bool { return settled(e) })
			if got := f.countKind("recipes"); got != n {
				t.Fatalf("%d recipes stored", got)
			}
			var bytesUp, confirmed int64
			for _, s := range e.s {
				bytesUp += s.chunks.s3PutBytes.Load()
				confirmed += s.chunks.pairConfirmed.Load()
			}
			if bytesUp > n*(256<<10)*11/10 || confirmed != n || f.puts.Load() > 2*n { // a recipe each, packs shared (-durability s3: one per ack)
				t.Fatalf("uploaded %d bytes for %d of data, %d object PUTs, %d confirmed from the peer", bytesUp, n*(256<<10), f.puts.Load(), confirmed)
			}
			for _, s := range e.s {
				s.chunks.DropCache(true)
			}
			for _, raw := range raws {
				if got, err := e.s[0].chunks.fetchS3(shaHex(raw)); err != nil {
					t.Fatalf("read back from S3: %v", err)
				} else if b, _ := dedupe.Decode(got); !bytes.Equal(b, raw) {
					t.Fatal("read back the wrong bytes")
				}
			}
		})
	}
}

// The uploader cannot upload and then dies: the other node uploads every
// chunk itself, and S3 has each one.
func TestPairUploaderDies(t *testing.T) {
	shortPair(t)
	f, u := newFakeS3(t)
	// S3 down: node 1, the uploader with -durability peer, never gets its
	// uploads through (node 0 uploads nothing while it defers)
	f.down.Store(true)
	e := newPair(t, pairOpts{durability: "peer", s3: [2]string{u, u}})
	const n = 8
	var shas []string
	for range n {
		raw := randChunk(128 << 10)
		shas = append(shas, shaHex(raw))
		if st, msg := pairPut(t, e.http[0], shaHex(raw), dedupe.Encode(raw), codec); st != 200 {
			t.Fatalf("%d %s", st, msg)
		}
	}
	time.Sleep(500 * time.Millisecond)
	cs0 := e.s[0].chunks
	if cs0.pairTaken.Load() != 0 || f.countKind("recipes") != 0 {
		t.Fatalf("took over %d, %d recipes, while the uploader was still uploading", cs0.pairTaken.Load(), f.countKind("recipes"))
	}
	e.s[1].Close()
	f.down.Store(false)
	waitFor(t, "node 0 uploads what the dead uploader held", func() bool {
		st := cs0.S3Status(0)
		return st["unconfirmed"].(int) == 0 && st["pending"].(int64) == 0
	})
	if cs0.pairTaken.Load() != n || f.countKind("recipes") != n {
		t.Fatalf("took over %d of %d, %d recipes", cs0.pairTaken.Load(), n, f.countKind("recipes"))
	}
	cs0.DropCache(true)
	for _, sha := range shas {
		if _, err := cs0.fetchS3(sha); err != nil {
			t.Fatalf("chunk not in S3: %v", err)
		}
	}
}

// The uploader stored a chunk but cannot be asked (it died right after its
// upload): the other node takes over by claiming that copy, uploading nothing.
func TestPairTakeOverClaimsPeerCopy(t *testing.T) {
	shortPair(t)
	pairErrGrace.set(3 * time.Second) // past the uploader's write-behind batch
	f, u := newFakeS3(t)
	var prox *httptest.Server
	e := newPair(t, pairOpts{durability: "peer", s3: [2]string{u, u}, proxy0: func(next string) string {
		nu, _ := url.Parse(next)
		rp := httputil.NewSingleHostReverseProxy(nu)
		prox = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/chunks/uploaded" {
				http.Error(w, "unreachable", 502)
				return
			}
			rp.ServeHTTP(w, r)
		}))
		return prox.URL
	}})
	defer prox.Close()
	cs0 := e.s[0].chunks
	raw := randChunk(128 << 10)
	if st, msg := pairPut(t, e.http[0], shaHex(raw), dedupe.Encode(raw), codec); st != 200 {
		t.Fatalf("%d %s", st, msg)
	}
	// The uploader sends the pack and recipe concurrently. A visible recipe
	// alone can leave the uploader's pack PUT racing the baseline below.
	waitFor(t, "the uploader stores it", func() bool {
		return f.countKind("recipes") == 1 && e.s[1].chunks.pending.Load() == 0
	})
	puts := f.puts.Load()
	waitFor(t, "node 0 settles it", func() bool { return cs0.S3Status(0)["unconfirmed"].(int) == 0 })
	if cs0.pairTaken.Load() != 1 || cs0.pairClaimed.Load() != 1 || f.puts.Load() != puts {
		t.Fatalf("taken %d, claimed %d, %d more object PUTs", cs0.pairTaken.Load(), cs0.pairClaimed.Load(), f.puts.Load()-puts)
	}
}

// A peer on another S3 store (another prefix) is never taken as having
// stored a chunk here: each node uploads its own.
func TestPairOtherStoreUploadsOwn(t *testing.T) {
	shortPair(t)
	f, u := newFakeS3(t)
	e := newPair(t, pairOpts{durability: "peer", s3: [2]string{u, u}, prefix: [2]string{"t/", "u/"}})
	raw := randChunk(64 << 10)
	if st, msg := pairPut(t, e.http[0], shaHex(raw), dedupe.Encode(raw), codec); st != 200 {
		t.Fatalf("%d %s", st, msg)
	}
	waitFor(t, "both settle", func() bool { return settled(e) })
	if !f.has("t/recipes/"+shaHex(raw)[:2]+"/"+shaHex(raw)) || e.s[0].chunks.pairConfirmed.Load() != 0 {
		t.Fatalf("node 0 relied on a copy in another store (confirmed %d)", e.s[0].chunks.pairConfirmed.Load())
	}
}

// The uploader answers "still uploading" for longer than the grace, then
// cannot be reached for less than it (a restart): nothing is taken over.
// Once it stays unreachable past the grace, everything is.
func TestPairPeerRestartWaitedOut(t *testing.T) {
	shortPair(t)
	pairErrGrace.set(time.Second)
	f, u := newFakeS3(t)
	f.down.Store(true) // the uploader's uploads never finish: it answers "pending"
	var fail atomic.Bool
	var prox *httptest.Server
	e := newPair(t, pairOpts{durability: "peer", s3: [2]string{u, u}, proxy0: func(next string) string {
		nu, _ := url.Parse(next)
		rp := httputil.NewSingleHostReverseProxy(nu)
		prox = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/chunks/uploaded" && fail.Load() {
				http.Error(w, "restarting", 502)
				return
			}
			rp.ServeHTTP(w, r)
		}))
		return prox.URL
	}})
	defer prox.Close()
	cs0 := e.s[0].chunks
	const n = 4
	for range n {
		raw := randChunk(64 << 10)
		if st, msg := pairPut(t, e.http[0], shaHex(raw), dedupe.Encode(raw), codec); st != 200 {
			t.Fatalf("%d %s", st, msg)
		}
	}
	time.Sleep(1500 * time.Millisecond) // pending past the grace
	fail.Store(true)
	time.Sleep(500 * time.Millisecond) // unreachable for less than it
	if got := cs0.pairTaken.Load(); got != 0 {
		t.Fatalf("took over %d chunks during a %v outage of a peer still uploading them", got, 500*time.Millisecond)
	}
	waitFor(t, "take over once the peer stays unreachable", func() bool { return cs0.pairTaken.Load() == n })
}

// The replica stores slowly (a busy disk) while the primary's copy is long
// stored: the primary does not ask about the chunk before its PUT is
// answered, so it never finds the replica without it and uploads nothing.
func TestPairSlowReplicaNotTakenOver(t *testing.T) {
	shortPair(t)
	f, u := newFakeS3(t)
	e := newPair(t, pairOpts{durability: "peer", s3: [2]string{u, u}, slowDir1: 600 * time.Millisecond})
	raw := randChunk(64 << 10)
	if st, msg := pairPut(t, e.http[0], shaHex(raw), dedupe.Encode(raw), codec); st != 200 {
		t.Fatalf("%d %s", st, msg)
	}
	waitFor(t, "both settle", func() bool { return settled(e) })
	cs0 := e.s[0].chunks
	if cs0.pairTaken.Load() != 0 || cs0.s3PutBytes.Load() != 0 || f.countKind("recipes") != 1 {
		t.Fatalf("primary took over %d, uploaded %d bytes", cs0.pairTaken.Load(), cs0.s3PutBytes.Load())
	}
}
