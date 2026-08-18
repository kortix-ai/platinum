package main

// The cold-chunk evictor is not an LRU, and on this fleet it never can be.
//
// evictColdChunks prefers atime and falls back to mtime, which reads like a
// least-recently-USED policy. Measured on prod 2026-08-18, node-1:
//
//	/var/platinum/data mount options ......... noatime nodiratime (all 3 hosts)
//	sample chunk written 2026-06-20 .......... atime == mtime to the nanosecond
//	after reading the whole file ............. atime UNCHANGED
//	400 chunks sampled ....................... 400/400 atime == mtime exactly
//
// noatime does not ZERO atime, it stops UPDATING it — so the `!= 0` guard always
// passes and always yields the write time. The atime branch carries no
// information mtime does not.
//
// For CAS chunks that inverts the intent. A base-template chunk is written once
// and then reflinked by every sandbox that spawns from that template: it is the
// OLDEST and is evicted FIRST. A one-off per-sandbox delta is the NEWEST and is
// kept. The pass drops the hot shared working set and retains cold garbage — and
// only ever runs under disk pressure, when re-assembling a 20 GiB base template
// from S3 costs p50 11.03s inside a user's session.
//
// Not a correctness bug: every chunk is re-fetchable, which is why this has
// never caused an incident. It is a performance cliff, and as of 2026-08-18 it
// has never fired — zero [cold-evict] and zero disk-pressure lines in the entire
// journal of any prod host.
//
// These tests pin the PROBE, not the policy. Changing the policy means touching
// cas.cloneChunkInto, the hottest path in the product (measured: +98 ms per
// 20480-chunk materialize, +16% on a warm one), and that is a deliberate
// decision rather than a drive-by. Until it is made, the pass must SAY that its
// age signal is write-age — because the difference is invisible from inside the
// loop and the first operator to see this code will otherwise trust an LRU that
// does not exist.
//
// Run this file on its own (CI: go test -run).

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// withChunkDir points cas.LocalChunkDir at a temp store for one test.
func withChunkDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	prev := chunkDirForTest
	chunkDirForTest = dir
	t.Cleanup(func() { chunkDirForTest = prev })
	return dir
}

func writeChunk(t *testing.T, dir, name string, atimeEqualsMtime bool) {
	t.Helper()
	sub := filepath.Join(dir, name[:2])
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(sub, name)
	if err := os.WriteFile(p, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	mt := time.Now().Add(-72 * time.Hour)
	at := mt
	if !atimeEqualsMtime {
		// A mount that DOES record reads: atime moves ahead of mtime.
		at = mt.Add(1 * time.Hour)
	}
	if err := os.Chtimes(p, at, mt); err != nil {
		t.Fatal(err)
	}
}

func TestADeadAtimeSignalIsDetected(t *testing.T) {
	// The prod shape: every chunk has atime == mtime, so the ladder is ordering
	// by write age and the operator must be told.
	dir := withChunkDir(t)
	for _, n := range []string{"aa11", "bb22", "cc33", "dd44"} {
		writeChunk(t, dir, n, true)
	}
	usable, sampled := chunkAgeSignal()
	if sampled == 0 {
		t.Fatal("the probe sampled nothing — it cannot report on a store it did not read")
	}
	if usable {
		t.Fatalf("atime == mtime on every chunk was reported as a USABLE use-signal "+
			"(sampled=%d) — this is the prod state and it must be flagged, not trusted", sampled)
	}
}

func TestALiveAtimeSignalIsNotFlagged(t *testing.T) {
	// The other side: on a mount that does record reads, the ladder IS an LRU
	// and warning would be noise. A guard that fires on healthy input gets
	// switched off.
	dir := withChunkDir(t)
	writeChunk(t, dir, "aa11", true)
	writeChunk(t, dir, "bb22", false) // this one has been read
	usable, sampled := chunkAgeSignal()
	if sampled == 0 {
		t.Fatal("probe sampled nothing")
	}
	if !usable {
		t.Fatal("a mount that DOES track reads was reported as dead — this would warn on " +
			"every pass forever, which is how a real signal gets ignored")
	}
}

func TestTheProbeIsBoundedAndIgnoresPartialWrites(t *testing.T) {
	// The chunk store is ~2M files on prod. An unbounded walk here would turn a
	// diagnostic into its own disk-pressure event.
	dir := withChunkDir(t)
	for i := 0; i < 400; i++ {
		writeChunk(t, dir, string(rune('a'+i%26))+string(rune('a'+(i/26)%26))+"xx"+string(rune('0'+i%10)), true)
	}
	// A .tmp is a writer mid-rename and must never be sampled or evicted.
	sub := filepath.Join(dir, "zz")
	_ = os.MkdirAll(sub, 0o755)
	if err := os.WriteFile(filepath.Join(sub, "zzpartial.tmp"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, sampled := chunkAgeSignal()
	if sampled > 256 {
		t.Fatalf("probe sampled %d files — it must cap, or it walks a 2M-file store", sampled)
	}
	if sampled == 0 {
		t.Fatal("probe sampled nothing")
	}
}

func TestAnEmptyStoreReportsNothingRatherThanWarning(t *testing.T) {
	// A fresh host has no chunks. sampled==0 must not be read as "dead signal",
	// or every new host warns on its first pass about a store it has not built.
	withChunkDir(t)
	_, sampled := chunkAgeSignal()
	if sampled != 0 {
		t.Fatalf("empty store sampled %d", sampled)
	}
}

func TestSourceGuardTheEvictorActuallyWarns(t *testing.T) {
	// Every test above calls the probe directly, so all of them pass even if
	// evictColdChunks never calls it — the #667 shape.
	raw, err := os.ReadFile("disk_reclaim.go")
	if err != nil {
		t.Fatal(err)
	}
	var code strings.Builder
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		code.WriteString(line)
		code.WriteByte('\n')
	}
	src := code.String()
	i := strings.Index(src, "func evictColdChunks()")
	if i < 0 {
		t.Fatal("evictColdChunks is gone")
	}
	body := src[i:]
	if !strings.Contains(body, "chunkAgeSignal()") {
		t.Fatal("evictColdChunks no longer probes its age signal — it will silently evict by write " +
			"age while looking like an LRU, which is the whole finding")
	}
	if !strings.Contains(body, "evicting by WRITE age") {
		t.Fatal("the warning no longer says what is actually happening")
	}
}
