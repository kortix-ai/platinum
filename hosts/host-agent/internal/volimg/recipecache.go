package volimg

import (
	"container/list"
	"context"
	"errors"
	"fmt"
	"hash/fnv"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// recipeDisk is a byte-bounded, on-disk cache of recipe objects (their
// stored bytes), one file per (org, block sha). It lets a host that has seen
// a volume before, or whose recipes were prefetched at mount open, assemble
// a cold block with one ranged read instead of a recipe GET followed by one.
//
// A recipe is named by the sha of the block it assembles and a later write of
// the block may replace it, so a cached recipe is a hint, not a truth: the
// block it assembles is verified against its sha as for any recipe, and a
// failure drops the entry and reads the recipe again (assembleBlock).
type recipeDisk struct {
	dir string
	max int64

	mu    sync.Mutex
	size  int64
	ll    *list.List // front = most recently used
	items map[string]*list.Element

	hits, misses, writes atomic.Int64
}

type recipeDiskItem struct {
	k       string
	size    int64
	touched time.Time // when the file's mtime last recorded a use
}

// recipeDiskTTL is how long an entry no read used survives a restart: a
// recipe a block's later write replaced is a hint that only gets worse with
// age, so a cache that sat unused is not trusted to be current.
const recipeDiskTTL = 24 * time.Hour

// recipeTouchEvery bounds how often a use is written back to a file's mtime
// (which orders the entries again after a restart).
const recipeTouchEvery = time.Minute

// openRecipeDisk opens (and indexes) the cache at dir, bounded to max bytes.
// Files left by an earlier process count against the bound, oldest first out.
func openRecipeDisk(dir string, max int64) (*recipeDisk, error) {
	if max <= 0 {
		return nil, errors.New("volimg: recipe cache needs a byte bound")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	type found struct {
		k    string
		size int64
		mod  time.Time
	}
	var all []found
	orgs, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	for _, o := range orgs {
		if !o.IsDir() {
			continue
		}
		files, err := os.ReadDir(filepath.Join(dir, o.Name()))
		if err != nil {
			continue
		}
		for _, f := range files {
			p := filepath.Join(dir, o.Name(), f.Name())
			info, err := f.Info()
			if err != nil || !info.Mode().IsRegular() {
				continue
			}
			if strings.HasSuffix(f.Name(), ".tmp") {
				_ = os.Remove(p)
				continue
			}
			if time.Since(info.ModTime()) > recipeDiskTTL {
				_ = os.Remove(p)
				continue
			}
			all = append(all, found{o.Name() + "/" + f.Name(), info.Size(), info.ModTime()})
		}
	}
	// Oldest first, so the most recent end up at the front of the list.
	sort.Slice(all, func(i, j int) bool { return all[i].mod.Before(all[j].mod) })
	d := &recipeDisk{dir: dir, max: max, ll: list.New(), items: map[string]*list.Element{}}
	for _, f := range all {
		d.items[f.k] = d.ll.PushFront(recipeDiskItem{f.k, f.size, f.mod})
		d.size += f.size
	}
	d.mu.Lock()
	d.evictLocked()
	d.mu.Unlock()
	return d, nil
}

func (d *recipeDisk) path(k string) string { return filepath.Join(d.dir, filepath.FromSlash(k)) }

// has says whether k is held, and counts that as a use: a prefetch that skips
// an entry it already holds keeps it from being evicted by what it inserts.
func (d *recipeDisk) has(k string) bool {
	d.mu.Lock()
	_, ok := d.items[k]
	d.mu.Unlock()
	if ok {
		d.touch(k)
	}
	return ok
}

// touch moves k to the front and, at most once per recipeTouchEvery, records
// the use in the file's mtime so the order survives a restart.
func (d *recipeDisk) touch(k string) {
	d.mu.Lock()
	e, ok := d.items[k]
	if !ok {
		d.mu.Unlock()
		return
	}
	d.ll.MoveToFront(e)
	it := e.Value.(recipeDiskItem)
	write := time.Since(it.touched) > recipeTouchEvery
	if write {
		it.touched = time.Now()
		e.Value = it
	}
	d.mu.Unlock()
	if write {
		now := time.Now()
		_ = os.Chtimes(d.path(k), now, now)
	}
}

// sizeOf is the stored size of k, or 0.
func (d *recipeDisk) sizeOf(k string) int64 {
	d.mu.Lock()
	defer d.mu.Unlock()
	if e, ok := d.items[k]; ok {
		return e.Value.(recipeDiskItem).size
	}
	return 0
}

// get returns the stored bytes of k, or false.
func (d *recipeDisk) get(k string) ([]byte, bool) {
	d.mu.Lock()
	_, ok := d.items[k]
	d.mu.Unlock()
	if !ok {
		d.misses.Add(1)
		return nil, false
	}
	d.touch(k)
	b, err := os.ReadFile(d.path(k))
	if err != nil {
		d.del(k)
		d.misses.Add(1)
		return nil, false
	}
	d.hits.Add(1)
	return b, true
}

// put stores blob under k, replacing what is there.
func (d *recipeDisk) put(k string, blob []byte) {
	if int64(len(blob)) > d.max/4 {
		return
	}
	p := d.path(k)
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return
	}
	tmp := fmt.Sprintf("%s.%d.tmp", p, d.writes.Add(1))
	if err := os.WriteFile(tmp, blob, 0o600); err != nil {
		_ = os.Remove(tmp)
		return
	}
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
		return
	}
	d.mu.Lock()
	if e, ok := d.items[k]; ok {
		d.size -= e.Value.(recipeDiskItem).size
		d.ll.Remove(e)
	}
	d.items[k] = d.ll.PushFront(recipeDiskItem{k, int64(len(blob)), time.Now()})
	d.size += int64(len(blob))
	d.evictLocked()
	d.mu.Unlock()
}

