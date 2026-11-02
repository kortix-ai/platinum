//go:build linux

package vold

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// pagesIndex is fakeIndex with several pages, counting its builds.
type pagesIndex struct {
	pages  int
	builds atomic.Int64
}

func (x *pagesIndex) Build(_ context.Context, r IndexReq) (IndexResult, error) {
	x.builds.Add(1)
	res := IndexResult{Root: []byte("PTVI root of " + r.CommitID), FileCount: 3, LogicalBytes: 12, ChangedPaths: 7}
	for i := 0; i < x.pages; i++ {
		res.Pages = append(res.Pages, []byte(fmt.Sprintf("page %d of %s", i, r.CommitID)))
	}
	return res, nil
}

type objStatusErr int

func (s objStatusErr) Error() string     { return fmt.Sprintf("status %d", int(s)) }
func (s objStatusErr) ObjectStatus() int { return int(s) }

// failOnceObjects fails the first PUT of the index page with body failBody
// with err, and counts every page PUT by body.
type failOnceObjects struct {
	*memObjects
	failBody string
	err      error
	mu       sync.Mutex
	failed   bool
	pagePuts map[string]int
}

func (o *failOnceObjects) PutIdx(ctx context.Context, org string, raw []byte) error {
	o.mu.Lock()
	o.pagePuts[string(raw)]++
	fail := !o.failed && strings.HasPrefix(string(raw), o.failBody)
	if fail {
		o.failed = true
	}
	o.mu.Unlock()
	if fail {
		return o.err
	}
	return o.memObjects.PutIdx(ctx, org, raw)
}

func newKeepMount(t *testing.T, failErr error) (*Mount, *fastCP, *failOnceObjects, *pagesIndex) {
	t.Helper()
	m, cp, mem := newFastMount(t, 8*BlockSize, false)
	objs := &failOnceObjects{memObjects: mem, failBody: "page 2 ", err: failErr, pagePuts: map[string]int{}}
	idx := &pagesIndex{pages: 4}
	m.d.cfg.Objects, m.d.cfg.Index = objs, idx
	if err := m.writeAt(context.Background(), bytes.Repeat([]byte("volume bytes "), 1000), 3*BlockSize+4096); err != nil {
		t.Fatal(err)
	}
	return m, cp, objs, idx
}

// A try whose metadata wave fails after the index was built leaves the
// index to the next try of the epoch: the retry does not build it again and
// sends only the pages the failed try did not store.
func TestCommitRetryKeepsBuiltIndex(t *testing.T) {
	m, cp, objs, idx := newKeepMount(t, errors.New("put refused"))
	ctx := context.Background()
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(ctx, e); err == nil || !strings.Contains(err.Error(), "put refused") {
		t.Fatalf("first try: %v, want the page PUT's failure", err)
	}
	if e.idxKeep.Load() == nil {
		t.Fatal("the failed try kept no index")
	}
	res, err := m.commitEpoch(ctx, e)
	if err != nil {
		t.Fatalf("retry: %v", err)
	}
	if res.Outcome != "fast" || len(cp.reqs) != 1 {
		t.Fatalf("retry: %+v, %d submits", res, len(cp.reqs))
	}
	if n := idx.builds.Load(); n != 1 {
		t.Fatalf("index built %d times, want once", n)
	}
	for body, n := range objs.pagePuts {
		want := 1
		if strings.HasPrefix(body, "page 2 ") {
			want = 2 // failed, then sent by the retry
		}
		if n != want {
			t.Fatalf("page %q PUT %d times, want %d", body, n, want)
		}
	}
	if len(objs.pagePuts) != 4 {
		t.Fatalf("%d pages PUT, want 4", len(objs.pagePuts))
	}
	if cp.reqs[0].IndexSha != sum([]byte("PTVI root of "+e.commitID)).String() || cp.reqs[0].FileCount != 3 {
		t.Fatalf("retry submitted index %s files %d", cp.reqs[0].IndexSha, cp.reqs[0].FileCount)
	}
	if _, err := objs.get(e.commitID + "/index.bin"); err != nil {
		t.Fatalf("index root not stored: %v", err)
	}
	if e.idxKeep.Load() != nil {
		t.Fatal("the landed commit still keeps its index")
	}
}

// One index page timing out at the provider (a 408, a 5xx) is sent again on
// its own: the try does not fail, and nothing is rebuilt.
func TestIndexPagePutRetriesTransient(t *testing.T) {
	old := metaPutBackoff
	metaPutBackoff = []time.Duration{time.Millisecond, time.Millisecond}
	t.Cleanup(func() { metaPutBackoff = old })
	for _, st := range []int{408, 503} {
		t.Run(fmt.Sprint(st), func(t *testing.T) {
			m, cp, objs, idx := newKeepMount(t, fmt.Errorf("put: %w", objStatusErr(st)))
			e := takeEpoch(t, m)
			if _, err := m.commitEpoch(context.Background(), e); err != nil {
				t.Fatalf("commit: %v", err)
			}
			if len(cp.reqs) != 1 || idx.builds.Load() != 1 {
				t.Fatalf("%d submits, %d builds", len(cp.reqs), idx.builds.Load())
			}
			for body, n := range objs.pagePuts {
				if want := map[bool]int{true: 2, false: 1}[strings.HasPrefix(body, "page 2 ")]; n != want {
					t.Fatalf("page %q PUT %d times, want %d", body, n, want)
				}
			}
		})
	}
	// A refusal (4xx) is final: the try fails at once, without waiting.
	m, _, objs, _ := newKeepMount(t, objStatusErr(403))
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(context.Background(), e); err == nil {
		t.Fatal("a 403 page PUT committed")
	}
	if n := objs.pagePuts["page 2 of "+e.commitID]; n != 1 {
		t.Fatalf("a refused page PUT sent %d times", n)
	}
}

