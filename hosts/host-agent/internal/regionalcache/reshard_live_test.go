package regionalcache

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"net/http/httptest"
	"sort"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
)

func encodeTestLiveset(builtAt int64, shas []string) []byte {
	prefixes := make([]uint64, 0, len(shas))
	for _, s := range shas {
		prefixes = append(prefixes, shaPrefix(s))
	}
	sort.Slice(prefixes, func(i, j int) bool { return prefixes[i] < prefixes[j] })
	var b bytes.Buffer
	b.WriteString(livesetMagic)
	_ = binary.Write(&b, binary.LittleEndian, uint64(builtAt))
	_ = binary.Write(&b, binary.LittleEndian, uint64(len(prefixes)))
	_ = binary.Write(&b, binary.LittleEndian, prefixes)
	return b.Bytes()
}

// Live data survives a ring change end to end: three real nodes, a host
// client writing through the real ring, the control plane's liveset applied
// on every node, a node added, a fill flood, a node removed. After the add,
// every live chunk is still an L2 hit for a host on the new ring and the
// flood takes dead and unknown data only; after the removal every template
// is back on both nodes a host reads.
func TestReshardKeepsLiveDataAndDeadGoesFirst(t *testing.T) {
	// The wire format is the control plane's (apps/api/src/cacheLiveset.ts):
	// these bytes are what its encodeLiveset produced for two prefixes.
	golden, _ := hex.DecodeString("50544c495645303100d2496b000000000200000000000000efcdab89674523011032547698badcfe")
	if !bytes.Equal(golden, encodeTestLiveset(1_800_000_000, []string{"0123456789abcdef" + fmt.Sprintf("%048d", 0), "fedcba9876543210" + fmt.Sprintf("%048d", 0)})) {
		t.Fatal("liveset encoding drifted from the control plane's")
	}

	type node struct {
		url   string
		store *Store
	}
	newNode := func() node {
		s, err := NewStore(StoreConfig{Root: t.TempDir(), CapacityBytes: 16_000, MaxObjectBytes: 256, HighWatermark: 0.8, LowWatermark: 0.5}, rawVerifier)
		if err != nil {
			t.Fatal(err)
		}
		h, err := NewServer(ServerConfig{Store: s, BearerToken: testCacheToken, LegacyStaticMode: true, MaxConcurrentData: 32, MaxConcurrentGets: 16, MaxConcurrentPuts: 8, PutSlotWait: 2 * time.Second})
		if err != nil {
			t.Fatal(err)
		}
		ts := httptest.NewServer(h.Handler())
		t.Cleanup(ts.Close)
		return node{ts.URL, s}
	}
	ring := func(nodes ...node) *Client {
		eps := make([]Endpoint, len(nodes))
		for i, n := range nodes {
			eps[i] = Endpoint{URL: n.url}
		}
		return newTestClient(t, Config{Endpoints: eps, BearerToken: testCacheToken, FillTimeout: 5 * time.Second})
	}
	a, b, c := newNode(), newNode(), newNode()
	ctx := context.Background()
	obj := func(name string) []byte { return []byte(fmt.Sprintf("%-60s", name)) }

	// Before the reshard: two nodes.
	host := ring(a, b)
	ring2 := ring(a, b, c)
	var templates, live, dead []string
	write := func(class, name string, into *[]string) {
		body := obj(name)
		if err := host.PutProducer(chunkclass.WithClass(ctx, class), storeTestSHA(body), body); err != nil {
			t.Fatalf("put %s: %v", name, err)
		}
		*into = append(*into, storeTestSHA(body))
	}
	// Select content-derived keys for the actual endpoints, as in
	// TestNodeJoinKeepsWarmChunksReachableAndMovesThem. Single-copy snapshots
	// stay in the first two read nodes after this join, so only a template's
	// old second copy can leave the read set and exercise a handoff.
	for i := 0; len(templates) < 8; i++ {
		name := fmt.Sprintf("template-%d", i)
		if ring2.Order(storeTestSHA(obj(name)))[0] != c.url {
			continue
		}
		write(chunkclass.Template, name, &templates)
	}
	for i := 0; i < 60; i++ {
		write(chunkclass.SnapMem, fmt.Sprintf("live-%d", i), &live)
	}
	for i := 0; i < 30; i++ {
		write(chunkclass.SnapMem, fmt.Sprintf("dead-%d", i), &dead)
	}

	// The sweep's list: templates and live snapshots, built after every
	// write above.
	builtAt := time.Now().Add(time.Minute).Unix()
	stream := encodeTestLiveset(builtAt, append(append([]string{}, templates...), live...))
	for _, n := range []node{a, b, c} {
		res, err := n.store.ApplyLiveset(ctx, bytes.NewReader(stream))
		if err != nil {
			t.Fatal(err)
		}
		if res.Live+res.Dead != res.Checked {
			t.Fatalf("liveset result inconsistent: %+v", res)
		}
	}

	// Add node c: each old node hands what it no longer serves to its owner.
	if got := len(a.store.Has(templates)) + len(b.store.Has(templates)); got != 2*len(templates) {
		t.Fatalf("seeded templates have %d copies, want %d", got, 2*len(templates))
	}
	if got := len(c.store.Has(templates)); got != 0 {
		t.Fatalf("joining node already has %d templates before replication", got)
	}
	handed := 0
	for _, n := range []node{a, b} {
		res, err := n.store.Replicate(ctx, ring2, n.url)
		if err != nil || res.Failed != 0 {
			t.Fatalf("replicate on %s: %+v err=%v", n.url, res, err)
		}
		handed += res.HandedOff
	}
	moved := 0
	for _, n := range []node{a, b} {
		for _, r := range n.store.Eviction().Ranks {
			if r.Rank == "moved" {
				moved += int(r.Entries)
			}
		}
	}
	if handed == 0 {
		t.Fatal("adding a node handed nothing off; the reshard was not exercised")
	}
	if moved != handed {
		t.Fatalf("handed off %d chunks but %d sit in the moved rank", handed, moved)
	}
	// A destination-only read cannot fall back to an old copy or repair it.
	// Verify stored bytes, not just the ring's predicted placement or counters.
	joined := ring(c)
	for _, sha := range templates {
		body, err := joined.Get(ctx, sha)
		if err != nil || storeTestSHA(body) != sha {
			t.Fatalf("template %s not migrated intact to the joining node: err=%v", sha[:12], err)
		}
	}

	// Flood every node with read-path fills past its high watermark.
	for _, n := range []node{a, b, c} {
		for i := 0; i < 250; i++ {
			body := obj(fmt.Sprintf("flood-%s-%d", n.url, i))
			if _, _, err := n.store.PutClass(ctx, storeTestSHA(body), bytes.NewReader(body), chunkclass.Fill); err != nil {
				t.Fatal(err)
			}
		}
		ev := n.store.Eviction()
		if ev.EvictingLive {
			t.Fatalf("%s evicted live data while dead and fill data remained: %+v", n.url, ev.Ranks)
		}
		if len(n.store.Has(dead)) != 0 {
			t.Fatalf("%s kept %d dead chunks through a flood that evicted fills", n.url, len(n.store.Has(dead)))
		}
	}

	// Every live chunk is an L2 hit for a host on the new ring.
	host2 := ring(a, b, c)
	for _, sha := range append(append([]string{}, templates...), live...) {
		if _, err := host2.Get(ctx, sha); err != nil {
			t.Fatalf("live chunk %s not served from L2 after the reshard: %v", sha[:12], err)
		}
	}

	// Remove node b: templates are re-copied from their surviving copy.
	ring3 := ring(a, c)
	for _, n := range []node{a, c} {
		if res, err := n.store.Replicate(ctx, ring3, n.url); err != nil || res.Failed != 0 {
			t.Fatalf("replicate after removal on %s: %+v err=%v", n.url, res, err)
		}
	}
	for _, sha := range templates {
		if got := len(a.store.Has([]string{sha})) + len(c.store.Has([]string{sha})); got != 2 {
			t.Fatalf("template %s on %d of the 2 remaining nodes", sha[:12], got)
		}
	}
}
