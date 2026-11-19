package regionalcache

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync/atomic"
	"testing"
	"time"
)

// A full pin table refuses new pins without walking the pins still held:
// thousands of refusals cost what a handful do, and the pins that ran out
// are reclaimed (only those) once their time has come.
func TestPinTableFullRefusesWithoutSweeping(t *testing.T) {
	now := time.Unix(1_000_000, 0)
	s := newTestStore(t, 1<<30, 256, func() time.Time { return now })
	const objects = 1 << 17
	s.capacityBytes = objects * pinShare << 20
	if got := s.pinLimit(); got != objects {
		t.Fatalf("pin limit %d, want %d", got, objects)
	}
	// Half run out in 10 minutes, half in an hour.
	for i := 0; i < objects; i++ {
		until := now.Add(time.Hour)
		if i%2 == 0 {
			until = now.Add(10 * time.Minute)
		}
		if err := s.PinAs(strconv.Itoa(i), "host_a", until); err != nil {
			t.Fatal(err)
		}
	}

	// Each refusal used to sweep all 131072 pins under s.mu: 4096 of them
	// took minutes. Now each is one look at the expiry index.
	start := time.Now()
	var longest time.Duration
	for i := 0; i < 4096; i++ {
		t0 := time.Now()
		if err := s.PinAs(fmt.Sprint("new", i), "host_a", now.Add(time.Hour)); !errors.Is(err, ErrTooManyPins) {
			t.Fatalf("pin past a full table: %v", err)
		}
		longest = max(longest, time.Since(t0))
	}
	if took := time.Since(start); took > 2*time.Second {
		t.Fatalf("4096 refusals at a full table took %v (longest %v)", took, longest)
	}
	t.Logf("4096 refusals at a full table: %v, longest %v", time.Since(start), longest)

	// A batch extend at a full table holds s.mu at most pinExtendLockSpan
	// objects at a time: a read in between is not held up for the batch.
	shas := make([]string, 4096)
	for i := range shas {
		shas[i] = fmt.Sprint("absent", i)
	}
	missing, refused := s.ExtendPins(shas, "host_b", now.Add(time.Hour))
	if len(missing) != len(shas) || len(refused) != 0 {
		t.Fatalf("missing %d refused %d", len(missing), len(refused))
	}

	// The first half runs out: the next pin reclaims those and only those.
	now = now.Add(10*time.Minute + time.Second)
	if err := s.PinAs("fresh", "host_a", now.Add(time.Hour)); err != nil {
		t.Fatalf("pin after half the table ran out: %v", err)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.pins) != objects/2+1 || s.pinEntries != objects/2+1 {
		t.Fatalf("after reclaim: %d objects, %d entries, want %d", len(s.pins), s.pinEntries, objects/2+1)
	}
	indexed := 0
	for _, b := range s.pinExpiry {
		indexed += len(b)
	}
	if indexed != s.pinEntries {
		t.Fatalf("expiry index holds %d entries, table %d", indexed, s.pinEntries)
	}
	if _, ok := s.pins["1"]; !ok {
		t.Fatal("a pin still held was reclaimed")
	}
	if _, ok := s.pins["0"]; ok {
		t.Fatal("a pin that ran out was kept")
	}
}

