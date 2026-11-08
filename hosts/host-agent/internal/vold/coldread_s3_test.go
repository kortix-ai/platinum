//go:build linux

package vold

import (
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"math/rand"
	"net/http"
	"os"
	"path/filepath"
	"runtime/pprof"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// reqTrace measures the object store requests of a run: how many, how long
// each took (to the end of its body), their sizes, and how many were in
// flight on average while any was.
type reqTrace struct {
	next http.RoundTripper

	mu       sync.Mutex
	inflight int
	peak     int
	last     time.Time
	busyNs   int64 // time with at least one request in flight
	areaNs   int64 // integral of inflight over that time
	n        int64
	bytes    int64
	small    int64 // GETs under 256 KiB: recipes and small objects
	smallNs  int64
	bigNs    int64
	big      int64
	hist     [5]int64 // ranged GETs by size: <512K, <1M, <2M, <4M, more
	recipes  int64    // GETs of recipes/<sha>
	bundles  int64    // GETs of rbundles/<key>
}

func (r *reqTrace) move(d int) {
	now := time.Now()
	if r.inflight > 0 {
		dt := now.Sub(r.last).Nanoseconds()
		r.busyNs += dt
		r.areaNs += dt * int64(r.inflight)
	}
	r.last = now
	r.inflight += d
	if r.inflight > r.peak {
		r.peak = r.inflight
	}
}

func (r *reqTrace) RoundTrip(req *http.Request) (*http.Response, error) {
	r.mu.Lock()
	r.move(1)
	r.mu.Unlock()
	t := time.Now()
	resp, err := r.next.RoundTrip(req)
	if err != nil || req.Method != http.MethodGet {
		r.mu.Lock()
		r.move(-1)
		r.mu.Unlock()
		return resp, err
	}
	resp.Body = &tracedBody{ReadCloser: resp.Body, r: r, t: t, kind: reqKind(req.URL.Path)}
	return resp, nil
}

func reqKind(path string) int {
	switch {
	case strings.Contains(path, "/recipes/"):
		return 1
	case strings.Contains(path, "/rbundles/"):
		return 2
	}
	return 0
}

type tracedBody struct {
	io.ReadCloser
	r    *reqTrace
	t    time.Time
	n    int64
	kind int
	done sync.Once
}

func (b *tracedBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	b.n += int64(n)
	if err != nil {
		b.finish()
	}
	return n, err
}

func (b *tracedBody) Close() error { err := b.ReadCloser.Close(); b.finish(); return err }

func (b *tracedBody) finish() {
	b.done.Do(func() {
		d := time.Since(b.t).Nanoseconds()
		r := b.r
		r.mu.Lock()
		r.move(-1)
		r.n++
		switch b.kind {
		case 1:
			r.recipes++
		case 2:
			r.bundles++
		}
		r.bytes += b.n
		if b.n < 256<<10 {
			r.small++
			r.smallNs += d
		} else {
			r.big++
			r.hist[min(4, max(0, bitsLen(b.n>>19)))]++
			r.bigNs += d
		}
		r.mu.Unlock()
	})
}

func (r *reqTrace) reset() {
	r.mu.Lock()
	r.peak, r.busyNs, r.areaNs, r.n, r.bytes, r.small, r.smallNs, r.big, r.bigNs = r.inflight, 0, 0, 0, 0, 0, 0, 0, 0
	r.hist = [5]int64{}
	r.recipes, r.bundles = 0, 0
	r.mu.Unlock()
}

func (r *reqTrace) String() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	avgIn := 0.0
	if r.busyNs > 0 {
		avgIn = float64(r.areaNs) / float64(r.busyNs)
	}
	sm, bg := 0.0, 0.0
	if r.small > 0 {
		sm = float64(r.smallNs) / float64(r.small) / 1e6
	}
	if r.big > 0 {
		bg = float64(r.bigNs) / float64(r.big) / 1e6
	}
	mb := 0.0
	if r.big > 0 {
		mb = float64(r.bytes) / float64(r.big+r.small) / 1e6
	}
	return fmt.Sprintf("gets=%d (recipes %d, bundles %d, small %d @%.1f ms, ranged %d @%.1f ms, avg %.2f MB) %.0f MB peak_in=%d avg_in=%.1f sizes(<.5,<1,<2,<4,>=4MB)=%v", r.n, r.recipes, r.bundles, r.small, sm, r.big, bg, mb, float64(r.bytes)/1e6, r.peak, avgIn, r.hist)
}

