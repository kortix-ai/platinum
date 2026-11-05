package volimg

// The file index pages on the host's disk, beside the memory cache.
//
// WHY. A format 2 (chunked) commit builds its file index on the save path:
// its chunk recipes are cut from the changed files' extents. The delta
// reads the base index's pages, and the store's memory cache holds 256 MiB
// for every volume of the host. A 4.7M-file /work has an index far past
// that, so each delta under heavy churn read most of its pages from S3
// again, and a host-agent restart emptied the cache outright. On prod
// (main2, 2026-11-04 22:42) the first commit after a host roll spent
// 10m42s of its 11m06s in the index, its writes unsaved all that time.
//
// Index pages are content-addressed and never change: a page on disk
// whose bytes hash to its name is that page, whichever process wrote it.
// So the cache needs no invalidation, survives restarts, and a corrupt or
// torn file is just a miss (it is removed and read from S3 again).
//
// Rules:
//   - Only KindIdx: the pages a delta reads. Everything else keeps its
//     current path.
//   - Write-through on PutMeta (a commit's own pages are the next commit's
//     base) and fill on a read from S3.
//   - Bounded in bytes. Over the bound, the least recently used files go
//     (by mtime; a hit touches its file) down to 90% of it.
//   - Best effort: a failed write or read never fails the caller, and the
//     admit hook (the host's disk reserve) can refuse a write.

import (
	"encoding/hex"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// metaDisk is the on-disk tier of the index page cache.
type metaDisk struct {
	dir   string
	max   int64
	admit func() bool

	mu      sync.Mutex
	size    int64
	evicted int64 // files removed by the bound, for the stats line
	evictMu sync.Mutex
}

// newMetaDisk opens (and sizes) the cache under dir. It returns nil when dir
// cannot be made: the store then runs on its memory cache alone.
func newMetaDisk(dir string, max int64, admit func() bool) *metaDisk {
	if dir == "" || max <= 0 {
		return nil
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil
	}
	d := &metaDisk{dir: dir, max: max, admit: admit}
	_ = filepath.WalkDir(dir, func(p string, e fs.DirEntry, err error) error {
		if err != nil || e.IsDir() {
			return nil
		}
		if strings.HasSuffix(p, ".tmp") {
			_ = os.Remove(p) // a write a crash cut short
			return nil
		}
		if fi, err := e.Info(); err == nil {
			d.size += fi.Size()
		}
		return nil
	})
	return d
}

// pathSafe: an org id is a path element of the cache; one that is not a
// plain name is not cached.
func pathSafe(s string) bool {
	if s == "" || s == "." || s == ".." || len(s) > 128 {
		return false
	}
	for _, c := range s {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '-' || c == '.') {
			return false
		}
	}
	return true
}

func (d *metaDisk) path(kind Kind, org string, sha SHA) (string, bool) {
	if !pathSafe(org) || !pathSafe(string(kind)) {
		return "", false
	}
	h := hex.EncodeToString(sha[:])
	return filepath.Join(d.dir, string(kind), org, h[:2], h), true
}

// get returns the object's bytes when its file is there and hashes to sha.
func (d *metaDisk) get(kind Kind, org string, sha SHA) ([]byte, bool) {
	if d == nil {
		return nil, false
	}
	p, ok := d.path(kind, org, sha)
	if !ok {
		return nil, false
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return nil, false
	}
	if Sum(raw) != sha {
		// Torn or damaged: a miss, and gone so the fill writes it again.
		d.remove(p, int64(len(raw)))
		return nil, false
	}
	now := time.Now()
	_ = os.Chtimes(p, now, now) // recency for the bound
	return raw, true
}

// put stores raw (whose hash is sha) unless it is there already.
func (d *metaDisk) put(kind Kind, org string, sha SHA, raw []byte) {
	if d == nil || len(raw) == 0 || int64(len(raw)) > d.max/8 {
		return
	}
	p, ok := d.path(kind, org, sha)
	if !ok {
		return
	}
	if _, err := os.Stat(p); err == nil {
		return
	}
	if d.admit != nil && !d.admit() {
		return
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return
	}
	f, err := os.CreateTemp(filepath.Dir(p), filepath.Base(p)+".*.tmp")
	if err != nil {
		return
	}
	tmp := f.Name()
	_, werr := f.Write(raw)
	cerr := f.Close()
	if werr != nil || cerr != nil {
		_ = os.Remove(tmp)
		return
	}
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
		return
	}
	d.mu.Lock()
	d.size += int64(len(raw))
	over := d.size > d.max
	d.mu.Unlock()
	if over {
		go d.tryEvict()
	}
}

func (d *metaDisk) remove(p string, n int64) {
	if err := os.Remove(p); err == nil {
		d.mu.Lock()
		d.size -= n
		if d.size < 0 {
			d.size = 0
		}
		d.mu.Unlock()
	}
}

// tryEvict is evict unless one is running already (a put over the bound
// starts it; puts meanwhile only add).
func (d *metaDisk) tryEvict() {
	if !d.evictMu.TryLock() {
		return
	}
	defer d.evictMu.Unlock()
	d.evictLocked()
}

// evict removes the least recently used files until the cache is at 90% of
// its bound, after any eviction already running.
func (d *metaDisk) evict() {
	d.evictMu.Lock()
	defer d.evictMu.Unlock()
	d.evictLocked()
}

func (d *metaDisk) evictLocked() {
	type file struct {
		p   string
		n   int64
		mod time.Time
	}
	var files []file
	var total int64
	_ = filepath.WalkDir(d.dir, func(p string, e fs.DirEntry, err error) error {
		if err != nil || e.IsDir() || strings.HasSuffix(p, ".tmp") {
			return nil
		}
		if fi, err := e.Info(); err == nil {
			files = append(files, file{p, fi.Size(), fi.ModTime()})
			total += fi.Size()
		}
		return nil
	})
	d.mu.Lock()
	d.size = total // the walk is the truth; puts during it are counted again below
	d.mu.Unlock()
	target := d.max / 10 * 9
	if total <= target {
		return
	}
	sort.Slice(files, func(i, j int) bool { return files[i].mod.Before(files[j].mod) })
	for _, f := range files {
		if total <= target {
			break
		}
		if os.Remove(f.p) == nil {
			total -= f.n
			d.mu.Lock()
			d.size -= f.n
			d.evicted++
			d.mu.Unlock()
		}
	}
}

// Size is the bytes the cache holds (for tests and the stats line).
func (d *metaDisk) Size() int64 {
	if d == nil {
		return 0
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.size
}
