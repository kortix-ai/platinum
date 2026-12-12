//go:build linux

package vold

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"hash/crc32"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

func TestTraceEncodingRoundTrips(t *testing.T) {
	doc := bootTraceDoc{Entries: []traceEntry{{Blk: 7, Seen: 3}, {Blk: 3, Seen: 1}, {Blk: 90000, Seen: 0x82}, {Blk: 0, Seen: 5}, {Blk: 1, Seen: 2}},
		Fetched: 9, Used: 4, Skip: 2, Backoff: 4, Recent: []int64{12, 11, 4000, 0}}
	got, err := decodeTrace(encodeTrace(doc))
	if err != nil || !slices.Equal(got.Entries, doc.Entries) || got.Fetched != 9 || got.Used != 4 || got.Skip != 2 || got.Backoff != 4 ||
		!slices.Equal(got.Recent, doc.Recent) {
		t.Fatalf("round trip: %+v %v", got, err)
	}
	// A version 2 trace (no recent blocks) still reads.
	v2 := encodeTrace(bootTraceDoc{Entries: doc.Entries})
	v2 = v2[:len(v2)-5] // the recent count (0) and the CRC
	v2[len(traceMagic)] = 2
	v2 = binary.LittleEndian.AppendUint32(v2, crc32.ChecksumIEEE(v2))
	if got, err := decodeTrace(v2); err != nil || !slices.Equal(got.Entries, doc.Entries) || got.Recent != nil {
		t.Fatalf("version 2: %+v %v", got, err)
	}
	if got, err := decodeTrace(encodeTrace(bootTraceDoc{})); err != nil || len(got.Entries) != 0 {
		t.Fatalf("empty: %v %v", got, err)
	}
	good := encodeTrace(doc)
	flip := slices.Clone(good)
	flip[9] ^= 1
	tooMany := binary.AppendUvarint([]byte(traceMagic+"\x02\x00\x00\x00\x00"), traceMaxBlocks+1)
	tooMany = binary.LittleEndian.AppendUint32(tooMany, crc32.ChecksumIEEE(tooMany))
	usedOver := []byte(traceMagic + "\x02\x01\x05\x00\x00\x00")
	usedOver = binary.LittleEndian.AppendUint32(usedOver, crc32.ChecksumIEEE(usedOver))
	v1 := []byte(traceMagic + "\x01\x00")
	v1 = binary.LittleEndian.AppendUint32(v1, crc32.ChecksumIEEE(v1))
	for name, b := range map[string][]byte{
		"torn":      good[:len(good)-3],
		"flipped":   flip,
		"magic":     append([]byte("XXXX"), good[4:]...),
		"too many":  tooMany,
		"used>took": usedOver,
		"version 1": v1,
		"empty":     nil,
		"garbage":   []byte("{\"not\":\"a trace\"}"),
	} {
		if _, err := decodeTrace(b); err == nil {
			t.Errorf("%s: decoded", name)
		}
	}
}

// Seen shifts by a mount at each merge: a block read gets the new mount's
// bit, one not read loses ground, and one none of the last traceStableOf
// mounts read is dropped, as is one past the image.
func TestMergeTraceShiftsSeenAndAgesOut(t *testing.T) {
	inh := &bootTraceDoc{Entries: []traceEntry{{Blk: 1, Seen: 1}, {Blk: 2, Seen: 0b0100}, {Blk: 3, Seen: 0b1000}, {Blk: 9, Seen: 0b0011}, {Blk: 50, Seen: 0b1111}}}
	got := mergeTrace([]int64{9, 4, 4, 1}, inh, nil, 40)
	// Stable first (9: 0b111, 1: 0b11), then 4 (0b1), 2 (0b1000). 3 aged
	// out; 50 is past the image.
	want := []traceEntry{{Blk: 9, Seen: 0b0111}, {Blk: 1, Seen: 0b0011}, {Blk: 4, Seen: 1}, {Blk: 2, Seen: 0b1000}}
	if !slices.Equal(got.Entries, want) {
		t.Fatalf("merge: %v, want %v", got.Entries, want)
	}
	long := make([]int64, traceMaxBlocks+10)
	for i := range long {
		long[i] = int64(i)
	}
	if n := len(mergeTrace(long, inh, nil, 1<<20).Entries); n != traceMaxBlocks {
		t.Fatalf("merge kept %d, want %d", n, traceMaxBlocks)
	}
}

// The stability filter: a startup set read on every mount is prefetched
// from the third mount on; reads that differ every mount never are.
func TestBootTracePrefetchesOnlyWhatRepeats(t *testing.T) {
	startup := []int64{10, 11, 12, 13}
	var doc *bootTraceDoc
	for mount := 1; mount <= 6; mount++ {
		plan := doc.plan()
		want := 0
		if mount >= 3 {
			want = len(startup)
		}
		if !slices.Equal(plan, startup[:want]) {
			t.Fatalf("mount %d plans %v, want %v", mount, plan, startup[:want])
		}
		read := append(slices.Clone(startup), 1000+int64(mount)*7, 2000+int64(mount)*13) // one-off reads
		var pf []int64
		if len(plan) > 0 {
			pf = plan
		}
		next := mergeTrace(read, doc, pf, 1<<20)
		doc = &next
		if doc.Skip != 0 {
			t.Fatalf("mount %d: a fully used prefetch skips", mount)
		}
	}
	for _, e := range doc.Entries {
		if e.Blk >= 1000 && e.stable() {
			t.Fatalf("one-off block %d is stable", e.Blk)
		}
	}
}

