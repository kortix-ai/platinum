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
	"runtime/debug"
	"sort"
	"strconv"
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
	dir string
	max atomic.Int64
	// passMax, when set, caps the bytes one size-triggered eviction frees, so a
	// cache far over its limit shrinks over several inserts, not one unlink burst.
	passMax atomic.Int64
	maxFDs  int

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
	// given counts the pins newL1 was given and nobody has taken yet.
	given map[string]int

	// rebooted: the host has started again since the cache's files were last
	// marked (scan), so one this process did not store is checked before it
	// is used.
	rebooted bool
	// checking lets a block be checked once, and at most this many at a time
	// (check holds 1 MiB for each).
	checking [32]sync.Mutex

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

	Hits, Misses, Fetches, Evictions, Refused atomic.Int64
	// Waiting: reads (ReadAt) waiting on a fetch now. A boot-trace
	// prefetch's optional blocks wait for it to be zero.
	Waiting atomic.Int64
	// batchNs is a running average of how long a batch block takes from its
	// claim to landing (joinGrace).
	batchNs atomic.Int64
}

type l1Entry struct {
	key   string
	size  int64
	elem  *list.Element
	f     *os.File
	fdEl  *list.Element
	since time.Time
	// fromL2: the fetch that filled it took the block from the L2 (markFromL2).
	fromL2 bool
	// unchecked: found after a reboot and not compared with its name yet
	// (check). Under L1.mu.
	unchecked bool
}

type l1Call struct {
	done chan struct{}
	err  error
	// raw is set when the fetched block was not stored (admit refused), so
	// callers that joined this fetch can still serve it.
	raw []byte
	// batch: claimed by EnsureMany for a batch of blocks, whose fetch lands
	// all at once; a guest read does not wait out a whole batch (demandJoinGrace).
	batch bool
	// since is when a batch claimed the block; demand, guarded by L1.mu, is
	// the one fetch a guest read of it has taken over to (every other guest
	// read of the block joins that, not fetches again).
	since  time.Time
	demand *l1Call
	// fromL2: the block came from the L2, not S3 (markFromL2). Under L1.mu.
	fromL2 bool
}

// demandJoinGrace is how long a guest read that finds its block claimed by a
// batch waits for it before reading the block itself: the batch is background
// work (its lane has no demand reserve) and is as slow as its slowest range.
//
// The wait is at least this, and grows with how long batch blocks have been
// taking (L1.batchNs, an average of claim to landing): a read that waits for
// a batch that is about to land must not fetch the block again.
const demandJoinGrace = 25 * time.Millisecond

// demandJoinMax caps the adaptive wait.
const demandJoinMax = 500 * time.Millisecond

// joinGrace is how long after its claim a guest read waits for batch call c
// before it fetches the block itself.
func (l *L1) joinGrace(c *l1Call) time.Duration {
	g := max(demandJoinGrace, min(2*time.Duration(l.batchNs.Load()), demandJoinMax))
	return max(g-time.Since(c.since), 0)
}

// noteBatchBlock folds how long a batch block took into the average.
func (l *L1) noteBatchBlock(d time.Duration) {
	old := l.batchNs.Load()
	if old == 0 {
		l.batchNs.Store(int64(d))
		return
	}
	l.batchNs.Store(old + (int64(d)-old)/8)
}

// NewL1 opens the cache at dir. The existing contents are indexed in the
// background; until that finishes a lookup miss falls back to a stat.
func NewL1(dir string, maxBytes int64) (*L1, error) { return newL1(dir, maxBytes, nil) }

// newL1 is NewL1 with blocks pinned before the first eviction can run.
// Whoever goes on with such a block takes its pin (TakePin).
func newL1(dir string, maxBytes int64, pins [][2]string) (*L1, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	l := &L1{dir: dir, maxFDs: 4096, entries: map[string]*l1Entry{}, lru: list.New(), fdLRU: list.New(),
		flight: map[string]*l1Call{}, pinned: map[string]int{}, given: map[string]int{}}
	for _, p := range pins {
		l.pinned[l1Key(p[0], p[1])]++
		l.given[l1Key(p[0], p[1])]++
	}
	boot, _ := os.ReadFile(filepath.Join(dir, l1BootFile))
	l.rebooted = len(boot) == 0 || string(boot) != BootID()
	l.max.Store(maxBytes)
	go l.scan()
	return l, nil
}

// Pin keeps a block from eviction until Unpin.
func (l *L1) Pin(org, sha string) {
	l.mu.Lock()
	l.pinned[l1Key(org, sha)]++
	l.mu.Unlock()
}

