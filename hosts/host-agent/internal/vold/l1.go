package vold

import (
	"container/list"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// L1 is the host-local block cache: one raw 1 MiB file per block,
// <dir>/<org>/<sha[:2]>/<sha>, evicted LRU per block to 90% of max. It keeps a
// bounded set of open fds; an evicted file that a reader still has open keeps
// reading fine (unlink does not affect open fds), and a reader that loses its
// fd to the fd LRU reopens.
type L1 struct {
	dir    string
	max    int64
	maxFDs int

	mu      sync.Mutex
	entries map[string]*l1Entry
	lru     *list.List // front = most recent
	fdLRU   *list.List
	bytes   int64
	flight  map[string]*l1Call
	scanned atomic.Bool
	// pinned blocks are never evicted: fast-acked blocks whose S3 PUT has
	// not landed, for which this cache is one of only two copies.
	pinned map[string]int

	// admit, when set, is asked before a block is stored. The daemon refuses
	// while the data disk is inside the reserve kept for running guests; a
	// refused block is served from the fetched bytes and not kept.
	// InsertDurable never asks: a fast-acked block it stores is one of only
	// two copies.
	admit func() bool
	// clone, when set, replaces the reflink insertClone makes (tests).
	clone func(dst, src *os.File, off, n int64) error
	// extents, when set, replaces the FIEMAP count cloneWhole makes (tests).
	extents func(f *os.File, off, n int64, max int) (int, error)
	// onWrite, when set, is told how long each block file write took (the
	// prefetch governor watches it).
	onWrite func(time.Duration)

	Hits, Misses, Fetches, Evictions, Refused atomic.Int64
	// FirstHits counts the blocks a background fill stored (prefetchKey)
	// that a read then used; EvictedUnhit those evicted before any read did.
	FirstHits, EvictedUnhit atomic.Int64
}

type l1Entry struct {
	key   string
	size  int64
	elem  *list.Element
	f     *os.File
	fdEl  *list.Element
	since time.Time
	// pf: stored by a background fill and not read since.
	pf atomic.Bool
}

type l1Call struct {
	done chan struct{}
	err  error
	// raw is set when the fetched block was not stored (admit refused), so
	// callers that joined this fetch can still serve it.
	raw []byte
}

// NewL1 opens the cache at dir. The existing contents are indexed in the
// background; until that finishes a lookup miss falls back to a stat.
func NewL1(dir string, maxBytes int64) (*L1, error) { return newL1(dir, maxBytes, nil) }

// newL1 is NewL1 with blocks pinned before the first eviction can run.
func newL1(dir string, maxBytes int64, pins [][2]string) (*L1, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	l := &L1{dir: dir, max: maxBytes, maxFDs: 4096, entries: map[string]*l1Entry{}, lru: list.New(), fdLRU: list.New(),
		flight: map[string]*l1Call{}, pinned: map[string]int{}}
	for _, p := range pins {
		l.pinned[l1Key(p[0], p[1])]++
	}
	go l.scan()
	return l, nil
}

// Pin keeps a block from eviction until Unpin.
func (l *L1) Pin(org, sha string) {
	l.mu.Lock()
	l.pinned[l1Key(org, sha)]++
	l.mu.Unlock()
}

// Unpin releases one Pin.
func (l *L1) Unpin(org, sha string) {
	k := l1Key(org, sha)
	l.mu.Lock()
	if l.pinned[k] <= 1 {
		delete(l.pinned, k)
	} else {
		l.pinned[k]--
	}
	l.mu.Unlock()
}

// PinnedBytes is the size of the pinned blocks present.
func (l *L1) PinnedBytes() int64 {
	l.mu.Lock()
	defer l.mu.Unlock()
	var n int64
	for k := range l.pinned {
		if e := l.entries[k]; e != nil {
			n += e.size
		}
	}
	return n
}

// Max is the cache's size limit (0: unbounded).
func (l *L1) Max() int64 { return l.max }

// InsertDurable stores a block (or keeps the stored one) and makes it
// durable across a host crash.
func (l *L1) InsertDurable(org, sha string, raw []byte) error {
	key := l1Key(org, sha)
	if l.lookup(key) == nil {
		p := l.path(key)
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			return err
		}
		if err := writeFileSynced(p, raw); err != nil {
			return err
		}
		l.adopt(key, int64(len(raw)), false)
		l.maybeEvict()
		return nil
	}
	f, err := os.Open(l.path(key))
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}

