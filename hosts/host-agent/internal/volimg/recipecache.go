package volimg

import (
	"container/list"
	"context"
	"errors"
	"fmt"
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
	k    string
	size int64
}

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
			all = append(all, found{o.Name() + "/" + f.Name(), info.Size(), info.ModTime()})
		}
	}
	// Oldest first, so the most recent end up at the front of the list.
	sort.Slice(all, func(i, j int) bool { return all[i].mod.Before(all[j].mod) })
	d := &recipeDisk{dir: dir, max: max, ll: list.New(), items: map[string]*list.Element{}}
	for _, f := range all {
		d.items[f.k] = d.ll.PushFront(recipeDiskItem{f.k, f.size})
		d.size += f.size
	}
	d.mu.Lock()
	d.evictLocked()
	d.mu.Unlock()
	return d, nil
}

func (d *recipeDisk) path(k string) string { return filepath.Join(d.dir, filepath.FromSlash(k)) }

func (d *recipeDisk) has(k string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	_, ok := d.items[k]
	return ok
}

// get returns the stored bytes of k, or false.
func (d *recipeDisk) get(k string) ([]byte, bool) {
	d.mu.Lock()
	e, ok := d.items[k]
	if ok {
		d.ll.MoveToFront(e)
	}
	d.mu.Unlock()
	if !ok {
		d.misses.Add(1)
		return nil, false
	}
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
	d.items[k] = d.ll.PushFront(recipeDiskItem{k, int64(len(blob))})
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
// recipe it holds failed to assemble the block.
func (s *S3Store) ForgetRecipe(org, sha string) bool {
	k := recipeKey(org, sha)
	_, had := recipeCache.get(k)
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
	// time, skipping the ones already held and the blocks that have none.
	// It reports how many it fetched.
	WarmRecipes(ctx context.Context, org string, shas []string, parallel int) int
}

// WarmRecipes implements RecipeWarmer. Recipes go to disk only: the memory
// cache holds the recipes being read now, and a prefetch of a whole image
// would push them out.
func (s *S3Store) WarmRecipes(ctx context.Context, org string, shas []string, parallel int) int {
	rd := s.recipeDisk.Load()
	if rd == nil {
		return 0
	}
	var next, fetched atomic.Int64
	var wg sync.WaitGroup
	for w := 0; w < min(max(parallel, 1), max(len(shas), 1)); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = Safely(func() error {
				for ctx.Err() == nil {
					i := int(next.Add(1) - 1)
					if i >= len(shas) {
						return nil
					}
					if rd.has(recipeKey(org, shas[i])) {
						continue
					}
					want, err := ParseSHA(shas[i])
					if err != nil {
						continue
					}
					if _, err := s.loadRecipe(ctx, org, shas[i], want); err == nil {
						fetched.Add(1)
					}
				}
				return nil
			})
		}()
	}
	wg.Wait()
	return int(fetched.Load())
}

// recipeFlight is one recipe read in flight, shared by its callers.
type recipeFlight struct {
	done chan struct{}
	rec  *Recipe
	err  error
}

// loadRecipe reads recipes/<sha> from S3 (the caches are checked by the
// caller), decodes it, and keeps it on disk. Concurrent reads of one recipe
// share a request.
func (s *S3Store) loadRecipe(ctx context.Context, org, sha string, want SHA) (*Recipe, error) {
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
		return s.fetchRecipe(ctx, org, sha, want)
	}
	f := &recipeFlight{done: make(chan struct{})}
	if s.recipeFlight == nil {
		s.recipeFlight = map[string]*recipeFlight{}
	}
	s.recipeFlight[k] = f
	s.recipeMu.Unlock()
	f.rec, f.err = s.fetchRecipe(ctx, org, sha, want)
	s.recipeMu.Lock()
	delete(s.recipeFlight, k)
	s.recipeMu.Unlock()
	close(f.done)
	return f.rec, f.err
}

func (s *S3Store) fetchRecipe(ctx context.Context, org, sha string, want SHA) (*Recipe, error) {
	blob, err := s.getRecipeBlob(ctx, org, want)
	if err != nil {
		return nil, err
	}
	rec, err := decodeRecipeBlob(sha, blob)
	if err != nil {
		return nil, err
	}
	if rd := s.recipeDisk.Load(); rd != nil {
		rd.put(recipeKey(org, sha), blob)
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
