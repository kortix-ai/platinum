package regionalcache

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func storeBlock(t *testing.T, s *Store, i int) string {
	t.Helper()
	body := []byte(fmt.Sprintf("volume block %d", i))
	sha := storeTestSHA(body)
	if _, _, err := s.Put(context.Background(), sha, bytes.NewReader(body)); err != nil {
		t.Fatal(err)
	}
	return sha
}

// Store.ExtendPins pins what the node has for the holder, and names what it
// does not have, in one pass.
func TestStoreExtendPinsReportsMissing(t *testing.T) {
	now := time.Unix(1000, 0)
	s := newTestStore(t, 1<<30, 256, func() time.Time { return now })
	a, b := storeBlock(t, s, 1), storeBlock(t, s, 2)
	gone := storeTestSHA([]byte("never written"))
	missing, refused := s.ExtendPins([]string{a, gone, b}, "host_a", now.Add(time.Hour))
	if len(missing) != 1 || missing[0] != gone || len(refused) != 0 {
		t.Fatalf("missing %v refused %v", missing, refused)
	}
	if !s.Pinned(a) || !s.Pinned(b) || s.Pinned(gone) {
		t.Fatal("the extend did not pin exactly the objects here")
	}
	if s.pinEntries != 2 {
		t.Fatalf("pin entries %d, want 2", s.pinEntries)
	}
}

func batchRequest(t *testing.T, h http.Handler, holder string, until time.Time, shas []string) *httptest.ResponseRecorder {
	t.Helper()
	body, _ := json.Marshal(shaBatch{SHAs: shas})
	req := httptest.NewRequest(http.MethodPost, PinBatchPath, bytes.NewReader(body))
	req.RemoteAddr = "127.0.0.1:1"
	req.Header.Set("Authorization", "Bearer "+testCacheToken)
	req.Header.Set(cacheClassHeader, VolCacheClass)
	if holder != "" {
		req.Header.Set(PinHolderHeader, holder)
	}
	if !until.IsZero() {
		req.Header.Set(PinUntilHeader, strconv.FormatInt(until.Unix(), 10))
	}
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	return rr
}

// POST /v1/pins/extend extends the holder's pins of the objects the node has,
// lists the ones it does not, and advertises the batch capability.
func TestServerBatchExtend(t *testing.T) {
	st, srv := newTestHTTPServer(t, 256)
	st.capacityBytes = 1 << 30
	h := srv.Handler()
	var shas []string
	for i := 0; i < 5; i++ {
		shas = append(shas, storeBlock(t, st, i))
	}
	gone := storeTestSHA([]byte("lost in a restart"))
	hour := time.Now().Add(time.Hour)

	rr := batchRequest(t, h, "host_a", hour, append(append([]string{}, shas...), gone))
	if rr.Code != http.StatusOK {
		t.Fatalf("batch extend: %d %s", rr.Code, rr.Body.String())
	}
	if caps := rr.Header().Get(PinCapsHeader); !strings.Contains(caps, "batch") || !strings.Contains(caps, "extend") || !strings.Contains(caps, "holder") {
		t.Fatalf("caps %q", caps)
	}
	var res PinExtendResult
	if err := json.Unmarshal(rr.Body.Bytes(), &res); err != nil {
		t.Fatal(err)
	}
	if len(res.Missing) != 1 || res.Missing[0] != gone || len(res.Refused) != 0 {
		t.Fatalf("result %+v", res)
	}
	for _, sha := range shas {
		if !st.Pinned(sha) {
			t.Fatalf("%s not pinned", sha)
		}
	}
	if st.Pinned(gone) {
		t.Fatal("an absent object was pinned")
	}

	// The pin is the named holder's: another holder's unpin leaves it, its own takes it.
	st.UnpinAs(shas[0], "host_b")
	if !st.Pinned(shas[0]) {
		t.Fatal("host_b's unpin released host_a's batch-extended pin")
	}
	st.UnpinAs(shas[0], "host_a")
	if st.Pinned(shas[0]) {
		t.Fatal("still pinned")
	}

	// Bad requests.
	if rr := batchRequest(t, h, "host_a", time.Time{}, shas); rr.Code != http.StatusBadRequest {
		t.Fatalf("no time: %d", rr.Code)
	}
	if rr := batchRequest(t, h, "host_a", hour, []string{"not-a-sha"}); rr.Code != http.StatusBadRequest {
		t.Fatalf("bad sha: %d", rr.Code)
	}
	if rr := batchRequest(t, h, strings.Repeat("h", maxPinHolderLen+1), hour, shas); rr.Code != http.StatusBadRequest {
		t.Fatalf("long holder: %d", rr.Code)
	}
	if rr := batchRequest(t, h, "host_a", hour, make([]string, MaxPinBatch+1)); rr.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized batch: %d", rr.Code)
	}
	req := httptest.NewRequest(http.MethodGet, PinBatchPath, nil)
	req.RemoteAddr = "127.0.0.1:1"
	req.Header.Set("Authorization", "Bearer "+testCacheToken)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET: %d", rec.Code)
	}
	noAuth := httptest.NewRequest(http.MethodPost, PinBatchPath, strings.NewReader(`{"shas":[]}`))
	noAuth.RemoteAddr = "127.0.0.1:1"
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, noAuth)
	if rec.Code != http.StatusUnauthorized && rec.Code != http.StatusForbidden {
		t.Fatalf("no auth: %d", rec.Code)
	}
}