func l1Key(org, sha string) string { return org + "/" + sha }

func (l *L1) path(key string) string {
	org, sha, _ := strings.Cut(key, "/")
	return filepath.Join(l.dir, org, sha[:2], sha)
}

// Bytes is the cache's current size.
func (l *L1) Bytes() int64 {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.bytes
}

func (l *L1) scan() {
	type found struct {
		key   string
		size  int64
		mtime time.Time
	}
	var all []found
	start := time.Now()
	_ = filepath.WalkDir(l.dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		name := d.Name()
		if strings.Contains(name, ".tmp") {
			// Only a previous process's leftovers: an insert running beside
			// this scan owns its temp file until it renames it.
			// File times come from the kernel's coarse clock, so leave a
			// margin; a younger leftover goes at the next start.
			if info, err := d.Info(); err == nil && info.ModTime().Before(start.Add(-10*time.Second)) {
				_ = os.Remove(p)
			}
			return nil
		}
		if len(name) != 64 {
			return nil
		}
		org := filepath.Base(filepath.Dir(filepath.Dir(p)))
		info, err := d.Info()
		if err != nil {
			return nil
		}
		all = append(all, found{l1Key(org, name), info.Size(), info.ModTime()})
		return nil
	})
	sort.Slice(all, func(i, j int) bool { return all[i].mtime.Before(all[j].mtime) })
	l.mu.Lock()
	for _, f := range all {
		if _, ok := l.entries[f.key]; ok {
			continue
		}
		e := &l1Entry{key: f.key, size: f.size, since: f.mtime}
		e.elem = l.lru.PushFront(e)
		l.entries[f.key] = e
		l.bytes += f.size
	}
	l.mu.Unlock()
	l.scanned.Store(true)
	l.maybeEvict()
}

// lookup returns the entry, touching it, or nil.
func (l *L1) lookup(key string) *l1Entry {
	l.mu.Lock()
	e := l.entries[key]
	if e != nil {
		l.lru.MoveToFront(e.elem)
		l.mu.Unlock()
		return e
	}
	l.mu.Unlock()
	if l.scanned.Load() {
		return nil
	}
	info, err := os.Stat(l.path(key))
	if err != nil {
		return nil
	}
	return l.adopt(key, info.Size(), false)
}

// adopt indexes a stored block; pf flags a new entry as a background fill's.
func (l *L1) adopt(key string, size int64, pf bool) *l1Entry {
	l.mu.Lock()
	defer l.mu.Unlock()
	if e := l.entries[key]; e != nil {
		l.lru.MoveToFront(e.elem)
		return e
	}
	e := &l1Entry{key: key, size: size, since: time.Now()}
	e.pf.Store(pf)
	e.elem = l.lru.PushFront(e)
	l.entries[key] = e
	l.bytes += size
	return e
}

// used notes a read of e: the first read outside a background fill of a
// block one stored counts as its hit.
func (l *L1) used(ctx context.Context, e *l1Entry) {
	if e.pf.Load() && !isPrefetch(ctx) && e.pf.CompareAndSwap(true, false) {
		l.FirstHits.Add(1)
	}
}