// TakePin is Pin for a block an earlier daemon left: it takes over a pin that
// newL1 was given for it, and makes one when there is none.
func (l *L1) TakePin(org, sha string) {
	k := l1Key(org, sha)
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.given[k] == 0 {
		l.pinned[k]++
	} else if l.given[k]--; l.given[k] == 0 {
		delete(l.given, k)
	}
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
func (l *L1) Max() int64 { return l.max.Load() }

// SetMax changes the size limit (0: unbounded). Blocks over a lowered limit
// go at the next size-triggered eviction.
func (l *L1) SetMax(n int64) { l.max.Store(max(n, 0)) }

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
		l.adopt(key, int64(len(raw)))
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

// l1BootFile, in the cache's directory, names the boot that every block there
// was stored in, or is marked with uncheckedMode. After a crash of the host it
// names an earlier boot, or nothing.
const l1BootFile = ".boot"

// uncheckedMode is the mode of a file found after a reboot, until its block is
// checked: so what is still to be checked outlives a restart of the daemon.
const uncheckedMode = 0o400

// scan indexes what an earlier process left. After a reboot it marks all of
// it first (l1BootFile).
func (l *L1) scan() {
	type found struct {
		key       string
		size      int64
		mtime     time.Time
		unchecked bool
	}
	var all []found
	marked := true
	missed := func(err error) { marked = marked && errors.Is(err, fs.ErrNotExist) }
	start := time.Now()
	_ = filepath.WalkDir(l.dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			missed(err)
			return nil
		}
		if d.IsDir() {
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
			missed(err)
			return nil
		}
		if !wholeBlock(info) {
			return nil
		}
		unchecked := info.Mode().Perm() == uncheckedMode
		if l.rebooted && !unchecked {
			unchecked = true
			if err := os.Chmod(p, uncheckedMode); err != nil {
				missed(err)
			}
		}
		all = append(all, found{l1Key(org, name), info.Size(), info.ModTime(), unchecked})
		return nil
	})
	sort.Slice(all, func(i, j int) bool { return all[i].mtime.Before(all[j].mtime) })
	l.mu.Lock()
	for _, f := range all {
		if _, ok := l.entries[f.key]; ok {
			continue
		}
		e := &l1Entry{key: f.key, size: f.size, since: f.mtime, unchecked: f.unchecked}
		e.elem = l.lru.PushFront(e)
		l.entries[f.key] = e
		l.bytes += f.size
	}
	l.mu.Unlock()
	if l.rebooted && marked {
		if err := os.WriteFile(filepath.Join(l.dir, l1BootFile), []byte(BootID()), 0o600); err != nil {
			log.Printf("[vold] l1: %v; the next start marks every block again", err)
		}
	}
	l.scanned.Store(true)
	l.maybeEvict()
}

// lookup returns the entry of a block that is present and may be used,
// touching it, or nil.
func (l *L1) lookup(key string) *l1Entry {
	e, unchecked := l.find(key)
	if unchecked {
		return l.check(key)
	}
	return e
}

