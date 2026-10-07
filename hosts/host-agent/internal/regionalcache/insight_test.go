package regionalcache

import (
	"bytes"
	"context"
	"fmt"
	"testing"
	"time"
)

// The never-read and eviction counters are adjusted on four separate paths
// (publish, first read, drop, evict). A missed or doubled adjustment drifts
// forever on a node that runs for weeks, so pin the bookkeeping end to end.
func TestInsightCountsUnreadAndWhatEvictionWasted(t *testing.T) {
	clock := time.Unix(1_800_000_000, 0)
	now := func() time.Time { return clock }
	s := newTestStore(t, 1000, 100, now) // high 800, low 500
	ctx := context.Background()
	put := func(i int) string {
		body := bytes.Repeat([]byte{byte(i)}, 100)
		body = append(body[:90], []byte(fmt.Sprintf("%010d", i))...)
		sha := storeTestSHA(body)
		if _, _, err := s.Put(ctx, sha, bytes.NewReader(body)); err != nil {
			t.Fatal(err)
		}
		return sha
	}
	var shas []string
	for i := 0; i < 8; i++ {
		shas = append(shas, put(i))
		clock = clock.Add(time.Minute)
	}
	clock = clock.Add(2 * time.Hour)
	for _, sha := range shas[:2] { // read the two oldest, twice
		for n := 0; n < 2; n++ {
			f, _, err := s.Open(sha)
			if err != nil {
				t.Fatal(err)
			}
			f.Close()
		}
	}
	in := s.Insight(100, 100)
	if in.UnreadEntries != 6 || in.UnreadBytes != 600 {
		t.Fatalf("unread = %d entries / %d bytes, want 6 / 600", in.UnreadEntries, in.UnreadBytes)
	}
	if got := in.FirstRead[ageBucket(2*3600)]; got != 2 {
		t.Fatalf("first reads in the 1h-6h bucket = %d, want 2 (%v)", got, in.FirstRead)
	}

	// The 9th object crosses the 800-byte high watermark: eviction trims to
	// 500 bytes (three objects), oldest access first, so three never-read
	// objects go and the two that were read stay.
	put(8)
	in = s.Insight(100, 100)
	if in.Evictions != 3 || in.EvictedUnread != 3 || in.EvictedUnreadBytes != 300 {
		t.Fatalf("evicted = %d, unread %d / %d bytes; want 3, 3 / 300", in.Evictions, in.EvictedUnread, in.EvictedUnreadBytes)
	}
	if in.UnreadEntries != 4 || in.UnreadBytes != 400 {
		t.Fatalf("unread after eviction = %d / %d, want 4 / 400", in.UnreadEntries, in.UnreadBytes)
	}
	var hit, total int64
	for _, b := range in.HitBytes {
		total += b
	}
	hit = in.HitBytes[hitBucket(2)]
	if total != in.UsedBytes || hit != 200 {
		t.Fatalf("hit bytes %v (total %d, used %d), want 200 bytes read twice", in.HitBytes, total, in.UsedBytes)
	}
	if len(in.Sample) != in.Entries {
		t.Fatalf("sample = %d, entries %d", len(in.Sample), in.Entries)
	}
}
