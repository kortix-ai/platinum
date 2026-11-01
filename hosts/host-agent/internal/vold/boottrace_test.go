//go:build linux

package vold

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

func TestTraceEncodingRoundTrips(t *testing.T) {
	es := []traceEntry{{Blk: 7}, {Blk: 3, Age: 1}, {Blk: 90000, Age: 2}, {Blk: 0}, {Blk: 1}}
	got, err := decodeTrace(encodeTrace(es))
	if err != nil || !slices.Equal(got, es) {
		t.Fatalf("round trip: %v %v", got, err)
	}
	if got, err := decodeTrace(encodeTrace(nil)); err != nil || len(got) != 0 {
		t.Fatalf("empty: %v %v", got, err)
	}
	good := encodeTrace(es)
	flip := slices.Clone(good)
	flip[6] ^= 1
	tooMany := binary.AppendUvarint([]byte(traceMagic+"\x01"), traceMaxBlocks+1)
	tooMany = binary.LittleEndian.AppendUint32(tooMany, 0)
	for name, b := range map[string][]byte{
		"torn":     good[:len(good)-3],
		"flipped":  flip,
		"magic":    append([]byte("XXXX"), good[4:]...),
		"too many": tooMany,
		"empty":    nil,
		"garbage":  []byte("{\"not\":\"a trace\"}"),
	} {
		if _, err := decodeTrace(b); err == nil {
			t.Errorf("%s: decoded", name)
		}
	}
}

func TestMergeTraceAgesWhatWasNotReadAgain(t *testing.T) {
	inh := []traceEntry{{Blk: 1}, {Blk: 2, Age: 1}, {Blk: 3, Age: traceMaxAge - 1}, {Blk: 9}}
	got := mergeTrace([]int64{9, 4, 4}, inh)
	want := []traceEntry{{Blk: 9}, {Blk: 4}, {Blk: 1, Age: 1}, {Blk: 2, Age: 2}}
	if !slices.Equal(got, want) {
		t.Fatalf("merge: %v, want %v", got, want)
	}
	long := make([]int64, traceMaxBlocks+10)
	for i := range long {
		long[i] = int64(i)
	}
	if n := len(mergeTrace(long, inh)); n != traceMaxBlocks {
		t.Fatalf("merge kept %d, want %d", n, traceMaxBlocks)
	}
}

// latStore is a memStore whose reads take latency each and run at most
// limit at a time.
type latStore struct {
	memStore
	latency time.Duration
	sem     chan struct{}
	gets    atomic.Int64
}