func (d *recipeDisk) del(k string) bool {
	d.mu.Lock()
	e, ok := d.items[k]
	if ok {
		d.size -= e.Value.(recipeDiskItem).size
		d.ll.Remove(e)
		delete(d.items, k)
	}
	d.mu.Unlock()
	if ok {
		_ = os.Remove(d.path(k))
	}
	return ok
}

func (d *recipeDisk) evictLocked() {
	for d.size > d.max {
		e := d.ll.Back()
		if e == nil {
			return
		}
		it := e.Value.(recipeDiskItem)
		d.ll.Remove(e)
		delete(d.items, it.k)
		d.size -= it.size
		_ = os.Remove(d.path(it.k))
	}
}

// RecipeCacheStats is the disk recipe cache's state.
type RecipeCacheStats struct {
	Entries      int
	Bytes, Max   int64
	Hits, Misses int64
}

// SetRecipeCache puts a byte-bounded, disk-persisted cache of recipes under
// dir behind the store's in-memory one. maxBytes <= 0 leaves it off.
func (s *S3Store) SetRecipeCache(dir string, maxBytes int64) error {
	if maxBytes <= 0 || dir == "" {
		return nil
	}
	rd, err := openRecipeDisk(dir, maxBytes)
	if err != nil {
		return err
	}
	s.recipeDisk.Store(rd)
	return nil
}

// RecipeCacheStats reports the disk recipe cache (zero when it is off).
func (s *S3Store) RecipeCacheStats() RecipeCacheStats {
	rd := s.recipeDisk.Load()
	if rd == nil {
		return RecipeCacheStats{}
	}
	rd.mu.Lock()
	defer rd.mu.Unlock()
	return RecipeCacheStats{Entries: len(rd.items), Bytes: rd.size, Max: rd.max, Hits: rd.hits.Load(), Misses: rd.misses.Load()}
}