// The expiry index follows every way a pin changes: an extension moves it,
// an unpin and an eviction-time check drop it, and the counters and index
// agree with the table after each.
func TestPinExpiryIndexFollowsTheTable(t *testing.T) {
	now := time.Unix(2_000_000, 0)
	s := newTestStore(t, 1<<30, 256, func() time.Time { return now })
	check := func(when string) {
		t.Helper()
		s.mu.Lock()
		defer s.mu.Unlock()
		n := 0
		for sha, hs := range s.pins {
			for h, until := range hs {
				n++
				if _, ok := s.pinExpiry[pinSec(until)][pinRef{sha, h}]; !ok {
					t.Fatalf("%s: %s/%s not indexed at its time", when, sha, h)
				}
			}
		}
		indexed := 0
		for _, b := range s.pinExpiry {
			indexed += len(b)
		}
		if n != s.pinEntries || indexed != n {
			t.Fatalf("%s: table %d, counter %d, index %d", when, n, s.pinEntries, indexed)
		}
	}
	for _, h := range []string{"a", "b", "c"} {
		if err := s.PinAs("x", h, now.Add(time.Minute)); err != nil {
			t.Fatal(err)
		}
	}
	check("pinned")
	if err := s.PinAs("x", "a", now.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	check("extended")
	s.UnpinAs("x", "b")
	check("unpinned")
	now = now.Add(2 * time.Minute)
	if !s.Pinned("x") {
		t.Fatal("a's extended pin is not held")
	}
	check("checked after c ran out")
	now = now.Add(2 * time.Hour)
	s.mu.Lock()
	s.reclaimPinsLocked(now)
	s.mu.Unlock()
	check("reclaimed")
	if s.pinEntries != 0 || len(s.pins) != 0 || len(s.pinExpiry) != 0 || s.pinExpiryAt.Len() != 0 {
		t.Fatalf("not empty: %d entries, %d objects, %d seconds, %d queued", s.pinEntries, len(s.pins), len(s.pinExpiry), s.pinExpiryAt.Len())
	}
}

func pinnedPut(h http.Handler, sha, holder string, body []byte) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPut, "/v1/chunks/"+sha, bytes.NewReader(body))
	req.RemoteAddr = "127.0.0.1:1"
	req.Header.Set("Authorization", "Bearer "+testCacheToken)
	req.Header.Set(cacheClassHeader, VolCacheClass)
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set(PinUntilHeader, strconv.FormatInt(time.Now().Add(time.Hour).Unix(), 10))
	req.Header.Set(PinHolderHeader, holder)
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	return rr
}

// A pinned PUT that arrives while another PUT of the same block is in flight
// answers with what really happened to the block: it waits for the other, and
// when that one fails it stores its own bytes. It never answers 202 for a
// block that is not stored.
func TestServerCoalescedPinnedPutReportsTheRealOutcome(t *testing.T) {
	for _, leaderFails := range []bool{true, false} {
		t.Run(fmt.Sprintf("leaderFails=%v", leaderFails), func(t *testing.T) {
			body := []byte("a fast-acked volume frame")
			sha := storeTestSHA(body)
			entered := make(chan struct{})
			release := make(chan struct{})
			var calls atomic.Int32
			verify := func(ctx context.Context, want string, encoded []byte) error {
				if calls.Add(1) == 1 {
					close(entered)
					<-release
					if leaderFails {
						return errors.New("leader's bytes did not verify")
					}
				}
				return rawVerifier(ctx, want, encoded)
			}
			store, err := NewStore(StoreConfig{
				Root: t.TempDir(), CapacityBytes: 1 << 20, MaxObjectBytes: 256,
				HighWatermark: .8, LowWatermark: .5,
			}, verify)
			if err != nil {
				t.Fatal(err)
			}
			srv, err := NewServer(ServerConfig{
				Store: store, BearerToken: testCacheToken, LegacyStaticMode: true,
				MaxConcurrentData: 16, MaxConcurrentGets: 4, MaxConcurrentPuts: 4,
			})
			if err != nil {
				t.Fatal(err)
			}
			h := srv.Handler()
			leader := make(chan int, 1)
			go func() { leader <- pinnedPut(h, sha, "host_a", body).Code }()
			<-entered
			follower := make(chan int, 1)
			go func() { follower <- pinnedPut(h, sha, "host_b", body).Code }()
			for srv.coalescedPuts.Load() == 0 {
				time.Sleep(time.Millisecond)
			}
			select {
			case code := <-follower:
				t.Fatalf("coalesced pinned put answered %d before the leader finished", code)
			case <-time.After(50 * time.Millisecond):
			}
			close(release)
			lc, fc := <-leader, <-follower
			if leaderFails {
				if lc < 400 {
					t.Fatalf("failing leader answered %d", lc)
				}
				if fc != http.StatusCreated {
					t.Fatalf("follower answered %d, want it to store its own bytes (201)", fc)
				}
			} else if lc != http.StatusCreated || fc != http.StatusNoContent {
				t.Fatalf("leader %d follower %d, want 201 and 204", lc, fc)
			}
			f, _, err := store.Open(sha)
			if err != nil {
				t.Fatalf("block not stored after the follower's success: %v", err)
			}
			f.Close()
			if !store.Pinned(sha) {
				t.Fatal("block not pinned")
			}
		})
	}
}