// A batch that meets a full pin table reports the blocks it could not pin as
// refused, not as missing: the node has them.
func TestServerBatchExtendReportsRefused(t *testing.T) {
	st, srv := newTestHTTPServer(t, 256)
	st.capacityBytes = 2 * pinShare << 20 // room to pin two objects
	h := srv.Handler()
	var shas []string
	for i := 0; i < 4; i++ {
		shas = append(shas, storeBlock(t, st, i))
	}
	rr := batchRequest(t, h, "host_a", time.Now().Add(time.Hour), shas)
	var res PinExtendResult
	if err := json.Unmarshal(rr.Body.Bytes(), &res); err != nil || rr.Code != http.StatusOK {
		t.Fatalf("%d %v", rr.Code, err)
	}
	if len(res.Missing) != 0 || len(res.Refused) != 2 {
		t.Fatalf("result %+v, want 2 refused", res)
	}
	if rr.Header().Get("Retry-After") == "" {
		t.Fatal("no Retry-After on a refusal")
	}
}

// A node of the previous build: pins per holder with extend, but no batch
// endpoint (the path is a bad chunk id to it), or no pin capabilities at all.
type oldNode struct {
	srv       http.Handler
	active    atomic.Bool // the node answers as the previous build
	noCaps    atomic.Bool
	batchHits atomic.Int64
	oneHits   atomic.Int64
}

func (o *oldNode) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch {
	case r.URL.Path == PinBatchPath:
		o.batchHits.Add(1)
		http.Error(w, "invalid chunk id", http.StatusBadRequest)
		return
	case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/v1/pins/"):
		o.oneHits.Add(1)
	}
	rec := httptest.NewRecorder()
	o.srv.ServeHTTP(rec, r)
	for k, v := range rec.Header() {
		switch {
		case k != PinCapsHeader:
			w.Header()[k] = v
		case !o.noCaps.Load():
			w.Header().Set(PinCapsHeader, "holder,extend")
		}
	}
	w.WriteHeader(rec.Code)
	_, _ = w.Write(rec.Body.Bytes())
}

