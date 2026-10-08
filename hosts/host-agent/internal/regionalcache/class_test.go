package regionalcache

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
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