// ForgetRecipe drops block sha's cached recipe, memory and disk, and says
// whether there was one: assembleBlock's way to read it afresh after a
// recipe it holds failed to assemble the block. A read of the recipe already
// in flight is cut loose too, so the read after this one starts its own.
func (s *S3Store) ForgetRecipe(org, sha string) bool {
	k := recipeKey(org, sha)
	_, had := recipeCache.get(k)
	s.staleRecipeFlight(k)
	recipeCache.del(k)
	if rd := s.recipeDisk.Load(); rd != nil && rd.del(k) {
		had = true
	}
	return had
}

// recipeForgetter is what a ChunkStore with a recipe cache offers.
type recipeForgetter interface {
	HasRecipe(org, sha string) bool
	ForgetRecipe(org, sha string) bool
}

// recipeDistruster is a store that can be told a hint recipe it gave did not
// assemble its block.
type recipeDistruster interface {
	DistrustRecipe(org, sha string)
}

// HasRecipe says whether block sha's recipe is cached, in memory or on disk.
func (s *S3Store) HasRecipe(org, sha string) bool {
	k := recipeKey(org, sha)
	if _, ok := recipeCache.get(k); ok {
		return true
	}
	rd := s.recipeDisk.Load()
	return rd != nil && rd.has(k)
}

// RecipeWarmer fetches recipes ahead of the reads that need them.
type RecipeWarmer interface {
	// WarmRecipes makes the recipes of shas local (disk), parallel at a
	// time, skipping the ones already held, the blocks that have none and,
	// once it has fetched a bounded share of the cache, the rest. It reports
	// how many it fetched.
	WarmRecipes(ctx context.Context, org string, shas []string, parallel int) int
}

// recipeWarmShare is the part of the disk cache's bound one WarmRecipes call
// may fill: a prefetch must not push the recipes other images use out.
const recipeWarmShare = 8

// recipeAbsentTTL is how long WarmRecipes remembers a block that has no
// recipe (a format 1 block inside a format 2 image), so a remount does not
// ask again. Reads never consult it.
const (
	recipeAbsentTTL = 10 * time.Minute
	recipeAbsentMax = 1 << 16
)

func (s *S3Store) recipeAbsent(k string) bool {
	s.absentMu.Lock()
	defer s.absentMu.Unlock()
	t, ok := s.absent[k]
	if ok && time.Since(t) > recipeAbsentTTL {
		delete(s.absent, k)
		return false
	}
	return ok
}

func (s *S3Store) noteRecipeAbsent(k string) {
	s.absentMu.Lock()
	defer s.absentMu.Unlock()
	if s.absent == nil || len(s.absent) >= recipeAbsentMax {
		s.absent = map[string]time.Time{}
	}
	s.absent[k] = time.Now()
}

// WarmRecipes implements RecipeWarmer. Recipes go to disk only: the memory
// cache holds the recipes being read now, and a prefetch would push them out.
func (s *S3Store) WarmRecipes(ctx context.Context, org string, shas []string, parallel int) int {
	rd := s.recipeDisk.Load()
	if rd == nil {
		return 0
	}
	budget := rd.max / recipeWarmShare
	var next, fetched, bytes atomic.Int64
	// The recipes a bundle holds come a group at a time; the loop below
	// reads the rest (and skips what the bundles put on the disk).
	s.warmFromBundles(ctx, org, rd, shas, parallel, budget, &bytes, &fetched)
	var wg sync.WaitGroup
	for w := 0; w < min(max(parallel, 1), max(len(shas), 1)); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = Safely(func() error {
				for ctx.Err() == nil && bytes.Load() < budget {
					i := int(next.Add(1) - 1)
					if i >= len(shas) {
						return nil
					}
					k := recipeKey(org, shas[i])
					if rd.has(k) || s.recipeAbsent(k) {
						continue
					}
					want, err := ParseSHA(shas[i])
					if err != nil {
						continue
					}
					if _, err := s.loadRecipe(ctx, org, shas[i], want, false); err == nil {
						fetched.Add(1)
						bytes.Add(rd.sizeOf(k))
					} else if errors.Is(err, ErrNotFound) {
						s.noteRecipeAbsent(k)
					}
				}
				return nil
			})
		}()
	}
	wg.Wait()
	return int(fetched.Load())
}

