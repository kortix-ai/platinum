package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestPlanCacheEviction(t *testing.T) {
	const gib64 = int64(1 << 30)
	total := 1000 * gib
	// 86% used: 60 GiB to reach 80%, capped at the 20 GiB pass, all of it
	// from the volume cache while it lasts: volumes yield before the chunks
	// that sandbox creates and resumes are built from.
	p := planCacheEviction(total, 860*gib64, 100*gib64, 300*gib64)
	if p.skip != "" || p.need != 60*gib64 || p.vol != 20*gib64 || p.chunk != 0 {
		t.Fatalf("plan = %+v, want need 60 GiB, the 20 GiB pass cap taken from the volume cache", p)
	}
	// The volume cache is smaller than the need: chunks give the rest, and
	// only the rest.
	p = planCacheEviction(total, 815*gib64, 6*gib64, 50*gib64)
	if p.vol != 6*gib64 || p.chunk != 9*gib64 {
		t.Fatalf("plan = %+v, want 6 GiB volume cache then exactly 9 GiB of chunks", p)
	}
	// The disk is full of non-cache data: evicting every cache byte would
	// still leave it over 85%, so the caches are left alone...
	p = planCacheEviction(total, 900*gib64, 20*gib64, 20*gib64)
	if p.skip == "" {
		t.Fatalf("plan = %+v, want skip: non-cache usage keeps the disk over the high-water mark", p)
	}
	// ...until the emergency mark, where disk safety wins.
	p = planCacheEviction(total, 930*gib64, 20*gib64, 20*gib64)
	if p.skip != "" || p.vol != 20*gib64 {
		t.Fatalf("plan = %+v, want eviction at the emergency mark", p)
	}
}

type testChunk struct {
	path, sha string
}

func writeChunk(t *testing.T, dir string, i int, size int, lastUse time.Duration) testChunk {
	t.Helper()
	sum := sha256.Sum256([]byte(fmt.Sprint(i)))
	sha := hex.EncodeToString(sum[:])
	d := filepath.Join(dir, sha[:2])
	if err := os.MkdirAll(d, 0o755); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(d, sha)
	if err := os.WriteFile(p, make([]byte, size), 0o644); err != nil {
		t.Fatal(err)
	}
	when := time.Now().Add(-lastUse)
	if err := os.Chtimes(p, when, when); err != nil {
		t.Fatal(err)
	}
	return testChunk{p, sha}
}

func exists(p string) bool { _, err := os.Stat(p); return err == nil }

// A pass frees what it needs and stops, coldest first, and never touches a
// chunk used within the last hour.
func TestEvictColdChunksStopsAtTargetColdestFirst(t *testing.T) {
	dir := t.TempDir()
	const sz = 1024
	var cold, warm, hot []testChunk
	for i := 0; i < 10; i++ {
		cold = append(cold, writeChunk(t, dir, i, sz, 30*24*time.Hour))
	}
	for i := 10; i < 20; i++ {
		warm = append(warm, writeChunk(t, dir, i, sz, 5*time.Hour))
	}
	for i := 20; i < 30; i++ {
		hot = append(hot, writeChunk(t, dir, i, sz, 10*time.Minute))
	}
	now := time.Now()
	hist := scanChunkAges(dir, now)
	if hist.evictable != 20*sz {
		t.Fatalf("evictable = %d, want %d (the hot chunks are protected)", hist.evictable, 20*sz)
	}
	r := evictColdChunks(dir, 6*sz, hist, nil, now)
	if r.freed != 6*sz {
		t.Fatalf("freed %d, want exactly %d", r.freed, 6*sz)
	}
	for _, c := range append(warm, hot...) {
		if !exists(c.path) {
			t.Fatalf("%s evicted while colder chunks were still cached", c.path)
		}
	}
	// Asking for more than is evictable takes every evictable chunk and
	// still leaves the hot ones.
	r = evictColdChunks(dir, 100*sz, scanChunkAges(dir, now), nil, now)
	if r.freed != 14*sz {
		t.Fatalf("freed %d, want the remaining %d evictable bytes", r.freed, 14*sz)
	}
	for _, c := range hot {
		if !exists(c.path) {
			t.Fatalf("hot chunk %s evicted", c.path)
		}
	}
	_ = cold
}

// The pass takes every colder chunk before any chunk of the hour it stops in.
func TestEvictColdChunksTakesColderBucketsFirst(t *testing.T) {
	dir := t.TempDir()
	const sz = 1024
	var oldest, middle []testChunk
	for i := 0; i < 40; i++ {
		middle = append(middle, writeChunk(t, dir, i, sz, 10*24*time.Hour))
	}
	for i := 40; i < 50; i++ {
		oldest = append(oldest, writeChunk(t, dir, i, sz, 40*24*time.Hour))
	}
	now := time.Now()
	r := evictColdChunks(dir, 15*sz, scanChunkAges(dir, now), nil, now)
	if r.freed != 15*sz {
		t.Fatalf("freed %d, want %d", r.freed, 15*sz)
	}
	for _, c := range oldest {
		if exists(c.path) {
			t.Fatalf("oldest chunk %s kept while younger ones were evicted", c.path)
		}
	}
	left := 0
	for _, c := range middle {
		if exists(c.path) {
			left++
		}
	}
	if left != 35 {
		t.Fatalf("%d of the 10-day chunks left, want 35", left)
	}
}

// With an L2 configured, a chunk is deleted only after it was demoted, and a
// chunk whose demote failed stays.
func TestEvictColdChunksDemotesBeforeDelete(t *testing.T) {
	dir := t.TempDir()
	var chunks []testChunk
	for i := 0; i < 8; i++ {
		chunks = append(chunks, writeChunk(t, dir, i, 512, 48*time.Hour))
	}
	failSHA := chunks[3].sha
	var mu sync.Mutex
	demoted := map[string]bool{}
	demote := func(_ context.Context, sha string, blob []byte) error {
		if !exists(filepath.Join(dir, sha[:2], sha)) {
			t.Errorf("demote of %s ran after its local copy was gone", sha)
		}
		if len(blob) == 0 {
			t.Errorf("demote of %s carried no bytes", sha)
		}
		if sha == failSHA {
			return errors.New("node refused")
		}
		mu.Lock()
		demoted[sha] = true
		mu.Unlock()
		return nil
	}
	now := time.Now()
	r := evictColdChunks(dir, 1<<20, scanChunkAges(dir, now), demote, now)
	if r.demoted != 7 || r.demoteFailed != 1 || r.files != 7 {
		t.Fatalf("result %+v, want 7 demoted+evicted and 1 failure", r)
	}
	for _, c := range chunks {
		if exists(c.path) != (c.sha == failSHA) {
			t.Fatalf("%s present=%v: only the chunk whose demote failed may stay", c.sha, exists(c.path))
		}
		if !exists(c.path) && !demoted[c.sha] {
			t.Fatalf("%s deleted without being demoted", c.sha)
		}
	}
}

// An L2 that refuses every write stops the pass instead of draining the cache
// to S3-only.
func TestEvictColdChunksStopsWhenL2Down(t *testing.T) {
	dir := t.TempDir()
	for i := 0; i < 300; i++ {
		writeChunk(t, dir, i, 64, 48*time.Hour)
	}
	now := time.Now()
	r := evictColdChunks(dir, 1<<20, scanChunkAges(dir, now), func(context.Context, string, []byte) error {
		return errors.New("unreachable")
	}, now)
	if r.files != 0 || r.demoteFailed < demoteDownAfter || r.demoteFailed > 256 {
		t.Fatalf("result %+v, want no evictions and the pass stopped after one batch", r)
	}
}