// A prefetch whose blocks were hardly read costs one mount: the next skips
// (1, then 2, 4 ... mounts on repeat), a used one resets the backoff, and
// past its boot set a prefetch takes what the last one saw read, plus
// traceSlackBlocks.
func TestBootTracePoorPrefetchBacksOff(t *testing.T) {
	var entries []traceEntry
	for i := range 400 {
		entries = append(entries, traceEntry{Blk: int64(i), Seen: 0b11})
	}
	doc := &bootTraceDoc{Entries: entries}
	plan := doc.plan()
	if len(plan) != 400 {
		t.Fatalf("plan %d blocks, want 400", len(plan))
	}
	// The guest reads 20 of the 400: under 1 in traceSkipBelow, poor.
	next := mergeTrace(plan[:20], doc, plan, 1<<20)
	if next.Skip != 1 || next.Backoff != 1 || next.Fetched != 400 || next.Used != 20 {
		t.Fatalf("after a poor prefetch: %+v", next)
	}
	if p := next.plan(); p != nil {
		t.Fatalf("the next mount prefetches %d blocks, want none", len(p))
	}
	skipped := mergeTrace(plan[:20], &next, nil, 1<<20)
	if skipped.Skip != 0 || skipped.Backoff != 1 {
		t.Fatalf("after the skipped mount: skip %d backoff %d", skipped.Skip, skipped.Backoff)
	}
	// The 20 read every time first, then the rest up to 20 + slack.
	if p := skipped.plan(); len(p) != 20+traceSlackBlocks || !slices.Equal(p[:20], plan[:20]) {
		t.Fatalf("the mount after plans %d blocks, want %d", len(p), 20+traceSlackBlocks)
	}
	poor := mergeTrace(nil, &bootTraceDoc{Entries: entries, Backoff: 1}, plan[:100], 1<<20)
	if poor.Skip != 2 || poor.Backoff != 2 {
		t.Fatalf("a second poor prefetch: skip %d backoff %d, want 2 2", poor.Skip, poor.Backoff)
	}
	// Stable but not read by the last mount: not the boot set, so capped.
	older := make([]traceEntry, len(entries))
	for i, e := range entries {
		older[i] = traceEntry{Blk: e.Blk, Seen: 0b110}
	}
	capped := &bootTraceDoc{Entries: older, Fetched: 100, Used: 60}
	if p := capped.plan(); len(p) != 60+traceSlackBlocks {
		t.Fatalf("capped plan %d, want %d", len(p), 60+traceSlackBlocks)
	}
	good := mergeTrace(plan[:300], capped, plan[:300], 1<<20)
	if good.Skip != 0 || good.Backoff != 0 {
		t.Fatalf("a good prefetch: skip %d backoff %d", good.Skip, good.Backoff)
	}
}

// latStore is a memStore whose reads take latency each and run at most
// limit at a time.
type latStore struct {
	memStore
	latency time.Duration
	sem     chan struct{}
	gets    atomic.Int64
	flight  atomic.Int64 // reads in progress now
	peak    atomic.Int64 // most reads ever in progress at once
}