func (s *latStore) Get(ctx context.Context, org, sha string) ([]byte, error) {
	s.sem <- struct{}{}
	defer func() { <-s.sem }()
	s.gets.Add(1)
	select {
	case <-time.After(s.latency):
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	return s.memStore.Get(ctx, org, sha)
}

// traceMount is a mount over an n-block image whose blocks are all distinct
// and in st (put stores one), with its description in the daemon's data dir
// and a memObjects for its commit files.
func traceMount(t *testing.T, n int, st BlockStore, put func([]byte) string) (*Mount, *memObjects, [][]byte) {
	t.Helper()
	m := newTestMount(t, int64(n)*BlockSize)
	dir := m.d.cfg.DataDir
	for _, sub := range []string{"images", "maps"} {
		if err := os.MkdirAll(filepath.Join(dir, sub), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	img := EmptyImage(int64(n) * BlockSize)
	data := make([][]byte, n)
	for i := range n {
		b := bytes.Repeat([]byte{byte(i), byte(i >> 8), 0x5A}, BlockSize/3+1)[:BlockSize]
		data[i] = b
		s, err := ParseSha(put(b))
		if err != nil {
			t.Fatal(err)
		}
		img.Blocks[i] = s
	}
	desc, bodies := img.Describe(nil)
	for s, body := range bodies {
		if err := os.WriteFile(filepath.Join(dir, "maps", *desc.Segments[s]), body, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	raw := desc.Canonical()
	ref := CommitRef{CommitID: "vc_base", ImageSha: sum(raw).String(), SizeBytes: img.SizeBytes}
	if err := os.WriteFile(filepath.Join(dir, "images", ref.ImageSha), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	objs := &memObjects{m: map[string][]byte{}}
	m.d.cfg.Store, m.d.cfg.Objects = st, objs
	m.d.cfg.Lane = volimg.WithLane
	m.st.VolumeID, m.st.MountedCommit, m.st.BaseRef = "vol_t", ref, ref
	ls := m.ls.Load()
	m.ls.Store(&layerSet{active: ls.active, base: img})
	t.Cleanup(func() {
		m.closeTrace()
		m.trace.wg.Wait()
	})
	return m, objs, data
}

func newLatStore(latency time.Duration, limit int) *latStore {
	return &latStore{memStore: memStore{m: map[string][]byte{}}, latency: latency, sem: make(chan struct{}, limit)}
}

func (s *latStore) putter() func([]byte) string {
	return func(b []byte) string { h, _, _ := s.Put(context.Background(), "org", b); return h }
}

func readBlockOf(t *testing.T, m *Mount, blk int64) []byte {
	t.Helper()
	p := make([]byte, 4096)
	if err := m.readAt(context.Background(), p, blk*BlockSize+8192); err != nil {
		t.Fatalf("read block %d: %v", blk, err)
	}
	return p
}

func waitTrace(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

// A mount records the blocks its guest reads first, in first-read order,
// and stores them for the image it opened at, on the host and in S3; its
// next commit carries them.
func TestBootTraceRecordedAndStored(t *testing.T) {
	st := newLatStore(0, 64)
	m, objs, _ := traceMount(t, 32, st, st.putter())
	m.startBootTrace()
	for _, b := range []int64{5, 3, 5, 9, 3, 30} {
		readBlockOf(t, m, b)
	}
	m.trace.mu.Lock()
	m.trace.inherited = []traceEntry{{Blk: 12}, {Blk: 9}, {Blk: 999}} // 999: past the image
	m.trace.mu.Unlock()
	m.endTrace()
	m.trace.wg.Wait()
	want := []traceEntry{{Blk: 5}, {Blk: 3}, {Blk: 9}, {Blk: 30}, {Blk: 12, Age: 1}}
	raw, err := objs.get("vc_base/" + traceFile)
	if err != nil {
		t.Fatalf("no trace in the commit's directory: %v", err)
	}
	if got, err := decodeTrace(raw); err != nil || !slices.Equal(got, want) {
		t.Fatalf("stored trace %v (%v), want %v", got, err, want)
	}
	if got := m.d.localTrace(m.st.MountedCommit.ImageSha); !slices.Equal(got, want) {
		t.Fatalf("host's trace %v, want %v", got, want)
	}
	readBlockOf(t, m, 11) // after the window: not recorded
	m.carryTrace(CommitRef{CommitID: "vc_next", ImageSha: strings.Repeat("ab", 32)})
	m.trace.wg.Wait()
	if raw, err := objs.get("vc_next/" + traceFile); err != nil {
		t.Fatalf("the next commit has no trace: %v", err)
	} else if got, _ := decodeTrace(raw); !slices.Equal(got, want) {
		t.Fatalf("carried trace %v, want %v", got, want)
	}
}

// The window ends at traceWindow after the first read.
func TestBootTraceWindowEnds(t *testing.T) {
	old := traceWindow
	traceWindow = 50 * time.Millisecond
	t.Cleanup(func() { traceWindow = old })
	st := newLatStore(0, 64)
	m, objs, _ := traceMount(t, 8, st, st.putter())
	m.startBootTrace()
	readBlockOf(t, m, 2)
	waitTrace(t, "the window to end", func() bool { return !m.trace.on.Load() })
	readBlockOf(t, m, 4)
	m.trace.wg.Wait()
	raw, _ := objs.get("vc_base/" + traceFile)
	if got, err := decodeTrace(raw); err != nil || !slices.Equal(got, []traceEntry{{Blk: 2}}) {
		t.Fatalf("trace %v (%v)", got, err)
	}
}

// With a trace stored for its commit, a mount's first reads of the traced
// blocks are cache hits: the prefetch fetched them in parallel as it opened.
func TestBootTracePrefetchTurnsColdReadsIntoHits(t *testing.T) {
	const lat = 20 * time.Millisecond
	st := newLatStore(lat, 64)
	m, objs, data := traceMount(t, 300, st, st.putter())
	trace := make([]traceEntry, 0, 200)
	for i := range 200 {
		trace = append(trace, traceEntry{Blk: int64((i * 37) % 300)})
	}
	objs.put("vc_base/"+traceFile, encodeTrace(trace))
	t0 := time.Now()
	m.startBootTrace()
	base := m.ls.Load().base
	waitTrace(t, "the prefetch", func() bool {
		for _, e := range trace {
			if !m.d.l1.Has("org", base.Blocks[e.Blk].String()) {
				return false
			}
		}
		return true
	})
	// 200 blocks at 20 ms each would take 4 s one at a time.
	if el := time.Since(t0); el > 2*time.Second {
		t.Fatalf("prefetch took %s: not parallel", el)
	}
	for _, e := range trace {
		if got := readBlockOf(t, m, e.Blk); !bytes.Equal(got, data[e.Blk][8192:8192+4096]) {
			t.Fatalf("block %d reads wrong bytes", e.Blk)
		}
	}
	if n := m.coldReads.Load(); n != 0 {
		t.Fatalf("%d cold reads of traced blocks, want 0", n)
	}
	if n := st.gets.Load(); n != 200 {
		t.Fatalf("%d store reads, want 200 (one per traced block)", n)
	}
}

// A stale or broken trace costs fetches, never data: blocks past the image,
// blocks the guest never reads, and a trace that does not decode.
func TestStaleBootTraceIsHarmless(t *testing.T) {
	for _, tc := range []struct {
		name  string
		body  func(n int) []byte
		fetch int64
	}{
		{"stale", func(n int) []byte {
			return encodeTrace([]traceEntry{{Blk: int64(n) + 5}, {Blk: 1 << 40}, {Blk: 2}, {Blk: 6}, {Blk: 7}})
		}, 3},
		{"garbage", func(int) []byte { return []byte("PTBT\x01 this is not a trace at all") }, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := newLatStore(time.Millisecond, 64)
			m, objs, data := traceMount(t, 8, st, st.putter())
			objs.put("vc_base/"+traceFile, tc.body(8))
			m.startBootTrace()
			waitTrace(t, "the prefetch", func() bool { return st.gets.Load() >= tc.fetch })
			time.Sleep(20 * time.Millisecond)
			for _, b := range []int64{0, 1, 3, 6} {
				if got := readBlockOf(t, m, b); !bytes.Equal(got, data[b][8192:8192+4096]) {
					t.Fatalf("block %d reads wrong bytes", b)
				}
			}
			// 2, 6 and 7 prefetched (2 and 7 never read: bandwidth only);
			// 0, 1 and 3 cold.
			if n := st.gets.Load(); n != tc.fetch+3+boolInt(tc.fetch == 0) {
				t.Fatalf("%d store reads", n)
			}
		})
	}
}

func boolInt(b bool) int64 {
	if b {
		return 1
	}
	return 0
}

// The prefetch stops at its byte budget.
func TestBootTracePrefetchBudget(t *testing.T) {
	old := traceBudget
	traceBudget = 5 * BlockSize
	t.Cleanup(func() { traceBudget = old })
	st := newLatStore(time.Millisecond, 64)
	m, objs, _ := traceMount(t, 40, st, st.putter())
	var trace []traceEntry
	for i := range 40 {
		trace = append(trace, traceEntry{Blk: int64(i)})
	}
	objs.put("vc_base/"+traceFile, encodeTrace(trace))
	m.startBootTrace()
	time.Sleep(300 * time.Millisecond)
	m.closeTrace()
	m.trace.wg.Wait()
	if n := st.gets.Load(); n != 5 {
		t.Fatalf("%d blocks fetched, want the budget's 5", n)
	}
}

// slowS3 is enough of S3 for volimg's store: HEAD, GET and PUT, each GET
// answered after latency.
type slowS3 struct {
	mu      sync.Mutex
	objs    map[string][]byte
	latency time.Duration
}

func (f *slowS3) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	parts := strings.SplitN(strings.TrimPrefix(r.URL.Path, "/"), "/", 2)
	if len(parts) < 2 {
		w.WriteHeader(http.StatusOK)
		return
	}
	key := parts[1]
	switch r.Method {
	case http.MethodPut:
		b, _ := io.ReadAll(r.Body)
		if strings.HasPrefix(r.Header.Get("X-Amz-Content-Sha256"), "STREAMING-") {
			b = s3Unchunk(b)
		}
		f.mu.Lock()
		f.objs[key] = b
		f.mu.Unlock()
		w.Header().Set("ETag", `"x"`)
		w.WriteHeader(http.StatusOK)
	case http.MethodHead, http.MethodGet:
		if r.Method == http.MethodGet {
			time.Sleep(f.latency)
		}
		f.mu.Lock()
		b, ok := f.objs[key]
		f.mu.Unlock()
		if !ok {
			w.Header().Set("Content-Type", "application/xml")
			w.WriteHeader(http.StatusNotFound)
			if r.Method == http.MethodGet {
				fmt.Fprint(w, `<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>no</Message></Error>`)
			}
			return
		}
		body, status := b, http.StatusOK
		if rg := r.Header.Get("Range"); rg != "" {
			var a, z int
			fmt.Sscanf(rg, "bytes=%d-%d", &a, &z)
			z = min(z, len(b)-1)
			body = b[a : z+1]
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", a, z, len(b)))
			status = http.StatusPartialContent
		}
		w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
		w.Header().Set("ETag", `"x"`)
		w.Header().Set("Content-Length", strconv.Itoa(len(body)))
		w.WriteHeader(status)
		if r.Method == http.MethodGet {
			_, _ = w.Write(body)
		}
	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func s3Unchunk(b []byte) []byte {
	var out []byte
	for len(b) > 0 {
		i := bytes.Index(b, []byte("\r\n"))
		if i < 0 {
			return out
		}
		hdr, _, _ := strings.Cut(string(b[:i]), ";")
		n, err := strconv.ParseInt(hdr, 16, 64)
		if err != nil || n == 0 {
			return out
		}
		b = b[i+2:]
		out = append(out, b[:n]...)
		b = b[n+2:]
	}
	return out
}

// A guest's read of a block the trace does not hold is not queued behind
// the prefetch: the prefetch's lane is not a demand lane, and the store
// keeps slots for demand reads.
func TestDemandReadsWinOverBootTracePrefetch(t *testing.T) {
	const lat = 40 * time.Millisecond
	fake := &slowS3{objs: map[string][]byte{}}
	srv := httptest.NewServer(fake)
	t.Cleanup(srv.Close)
	u, _ := url.Parse(srv.URL)
	mc, err := minio.New(u.Host, &minio.Options{Creds: credentials.NewStaticV4("k", "secretsecret", ""), Region: "us-east-1", BucketLookup: minio.BucketLookupPath})
	if err != nil {
		t.Fatal(err)
	}
	st := volimg.NewS3Store(volimg.S3Config{Client: mc, Bucket: "bkt", Root: "vol", Parallelism: 4, BlockCache: -1})
	put := func(b []byte) string {
		h, _, err := st.Put(context.Background(), "org", b)
		if err != nil {
			t.Fatal(err)
		}
		return h
	}
	m, objs, data := traceMount(t, 220, st, put)
	fake.latency = lat
	trace := make([]traceEntry, 200)
	for i := range trace {
		trace[i] = traceEntry{Blk: int64(i)}
	}
	objs.put("vc_base/"+traceFile, encodeTrace(trace))
	m.startBootTrace()
	time.Sleep(3 * lat) // the prefetch fills the store's 4 slots and queues
	// 200 blocks through 4 slots is 2 s of prefetch; each demand read waits
	// for at most the one request ahead of it.
	for _, b := range []int64{205, 210, 215} {
		t0 := time.Now()
		got := readBlockOf(t, m, b)
		if el := time.Since(t0); el > 6*lat {
			t.Fatalf("demand read of block %d took %s behind the prefetch", b, el)
		}
		if !bytes.Equal(got, data[b][8192:8192+4096]) {
			t.Fatalf("block %d reads wrong bytes", b)
		}
	}
	if m.d.l1.Has("org", m.ls.Load().base.Blocks[199].String()) {
		t.Fatalf("the prefetch finished before the demand reads: the test proves nothing")
	}
}
