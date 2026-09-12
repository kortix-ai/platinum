package cas

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

// Concurrent writers of the SAME chunk must never publish a short file.
//
// Two goroutines fetching one chunk at the same time is not a hypothetical: a
// measured 20480-chunk materialize logged s3_hit=5923 against 5913 unique shas,
// so ten chunks had a second fetcher in flight. While the temp name was derived
// from the sha (localPath + ".tmp." + sha[:8]) those two writers shared one temp
// path, os.WriteFile's O_TRUNC let B reset the file A was about to rename, and A
// published a 0-length chunk under its final content-addressed name:
//
//	[cas] local chunk 30e14955…fcb58 has wrong length (0, want 1048576) — refetching
//
// fetchChunk's length check heals it on the NEXT read, which is why this never
// showed up as a hard failure — but between the rename and the heal the cache
// hands out a truncated chunk, and the window widens with parallelism.
//
// The reader goroutine is the actual assertion. The final state is usually fine
// (the truncating writer keeps writing into the inode that was renamed out from
// under it, so the file fills back in), which is exactly why this needed someone
// watching rather than a check at the end.

// raceSameSha runs `publish` from N goroutines against one sha while a reader
// spins on the published path, and fails on any observation that is not either
// "absent" or "complete and correct".
func raceSameSha(t *testing.T, publish func(sha string, data []byte)) {
	t.Helper()
	dir := t.TempDir()
	withChunkCache(t, dir)

	const (
		writers = 8
		readers = 3
		rounds  = 20
	)
	var shortReads atomic.Int64

	for r := 0; r < rounds; r++ {
		// Fresh bytes per round: primeLocalCache short-circuits on an existing
		// file, so reusing one sha would exercise the race exactly once.
		data := make([]byte, ChunkSize)
		for i := range data {
			data[i] = byte(r*7 + i)
		}
		sum := sha256.Sum256(data)
		sha := hex.EncodeToString(sum[:])
		final := LocalChunkPath(sha)

		// Watchers, plural, and they STAT rather than read. The window is a few
		// hundred microseconds wide; a reader that pulls a whole megabyte through
		// the page cache on every sample takes about that long itself and misses
		// it most of the time (measured: 1 catch in 5 runs). A stat is ~100× the
		// sampling rate for the same question, since the size at the final path is
		// exactly what a materialize would be handed.
		stop := make(chan struct{})
		var watchers sync.WaitGroup
		for w := 0; w < readers; w++ {
			watchers.Add(1)
			go func() {
				defer watchers.Done()
				for {
					select {
					case <-stop:
						return
					default:
					}
					// ENOENT is fine — the chunk simply is not published yet. A
					// SUCCESSFUL stat of the final path reporting the wrong size is
					// the bug: some materialize would take those bytes as this
					// chunk's content. With a per-writer temp the file only ever
					// appears via rename, complete, so this can never fire.
					if fi, err := os.Stat(final); err == nil && fi.Size() != int64(len(data)) {
						shortReads.Add(1)
					}
				}
			}()
		}

		start := make(chan struct{})
		var wg sync.WaitGroup
		for w := 0; w < writers; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start // release them together so the writes actually overlap
				publish(sha, data)
			}()
		}
		close(start)
		wg.Wait()
		close(stop)
		watchers.Wait()

		got, err := os.ReadFile(final)
		if err != nil {
			t.Fatalf("round %d: chunk %s was never published: %v", r, sha[:12], err)
		}
		if len(got) != len(data) {
			t.Fatalf("round %d: published chunk %s is %d bytes, want %d", r, sha[:12], len(got), len(data))
		}
		if !bytes.Equal(got, data) {
			t.Fatalf("round %d: published chunk %s has the wrong content", r, sha[:12])
		}
	}

	if n := shortReads.Load(); n != 0 {
		t.Fatalf("%d observation(s) of a SHORT chunk at its final path — a truncated chunk was readable from the cache", n)
	}

	// No temp may survive. An orphan is invisible to readers (they look chunks up
	// by sha) and invisible to the CAS GC (which skips any name containing
	// ".tmp"), so it would be disk nothing on the host can account for.
	var leaked []string
	_ = filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if strings.Contains(d.Name(), ".tmp") {
			leaked = append(leaked, p)
		}
		return nil
	})
	if len(leaked) > 0 {
		t.Fatalf("%d temp file(s) left behind: %v", len(leaked), leaked)
	}
}

