package regionalcache

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
)

// A host's labelled writes reach the node's index under their class, the
// class survives a node restart, a stronger duplicate PUT promotes it, and
// GET /v1/stats reports the split.
func TestChunkClassTravelsFromHostToNodeAndSurvivesRestart(t *testing.T) {
	root := t.TempDir()
	open := func() *Store {
		s, err := NewStore(StoreConfig{Root: root, CapacityBytes: 1 << 20, MaxObjectBytes: 4096, HighWatermark: 0.9, LowWatermark: 0.5}, rawVerifier)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	store := open()
	node, err := NewServer(ServerConfig{Store: store, BearerToken: testCacheToken, LegacyStaticMode: true, MaxConcurrentData: 16, MaxConcurrentGets: 8, MaxConcurrentPuts: 4})
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(node.Handler())
	defer ts.Close()
	client := newTestClient(t, Config{Endpoints: []Endpoint{{URL: ts.URL}}, BearerToken: testCacheToken})

	mem, tpl, fill := []byte("memory page"), []byte("template block"), []byte("read-path fill")
	ctx := context.Background()
	if err := client.PutProducer(chunkclass.WithClass(ctx, chunkclass.SnapMem), storeTestSHA(mem), mem); err != nil {
		t.Fatal(err)
	}
	// A template chunk first cached by a read that missed: Materializer offers
	// it under ForFill, which keeps a template a template.
	if err := client.PutProducer(chunkclass.WithClass(ctx, chunkclass.Fill), storeTestSHA(tpl), tpl); err != nil {
		t.Fatal(err)
	}
	if err := client.PutProducer(chunkclass.WithClass(ctx, chunkclass.ForFill(chunkclass.SnapRootfs)), storeTestSHA(fill), fill); err != nil {
		t.Fatal(err)
	}
	// The template's producer writes it: promoted, not duplicated.
	if err := client.PutProducer(chunkclass.WithClass(ctx, chunkclass.Template), storeTestSHA(tpl), tpl); err != nil {
		t.Fatal(err)
	}
	// And a later fill of it does not demote it.
	if err := client.PutProducer(chunkclass.WithClass(ctx, chunkclass.Fill), storeTestSHA(tpl), tpl); err != nil {
		t.Fatal(err)
	}

	want := map[string]int64{chunkclass.SnapMem: int64(len(mem)), chunkclass.Template: int64(len(tpl)), chunkclass.Fill: int64(len(fill))}
	check := func(stage string, got []ClassStat) {
		t.Helper()
		seen := map[string]int64{}
		for _, c := range got {
			seen[c.Class] = c.Bytes
		}
		for class, bytes := range want {
			if seen[class] != bytes {
				t.Fatalf("%s: class %s holds %d bytes, want %d (all: %+v)", stage, class, seen[class], bytes, got)
			}
		}
		if seen["unknown"] != 0 {
			t.Fatalf("%s: %d bytes fell back to unknown: %+v", stage, seen["unknown"], got)
		}
	}

	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/v1/stats", nil)
	req.Header.Set("Authorization", "Bearer "+testCacheToken)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var stats NodeStats
	if err := json.NewDecoder(resp.Body).Decode(&stats); err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/stats: status=%d err=%v", resp.StatusCode, err)
	}
	resp.Body.Close()
	check("live", stats.Classes)
	for _, tr := range stats.Traffic {
		if tr.Class == chunkclass.Template && tr.Puts != 1 {
			t.Fatalf("template PUTs counted %d, want 1 (the fills of it are fills)", tr.Puts)
		}
	}

	// Restart: the index is rebuilt from the files, and so are the classes.
	ts.Close()
	time.Sleep(10 * time.Millisecond)
	check("after restart", open().ClassStats())
}

// A template PUT that arrives while a fill of the same object is in flight
// waits for the fill and must still leave the object a template.
func TestConcurrentStrongerPutWaitingOnFillKeepsItsClass(t *testing.T) {
	body := []byte("template block")
	sha := storeTestSHA(body)
	entered, release := make(chan struct{}), make(chan struct{})
	var verifies atomic.Int32
	verify := func(ctx context.Context, got string, encoded []byte) error {
		if verifies.Add(1) == 1 {
			close(entered)
			<-release
		}
		return rawVerifier(ctx, got, encoded)
	}
	s, err := NewStore(StoreConfig{Root: t.TempDir(), CapacityBytes: 1 << 20, MaxObjectBytes: 4096, HighWatermark: 0.9, LowWatermark: 0.5}, verify)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	leader := make(chan error, 1)
	go func() { _, _, err := s.PutClass(ctx, sha, bytes.NewReader(body), chunkclass.Fill); leader <- err }()
	<-entered
	follower := make(chan error, 1)
	go func() { _, _, err := s.PutClass(ctx, sha, bytes.NewReader(body), chunkclass.Template); follower <- err }()
	time.Sleep(100 * time.Millisecond) // the template PUT is now waiting on the fill
	close(release)
	if err := <-leader; err != nil {
		t.Fatal(err)
	}
	if err := <-follower; err != nil {
		t.Fatal(err)
	}
	if n := verifies.Load(); n != 1 {
		t.Fatalf("verify ran %d times: the template PUT did not wait on the fill", n)
	}
	s.mu.Lock()
	got := chunkclass.Name(int(s.entries[sha].class))
	s.mu.Unlock()
	if got != chunkclass.Template {
		t.Fatalf("class after a template PUT waited on a fill = %q, want %q", got, chunkclass.Template)
	}
}