// file returns an open fd for the entry.
func (l *L1) file(e *l1Entry) (*os.File, error) {
	l.mu.Lock()
	if e.f != nil {
		l.fdLRU.MoveToFront(e.fdEl)
		f := e.f
		l.mu.Unlock()
		return f, nil
	}
	l.mu.Unlock()
	f, err := os.Open(l.path(e.key))
	if err != nil {
		return nil, err
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if e.f != nil {
		f.Close()
		l.fdLRU.MoveToFront(e.fdEl)
		return e.f, nil
	}
	if l.entries[e.key] != e { // evicted meanwhile; the fd still reads
		return f, nil
	}
	e.f = f
	e.fdEl = l.fdLRU.PushFront(e)
	for l.fdLRU.Len() > l.maxFDs {
		old := l.fdLRU.Remove(l.fdLRU.Back()).(*l1Entry)
		old.f.Close()
		old.f, old.fdEl = nil, nil
	}
	return f, nil
}

// readEntry reads p at off within a present block.
func (l *L1) readEntry(e *l1Entry, p []byte, off int64) error {
	for attempt := 0; attempt < 3; attempt++ {
		f, err := l.file(e)
		if err != nil {
			return err
		}
		_, err = f.ReadAt(p, off)
		if err == nil {
			return nil
		}
		if !errors.Is(err, os.ErrClosed) {
			return err
		}
	}
	return fmt.Errorf("l1 %s: fd kept closing", e.key)
}

// admits reports whether a new block may be stored now.
func (l *L1) admits() bool { return l.admit == nil || l.admit() }

// Has reports presence without fetching.
func (l *L1) Has(org, sha string) bool { return l.lookup(l1Key(org, sha)) != nil }

// ReadAt reads p at off within block sha, fetching it with fetch on a miss
// (single-flight per block). miss reports whether a fetch was needed.
func (l *L1) ReadAt(ctx context.Context, org, sha string, p []byte, off int64, fetch func(context.Context) ([]byte, error)) (miss bool, err error) {
	key := l1Key(org, sha)
	if e := l.lookup(key); e != nil {
		if err := l.readEntry(e, p, off); err == nil {
			l.Hits.Add(1)
			l.used(ctx, e)
			return false, nil
		} else if !os.IsNotExist(err) {
			return false, err
		}
		l.drop(key)
	}
	l.Misses.Add(1)
	raw, err := l.Ensure(ctx, org, sha, fetch)
	if err != nil {
		return true, err
	}
	if raw != nil {
		copy(p, raw[off:])
		return true, nil
	}
	e := l.lookup(key)
	if e == nil {
		return true, fmt.Errorf("l1 %s: missing after fetch", key)
	}
	l.used(ctx, e) // a background fill's fetch this read joined
	return true, l.readEntry(e, p, off)
}

// Ensure makes the block present. It returns the raw bytes when this call
// fetched them (nil when the block was already there or another caller
// fetched it).
func (l *L1) Ensure(ctx context.Context, org, sha string, fetch func(context.Context) ([]byte, error)) ([]byte, error) {
	key := l1Key(org, sha)
	var c *l1Call
	// A caller that joined another's fetch and saw it fail fetches for
	// itself: the other may have used a narrower fetch (a readahead reads S3
	// only, and a fast-acked block is not there yet).
	for joined := 0; ; joined++ {
		if l.lookup(key) != nil {
			return nil, nil
		}
		l.mu.Lock()
		if other := l.flight[key]; other != nil {
			l.mu.Unlock()
			select {
			case <-other.done:
				if other.err == nil && other.raw != nil {
					return other.raw, nil
				}
				if other.err == nil || joined >= 2 {
					return nil, other.err
				}
				continue
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		c = &l1Call{done: make(chan struct{})}
		l.flight[key] = c
		l.mu.Unlock()
		break
	}

	// The fetch outlives a cancelled first waiter, so others can still use it.
	raw, err := fetch(context.WithoutCancel(ctx))
	stored := false
	if err == nil {
		if len(raw) != BlockSize {
			err = fmt.Errorf("block %s: %d bytes", sha, len(raw))
		} else {
			stored, err = l.insertFill(org, sha, raw, isPrefetch(ctx))
		}
	}
	if err == nil {
		l.Fetches.Add(1)
		if !stored {
			c.raw = raw
		}
	}
	c.err = err
	l.mu.Lock()
	delete(l.flight, key)
	l.mu.Unlock()
	close(c.done)
	if err != nil {
		return nil, err
	}
	return raw, nil
}

// Insert stores a block's raw bytes (commit keeps new blocks warm this way).
// A block the admit hook refuses is skipped without an error: the cache is an
// optimization and the block is already durable elsewhere.
func (l *L1) Insert(org, sha string, raw []byte) error {
	_, err := l.insert(org, sha, raw)
	return err
}

// insert is Insert reporting whether the block is now in the cache.
func (l *L1) insert(org, sha string, raw []byte) (bool, error) {
	return l.insertFill(org, sha, raw, false)
}

// insertFill is insert, flagging the new entry as a background fill's (pf).
func (l *L1) insertFill(org, sha string, raw []byte, pf bool) (bool, error) {
	key := l1Key(org, sha)
	if l.lookup(key) != nil {
		return true, nil
	}
	if !l.admits() {
		l.Refused.Add(1)
		return false, nil
	}
	p := l.path(key)
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return false, err
	}
	t0 := time.Now()
	tmp := fmt.Sprintf("%s.tmp.%d", p, t0.UnixNano())
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		_ = os.Remove(tmp)
		return false, err
	}
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
		return false, err
	}
	l.wrote(time.Since(t0))
	l.adopt(key, int64(len(raw)), pf)
	l.maybeEvict()
	return true, nil
}