// Against a node that still answers a coalesced pinned PUT with 202, the
// client asks again and reports stored only once the node confirms it;
// a node that never confirms is a failed pinned write.
func TestPutPinnedDoesNotCountAcceptedAsStored(t *testing.T) {
	for _, confirmAfter := range []int{2, 1 << 30} {
		var puts atomic.Int32
		ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set(PinCapsHeader, PinCaps)
			if int(puts.Add(1)) <= confirmAfter {
				w.WriteHeader(http.StatusAccepted)
				return
			}
			w.WriteHeader(http.StatusNoContent)
		}))
		c := newTestClient(t, Config{Endpoints: []Endpoint{{URL: ts.URL}}, BearerToken: testCacheToken, HostID: "host_a", Class: VolCacheClass})
		body := []byte("block")
		_, err := c.PutPinned(context.Background(), storeTestSHA(body), body, time.Now().Add(time.Hour))
		if confirmAfter == 2 {
			if err != nil || puts.Load() != 3 {
				t.Fatalf("err %v after %d puts, want stored on the third", err, puts.Load())
			}
		} else if !errors.Is(err, errPinUnconfirmed) || puts.Load() != pinConfirmAttempts {
			t.Fatalf("err %v after %d puts, want unconfirmed after %d", err, puts.Load(), pinConfirmAttempts)
		}
		if !c.order(storeTestSHA(body))[0].availableForFill(time.Now()) {
			t.Fatal("an unconfirmed answer counted against the node")
		}
		ts.Close()
	}
}

