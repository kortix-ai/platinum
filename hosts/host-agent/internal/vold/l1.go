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

	Hits, Misses, Fetches, Evictions atomic.Int64
}

type l1Entry struct {
	key   string
	size  int64
	elem  *list.Element
	f     *os.File
	fdEl  *list.Element
	since time.Time
}

type l1Call struct {
	done chan struct{}
	err  error
}

// NewL1 opens the cache at dir. The existing contents are indexed in the
// background; until that finishes a lookup miss falls back to a stat.
func NewL1(dir string, maxBytes int64) (*L1, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	l := &L1{dir: dir, max: maxBytes, maxFDs: 4096, entries: map[string]*l1Entry{}, lru: list.New(), fdLRU: list.New(), flight: map[string]*l1Call{}}
	go l.scan()
	return l, nil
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
	_ = filepath.WalkDir(l.dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		name := d.Name()
		if strings.Contains(name, ".tmp") {
			_ = os.Remove(p)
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
	return l.adopt(key, info.Size())
}

func (l *L1) adopt(key string, size int64) *l1Entry {
	l.mu.Lock()
	defer l.mu.Unlock()
	if e := l.entries[key]; e != nil {
		l.lru.MoveToFront(e.elem)
		return e
	}
	e := &l1Entry{key: key, size: size, since: time.Now()}
	e.elem = l.lru.PushFront(e)
	l.entries[key] = e
	l.bytes += size
	return e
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

// Has reports presence without fetching.
func (l *L1) Has(org, sha string) bool { return l.lookup(l1Key(org, sha)) != nil }

// ReadAt reads p at off within block sha, fetching it with fetch on a miss
// (single-flight per block). miss reports whether a fetch was needed.
func (l *L1) ReadAt(ctx context.Context, org, sha string, p []byte, off int64, fetch func(context.Context) ([]byte, error)) (miss bool, err error) {
	key := l1Key(org, sha)
	if e := l.lookup(key); e != nil {
		if err := l.readEntry(e, p, off); err == nil {
			l.Hits.Add(1)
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
	return true, l.readEntry(e, p, off)
}

// Ensure makes the block present. It returns the raw bytes when this call
// fetched them (nil when the block was already there or another caller
// fetched it).
func (l *L1) Ensure(ctx context.Context, org, sha string, fetch func(context.Context) ([]byte, error)) ([]byte, error) {
	key := l1Key(org, sha)
	if l.lookup(key) != nil {
		return nil, nil
	}
	l.mu.Lock()
	if c := l.flight[key]; c != nil {
		l.mu.Unlock()
		select {
		case <-c.done:
			return nil, c.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	c := &l1Call{done: make(chan struct{})}
	l.flight[key] = c
	l.mu.Unlock()

	// The fetch outlives a cancelled first waiter, so others can still use it.
	raw, err := fetch(context.WithoutCancel(ctx))
	if err == nil {
		if len(raw) != BlockSize {
			err = fmt.Errorf("block %s: %d bytes", sha, len(raw))
		} else {
			err = l.Insert(org, sha, raw)
		}
	}
	if err == nil {
		l.Fetches.Add(1)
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
func (l *L1) Insert(org, sha string, raw []byte) error {
	key := l1Key(org, sha)
	if l.lookup(key) != nil {
		return nil
	}
	p := l.path(key)
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.tmp.%d", p, time.Now().UnixNano())
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	l.adopt(key, int64(len(raw)))
	l.maybeEvict()
	return nil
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
	var freed int64
	for l.bytes > target && l.lru.Len() > 0 {
		e := l.lru.Back().Value.(*l1Entry)
		l.removeLocked(e.key)
		victims = append(victims, e.key)
		freed += e.size
	}
	l.mu.Unlock()
	for _, k := range victims {
		if err := os.Remove(l.path(k)); err != nil && !os.IsNotExist(err) {
			log.Printf("[vold] l1 evict %s: %v", k, err)
		}
	}
	l.Evictions.Add(int64(len(victims)))
	return freed
}