// The client sends a batch to each node for the objects it holds, learns the
// batch capability from the node's answers, and falls back to a request per
// object on a node of the previous build, and to ErrUnsupported on one with
// no pin capabilities.
func TestClientExtendPins(t *testing.T) {
	type node struct {
		st  *Store
		srv *Server
		ts  *httptest.Server
		old *oldNode
	}
	var nodes []*node
	var eps []Endpoint
	for i := 0; i < 2; i++ {
		st, srv := newTestHTTPServer(t, 256)
		st.capacityBytes = 1 << 30
		n := &node{st: st, srv: srv, old: &oldNode{srv: srv.Handler()}}
		var handler http.Handler = srv.Handler()
		n.ts = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if n.old.active.Load() {
				n.old.ServeHTTP(w, r)
				return
			}
			handler.ServeHTTP(w, r)
		}))
		t.Cleanup(n.ts.Close)
		nodes = append(nodes, n)
		eps = append(eps, Endpoint{URL: n.ts.URL})
	}
	c := newTestClient(t, Config{Endpoints: eps, BearerToken: testCacheToken, HostID: "host_a", Class: VolCacheClass})
	ctx := context.Background()
	hour := time.Now().Add(time.Hour)

	// Blocks spread over both nodes; one pinned put each teaches the caps.
	var shas []string
	for i := 0; i < 40; i++ {
		body := []byte(fmt.Sprintf("block %d", i))
		sha := storeTestSHA(body)
		if _, err := c.PutPinned(ctx, sha, body, hour); err != nil {
			t.Fatal(err)
		}
		shas = append(shas, sha)
	}
	held := func(n *node) int {
		n.st.mu.Lock()
		defer n.st.mu.Unlock()
		return len(n.st.pins)
	}
	if held(nodes[0]) == 0 || held(nodes[1]) == 0 {
		t.Fatalf("blocks did not spread: %d and %d", held(nodes[0]), held(nodes[1]))
	}
	for _, sha := range shas {
		for _, n := range nodes {
			n.st.UnpinAs(sha, "host_a")
		}
	}
	gone := storeTestSHA([]byte("a block the node lost"))
	failed := c.ExtendPins(ctx, append(append([]string{}, shas...), gone), hour)
	if len(failed) != 1 || !errors.Is(failed[gone], ErrMiss) {
		t.Fatalf("failed %v, want only the lost block as a miss", failed)
	}
	for _, sha := range shas {
		if !nodes[0].st.Pinned(sha) && !nodes[1].st.Pinned(sha) {
			t.Fatalf("%s not extended on the node that holds it", sha)
		}
	}
	if c.ExtendPins(ctx, nil, hour) != nil {
		t.Fatal("an empty batch failed")
	}
	if f := c.ExtendPins(ctx, []string{"zz"}, hour); f["zz"] == nil {
		t.Fatal("an invalid sha was not reported")
	}

	// Node of the previous build: no batch cap, so one request per block.
	for _, n := range nodes {
		n.old.active.Store(true)
		n.old.oneHits.Store(0)
		n.old.batchHits.Store(0)
	}
	// Each node says its caps again: a block that hashes to it teaches them.
	for _, n := range nodes {
		for i, sha := range shas {
			if c.order(sha)[0].base.String() == n.ts.URL {
				if _, err := c.PutPinned(ctx, sha, []byte(fmt.Sprintf("block %d", i)), hour); err != nil {
					t.Fatal(err)
				}
				break
			}
		}
	}
	for _, sha := range shas {
		for _, n := range nodes {
			n.st.UnpinAs(sha, "host_a")
		}
	}
	failed = c.ExtendPins(ctx, append(append([]string{}, shas...), gone), hour)
	if len(failed) != 1 || !errors.Is(failed[gone], ErrMiss) {
		t.Fatalf("previous build: failed %v", failed)
	}
	if nodes[0].old.batchHits.Load()+nodes[1].old.batchHits.Load() != 0 {
		t.Fatal("a batch was sent to a node that did not advertise it")
	}
	if got := nodes[0].old.oneHits.Load() + nodes[1].old.oneHits.Load(); got != int64(len(shas)+1) {
		t.Fatalf("previous build: %d single extends, want %d", got, len(shas)+1)
	}
	for _, sha := range shas {
		if !nodes[0].st.Pinned(sha) && !nodes[1].st.Pinned(sha) {
			t.Fatalf("%s not extended by the fallback", sha)
		}
	}

	// A node with no pin capabilities cannot extend at all.
	for _, n := range nodes {
		n.old.noCaps.Store(true)
	}
	if _, err := c.PutPinned(ctx, shas[0], []byte("block 0"), hour); err != nil {
		t.Fatal(err)
	}
	if _, err := c.PutPinned(ctx, shas[1], []byte("block 1"), hour); err != nil {
		t.Fatal(err)
	}
	failed = c.ExtendPins(ctx, shas[:2], hour)
	if len(failed) != 2 || !errors.Is(failed[shas[0]], ErrUnsupported) || !errors.Is(failed[shas[1]], ErrUnsupported) {
		t.Fatalf("no caps: failed %v", failed)
	}
}