// A node whose table never fills still drops the seconds its pins ran out
// at: a day of a pin and an unpin every second leaves the index at most the
// seconds of the next MaxPinFor, and a refusal at a full table afterwards
// has no backlog to work through.
func TestPinExpiryIndexStaysBoundedWhenNeverFull(t *testing.T) {
	now := time.Unix(3_000_000, 0)
	s := newTestStore(t, 1<<30, 256, func() time.Time { return now })
	const objects = 1024
	s.capacityBytes = objects * pinShare << 20
	bound := int(MaxPinFor/time.Second) + 2
	for i := 0; i < 86_400; i++ {
		now = now.Add(time.Second)
		sha := strconv.Itoa(i)
		if err := s.PinAs(sha, "host_a", now.Add(MaxPinFor)); err != nil {
			t.Fatal(err)
		}
		s.UnpinAs(sha, "host_a")
		// A pin that is never released runs out on its own.
		if i%7 == 0 {
			if err := s.PinAs("held"+sha, "host_b", now.Add(time.Duration(i%3600)*time.Second+time.Second)); err != nil {
				t.Fatal(err)
			}
		}
		if len(s.pinExpiry) > bound || s.pinExpiryAt.Len() > bound {
			t.Fatalf("second %d: %d seconds indexed, %d queued, bound %d", i, len(s.pinExpiry), s.pinExpiryAt.Len(), bound)
		}
	}
	t.Logf("after a day: %d seconds indexed, %d queued, %d pins", len(s.pinExpiry), s.pinExpiryAt.Len(), len(s.pins))
	for i := 0; len(s.pins) < objects; i++ {
		if err := s.PinAs(fmt.Sprint("fill", i), "host_a", now.Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
	}
	start := time.Now()
	if err := s.PinAs("one more", "host_a", now.Add(time.Hour)); !errors.Is(err, ErrTooManyPins) {
		t.Fatalf("pin past a full table: %v", err)
	}
	if took := time.Since(start); took > 50*time.Millisecond {
		t.Fatalf("refusal after a day took %v", took)
	}
}

// Pinned PUTs waiting on another write of their block hold no admission
// slot: other volume writes keep flowing past them, the waiters on one block
// are bounded, and when the write they wait on fails exactly one of them
// stores the block while the rest take its outcome.
func TestCoalescedPinnedPutsWaitWithoutAdmissionSlots(t *testing.T) {
	body := []byte("one block many hosts write")
	sha := storeTestSHA(body)
	entered := make(chan struct{})
	release := make(chan struct{})
	var calls atomic.Int32
	verify := func(ctx context.Context, want string, encoded []byte) error {
		if want == sha && calls.Add(1) == 1 {
			close(entered)
			<-release
			return errors.New("leader's bytes did not verify")
		}
		return rawVerifier(ctx, want, encoded)
	}
	store, err := NewStore(StoreConfig{
		Root: t.TempDir(), CapacityBytes: 1 << 20, MaxObjectBytes: 256,
		HighWatermark: .8, LowWatermark: .5,
	}, verify)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := NewServer(ServerConfig{
		Store: store, BearerToken: testCacheToken, LegacyStaticMode: true,
		MaxConcurrentData: 16, MaxConcurrentGets: 8, MaxConcurrentPuts: 4,
	})
	if err != nil {
		t.Fatal(err)
	}
	store.capacityBytes = 1 << 32 // pin room for every holder
	if srv.volWriteLimit >= maxPinWaitersPerPut {
		t.Fatalf("volume write share %d does not show the starvation", srv.volWriteLimit)
	}
	h := srv.Handler()
	leader := make(chan int, 1)
	go func() { leader <- pinnedPut(h, sha, "host_lead", body).Code }()
	<-entered
	waiting := func() int64 {
		srv.putMu.Lock()
		defer srv.putMu.Unlock()
		return srv.pinWaiters
	}
	// One after another: each must get in although more of them than the
	// volume write share are already waiting.
	followers := make(chan int, maxPinWaitersPerPut)
	for i := 0; i < maxPinWaitersPerPut; i++ {
		go func() { followers <- pinnedPut(h, sha, fmt.Sprint("host_", i), body).Code }()
		deadline := time.Now().Add(10 * time.Second)
		for waiting() < int64(i+1) {
			select {
			case code := <-followers:
				t.Fatalf("follower %d answered %d instead of waiting", i, code)
			default:
			}
			if time.Now().After(deadline) {
				t.Fatalf("%d waiters, want %d", waiting(), i+1)
			}
			time.Sleep(time.Millisecond)
		}
	}
	if rr := pinnedPut(h, sha, "host_extra", body); rr.Code != http.StatusServiceUnavailable || rr.Header().Get("Retry-After") == "" {
		t.Fatalf("waiter past the bound answered %d", rr.Code)
	}
	for i := 0; i < 4; i++ {
		other := []byte(fmt.Sprint("another volume block ", i))
		if rr := pinnedPut(h, storeTestSHA(other), "host_other", other); rr.Code != http.StatusCreated {
			t.Fatalf("unrelated volume write behind %d waiters answered %d", maxPinWaitersPerPut, rr.Code)
		}
	}
	close(release)
	if lc := <-leader; lc < 400 {
		t.Fatalf("failing leader answered %d", lc)
	}
	created := 0
	for i := 0; i < maxPinWaitersPerPut; i++ {
		switch code := <-followers; code {
		case http.StatusCreated:
			created++
		case http.StatusNoContent:
		default:
			t.Fatalf("follower answered %d", code)
		}
	}
	if created != 1 {
		t.Fatalf("%d followers stored the block, want 1", created)
	}
	if !store.Pinned(sha) || waiting() != 0 || srv.activeWrites.Load() != 0 || srv.activeData.Load() != 0 {
		t.Fatalf("pinned %v, waiters %d, writes %d, data %d", store.Pinned(sha), waiting(), srv.activeWrites.Load(), srv.activeData.Load())
	}
}
