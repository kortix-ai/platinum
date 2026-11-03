//go:build linux

package vold

import (
	"bytes"
	"context"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

func recentRange(n int) []int64 {
	r := make([]int64, n)
	for i := range r {
		r[i] = int64(i)
	}
	return r
}

// Recent blocks nobody reads shrink the next prefetch: the first one is
// held to traceRecentFirst, and once it went unused the recent blocks share
// the feedback limit and back off like the traced ones.
func TestBootTraceUnusedRecentShrinksAcrossAttaches(t *testing.T) {
	doc := &bootTraceDoc{Recent: recentRange(3000)}
	plan := doc.plan()
	if len(plan) != traceRecentFirst {
		t.Fatalf("first plan %d blocks, want %d", len(plan), traceRecentFirst)
	}
	read := []int64{5000, 5001}
	next := mergeTrace(read, doc, plan, 1<<20)
	next.Recent = doc.Recent
	if next.Skip != 1 || next.Used != 0 || next.Fetched != uint32(len(plan)) {
		t.Fatalf("after an unused prefetch: %+v", next)
	}
	if p := next.plan(); p != nil {
		t.Fatalf("the next attach prefetches %d blocks, want none", len(p))
	}
	skipped := mergeTrace(read, &next, nil, 1<<20)
	skipped.Recent = doc.Recent
	// The two blocks read on both mounts are the boot set; the rest is held
	// to the slack, since nothing of the prefetch was read.
	if p := skipped.plan(); len(p) != 2+traceSlackBlocks {
		t.Fatalf("after the skip, plan %d blocks, want %d", len(p), 2+traceSlackBlocks)
	}
	// A reader that does use them keeps the handoff: used + slack.
	used := &bootTraceDoc{Recent: recentRange(3000), Fetched: 500, Used: 400}
	if p := used.plan(); len(p) != 400+traceSlackBlocks {
		t.Fatalf("used recent plan %d blocks, want %d", len(p), 400+traceSlackBlocks)
	}
}

// A prefetch that ran and then saw no read at all still records that it
// went unused, so the next attach does not repeat it.
func TestBootTraceUnreadPrefetchIsRecorded(t *testing.T) {
	st := newLatStore(0, 64)
	m, objs, _ := traceMount(t, 32, st, st.putter())
	objs.put("vc_base/"+traceFile, encodeTrace(bootTraceDoc{Recent: recentRange(20)}))
	m.startBootTrace()
	waitTrace(t, "the prefetch to be planned", func() bool {
		m.trace.mu.Lock()
		defer m.trace.mu.Unlock()
		return len(m.trace.prefetched) > 0
	})
	m.endTrace()
	m.trace.wg.Wait()
	raw, err := objs.get("vc_base/" + traceFile)
	if err != nil {
		t.Fatal(err)
	}
	got, err := decodeTrace(raw)
	if err != nil || got.Fetched != 20 || got.Used != 0 || got.Skip != 1 || !slices.Equal(got.Recent, recentRange(20)) {
		t.Fatalf("stored trace %+v (%v), want 20 fetched, 0 used, skip 1, recent kept", got, err)
	}
}

// A large recent set does not delay a guest's read of a block outside it.
func TestDemandReadsWinOverRecentPrefetch(t *testing.T) {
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
	objs.put("vc_base/"+traceFile, encodeTrace(bootTraceDoc{Recent: recentRange(200)}))
	m.startBootTrace()
	time.Sleep(3 * lat)
	for _, b := range []int64{205, 210, 215} {
		t0 := time.Now()
		got := readBlockOf(t, m, b)
		if el := time.Since(t0); el > 6*lat {
			t.Fatalf("demand read of block %d took %s behind the recent prefetch", b, el)
		}
		if !bytes.Equal(got, data[b][8192:8192+4096]) {
			t.Fatalf("block %d reads wrong bytes", b)
		}
	}
	if m.d.l1.Has("org", m.ls.Load().base.Blocks[199].String()) {
		t.Fatalf("the prefetch finished before the demand reads: the test proves nothing")
	}
}

// A mount that commits while it records (a writable mount's first writes)
// gives the newest such commit the merged trace when the window ends: the
// next mount opens that commit, and must see that this prefetch went
// unused, not repeat it.
func TestBootTraceFeedbackReachesTheMountsOwnCommit(t *testing.T) {
	st := newLatStore(0, 64)
	m, objs, _ := traceMount(t, 32, st, st.putter())
	objs.put("vc_base/"+traceFile, encodeTrace(bootTraceDoc{Recent: recentRange(20)}))
	m.startBootTrace()
	waitTrace(t, "the prefetch to be planned", func() bool {
		m.trace.mu.Lock()
		defer m.trace.mu.Unlock()
		return len(m.trace.prefetched) > 0
	})
	readBlockOf(t, m, 3)
	readBlockOf(t, m, 25)
	own := CommitRef{CommitID: "vc_own", ImageSha: strings.Repeat("ab", 32)}
	m.carryTrace(own, []int64{25})
	m.endTrace()
	m.trace.wg.Wait()
	check := func(where string, got *bootTraceDoc) {
		t.Helper()
		if got == nil || got.Fetched != 20 || got.Used != 1 || got.Skip != 1 || !slices.Equal(got.Recent, []int64{25}) ||
			!slices.Equal(got.Entries, []traceEntry{{Blk: 3, Seen: 1}, {Blk: 25, Seen: 1}}) {
			t.Fatalf("%s: trace %+v, want 20 fetched, 1 used, skip 1, the reads, recent [25]", where, got)
		}
		if p := got.plan(); p != nil {
			t.Fatalf("%s: the next mount prefetches %d blocks, want none", where, len(p))
		}
	}
	raw, err := objs.get("vc_own/" + traceFile)
	if err != nil {
		t.Fatalf("the mount's commit has no trace: %v", err)
	}
	doc, err := decodeTrace(raw)
	if err != nil {
		t.Fatal(err)
	}
	check("the commit's directory", doc)
	check("the host", m.d.localTrace(own.ImageSha))
}

// A guest that reads the same boot set on every mount, plus one-off reads
// and never the writer's recent blocks, gets a prefetch on every mount once
// the set is stable: the boot set first and whole, the unread rest held to
// the usage limit, never a skip that drops a prefetch it uses.
func TestBootTraceUsedBootSetPlansEveryMount(t *testing.T) {
	var boot []int64
	for b := int64(5000); b < 5040; b++ {
		boot = append(boot, b)
	}
	doc := &bootTraceDoc{Recent: recentRange(3000)}
	for mount := 1; mount <= 12; mount++ {
		plan := doc.plan()
		switch {
		case mount == 1:
			if len(plan) != traceRecentFirst {
				t.Fatalf("mount 1 plans %d, want the first recent %d", len(plan), traceRecentFirst)
			}
		case mount == 2:
			if plan != nil {
				t.Fatalf("mount 2 plans %d after an unread 1 GiB prefetch, want a skip", len(plan))
			}
		case mount >= 3:
			if len(plan) < len(boot) || !slices.Equal(plan[:len(boot)], boot) {
				t.Fatalf("mount %d plans %v..., want the boot set first", mount, plan[:min(len(plan), 4)])
			}
			if lim := max(len(boot), int(doc.Used)) + traceSlackBlocks; len(plan) > lim {
				t.Fatalf("mount %d plans %d, over the usage limit %d", mount, len(plan), lim)
			}
		}
		read := append(slices.Clone(boot), 9000+int64(mount)*7, 9500+int64(mount)*13)
		var pf []int64
		if len(plan) > 0 {
			pf = plan
		}
		next := mergeTrace(read, doc, pf, 1<<20)
		next.Recent = doc.Recent
		if mount >= 3 && next.Skip != 0 {
			t.Fatalf("mount %d: a prefetch whose boot set was read (%d/%d) makes the next skip", mount, next.Used, next.Fetched)
		}
		doc = &next
	}
}

// A prefetch fetches its boot set at once, and the blocks past it only while
// no read on the host waits on a fetch.
func TestBootTracePrefetchTailYieldsToWaitingReads(t *testing.T) {
	st := newLatStore(0, 64)
	m, objs, _ := traceMount(t, 32, st, st.putter())
	objs.put("vc_base/"+traceFile, encodeTrace(bootTraceDoc{
		Entries: []traceEntry{{Blk: 1, Seen: 0b11}, {Blk: 2, Seen: 0b11}},
		Fetched: 20, Used: 2, Recent: []int64{10, 11, 12},
	}))
	has := func(b int64) bool { return m.d.l1.Has("org", m.ls.Load().base.Blocks[b].String()) }
	m.d.l1.Waiting.Store(1) // a guest read waiting on its fetch
	m.startBootTrace()
	waitTrace(t, "the boot set", func() bool { return has(1) && has(2) })
	time.Sleep(50 * time.Millisecond)
	if has(10) || has(11) || has(12) {
		t.Fatalf("the prefetch fetched past its boot set while a read waited")
	}
	m.d.l1.Waiting.Store(0)
	waitTrace(t, "the rest once no read waits", func() bool { return has(10) && has(11) && has(12) })
}