// A node that does not know the batch path at all (its capabilities were
// last seen as holder,extend,batch from a build that since rolled back) is
// answered ErrUnsupported and forgotten as a batch node.
func TestClientExtendPinsRolledBackNode(t *testing.T) {
	st, srv := newTestHTTPServer(t, 256)
	st.capacityBytes = 1 << 30
	var rolledBack atomic.Bool
	old := &oldNode{srv: srv.Handler()}
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if rolledBack.Load() {
			old.ServeHTTP(w, r)
			return
		}
		srv.Handler().ServeHTTP(w, r)
	}))
	defer ts.Close()
	c := newTestClient(t, Config{Endpoints: []Endpoint{{URL: ts.URL}}, BearerToken: testCacheToken, HostID: "host_a", Class: VolCacheClass})
	ctx := context.Background()
	body := []byte("block")
	sha := storeTestSHA(body)
	hour := time.Now().Add(time.Hour)
	if _, err := c.PutPinned(ctx, sha, body, hour); err != nil {
		t.Fatal(err)
	}
	if !c.pinBatchFor(sha) {
		t.Fatal("no batch cap after a pinned put")
	}
	rolledBack.Store(true)
	if f := c.ExtendPins(ctx, []string{sha}, hour); !errors.Is(f[sha], ErrUnsupported) {
		t.Fatalf("failed %v, want ErrUnsupported", f)
	}
	if c.pinBatchFor(sha) {
		t.Fatal("still a batch node after it answered as the previous build")
	}
	// The next pass takes the single path.
	if _, err := c.PutPinned(ctx, sha, body, hour); err != nil {
		t.Fatal(err)
	}
	if f := c.ExtendPins(ctx, []string{sha}, hour); len(f) != 0 {
		t.Fatalf("failed %v", f)
	}
}

// heapAfter is the heap fn's result retains.
func heapAfter(fn func() any) (any, uint64) {
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	keep := fn()
	runtime.GC()
	runtime.ReadMemStats(&after)
	return keep, after.HeapAlloc - before.HeapAlloc
}