// recipeFlight is one recipe read in flight, shared by its callers. stale is
// set when the recipe is written or forgotten while it is in flight: what it
// read may be the old one, so it is not kept.
type recipeFlight struct {
	done  chan struct{}
	rec   *Recipe
	err   error
	stale atomic.Bool
}

var errRecipeReadPanicked = errors.New("volimg: recipe read panicked")

// recipeStripes serialise a flight's keeping of its recipe against a write of
// that recipe (PutRecipe), per key.
const recipeStripes = 64

func (s *S3Store) stripe(k string) *sync.Mutex {
	h := fnv.New32a()
	_, _ = h.Write([]byte(k))
	return &s.recipeStripe[h.Sum32()%recipeStripes]
}

// staleRecipeFlight cuts loose the read of k in flight: its result is not
// kept, and the next read of k starts its own.
func (s *S3Store) staleRecipeFlight(k string) {
	s.recipeMu.Lock()
	if f := s.recipeFlight[k]; f != nil {
		f.stale.Store(true)
		delete(s.recipeFlight, k)
	}
	s.recipeMu.Unlock()
}

// loadRecipe reads recipes/<sha> from S3 (the caches are checked by the
// caller), decodes it, and keeps it on disk (and in memory when mem). Concurrent
// reads of one recipe share a request.
func (s *S3Store) loadRecipe(ctx context.Context, org, sha string, want SHA, mem bool) (*Recipe, error) {
	k := recipeKey(org, sha)
	s.recipeMu.Lock()
	if f := s.recipeFlight[k]; f != nil {
		s.recipeMu.Unlock()
		select {
		case <-f.done:
			if f.err == nil {
				return f.rec, nil
			}
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			// The leader's context may be what failed: read for ourselves.
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		return s.fetchRecipe(ctx, org, sha, want, nil, false)
	}
	f := &recipeFlight{done: make(chan struct{}), err: errRecipeReadPanicked}
	if s.recipeFlight == nil {
		s.recipeFlight = map[string]*recipeFlight{}
	}
	s.recipeFlight[k] = f
	s.recipeMu.Unlock()
	defer func() {
		s.recipeMu.Lock()
		if s.recipeFlight[k] == f {
			delete(s.recipeFlight, k)
		}
		s.recipeMu.Unlock()
		close(f.done)
	}()
	f.rec, f.err = s.fetchRecipe(ctx, org, sha, want, f, mem)
	return f.rec, f.err
}

// fetchRecipe reads and decodes the recipe, and keeps it unless the flight f
// it is for went stale meanwhile (a nil f keeps nothing).
func (s *S3Store) fetchRecipe(ctx context.Context, org, sha string, want SHA, f *recipeFlight, mem bool) (*Recipe, error) {
	blob, err := s.getRecipeBlob(ctx, org, want)
	if err != nil {
		return nil, err
	}
	rec, err := decodeRecipeBlob(sha, blob)
	if err != nil {
		return nil, err
	}
	if f != nil {
		k := recipeKey(org, sha)
		mu := s.stripe(k)
		mu.Lock()
		if !f.stale.Load() {
			if rd := s.recipeDisk.Load(); rd != nil {
				rd.put(k, blob)
			}
			if mem {
				recipeCache.put(k, rec)
			}
			// For the bundle of its group (bundle.go).
			s.noteFetched(org, want, blob)
		}
		mu.Unlock()
	}
	return rec, nil
}

func decodeRecipeBlob(sha string, blob []byte) (*Recipe, error) {
	raw, err := Decode(blob)
	if err != nil {
		return nil, err
	}
	rec, err := DecodeRecipe(raw)
	if err != nil {
		return nil, fmt.Errorf("volimg: recipe %s: %w", sha, err)
	}
	return rec, nil
}
