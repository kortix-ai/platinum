package regionalcache

import (
	"bytes"
	"context"
	"fmt"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
)

// Fill a real node past its high watermark through the real host client:
// cold-hinted snapshot chunks go first, then read-path fills, then live
// snapshots oldest first (raising evicting_live), and templates survive all
// of it. /v1/has reports exactly what is left.
func TestRankedEvictionTakesColdThenFillsThenOldestLiveAndKeepsTemplates(t *testing.T) {
	var mu sync.Mutex
	clock := time.Unix(1_800_000_000, 0)
	now := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		clock = clock.Add(time.Second)
		return clock
	}
	store, err := NewStore(StoreConfig{Root: t.TempDir(), CapacityBytes: 1000, MaxObjectBytes: 64, HighWatermark: 0.8, LowWatermark: 0.5, Now: now}, rawVerifier)
	if err != nil {
		t.Fatal(err)
	}
	node, err := NewServer(ServerConfig{Store: store, BearerToken: testCacheToken, LegacyStaticMode: true, MaxConcurrentData: 16, MaxConcurrentGets: 8, MaxConcurrentPuts: 4})
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(node.Handler())
	defer ts.Close()
	client := newTestClient(t, Config{Endpoints: []Endpoint{{URL: ts.URL}}, BearerToken: testCacheToken})

	// 50-byte objects; the node evicts to 500 bytes when a write would pass 800.
	obj := func(name string) []byte { return []byte(fmt.Sprintf("%-50s", name)) }
	put := func(class string, names ...string) []string {
		t.Helper()
		var shas []string
		for _, n := range names {
			body := obj(n)
			if err := client.PutProducer(chunkclass.WithClass(context.Background(), class), storeTestSHA(body), body); err != nil {
				t.Fatalf("put %s: %v", n, err)
			}
			shas = append(shas, storeTestSHA(body))
		}
		return shas
	}
	held := func(shas []string) int {
		t.Helper()
		got, err := client.Has(context.Background(), ts.URL, shas)
		if err != nil {
			t.Fatal(err)
		}
		return len(got)
	}

	templates := put(chunkclass.Template, "t1", "t2", "t3", "t4")
	oldGen := put(chunkclass.SnapMem, "a1", "a2", "a3", "a4")
	liveB := put(chunkclass.SnapMem, "b1", "b2", "b3", "b4")
	fills := put(chunkclass.Fill, "f1", "f2")
	if marked, err := client.Cold(context.Background(), append(append([]string{}, oldGen...), templates...)); err != nil || marked != 4 {
		t.Fatalf("cold hints marked %d (err %v), want the 4 snapshot chunks and none of the templates", marked, err)
	}

	// 700 + 150 crosses 800: six objects go, the four cold and the two fills.
	liveC := put(chunkclass.SnapMem, "c1", "c2", "c3")
	if n := held(oldGen); n != 0 {
		t.Fatalf("%d cold chunks survived while live data was kept", n)
	}
	if n := held(fills); n != 0 {
		t.Fatalf("%d fills survived the first pass", n)
	}
	if n := held(liveB) + held(liveC); n != 7 {
		t.Fatalf("live snapshot chunks held = %d, want all 7 (nothing live goes while cold or unknown data remains)", n)
	}
	if ev := store.Eviction(); ev.EvictingLive {
		t.Fatalf("evicting_live set after evicting only cold and fill data: %+v", ev)
	}

	// Keep writing live data until the node has to give some up.
	liveD := put(chunkclass.SnapMem, "d1", "d2", "d3", "d4", "e1", "e2")
	ev := store.Eviction()
	if !ev.EvictingLive {
		t.Fatalf("evicting_live not set after live data was evicted: %+v", ev)
	}
	if n := held(templates); n != 4 {
		t.Fatalf("templates held = %d, want 4: live snapshots must all go before any template", n)
	}
	// Oldest stop first: the b generation goes before c, c before d.
	if held(liveB) != 0 || held(liveC) == 3 || held(liveD) != 6 {
		t.Fatalf("live eviction order wrong: b=%d c=%d d=%d", held(liveB), held(liveC), held(liveD))
	}
	byRank := map[string]RankStat{}
	for _, r := range ev.Ranks {
		byRank[r.Rank] = r
	}
	if byRank["cold"].Evictions != 4 || byRank["unknown"].Evictions != 2 || byRank["template"].Evictions != 0 || byRank["live"].Evictions == 0 {
		t.Fatalf("evictions by rank = %+v", ev.Ranks)
	}
}

