package main

import (
	"bytes"
	"context"
	"os"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// latStore delays every index page read, as a cold read through the host's
// cache costs a round trip to the object store.
type latStore struct {
	*volimg.MemStore
	lat   time.Duration
	mu    *sync.Mutex
	calls *int
	bytes *int64
}

func (s latStore) GetMeta(ctx context.Context, k volimg.Kind, org, sha string) ([]byte, error) {
	if s.lat > 0 {
		time.Sleep(s.lat)
	}
	b, err := s.MemStore.GetMeta(ctx, k, org, sha)
	if os.Getenv("PT_VN_STACKS") != "" {
		pcs := make([]uintptr, 12)
		n := runtime.Callers(2, pcs)
		fr := runtime.CallersFrames(pcs[:n])
		var chain []string
		for {
			f, more := fr.Next()
			if i := strings.LastIndex(f.Function, "/"); i >= 0 {
				f.Function = f.Function[i+1:]
			}
			chain = append(chain, f.Function)
			if !more {
				break
			}
		}
		s.mu.Lock()
		stackCount[strings.Join(chain[:min(len(chain), 7)], " < ")]++
		s.mu.Unlock()
	}
	s.mu.Lock()
	*s.calls++
	*s.bytes += int64(len(b))
	s.mu.Unlock()
	return b, err
}

var stackCount = map[string]int{}

// countView counts the reads a build makes of its image and the distinct
// 1 MiB blocks they touch, which is what a cold mount fetches.
type countView struct {
	indexBuildImageView
	mu     sync.Mutex
	reads  int
	bytes  int64
	blocks map[int64]bool
	// blockLat is the cost of a first read of a 1 MiB block.
	blockLat time.Duration
}

func (v *countView) ReadAt(ctx context.Context, p []byte, off int64) error {
	v.mu.Lock()
	v.reads++
	v.bytes += int64(len(p))
	miss := 0
	for b := off >> 20; b <= (off+int64(len(p))-1)>>20; b++ {
		if !v.blocks[b] {
			miss++
		}
		v.blocks[b] = true
	}
	v.mu.Unlock()
	if miss > 0 && v.blockLat > 0 {
		// A block the mount's cache does not hold is fetched whole.
		time.Sleep(time.Duration(miss) * v.blockLat)
	}
	return v.indexBuildImageView.ReadAt(ctx, p, off)
}

// imageDirty lists the 4 KiB ranges where two images of one size differ.
func imageDirty(tb testing.TB, a, b *os.File, size int64) []vold.Extent {
	const chunk = 1 << 20
	ba, bb := make([]byte, chunk), make([]byte, chunk)
	var out []vold.Extent
	for off := int64(0); off < size; off += chunk {
		n := chunk
		if size-off < chunk {
			n = int(size - off)
		}
		if _, err := a.ReadAt(ba[:n], off); err != nil {
			tb.Fatal(err)
		}
		if _, err := b.ReadAt(bb[:n], off); err != nil {
			tb.Fatal(err)
		}
		if bytes.Equal(ba[:n], bb[:n]) {
			continue
		}
		for o := 0; o < n; o += 4096 {
			if bytes.Equal(ba[o:o+4096], bb[o:o+4096]) {
				continue
			}
			if l := len(out); l > 0 && out[l-1].Off+out[l-1].Len == off+int64(o) {
				out[l-1].Len += 4096
			} else {
				out = append(out, vold.Extent{Off: off + int64(o), Len: 4096})
			}
		}
	}
	return out
}

// TestIndexSizedImage times a commit's index of a large real ext4 image
// against the index of its base: PT_VN_BASE and PT_VN_JOB name the two
// images (the second is the first after a job), PT_VOLFS_TEST_HELPER the
// pt-volfs binary, PT_VN_PAGE_MS the cold page read delay.
func TestIndexSizedImage(t *testing.T) {
	baseP, jobP, helper := os.Getenv("PT_VN_BASE"), os.Getenv("PT_VN_JOB"), os.Getenv("PT_VOLFS_TEST_HELPER")
	if baseP == "" || jobP == "" || helper == "" {
		t.Skip("PT_VN_BASE, PT_VN_JOB and PT_VOLFS_TEST_HELPER are not set")
	}
	ms, _ := strconv.Atoi(os.Getenv("PT_VN_PAGE_MS"))
	ctx := context.Background()
	a, err := os.Open(baseP)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	b, err := os.Open(jobP)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	st, _ := a.Stat()
	size := st.Size()
	var ncalls int
	var nbytes int64
	store := latStore{volimg.NewMemStore(), 0, &sync.Mutex{}, &ncalls, &nbytes}
	ix := volIndexer{st: store}
	var cv *countView
	req := func(commit string, base vold.CommitRef, img *os.File, dirty []vold.Extent) vold.IndexReq {
		cv = &countView{indexBuildImageView: indexBuildImageView{file: img, size: size}, blocks: map[int64]bool{}}
		if n, _ := strconv.Atoi(os.Getenv("PT_VN_BLOCK_MS")); n > 0 && base.IndexSha != "" {
			cv.blockLat = time.Duration(n) * time.Millisecond
		}
		return vold.IndexReq{Org: indexFixtureOrg, VolumeID: indexFixtureVolume, CommitID: commit, Base: base,
			Image: cv, Dirty: dirty, Helper: helper}
	}
	t0 := time.Now()
	res, err := ix.Build(ctx, req("vc_01M3WG3BS070W35862W6HM9S98", vold.CommitRef{}, a, nil))
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("full index of base: %s files=%d", time.Since(t0).Round(time.Millisecond), res.FileCount)
	base := vold.CommitRef{CommitID: "vc_01M3WG3BS070W35862W6HM9S98", IndexSha: volimg.Sum(res.Root).String(), SizeBytes: size}
	t0 = time.Now()
	dirty := imageDirty(t, a, b, size)
	var n int64
	for _, e := range dirty {
		n += e.Len
	}
	t.Logf("dirty: %d extents, %.2f GiB (found in %s)", len(dirty), float64(n)/(1<<30), time.Since(t0).Round(time.Millisecond))
	ncalls, nbytes = 0, 0
	clear(stackCount)
	store.lat = time.Duration(ms) * time.Millisecond
	ix = volIndexer{st: store}
	t0 = time.Now()
	res2, err := ix.Build(ctx, req("vc_01M3WG3BS070W35862W6HM9T99", base, b, dirty))
	if err != nil {
		t.Fatal(err)
	}
	took := time.Since(t0)
	t.Logf("image reads=%d bytes=%.1f MiB distinct_1MiB_blocks=%d index_page_reads=%d (%.1f MiB)", cv.reads, float64(cv.bytes)/(1<<20), len(cv.blocks), ncalls, float64(nbytes)/(1<<20))
	if os.Getenv("PT_VN_VERIFY") != "" {
		// The oracle: the delta's index must equal a full walk of the image
		// (versions aside).
		vt := time.Now()
		fs, err := volimg.StartVolfs(ctx, volimg.VolfsOptions{Helper: helper}, volImageIO{ctx: ctx, img: indexBuildImageView{file: b, size: size}})
		if err != nil {
			t.Fatal(err)
		}
		defer fs.Close()
		full, err := volimg.FullIndex(ctx, fs, volimg.VidOf("vc_01M3WG3BS070W35862W6HM9T99"))
		if err != nil {
			t.Fatal(err)
		}
		x, err := volimg.LoadIndexAt(ctx, store, indexFixtureOrg, volimg.CommitDir(indexFixtureOrg, indexFixtureVolume, "vc_01M3WG3BS070W35862W6HM9T99"), volimg.Sum(res2.Root).String())
		if err != nil {
			t.Fatal(err)
		}
		if err := volimg.DiffFullIndex(ctx, x, full, nil); err != nil {
			t.Fatalf("delta index diverges from a full walk: %v", err)
		}
		t.Logf("oracle: delta index equals the full walk (%d entries, %s)", len(full), time.Since(vt).Round(time.Millisecond))
	}
	if len(stackCount) > 0 {
		type kv struct {
			k string
			n int
		}
		var all []kv
		for k, n := range stackCount {
			all = append(all, kv{k, n})
		}
		sort.Slice(all, func(i, j int) bool { return all[i].n > all[j].n })
		for _, e := range all[:min(len(all), 8)] {
			t.Logf("page reads %5d  %s", e.n, e.k)
		}
	}
	t.Logf("DELTA index: %s changed=%d deleted=%d files=%d", took.Round(time.Millisecond), res2.ChangedPaths, res2.DeletedPaths, res2.FileCount)
}