// A kept index serves only the key it was built under: another base, image
// or set of adoption records builds again. A large one goes to disk and
// comes back the same.
func TestKeptIndexKeyAndSpill(t *testing.T) {
	m, _, _, _ := newKeepMount(t, nil)
	e := takeEpoch(t, m)
	base := CommitRef{CommitID: "vc_base", ImageSha: "img0", IndexSha: "idx0"}
	key := keptIndexKey(e, "img1", "vc_base", base, nil, false, false)
	res := IndexResult{Root: []byte("root"), Pages: [][]byte{bytes.Repeat([]byte{'x'}, 4096), []byte("p2")}, FileCount: 9,
		LogChanges: []LogChange{{Path: "/a", Op: "put", Data: []byte("hi")}}, Files: []FileExtents{{Ino: 5, Extents: []FileExtent{{0, 4096, 10}}}}}

	oldMem := idxKeepMemMax
	idxKeepMemMax = 1024 // spill
	t.Cleanup(func() { idxKeepMemMax = oldMem })
	e.keepIndex(m.dir, key, res, &storedSet{})
	k := e.idxKeep.Load()
	if k == nil || k.spill == nil || k.res != nil {
		t.Fatalf("a large index was not spilled: %+v", k)
	}
	got, _, ok := e.keptIndex(key)
	if !ok || !bytes.Equal(got.Root, res.Root) || len(got.Pages) != 2 || !bytes.Equal(got.Pages[0], res.Pages[0]) ||
		got.FileCount != 9 || string(got.LogChanges[0].Data) != "hi" || got.Files[0].Extents[0].Len != 10 {
		t.Fatalf("spilled index read back as %+v (%v)", got, ok)
	}
	for name, other := range map[string]string{
		"base index": keptIndexKey(e, "img1", "vc_base", CommitRef{CommitID: "vc_base", ImageSha: "img0", IndexSha: "idx1"}, nil, false, false),
		"base":       keptIndexKey(e, "img1", "vc_other", base, nil, false, false),
		"image":      keptIndexKey(e, "img2", "vc_base", base, nil, false, false),
		"adopt":      keptIndexKey(e, "img1", "vc_base", base, []AdoptEntry{{Path: "/a", Vid: "v"}}, false, false),
		"drive log":  keptIndexKey(e, "img1", "vc_base", base, nil, true, false),
	} {
		if other == key {
			t.Fatalf("%s: same key", name)
		}
		if _, _, ok := e.keptIndex(other); ok {
			t.Fatalf("%s: a different key reused the kept index", name)
		}
	}
	other := &epoch{id: e.id + 1, commitID: e.commitID}
	if keptIndexKey(other, "img1", "vc_base", base, nil, false, false) == key {
		t.Fatal("another epoch has the same key")
	}

	// The adoption records are a set: listed in another order, same key.
	ab := []AdoptEntry{{Path: "/a", Vid: "v1"}, {Path: "/b", Vid: "v2", Ino: 4}, {Path: "/c", Vid: "v3", Dir: true}}
	ba := []AdoptEntry{ab[2], ab[0], ab[1]}
	if keptIndexKey(e, "img1", "vc_base", base, ab, false, false) != keptIndexKey(e, "img1", "vc_base", base, ba, false, false) {
		t.Fatal("the order of the adoption records changed the key")
	}

	// Past idxStoredTrust it is built again.
	e.idxKeep.Load().at = time.Now().Add(-idxStoredTrust - time.Minute)
	if _, _, ok := e.keptIndex(key); ok || e.idxKeep.Load() != nil {
		t.Fatal("a stale kept index was reused")
	}

	oldDisk := idxKeepDiskMax
	idxKeepDiskMax = 1024
	t.Cleanup(func() { idxKeepDiskMax = oldDisk })
	e.keepIndex(m.dir, "another", res, &storedSet{})
	if e.idxKeep.Load() != nil {
		t.Fatal("an index past the disk bound was kept")
	}
}

// The spill goes one page at a time: writing and reading a 64 MiB index
// allocates nowhere near a second copy of it on the way.
func TestSpillStreams(t *testing.T) {
	var res IndexResult
	for i := 0; i < 64; i++ {
		res.Pages = append(res.Pages, bytes.Repeat([]byte{byte(i)}, 1<<20))
	}
	res.LogChanges = []LogChange{{Path: "/a", Data: []byte("a")}, {Path: "/b"}}
	res.Files = []FileExtents{{Ino: 1}, {Ino: 2, Extents: []FileExtent{{1, 2, 3}}}}
	var ms runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&ms)
	before := ms.TotalAlloc
	f, err := spillIndex(t.TempDir(), res)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	runtime.ReadMemStats(&ms)
	if w := ms.TotalAlloc - before; w > 16<<20 {
		t.Fatalf("writing a 64 MiB index allocated %d MiB", w>>20)
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		t.Fatal(err)
	}
	runtime.ReadMemStats(&ms)
	before = ms.TotalAlloc
	got, err := readSpill(f)
	if err != nil {
		t.Fatal(err)
	}
	runtime.ReadMemStats(&ms)
	// The pages themselves (64 MiB) and the read buffer.
	if r := ms.TotalAlloc - before; r > 80<<20 {
		t.Fatalf("reading a 64 MiB index allocated %d MiB", r>>20)
	}
	if len(got.Pages) != 64 || got.Pages[63][0] != 63 || len(got.LogChanges) != 2 || got.LogChanges[1].Path != "/b" ||
		len(got.Files) != 2 || got.Files[1].Extents[0].Len != 3 {
		t.Fatalf("read back %d pages, %+v, %+v", len(got.Pages), got.LogChanges, got.Files)
	}
}