// The upload path's primer. Its os.Stat fast-skip means late writers drop out
// instead of racing, so this one reproduces the old bug only sometimes (~1 run
// in 5 measured against the pre-fix code) — it is here as the regression guard
// for that call site, not as the detector.
func TestPrimeLocalCache_ConcurrentWritersNeverPublishAShortChunk(t *testing.T) {
	raceSameSha(t, primeLocalCache)
}

// The fetch path's cache write is the hotter of the two: it runs once per S3
// chunk miss at the full fan-out, which is where the collision was measured, and
// it has no fast-skip to thin the field. This is the one that reproduces on
// demand — 12/12 runs against the pre-fix code.
func TestDecodeVerifyCache_ConcurrentWritersNeverPublishAShortChunk(t *testing.T) {
	m := &Materializer{} // decodeVerifyCache touches no client state
	raceSameSha(t, func(sha string, data []byte) {
		if _, err := m.decodeVerifyCache(data, sha, len(data), LocalChunkPath(sha)); err != nil {
			t.Errorf("decodeVerifyCache(%s): %v", sha[:12], err)
		}
	})
}

// A cache write must never fail the operation it is riding along with — the
// local cache is an optimization and correctness comes from S3. Verified against
// a destination that cannot be created at all.
func TestPublishChunkFile_FailureIsReportedNotFatal(t *testing.T) {
	dir := t.TempDir()
	// A regular file where the shard DIRECTORY needs to be: MkdirAll fails.
	blocker := filepath.Join(dir, "blocked")
	if err := os.WriteFile(blocker, []byte("x"), 0o644); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := publishChunkFile(filepath.Join(blocker, "chunk"), []byte("data")); err == nil {
		t.Fatal("want an error when the chunk dir cannot be created")
	}
	// The best-effort wrappers swallow it. If either of these panicked or
	// propagated, an S3 outage on the cache disk would fail live spawns.
	withChunkCache(t, blocker)
	primeLocalCache(strings.Repeat("ab", 32), []byte("data"))
}

// codeOnly strips // line comments. Every structural guard in this package reads
// source, and the comments explaining a rule quote the broken code the rule
// exists to forbid — without this, the explanation trips its own assertion.
func codeOnly(src string) string {
	var b strings.Builder
	for _, line := range strings.Split(src, "\n") {
		if i := strings.Index(line, "//"); i >= 0 {
			line = line[:i]
		}
		b.WriteString(line)
		b.WriteString("\n")
	}
	return b.String()
}

// Structural guard. The bug was not in one line of logic — it was the temp path
// being a function of the CONTENT at three separate sites, so any writer of a
// given sha picked the same name as every other. Re-deriving one is a one-line
// mistake that no unit test would notice until it happened in prod again.
func TestCacheWrite_TempNameIsNeverDerivedFromTheShaAlone(t *testing.T) {
	for _, name := range []string{"materialize.go", "warmer.go"} {
		src := codeOnly(readSelfSource(t, name))
		for _, bad := range []string{`".tmp." + sha`, `".tmp." + got`, `".tmp." + localPath`} {
			if strings.Contains(src, bad) {
				t.Fatalf("%s builds a temp name from the chunk identity (%s) — concurrent writers of one sha share it", name, bad)
			}
		}
		if strings.Contains(src, "os.WriteFile(tmp") {
			t.Fatalf("%s writes a temp with os.WriteFile (O_TRUNC on a shared path) instead of publishChunkFile", name)
		}
	}
	// And the one sanctioned writer must actually be getting a unique name from
	// the OS rather than composing one itself.
	fn := sliceBetween(codeOnly(readSelfSource(t, "materialize.go")), "func publishChunkFile(", "\n}\n")
	if fn == "" {
		t.Fatal("publishChunkFile not found — this guard has drifted")
	}
	if !strings.Contains(fn, "os.CreateTemp(") {
		t.Fatal("publishChunkFile no longer uses os.CreateTemp — the temp name may not be unique per writer")
	}
	if n := countOccurrences(fn, "os.Rename("); n != 1 {
		t.Fatalf("publishChunkFile renames %d times, want exactly 1 (the atomic publish)", n)
	}
}