// A template chunk lands on both nodes a read asks; a snapshot chunk on one.
func TestTemplateProducerWritesBothReadNodes(t *testing.T) {
	var urls []string
	var stores []*Store
	for i := 0; i < 2; i++ {
		s := newTestStore(t, 1<<20, 4096, nil)
		h, err := NewServer(ServerConfig{Store: s, BearerToken: testCacheToken, LegacyStaticMode: true, MaxConcurrentData: 16, MaxConcurrentGets: 8, MaxConcurrentPuts: 4})
		if err != nil {
			t.Fatal(err)
		}
		ts := httptest.NewServer(h.Handler())
		t.Cleanup(ts.Close)
		urls, stores = append(urls, ts.URL), append(stores, s)
	}
	client := newTestClient(t, Config{Endpoints: []Endpoint{{URL: urls[0]}, {URL: urls[1]}}, BearerToken: testCacheToken})
	count := func(sha string) int {
		n := 0
		for _, s := range stores {
			n += len(s.Has([]string{sha}))
		}
		return n
	}
	tpl, snap := []byte("template chunk"), []byte("snapshot chunk")
	ctx := context.Background()
	if err := client.PutProducer(chunkclass.WithClass(ctx, chunkclass.Template), storeTestSHA(tpl), tpl); err != nil {
		t.Fatal(err)
	}
	if err := client.PutProducer(chunkclass.WithClass(ctx, chunkclass.SnapMem), storeTestSHA(snap), snap); err != nil {
		t.Fatal(err)
	}
	if count(storeTestSHA(tpl)) != 2 || count(storeTestSHA(snap)) != 1 {
		t.Fatalf("copies: template=%d (want 2) snapshot=%d (want 1)", count(storeTestSHA(tpl)), count(storeTestSHA(snap)))
	}
}

// A producer write of an object a host earlier hinted cold is new evidence
// that a manifest uses it: the hint no longer applies. A read-path fill is
// not producer evidence and leaves the hint in place.
func TestProducerWriteClearsAnObsoleteColdHint(t *testing.T) {
	s := newTestStore(t, 1<<20, 4096, nil)
	ctx := context.Background()
	rank := func(sha string) string {
		s.mu.Lock()
		defer s.mu.Unlock()
		return RankName(int(s.entries[sha].heapItem.rank))
	}
	body := []byte("rootfs block of a stopped sandbox")
	sha := storeTestSHA(body)
	if _, _, err := s.PutClass(ctx, sha, bytes.NewReader(body), chunkclass.SnapRootfs); err != nil {
		t.Fatal(err)
	}
	if s.Cold([]string{sha}) != 1 || rank(sha) != "cold" {
		t.Fatalf("cold hint not applied: rank %s", rank(sha))
	}
	if _, _, err := s.PutClass(ctx, sha, bytes.NewReader(body), chunkclass.Fill); err != nil {
		t.Fatal(err)
	}
	if got := rank(sha); got != "cold" {
		t.Fatalf("a fill cleared the cold hint: rank %s", got)
	}
	if _, _, err := s.PutClass(ctx, sha, bytes.NewReader(body), chunkclass.SnapRootfs); err != nil {
		t.Fatal(err)
	}
	if got := rank(sha); got == "cold" {
		t.Fatalf("a new producer write kept the object cold")
	}
}