// coldFixture is a volume of nblk blocks stored as format 2 recipes in a real
// bucket: a few thousand small chunks per GiB, half random and half zero so
// they compress, in packs written block after block.
type coldFixture struct {
	mc     *minio.Client
	bucket string
	top    string
	root   string
	org    string
	shas   []Sha
	tr     *reqTrace
}

func newColdClient(t *testing.T) (*minio.Client, *reqTrace, string) {
	ep := strings.TrimPrefix(strings.TrimPrefix(os.Getenv("PT_S3_ENDPOINT"), "https://"), "http://")
	base, err := minio.DefaultTransport(true)
	if err != nil {
		t.Fatal(err)
	}
	base.MaxIdleConnsPerHost = 256 // as internal/s3 builds it
	tr := &reqTrace{next: base}
	mc, err := minio.New(ep, &minio.Options{Creds: credentials.NewStaticV4(os.Getenv("PT_S3_ACCESS_KEY"), os.Getenv("PT_S3_SECRET_KEY"), ""),
		Region: os.Getenv("PT_S3_REGION"), Secure: true, Transport: tr})
	if err != nil {
		t.Fatal(err)
	}
	return mc, tr, os.Getenv("PT_S3_BUCKET")
}

func blockRaw(seed int, buf []byte, cuts []int) {
	rng := rand.New(rand.NewSource(int64(seed) + 1))
	off := 0
	for j, n := range cuts {
		rng.Read(buf[off : off+n/2])
		clear(buf[off+n/2 : off+n])
		if n >= 32 {
			binary.LittleEndian.PutUint64(buf[off+n/2:], uint64(seed)<<20|uint64(j))
		}
		off += n
	}
}

func buildColdFixture(t *testing.T, mc *minio.Client, bucket string, nblk int) *coldFixture {
	return buildFixtureFrom(t, mc, bucket, nblk, func(b int, buf []byte, cuts []int) bool {
		blockRaw(b, buf, cuts)
		return true
	})
}

// buildFixtureFrom stores nblk blocks as format 2 recipes: fill writes block
// b's bytes into buf (cut into chunks of the sizes in cuts) and reports false
// for a block that is all zero, which the image leaves a hole.
func buildFixtureFrom(t *testing.T, mc *minio.Client, bucket string, nblk int, fill func(b int, buf []byte, cuts []int) bool) *coldFixture {
	ctx := context.Background()
	f := &coldFixture{mc: mc, bucket: bucket, org: "b6"}
	f.top = fmt.Sprintf("%s/coldread-vold-%d/", strings.Trim(os.Getenv("PT_S3_PREFIX"), "/"), time.Now().UnixNano())
	f.root = f.top + "vol"
	wr := volimg.NewS3Store(volimg.S3Config{Client: mc, Bucket: bucket, Root: f.root, Parallelism: 64, BlockCache: -1})
	f.shas = make([]Sha, nblk)
	const workers = 6
	var wg sync.WaitGroup
	var failed atomic.Bool
	per := (nblk + workers - 1) / workers
	for w := 0; w < workers; w++ {
		lo, hi := w*per, min((w+1)*per, nblk)
		wg.Add(1)
		go func() {
			defer wg.Done()
			type own struct{ blk, j int }
			var owners []own
			refs := map[own]volimg.ChunkRef{}
			var puts sync.WaitGroup
			var mu sync.Mutex
			pb := volimg.NewPackBuilder()
			flush := func() {
				body, sha, rs := pb.Finish()
				ow := owners
				owners = nil
				pb = volimg.NewPackBuilder()
				puts.Add(1)
				go func() {
					defer puts.Done()
					if err := wr.PutPack(ctx, f.org, sha, body); err != nil {
						t.Error(err)
						failed.Store(true)
					}
					mu.Lock()
					for i, o := range ow {
						refs[o] = rs[i]
					}
					mu.Unlock()
				}()
			}
			cutsOf := make([][]int, hi-lo)
			buf := make([]byte, BlockSize)
			for b := lo; b < hi; b++ {
				rng := rand.New(rand.NewSource(int64(b) * 7919))
				var cuts []int
				for left := BlockSize; left > 0; {
					n := min(left, 8<<10+rng.Intn(56<<10))
					cuts = append(cuts, n)
					left -= n
				}
				cutsOf[b-lo] = cuts
				if !fill(b, buf, cuts) {
					continue
				}
				f.shas[b] = Sha(volimg.Sum(buf))
				off := 0
				for j, n := range cuts {
					pb.Add(volimg.Sum(buf[off:off+n]), append([]byte(nil), buf[off:off+n]...))
					owners = append(owners, own{b, j})
					off += n
				}
				if pb.Len() >= volimg.PackTarget {
					flush()
				}
			}
			if pb.Count() > 0 {
				flush()
			}
			puts.Wait()
			for b := lo; b < hi; b++ {
				if f.shas[b].IsZero() {
					continue
				}
				rec := &volimg.Recipe{}
				off := uint32(0)
				for j, n := range cutsOf[b-lo] {
					rec.Chunks = append(rec.Chunks, refs[own{b, j}])
					rec.Spans = append(rec.Spans, volimg.RecipeSpan{Off: off, Len: uint32(n), Chunk: uint32(j)})
					off += uint32(n)
				}
				if err := wr.PutRecipe(ctx, f.org, f.shas[b].String(), rec); err != nil {
					t.Error(err)
					failed.Store(true)
					return
				}
			}
		}()
	}
	wg.Wait()
	if failed.Load() {
		t.FailNow()
	}
	// The commit's bundles, as a host writes them once its recipes are stored.
	// PT_COLDREAD_BUNDLES=0 leaves them out: a volume written before they were.
	if os.Getenv("PT_COLDREAD_BUNDLES") != "0" {
		var changed []int64
		for b := range f.shas {
			if !f.shas[b].IsZero() {
				changed = append(changed, int64(b))
			}
		}
		n, err := wr.PutRecipeBundles(ctx, f.org, len(f.shas), func(i int) [32]byte { return f.shas[i] }, changed)
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("fixture: %d recipe bundles", n)
	}
	return f
}

