package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

type bytesView []byte

func (b bytesView) ReadAt(_ context.Context, p []byte, off int64) error {
	copy(p, b[off:])
	return nil
}
func (b bytesView) Size() int64 { return int64(len(b)) }

// The daemon's chunk writer turns a vold request into a volimg write: every
// planned block gets a recipe that assembles to its sha, and a file is cut
// along its extents.
func TestVolChunkerWritesRecipes(t *testing.T) {
	ctx := context.Background()
	st := volimg.NewMemStore()
	img := make([]byte, 3*volimg.BlockSize)
	var text bytes.Buffer
	for text.Len() < volimg.BlockSize+5000 {
		text.WriteString("chunked file content ")
	}
	file := text.Bytes()[:volimg.BlockSize+5000]
	copy(img[4096:], file) // a file from unit 1 across blocks 0 and 1
	copy(img[2*volimg.BlockSize+8192:], []byte("ext4 metadata"))
	blocks := map[int64]vold.Sha{}
	for b := int64(0); b < 3; b++ {
		blocks[b] = vold.Sha(volimg.Sum(img[b*volimg.BlockSize : (b+1)*volimg.BlockSize]))
	}
	c := volChunker{st: st}
	res, err := c.WriteChunked(ctx, vold.ChunkedReq{
		Org: "org", VolumeID: "vol", CommitID: "vc_1", Image: bytesView(img),
		Dirty:  func(int64) bool { return true },
		Blocks: blocks, Base: map[int64]vold.Sha{},
		Files: []vold.FileExtents{{Ino: 12, Extents: []vold.FileExtent{{FileOff: 0, ImageOff: 4096, Len: int64(len(file)+4095) &^ 4095}}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if res.Recipes != 3 || res.RawBlocks != 0 || res.Packs != 1 {
		t.Fatalf("result %+v", res)
	}
	for b, s := range blocks {
		got, err := st.Get(ctx, "org", s.String())
		if err != nil || !bytes.Equal(got, img[b*volimg.BlockSize:(b+1)*volimg.BlockSize]) {
			t.Fatalf("block %d: %v", b, err)
		}
	}
}

// claimCounter counts the packs a write claims.
type claimCounter struct {
	*volimg.MemStore
	mu     sync.Mutex
	claims map[volimg.SHA]int
}

func (c *claimCounter) ClaimPack(ctx context.Context, org string, p volimg.SHA) error {
	c.mu.Lock()
	c.claims[p]++
	c.mu.Unlock()
	return c.MemStore.ClaimPack(ctx, org, p)
}

// A write that runs behind a commit's ack (ClaimBase) claims every pack of a
// base recipe it inherits chunks from, the sweep fence a synchronous commit
// gets from the base commit still being head. A base pack that is gone is not
// inherited: the unchanged units are stored again, and the recipe names only
// packs that exist.
func TestVolChunkerClaimsInheritedBasePacks(t *testing.T) {
	ctx := context.Background()
	ms := volimg.NewMemStore()
	st := &claimCounter{MemStore: ms, claims: map[volimg.SHA]int{}}
	var text bytes.Buffer
	for text.Len() < volimg.BlockSize {
		text.WriteString("a block of text that chunks ")
	}
	base := append([]byte(nil), text.Bytes()[:volimg.BlockSize]...)
	c := volChunker{st: st}
	baseSha := vold.Sha(volimg.Sum(base))
	if _, err := c.WriteChunked(ctx, vold.ChunkedReq{Org: "org", VolumeID: "vol", CommitID: "vc_1", Image: bytesView(base),
		Dirty: func(int64) bool { return true }, Blocks: map[int64]vold.Sha{0: baseSha}, Base: map[int64]vold.Sha{}}); err != nil {
		t.Fatal(err)
	}
	rec, err := ms.GetRecipe(ctx, "org", baseSha.String())
	if err != nil || len(rec.Packs()) == 0 {
		t.Fatalf("base recipe: %v", err)
	}
	next := append([]byte(nil), base...)
	copy(next[40*4096:], bytes.Repeat([]byte("changed unit "), 300))
	nextSha := vold.Sha(volimg.Sum(next))
	edit := func(claimBase bool) volimg.ChunkRef {
		_, err := c.WriteChunked(ctx, vold.ChunkedReq{Org: "org", VolumeID: "vol", CommitID: "vc_2", Image: bytesView(next),
			Dirty:  func(u int64) bool { return u == 40 },
			Blocks: map[int64]vold.Sha{0: nextSha}, Base: map[int64]vold.Sha{0: baseSha}, ClaimBase: claimBase})
		if err != nil {
			t.Fatal(err)
		}
		r, err := ms.GetRecipe(ctx, "org", nextSha.String())
		if err != nil {
			t.Fatal(err)
		}
		return r.Chunks[0]
	}
	edit(false)
	if len(st.claims) != 0 {
		t.Fatalf("a write that is not behind an ack claimed %v", st.claims)
	}
	edit(true)
	for _, p := range rec.Packs() {
		if st.claims[p] == 0 {
			t.Fatalf("base pack %s inherited from without a claim", p)
		}
	}
	// The base's pack is gone (the sweep took it): nothing inherits from it.
	for _, p := range rec.Packs() {
		ms.Delete(volimg.ObjectKey("org", volimg.KindPacks, p.String()))
	}
	edit(true)
	got, err := st.Get(ctx, "org", nextSha.String())
	if err != nil || !bytes.Equal(got, next) {
		t.Fatalf("the block does not assemble without the gone pack: %v", err)
	}
}

// The catalog client speaks the control plane's JSON (apps/api/src/vol/chunks.ts):
// a claim's answers become entries, a stored answer without a usable ref is
// left out (the writer stores the chunk), and a report goes in batches.
func TestVolCatalogWire(t *testing.T) {
	var mu sync.Mutex
	var paths []string
	var stored [][]volCatRef
	chunk := volimg.Sum([]byte("c"))
	pack := volimg.Sum([]byte("p"))
	other := volimg.Sum([]byte("o"))
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		paths = append(paths, r.URL.Path)
		switch {
		case strings.HasSuffix(r.URL.Path, "/vol/chunks/claim"):
			var b struct {
				VolumeID string        `json:"volumeId"`
				Upload   string        `json:"upload"`
				Chunks   []volCatChunk `json:"chunks"`
				Gone     []string      `json:"gone"`
			}
			_ = json.NewDecoder(r.Body).Decode(&b)
			if b.VolumeID != "vol_1" || b.Upload != "vc_up" || len(b.Chunks) != 3 || len(b.Gone) != 1 || b.Gone[0] != other.String() {
				http.Error(w, "bad claim body", 400)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"chunks": []map[string]any{
				{"sha": chunk.String(), "state": "stored", "ref": volCatRefOf(volimg.ChunkRef{Sha: chunk, Pack: pack, Off: 10, Stored: 20, FrameRaw: 100, At: 4, Raw: 50})},
				{"sha": other.String(), "state": "stored"}, // no ref: left out
				{"sha": pack.String(), "state": "pending"},
			}})
		case strings.HasSuffix(r.URL.Path, "/vol/chunks/stored"):
			var b struct {
				Refs []volCatRef `json:"refs"`
			}
			_ = json.NewDecoder(r.Body).Decode(&b)
			stored = append(stored, b.Refs)
			_, _ = w.Write([]byte(`{"recorded":1}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	origURL, origHost := cpURL, hostID
	cpURL, hostID = srv.URL, "host_test_cat"
	defer func() { cpURL, hostID = origURL, origHost }()

	cat := volCatalog{volumeID: "vol_1"}
	got, err := cat.Claim(context.Background(), "org", "vol_1", "vc_up",
		[]volimg.CatalogChunk{{Sha: chunk, Raw: 50}, {Sha: other, Raw: 5}, {Sha: pack, Raw: 7}}, []volimg.SHA{other})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].State != volimg.CatalogStored || got[0].Ref.Pack != pack || got[0].Ref.At != 4 || got[1].State != volimg.CatalogPending {
		t.Fatalf("claim answers %+v", got)
	}
	refs := make([]volimg.ChunkRef, 5000)
	for i := range refs {
		refs[i] = volimg.ChunkRef{Sha: chunk, Pack: pack, Stored: 1, FrameRaw: 1, Raw: 1}
	}
	if err := cat.Stored(context.Background(), "org", "vol_1", "vc_up", refs); err != nil {
		t.Fatal(err)
	}
	// 5000 refs go as reports of at most volCatalogStoredMax.
	want := (5000 + volCatalogStoredMax - 1) / volCatalogStoredMax
	if len(stored) != want || len(stored[0]) != volCatalogStoredMax || len(stored[want-1]) != 5000-(want-1)*volCatalogStoredMax {
		t.Fatalf("reports %d", len(stored))
	}
	for _, p := range paths {
		if !strings.HasPrefix(p, "/internal/hosts/host_test_cat/vol/chunks/") {
			t.Fatalf("posted to %s", p)
		}
	}
}

// A claim slower than its bound gives up (the commit stores its chunks) and is
// counted; a report as slow is still within its longer bound and recorded. A
// claim the caller cancelled is not a control-plane timeout.
func TestVolCatalogTimeoutsAreBoundedAndCounted(t *testing.T) {
	slow := volCatalogClaimTimeout + 500*time.Millisecond
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-time.After(slow):
		case <-r.Context().Done():
			return
		}
		if strings.HasSuffix(r.URL.Path, "/vol/chunks/claim") {
			_, _ = w.Write([]byte(`{"chunks":[]}`))
			return
		}
		_, _ = w.Write([]byte(`{"recorded":1}`))
	}))
	defer srv.Close()
	origURL, origHost := cpURL, hostID
	cpURL, hostID = srv.URL, "host_test_cat"
	defer func() { cpURL, hostID = origURL, origHost }()

	cat := volCatalog{volumeID: "vol_1"}
	chunk := volimg.Sum([]byte("c"))
	claims, reports := volCatalogClaimTimeouts.Load(), volCatalogReportTimeouts.Load()
	t0 := time.Now()
	if _, err := cat.Claim(context.Background(), "org", "vol_1", "vc_up", []volimg.CatalogChunk{{Sha: chunk, Raw: 1}}, nil); err == nil {
		t.Fatal("a claim slower than its bound answered")
	}
	if d := time.Since(t0); d > volCatalogClaimTimeout+time.Second {
		t.Fatalf("claim took %s, bound %s", d, volCatalogClaimTimeout)
	}
	if got := volCatalogClaimTimeouts.Load() - claims; got != 1 {
		t.Fatalf("claim timeouts counted %d, want 1", got)
	}
	ref := volimg.ChunkRef{Sha: chunk, Pack: chunk, Stored: 1, FrameRaw: 1, Raw: 1}
	if err := cat.Stored(context.Background(), "org", "vol_1", "vc_up", []volimg.ChunkRef{ref}); err != nil {
		t.Fatalf("report within its bound failed: %v", err)
	}
	if got := volCatalogReportTimeouts.Load() - reports; got != 0 {
		t.Fatalf("report timeouts counted %d, want 0", got)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	if _, err := cat.Claim(ctx, "org", "vol_1", "vc_up", []volimg.CatalogChunk{{Sha: chunk, Raw: 1}}, nil); err == nil {
		t.Fatal("a cancelled claim answered")
	}
	if got := volCatalogClaimTimeouts.Load() - claims; got != 1 {
		t.Fatalf("a caller's own deadline was counted as a catalog timeout (%d)", got)
	}
}

// A commit cuts git packs into recipes above 4096 spans only when the control
// plane said every host reads them; otherwise the planner's pack splitting is off.
func TestSplitSpansFollowsTheControlPlane(t *testing.T) {
	if got := splitSpans(false); got >= 0 {
		t.Fatalf("splitSpans(false) = %d, want negative (no pack splitting)", got)
	}
	if got := splitSpans(true); got != 0 {
		t.Fatalf("splitSpans(true) = %d, want 0 (the planner default budget)", got)
	}
}