func (l *L1) drop(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.removeLocked(key)
}

func (l *L1) removeLocked(key string) *l1Entry {
	e := l.entries[key]
	if e == nil {
		return nil
	}
	delete(l.entries, key)
	l.lru.Remove(e.elem)
	if e.fdEl != nil {
		l.fdLRU.Remove(e.fdEl)
		e.f.Close()
		e.f, e.fdEl = nil, nil
	}
	l.bytes -= e.size
	return e
}

func (l *L1) wrote(d time.Duration) {
	if l.onWrite != nil {
		l.onWrite(d)
	}
}

// Evict removes one block unless it is pinned, and reports whether it did.
func (l *L1) Evict(org, sha string) bool {
	key := l1Key(org, sha)
	l.mu.Lock()
	var e *l1Entry
	if l.pinned[key] > 0 {
		l.mu.Unlock()
		return false
	}
	if e = l.removeLocked(key); e == nil {
		l.mu.Unlock()
		return false
	}
	l.mu.Unlock()
	if e.pf.Load() {
		l.EvictedUnhit.Add(1)
	}
	if err := os.Remove(l.path(key)); err != nil && !os.IsNotExist(err) {
		log.Printf("[vold] l1 evict %s: %v", key, err)
	}
	l.Evictions.Add(1)
	return true
}

// Demote moves the blocks present among shas to the eviction end of the LRU
// without removing them, and reports how many it moved. A commit demotes the
// blocks it replaced: its own lineage no longer reads them, so when the cache
// is full they go before a block written earlier that is still live. A read
// of a demoted block moves it back to the front.
//
// The LRU order is rebuilt from file mtimes at start, so each demoted file's
// mtime is also set to demotedMtime, in the background and best effort: a
// restart, or a start scan still running, then keeps them at the back too.
func (l *L1) Demote(org string, shas []Sha) int {
	n := 0
	scanned := l.scanned.Load()
	var paths []string
	l.mu.Lock()
	for _, s := range shas {
		key := l1Key(org, s.String())
		if e := l.entries[key]; e != nil {
			l.lru.MoveToBack(e.elem)
			n++
		} else if scanned {
			continue
		}
		paths = append(paths, l.path(key))
	}
	l.mu.Unlock()
	if len(paths) > 0 {
		go func() {
			for _, p := range paths {
				_ = os.Chtimes(p, demotedMtime, demotedMtime)
			}
		}()
	}
	return n
}

// demotedMtime sorts a demoted block before every block written since.
var demotedMtime = time.Unix(1, 0)

func (l *L1) maybeEvict() {
	if l.max <= 0 {
		return
	}
	l.mu.Lock()
	over := l.bytes > l.max
	l.mu.Unlock()
	if over {
		l.EvictTo(l.max * 9 / 10)
	}
}

// EvictTo removes least-recently-used blocks until the cache is at most
// target bytes. It returns the bytes freed. Disk-pressure reclaim calls it too.
func (l *L1) EvictTo(target int64) int64 {
	var victims []string
	l.mu.Lock()
	var freed, unhit int64
	for el := l.lru.Back(); l.bytes > target && el != nil; {
		e := el.Value.(*l1Entry)
		el = el.Prev()
		if l.pinned[e.key] > 0 {
			continue
		}
		l.removeLocked(e.key)
		victims = append(victims, e.key)
		freed += e.size
		if e.pf.Load() {
			unhit++
		}
	}
	l.mu.Unlock()
	l.EvictedUnhit.Add(unhit)
	for _, k := range victims {
		if err := os.Remove(l.path(k)); err != nil && !os.IsNotExist(err) {
			log.Printf("[vold] l1 evict %s: %v", k, err)
		}
	}
	l.Evictions.Add(int64(len(victims)))
	return freed
}

// writeFileSynced replaces p atomically and durably across a host crash:
// for the state of a closed mount, which outlives a reboot.
func writeFileSynced(p string, b []byte) error {
	tmp := fmt.Sprintf("%s.%d.tmp", p, time.Now().UnixNano())
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(b); err != nil {
		f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	d, err := os.Open(filepath.Dir(p))
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}