// The pin table stays bounded at the node's limit: objects at pinLimit (1M
// at most), holder entries at pinEntriesPerPin of that, the holders of one
// object at maxPinHolders, whatever the writers do. A pin that would pass a
// bound is refused (the writer waits for its S3 copy), and the counters match
// the table after every way a pin goes.
func TestPinTableStaysBounded(t *testing.T) {
	now := time.Unix(1000, 0)
	s := newTestStore(t, 1<<30, 256, func() time.Time { return now })
	const objects = 50
	s.capacityBytes = objects * pinShare << 20
	if got := s.pinLimit(); got != objects {
		t.Fatalf("pin limit %d, want %d", got, objects)
	}
	entryCap := s.pinEntryLimit()
	check := func(when string) {
		t.Helper()
		s.mu.Lock()
		defer s.mu.Unlock()
		n := 0
		for sha, hs := range s.pins {
			if len(hs) == 0 {
				t.Fatalf("%s: empty holder map left for %s", when, sha)
			}
			if len(hs) > maxPinHolders {
				t.Fatalf("%s: %d holders on one object", when, len(hs))
			}
			n += len(hs)
		}
		if n != s.pinEntries {
			t.Fatalf("%s: entry counter %d, table holds %d", when, s.pinEntries, n)
		}
		if len(s.pins) > s.pinLimit() || n > entryCap {
			t.Fatalf("%s: %d objects, %d entries past the bounds %d, %d", when, len(s.pins), n, s.pinLimit(), entryCap)
		}
	}

	// Many holders on every object: one object takes maxPinHolders, then the
	// table as a whole stops at the entry bound.
	var refused int
	for i := 0; i < objects; i++ {
		sha := storeTestSHA([]byte(fmt.Sprint("obj", i)))
		for h := 0; h < 2*maxPinHolders; h++ {
			if err := s.PinAs(sha, fmt.Sprint("host", h), now.Add(time.Hour)); err != nil {
				if !errors.Is(err, ErrTooManyPins) {
					t.Fatal(err)
				}
				refused++
			}
		}
	}
	check("holder flood")
	if refused == 0 {
		t.Fatal("nothing was refused")
	}
	if s.pinEntries != entryCap {
		t.Fatalf("%d entries, want the table full at %d", s.pinEntries, entryCap)
	}
	// A new object past the object bound is refused too.
	if err := s.PinAs(storeTestSHA([]byte("one more")), "host0", now.Add(time.Hour)); !errors.Is(err, ErrTooManyPins) {
		t.Fatalf("pin past the bounds: %v", err)
	}

	// Releases free room: an unpin, an expiry and a past-time pin each keep
	// the counter true and let new pins in.
	sha0 := storeTestSHA([]byte("obj0"))
	s.UnpinAs(sha0, "host0")
	check("unpin")
	if err := s.PinAs(sha0, "host0", now.Add(time.Hour)); err != nil {
		t.Fatalf("pin after an unpin freed room: %v", err)
	}
	_ = s.PinAs(sha0, "host0", now.Add(-time.Second)) // a time already past is a release
	check("past-time pin")
	if err := s.PinAs(sha0, "host0", now.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	now = now.Add(2 * time.Hour)
	if err := s.PinAs(storeTestSHA([]byte("fresh")), "host0", now.Add(time.Hour)); err != nil {
		t.Fatalf("pin after every pin ran out: %v", err)
	}
	check("expiry sweep")
	if s.pinEntries != 1 || len(s.pins) != 1 {
		t.Fatalf("after the sweep: %d entries on %d objects, want 1 and 1", s.pinEntries, len(s.pins))
	}
	s.UnpinAs(storeTestSHA([]byte("fresh")), "host0")
	check("empty")
	if s.pinEntries != 0 || len(s.pins) != 0 {
		t.Fatal("pin table not empty")
	}
}

// At the largest table a node can have (pinLimit at maxPins objects) the
// holder maps stay small: the table's size is the objects times a handful of
// holders. Measured at a tenth of that, since the cost is linear.
func TestPinTableMemoryAtTheLimit(t *testing.T) {
	if testing.Short() {
		t.Skip("allocates the table")
	}
	s := newTestStore(t, 1<<30, 256, nil)
	s.capacityBytes = int64(maxPins) * pinShare << 20 // the largest node
	if got := s.pinLimit(); got != maxPins {
		t.Fatalf("pin limit %d, want %d", got, maxPins)
	}
	if got := s.pinEntryLimit(); got != maxPins*pinEntriesPerPin {
		t.Fatalf("entry limit %d", got)
	}
	const objects = maxPins / 10
	until := time.Now().Add(time.Hour)
	shas := make([]string, objects)
	for i := range shas {
		shas[i] = storeTestSHA([]byte(strconv.Itoa(i)))
	}
	hosts := []string{"host_a", "host_b", "host_c", "host_d"} // pinEntriesPerPin holders each
	_, bytesUsed := heapAfter(func() any {
		for _, sha := range shas {
			for _, h := range hosts {
				if err := s.PinAs(sha, h, until); err != nil {
					t.Fatal(err)
				}
			}
		}
		return s
	})
	perObject := float64(bytesUsed) / objects
	t.Logf("%d objects x %d holders: %.0f B per object, %.0f MiB extrapolated to %d objects", objects, len(hosts), perObject, perObject*maxPins/(1<<20), maxPins)
	// Generous: a four-holder map is a few hundred bytes. The point is that
	// the table at the limit is hundreds of MiB, not a size that grows with
	// the number of holders (64 per object would be 16x this).
	if perObject > 1500 {
		t.Fatalf("%.0f B per pinned object with %d holders", perObject, len(hosts))
	}
	if s.pinEntries != objects*len(hosts) {
		t.Fatalf("entries %d", s.pinEntries)
	}
	runtime.KeepAlive(s)
}