func (f *coldFixture) remove() {
	ctx := context.Background()
	for o := range f.mc.ListObjects(ctx, f.bucket, minio.ListObjectsOptions{Prefix: f.top, Recursive: true}) {
		_ = f.mc.RemoveObject(ctx, f.bucket, o.Key, minio.RemoveObjectOptions{})
	}
}

// coldMount is a mount whose base is the fixture, read through a daemon that
// is configured like the host's (store width, readahead slots, lanes).
func (f *coldFixture) mount(t *testing.T) (*Mount, *volimg.S3Store) {
	m := newTestMount(t, int64(len(f.shas))*BlockSize)
	d := m.d
	st := volimg.NewS3Store(volimg.S3Config{Client: f.mc, Bucket: f.bucket, Root: f.root, Parallelism: 64, BlockCache: -1})
	d.cfg.Store = st
	d.cfg.Lane = volimg.WithLane
	d.cfg.Parallelism = 64
	d.raSem = make(chan struct{}, 128)
	if dir := os.Getenv("PT_COLDREAD_L1"); dir != "" {
		l1dir := filepath.Join(dir, fmt.Sprintf("l1-%d", time.Now().UnixNano()))
		t.Cleanup(func() { _ = os.RemoveAll(l1dir) })
		var l1max int64 // PT_COLDREAD_L1_MAX bounds the cache's disk (default: unbounded)
		fmt.Sscan(os.Getenv("PT_COLDREAD_L1_MAX"), &l1max)
		l1, err := NewL1(l1dir, l1max)
		if err != nil {
			t.Fatal(err)
		}
		d.l1 = l1
	}
	m.st.OrgID = f.org
	m.st.Policy.Format = FormatChunked
	base := EmptyImage(int64(len(f.shas)) * BlockSize)
	copy(base.Blocks, f.shas)
	m.ls.Store(&layerSet{active: m.ls.Load().active, base: base})
	return m, st
}

func (f *coldFixture) drop(m *Mount, st *volimg.S3Store) {
	st.ForgetBundles()
	for _, s := range f.shas {
		if s.IsZero() {
			continue
		}
		m.d.l1.Evict(f.org, s.String())
		st.ForgetRecipe(f.org, s.String())
	}
}