func (s *latStore) Get(ctx context.Context, org, sha string) ([]byte, error) {
	s.sem <- struct{}{}
	defer func() { <-s.sem }()
	s.gets.Add(1)
	n := s.flight.Add(1)
	defer s.flight.Add(-1)
	for p := s.peak.Load(); n > p && !s.peak.CompareAndSwap(p, n); p = s.peak.Load() {
	}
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
		img.Set(int64(i), s)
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
	m.trace.inherited = &bootTraceDoc{Entries: []traceEntry{{Blk: 12, Seen: 1}, {Blk: 9, Seen: 1}, {Blk: 999, Seen: 1}}} // 999: past the image
	m.trace.mu.Unlock()
	m.endTrace()
	m.trace.wg.Wait()
	want := []traceEntry{{Blk: 9, Seen: 0b11}, {Blk: 5, Seen: 1}, {Blk: 3, Seen: 1}, {Blk: 30, Seen: 1}, {Blk: 12, Seen: 0b10}}
	raw, err := objs.get("vc_base/" + traceFile)
	if err != nil {
		t.Fatalf("no trace in the commit's directory: %v", err)
	}
	if got, err := decodeTrace(raw); err != nil || !slices.Equal(got.Entries, want) {
		t.Fatalf("stored trace %v (%v), want %v", got, err, want)
	}
	if got := m.d.localTrace(m.st.MountedCommit.ImageSha); got == nil || !slices.Equal(got.Entries, want) {
		t.Fatalf("host's trace %v, want %v", got, want)
	}
	readBlockOf(t, m, 11) // after the window: not recorded
	m.carryTrace(CommitRef{CommitID: "vc_next", ImageSha: strings.Repeat("ab", 32)}, nil)
	m.trace.wg.Wait()
	if raw, err := objs.get("vc_next/" + traceFile); err != nil {
		t.Fatalf("the next commit has no trace: %v", err)
	} else if got, _ := decodeTrace(raw); got == nil || !slices.Equal(got.Entries, want) {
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
	// endTrace clears on before it registers the store on wg, both under mu:
	// taking mu makes wg.Wait below see the store.
	waitTrace(t, "the window to end", func() bool {
		if m.trace.on.Load() {
			return false
		}
		m.trace.mu.Lock()
		m.trace.mu.Unlock()
		return true
	})
	readBlockOf(t, m, 4)
	m.trace.wg.Wait()
	raw, _ := objs.get("vc_base/" + traceFile)
	if got, err := decodeTrace(raw); err != nil || !slices.Equal(got.Entries, []traceEntry{{Blk: 2, Seen: 1}}) {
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
		trace = append(trace, traceEntry{Blk: int64((i * 37) % 300), Seen: 0b11})
	}
	objs.put("vc_base/"+traceFile, encodeTrace(bootTraceDoc{Entries: trace}))
	m.startBootTrace()
	base := m.ls.Load().base
	waitTrace(t, "the prefetch", func() bool {
		for _, e := range trace {
			if !m.d.l1.Has("org", base.At(e.Blk).String()) {
				return false
			}
		}
		return true
	})
	// Parallel is how many reads overlapped, not how long they took: wall
	// time says nothing on a loaded machine.
	if p := st.peak.Load(); p < 4 {
		t.Fatalf("prefetch never had more than %d reads in flight: not parallel", p)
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
			return encodeTrace(bootTraceDoc{Entries: []traceEntry{{Blk: int64(n) + 5, Seen: 3}, {Blk: 1 << 40, Seen: 3}, {Blk: 2, Seen: 3}, {Blk: 6, Seen: 3}, {Blk: 7, Seen: 3}, {Blk: 1, Seen: 1}}})
		}, 3},
		{"garbage", func(int) []byte { return []byte("PTBT\x02 this is not a trace at all") }, 0},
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
		trace = append(trace, traceEntry{Blk: int64(i), Seen: 0b11})
	}
	objs.put("vc_base/"+traceFile, encodeTrace(bootTraceDoc{Entries: trace}))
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

// laneKey and laneStore record the lane each block read reached the store on.
type laneKey struct{}

type laneStore struct {
	*latStore
	mu    sync.Mutex
	lanes map[string]string
}

func (s *laneStore) Get(ctx context.Context, org, sha string) ([]byte, error) {
	lane, _ := ctx.Value(laneKey{}).(string)
	s.mu.Lock()
	s.lanes[sha] = lane
	s.mu.Unlock()
	return s.latStore.Get(ctx, org, sha)
}

func (s *laneStore) laneOf(sha string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	lane, ok := s.lanes[sha]
	return lane, ok
}

// A guest's read of a block the trace does not hold is not queued behind
// the prefetch. The store grants slots by lane class (volimg's fairsem tests
// prove what each class gets), so what the mount owes it is the right lane:
// the prefetch's reads on a background lane, the guest's on a demand lane.
func TestDemandReadsWinOverBootTracePrefetch(t *testing.T) {
	st := &laneStore{latStore: newLatStore(0, 64), lanes: map[string]string{}}
	m, objs, data := traceMount(t, 220, st, st.putter())
	m.d.cfg.Lane = func(ctx context.Context, lane string) context.Context {
		return context.WithValue(ctx, laneKey{}, lane)
	}
	blocks := m.ls.Load().base.Range(0, m.ls.Load().base.NBlocks())
	trace := make([]traceEntry, 200)
	for i := range trace {
		trace[i] = traceEntry{Blk: int64(i), Seen: 0b11}
	}
	objs.put("vc_base/"+traceFile, encodeTrace(bootTraceDoc{Entries: trace}))
	m.startBootTrace()
	waitTrace(t, "the prefetch to read a block", func() bool {
		_, ok := st.laneOf(blocks[0].String())
		return ok
	})
	if lane, _ := st.laneOf(blocks[0].String()); !strings.HasPrefix(lane, "pf/") {
		t.Fatalf("the prefetch read on lane %q, want a background lane", lane)
	}
	for _, b := range []int64{205, 210, 215} {
		got := readBlockOf(t, m, b)
		if !bytes.Equal(got, data[b][8192:8192+4096]) {
			t.Fatalf("block %d reads wrong bytes", b)
		}
		if lane, ok := st.laneOf(blocks[b].String()); !ok || !strings.HasPrefix(lane, volimg.DemandLanePrefix) {
			t.Fatalf("the guest read block %d on lane %q, want a demand lane", b, lane)
		}
	}
}