// find is lookup for a block that may still have to be checked.
func (l *L1) find(key string) (e *l1Entry, unchecked bool) {
	l.mu.Lock()
	if e = l.entries[key]; e != nil {
		l.lru.MoveToFront(e.elem)
		unchecked = e.unchecked
		l.mu.Unlock()
		return e, unchecked
	}
	l.mu.Unlock()
	if l.scanned.Load() {
		return nil, false
	}
	info, err := os.Stat(l.path(key))
	if err != nil || !wholeBlock(info) {
		return nil, false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	e = l.adoptLocked(key, info.Size(), l.rebooted || info.Mode().Perm() == uncheckedMode)
	return e, e.unchecked
}

// errNotItsBlock: a file whose bytes do not hash to its name.
var errNotItsBlock = errors.New("not the block of its name")

// check compares a block found after a reboot with its name, before its first
// use, and returns its entry, or nil if it cannot be used. insert does not
// sync, so a host that loses power can keep a file of a block's size whose
// last part reached the disk and whose first did not. Such a block counts as
// absent, and the next insert replaces it. A right one is kept whoever needs
// it, so also one that has no other copy yet, and so is one that cannot be
// read now.
func (l *L1) check(key string) *l1Entry {
	_, sha, _ := strings.Cut(key, "/")
	n, _ := strconv.ParseUint(sha[:2], 16, 8)
	turn := &l.checking[n%uint64(len(l.checking))]
	turn.Lock()
	defer turn.Unlock()
	e, unchecked := l.find(key)
	if !unchecked {
		return e // checked, or stored again, while this one waited
	}
	raw := make([]byte, BlockSize)
	err := l.readEntry(e, raw, 0)
	if err == nil && sum(raw).String() != sha {
		err = errNotItsBlock
	}
	l.mu.Lock()
	if e == l.entries[key] {
		e.unchecked = err != nil
		if err == errNotItsBlock || errors.Is(err, fs.ErrNotExist) {
			l.removeLocked(key)
		}
	}
	if e = l.entries[key]; e != nil && e.unchecked {
		e = nil
	}
	l.mu.Unlock()
	if err != nil {
		log.Printf("[vold] l1 %s: found after a reboot, not used: %v", key, err)
		return e
	}
	_ = os.Chmod(l.path(key), 0o600) // else it is checked again after a restart
	return e
}

// wholeBlock reports whether a file found in the cache has a block's size. One
// written just before its host lost power can have its name but not its bytes
// (insert does not sync). It counts as absent, and the next insert replaces it.
func wholeBlock(info fs.FileInfo) bool { return info.Size() == BlockSize }

// adopt indexes a block this process has just stored.
func (l *L1) adopt(key string, size int64) *l1Entry {
	l.mu.Lock()
	defer l.mu.Unlock()
	if e := l.entries[key]; e != nil && e.unchecked {
		l.removeLocked(key) // it may have the file open that was there before
	}
	return l.adoptLocked(key, size, false)
}

func (l *L1) adoptLocked(key string, size int64, unchecked bool) *l1Entry {
	if e := l.entries[key]; e != nil {
		l.lru.MoveToFront(e.elem)
		return e
	}
	e := &l1Entry{key: key, size: size, since: time.Now(), unchecked: unchecked}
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

// admits reports whether a new block may be stored now.
func (l *L1) admits() bool { return l.admit == nil || l.admit() }

// Has reports presence without fetching. It does not check a block found after
// a reboot: its reader does, and fetches it if it is wrong.
func (l *L1) Has(org, sha string) bool {
	e, _ := l.find(l1Key(org, sha))
	return e != nil
}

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
	raw, err := l.ensureWaiting(ctx, org, sha, fetch)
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

// ensureWaiting is Ensure counted in Waiting while it runs, a panic in the
// fetch included.
func (l *L1) ensureWaiting(ctx context.Context, org, sha string, fetch func(context.Context) ([]byte, error)) ([]byte, error) {
	l.Waiting.Add(1)
	defer l.Waiting.Add(-1)
	return l.ensure(ctx, org, sha, fetch, true)
}

// Ensure makes the block present. It returns the raw bytes when this call
// fetched them (nil when the block was already there or another caller
// fetched it).
func (l *L1) Ensure(ctx context.Context, org, sha string, fetch func(context.Context) ([]byte, error)) ([]byte, error) {
	return l.ensure(ctx, org, sha, fetch, false)
}

// ensure is Ensure; demand is a guest's read, which does not wait out a
// batch that claimed its block.
func (l *L1) ensure(ctx context.Context, org, sha string, fetch func(context.Context) ([]byte, error), demand bool) ([]byte, error) {
	key := l1Key(org, sha)
	c := &l1Call{done: make(chan struct{})}
	// A caller that joined another's fetch and saw it fail fetches for
	// itself: the other may have used a narrower fetch (a readahead reads S3
	// only, and a fast-acked block is not there yet).
	for joined := 0; ; joined++ {
		if l.lookup(key) != nil {
			return nil, nil
		}
		other, landed := l.claim(key, c)
		if landed {
			return nil, nil
		}
		if other != nil {
			var grace <-chan time.Time
			if demand && other.batch {
				t := time.NewTimer(l.joinGrace(other))
				defer t.Stop()
				grace = t.C
			}
			select {
			case <-grace:
				return l.demandFetch(ctx, org, sha, other, fetch)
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
		break
	}

	// The fetch outlives a cancelled first waiter, so others can still use
	// it; the waiter itself returns on its own deadline (a guest read's).
	return detached(ctx, func() (raw []byte, err error) {
		defer func() {
			if p := recover(); p != nil {
				raw, err = nil, fmt.Errorf("l1 fetch %s: panic: %v", sha, p)
			}
			if err == nil {
				l.Fetches.Add(1)
			}
			c.err = err
			l.mu.Lock()
			delete(l.flight, key)
			l.mu.Unlock()
			close(c.done)
		}()
		raw, err = fetch(context.WithoutCancel(ctx))
		if err != nil {
			return nil, err
		}
		if len(raw) != BlockSize {
			return nil, fmt.Errorf("block %s: %d bytes", sha, len(raw))
		}
		stored, err := l.insert(org, sha, raw)
		if err != nil {
			return nil, err
		}
		if !stored {
			c.raw = raw
		}
		return raw, nil
	})
}

// claim makes c the one fetch of a block that lookup did not find. It does not
// if another fetch is in flight, which it returns, or if the block has landed
// since that lookup: a fetch stores its block before it leaves flight, so a
// caller that saw neither would fetch it again.
func (l *L1) claim(key string, c *l1Call) (other *l1Call, landed bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if other = l.flight[key]; other != nil {
		return other, false
	}
	if e := l.entries[key]; e != nil && !e.unchecked {
		return nil, true
	}
	l.flight[key] = c
	return nil, false
}

type giveUpKey struct{}

// WithGiveUp marks ctx as a waiter that may give up on a fetch in flight (a
// guest read on its deadline): it returns when ctx ends, and the fetch runs
// on for the next reader.
func WithGiveUp(ctx context.Context) context.Context {
	return context.WithValue(ctx, giveUpKey{}, true)
}

// detached runs fn, which must run to its end whoever waits for it. A
// caller marked WithGiveUp waits for it or for ctx, whichever ends first;
// fn then runs on its own goroutine, where a memory fault is a panic as it
// is on the caller's. Any other caller waits for fn as before: a prefetch
// or a commit that is cancelled must not leave fetches running past its
// owner.
func detached(ctx context.Context, fn func() ([]byte, error)) ([]byte, error) {
	if give, _ := ctx.Value(giveUpKey{}).(bool); !give || ctx.Done() == nil {
		return fn()
	}
	type result struct {
		raw []byte
		err error
	}
	ch := make(chan result, 1)
	go func() {
		debug.SetPanicOnFault(true)
		raw, err := fn()
		ch <- result{raw, err}
	}()
	select {
	case r := <-ch:
		return r.raw, r.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// demandFetch is a guest read's fetch of a block a batch has claimed and has
// not landed within the grace. One guest read fetches (in its own lane); the
// others join it, and all of them take the batch's block if that lands first.
// If the fetch fails, the batch may still deliver. The batch keeps the claim
// and stores the block when it lands.
func (l *L1) demandFetch(ctx context.Context, org, sha string, batch *l1Call, fetch func(context.Context) ([]byte, error)) ([]byte, error) {
	l.mu.Lock()
	d := batch.demand
	lead := d == nil
	if lead {
		d = &l1Call{done: make(chan struct{})}
		batch.demand = d
	}
	l.mu.Unlock()
	if !lead {
		select {
		case <-batch.done:
			if batch.err != nil {
				select {
				case <-d.done:
				case <-ctx.Done():
					return nil, ctx.Err()
				}
				return d.raw, d.err
			}
			return batch.raw, nil
		case <-d.done:
			if d.err != nil {
				select {
				case <-batch.done:
					return batch.raw, batch.err
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}
			return d.raw, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	raw, err := detached(ctx, func() (raw []byte, err error) {
		defer func() {
			if p := recover(); p != nil {
				raw, err = nil, fmt.Errorf("l1 fetch %s: panic: %v", sha, p)
			}
			d.raw, d.err = raw, err
			close(d.done)
		}()
		fctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), batchFetchTimeout)
		defer cancel()
		return l.fetchInsert(fctx, org, sha, fetch)
	})
	if err != nil {
		// The batch may still land it.
		select {
		case <-batch.done:
			if batch.err == nil {
				return batch.raw, nil
			}
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		return nil, err
	}
	return raw, nil
}

// fetchInsert fetches a block and stores it; the raw bytes come back only
// when the block was not stored (admit refused), so a caller can still serve it.
func (l *L1) fetchInsert(ctx context.Context, org, sha string, fetch func(context.Context) ([]byte, error)) ([]byte, error) {
	raw, err := fetch(ctx)
	if err != nil {
		return nil, err
	}
	if len(raw) != BlockSize {
		return nil, fmt.Errorf("block %s: %d bytes", sha, len(raw))
	}
	stored, err := l.insert(org, sha, raw)
	if err != nil {
		return nil, err
	}
	l.Fetches.Add(1)
	if stored {
		return nil, nil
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
	tmp := fmt.Sprintf("%s.tmp.%d", p, time.Now().UnixNano())
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		_ = os.Remove(tmp)
		return false, err
	}
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
		return false, err
	}
	e := l.adopt(key, int64(len(raw)))
	l.mu.Lock()
	if c := l.flight[key]; c != nil {
		e.fromL2 = c.fromL2
	}
	l.mu.Unlock()
	l.maybeEvict()
	return true, nil
}

// markFromL2 notes that the fetch in flight for block sha got it from the L2.
func (l *L1) markFromL2(org, sha string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if c := l.flight[l1Key(org, sha)]; c != nil {
		c.fromL2 = true
	}
}

// filledBy reports whether L1 holds block sha and whether the fetch that
// filled it took it from the L2.
func (l *L1) filledBy(org, sha string) (held, fromL2 bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	e := l.entries[l1Key(org, sha)]
	return e != nil, e != nil && e.fromL2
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

// Evict removes one block unless it is pinned, and reports whether it did.
func (l *L1) Evict(org, sha string) bool {
	key := l1Key(org, sha)
	l.mu.Lock()
	if l.pinned[key] > 0 {
		l.mu.Unlock()
		return false
	}
	e := l.removeLocked(key)
	l.mu.Unlock()
	if e == nil {
		return false
	}
	l.Evictions.Add(l.unlinkVictims([]*l1Entry{e}))
	return true
}

// unlinkBatch is how many files unlinkVictims removes per hold of l.mu.
const unlinkBatch = 16

// unlinkVictims deletes the files of entries already taken out of the index
// and returns how many it removed. A victim's file is unlinked under l.mu,
// after checking again that nothing re-claimed it: a fast ack pins a block and
// InsertDurable then renames a fresh, fsynced file over the same path, which
// an unlink made after the victim was chosen would remove while the block is
// pinned (the cache is then not one of its two copies). A victim that is
// pinned or back in the index is kept, and indexed again if it is not.
func (l *L1) unlinkVictims(victims []*l1Entry) int64 {
	var n int64
	for len(victims) > 0 {
		b := victims
		if len(b) > unlinkBatch {
			b = b[:unlinkBatch]
		}
		victims = victims[len(b):]
		l.mu.Lock()
		for _, e := range b {
			if l.entries[e.key] != nil {
				continue
			}
			if l.pinned[e.key] > 0 {
				l.adoptLocked(e.key, e.size, e.unchecked)
				continue
			}
			if err := os.Remove(l.path(e.key)); err != nil && !os.IsNotExist(err) {
				log.Printf("[vold] l1 evict %s: %v", e.key, err)
			}
			n++
		}
		l.mu.Unlock()
	}
	return n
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
	limit := l.max.Load()
	if limit <= 0 {
		return
	}
	l.mu.Lock()
	cur := l.bytes
	l.mu.Unlock()
	if cur > limit {
		target := limit * 9 / 10
		if p := l.passMax.Load(); p > 0 {
			target = max(target, cur-p)
		}
		l.EvictTo(target)
	}
}

// EvictTo removes least-recently-used blocks until the cache is at most
// target bytes. It returns the bytes freed. Disk-pressure reclaim calls it too.
func (l *L1) EvictTo(target int64) int64 {
	var victims []*l1Entry
	l.mu.Lock()
	var freed int64
	for el := l.lru.Back(); l.bytes > target && el != nil; {
		e := el.Value.(*l1Entry)
		el = el.Prev()
		if l.pinned[e.key] > 0 {
			continue
		}
		l.removeLocked(e.key)
		victims = append(victims, e)
		freed += e.size
	}
	l.mu.Unlock()
	l.Evictions.Add(l.unlinkVictims(victims))
	return freed
}

// l1MaxInterval is how often a derived limit is re-derived.
const l1MaxInterval = 30 * time.Second

// deriveMaxLoop keeps a limit derived from the disk current: once the start
// scan has indexed what the cache holds (until then it is unbounded, so the
// scan's own inserts evict nothing), it sets fn's answer every interval.
// first is true for the first answer.
func (l *L1) deriveMaxLoop(ctx context.Context, fn func(l1Bytes int64, first bool) int64) {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	first, next := true, time.Time{}
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		if !l.scanned.Load() || time.Now().Before(next) {
			continue
		}
		if n := fn(l.Bytes(), first); n > 0 {
			l.SetMax(n)
			l.maybeEvict()
			first = false
		}
		next = time.Now().Add(l1MaxInterval)
	}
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