// TestColdReadVold measures cold reads of a format 2 mount over a real
// bucket, through the daemon's own demand and readahead paths. It runs only
// with PT_COLDREAD_S3=1 and a host's PT_S3_* variables, under a prefix of its
// own that it removes. PT_COLDREAD_GIB sizes the volume (default 2).
// PT_COLDREAD_BUNDLES=0 writes the volume without recipe bundles (one that
// predates them).
func TestColdReadVold(t *testing.T) {
	if os.Getenv("PT_COLDREAD_S3") != "1" {
		t.Skip("PT_COLDREAD_S3 not set")
	}
	mc, tr, bucket := newColdClient(t)
	gib := 2.0
	if v := os.Getenv("PT_COLDREAD_GIB"); v != "" {
		fmt.Sscan(v, &gib)
	}
	nblk := int(gib * 1024)
	volimg.SetBatchMemory(2 << 30)
	start := time.Now()
	f := buildColdFixture(t, mc, bucket, nblk)
	defer f.remove()
	t.Logf("fixture: %d blocks in %.1fs", nblk, time.Since(start).Seconds())
	m, st := f.mount(t)
	qd := 8
	if v := os.Getenv("PT_COLDREAD_QD"); v != "" {
		fmt.Sscan(v, &qd)
	}
	reps := 3
	if v := os.Getenv("PT_COLDREAD_REPS"); v != "" {
		fmt.Sscan(v, &reps)
	}
	ctx := context.Background()

	// seq: a guest reading the image front to back with qd requests of 512 KiB
	// (the device's largest) outstanding, as the page cache's readahead does.
	seq := func() (float64, time.Duration) {
		const io = 512 << 10
		total := int64(nblk) * BlockSize
		var next atomic.Int64
		var wg sync.WaitGroup
		t0 := time.Now()
		for w := 0; w < qd; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				buf := make([]byte, io)
				for {
					off := next.Add(io) - io
					if off >= total {
						return
					}
					if err := m.readAt(ctx, buf, off); err != nil {
						t.Error(err)
						return
					}
				}
			}()
		}
		wg.Wait()
		el := time.Since(t0)
		return float64(total) / 1e6 / el.Seconds(), el
	}
	for rep := 0; rep < reps; rep++ {
		f.drop(m, st)
		time.Sleep(time.Second)
		tr.reset()
		if pf := os.Getenv("PT_COLDREAD_PROF"); pf != "" && rep == reps-1 {
			fh, _ := os.Create(pf)
			_ = pprof.StartCPUProfile(fh)
			defer func() { pprof.StopCPUProfile(); fh.Close() }()
		}
		mbs, el := seq()
		t.Logf("seq qd=%d rep %d: %.0f MB/s (%.1fs)  %s", qd, rep, mbs, el.Seconds(), tr)
	}

	// tree: tar-like reads of a directory tree whose files were laid out front
	// to back: one reader at queue depth 1, 128 KiB at a time within a file,
	// files of ~11 KiB on average, and a metadata block read (inode tables and
	// directories sit at the front of the image) every few files.
	if v := os.Getenv("PT_COLDREAD_TREE_MIB"); v != "" {
		var tree int
		fmt.Sscan(v, &tree)
		meta := 24
		dataStart := int64(meta+8) * BlockSize
		for rep := 0; rep < reps; rep++ {
			f.drop(m, st)
			time.Sleep(time.Second)
			tr.reset()
			rng := rand.New(rand.NewSource(11))
			t0 := time.Now()
			buf := make([]byte, 128<<10)
			pos := dataStart
			end := dataStart + int64(tree)<<20
			files := 0
			for pos < end {
				if files%6 == 0 {
					if err := m.readAt(ctx, buf[:4096], int64(rng.Intn(meta))*BlockSize+int64(rng.Intn(256))*4096); err != nil {
						t.Fatal(err)
					}
				}
				n := int64(1 + int(rng.ExpFloat64()*11000))
				for n > 0 {
					c := min(n, int64(len(buf)))
					if err := m.readAt(ctx, buf[:c], pos); err != nil {
						t.Fatal(err)
					}
					pos += (c + 4095) &^ 4095
					n -= c
				}
				files++
			}
			el := time.Since(t0)
			t.Logf("tree %d MiB, %d files rep %d: %.2fs (%.0f MB/s)  %s", tree, files, rep, el.Seconds(), float64(end-dataStart)/1e6/el.Seconds(), tr)
		}
	}
}

func bitsLen(n int64) int {
	k := 0
	for ; n > 0; n >>= 1 {
		k++
	}
	return k
}
