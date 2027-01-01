package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"sort"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	// Files up to this size are fetched whole on first read: one request,
	// then every read is local. Larger files are fetched in blocks.
	wholeFileMax = 8 << 20
	blockSize    = 4 << 20
)

// Volume is the mount's one model of the volume, under both front ends
// (FUSE on Linux, NFS loopback elsewhere): the tree, a content cache on
// local disk, and, on a writable mount, a write-back file per file being
// written. Every change goes through the files API, the one owner of what
// a write means.
//
// Consistency is close-to-open. A file's writes are uploaded whole when it
// is closed or fsynced (FUSE), or once it has had no write for `idle` (NFS,
// whose protocol has no close), and every listing names each file's
// version, so a file whose version changed is fetched again on its next
// read. A live mount (a shared volume, not pinned) polls the head every
// refresh interval and applies a new listing when it moved.
type Volume struct {
	api      *API
	tree     *Tree
	ctx      context.Context
	live     bool // follows the head
	writable bool

	cacheDir string // fetched bytes, by version (or commit and path)
	stageDir string // write-back files
	cacheMax int64

	// flushOnRelease: the last close uploads (FUSE). Otherwise the idle
	// flusher does (NFS).
	flushOnRelease bool
	idle           time.Duration

	mu      sync.Mutex
	flights map[string]*flight

	dmu   sync.Mutex
	dirty map[*Node]struct{}

	// localOnly names files that stay on this machine: macOS writes
	// "._name" (extended attributes, which NFSv3 cannot carry) and
	// .DS_Store files beside everything it touches; they are not the
	// volume's content.
	localOnly func(name string) bool

	refreshMu sync.Mutex
	kickCh    chan struct{}
	onChange  func([]Change) // a front end's cache invalidation

	lastBlk sync.Map // a large file's cache key -> *atomic.Int64, the block last read (a sequential reader reads ahead further)

	Fetches   atomic.Int64 // requests for content
	FetchedB  atomic.Int64
	CacheHits atomic.Int64
	Uploads   atomic.Int64
	UploadedB atomic.Int64
}

type flight struct {
	done chan struct{}
	err  error
}

// wbuf is a file's write-back: its whole content, in a local file, while
// it is open for writing and until its upload.
type wbuf struct {
	saved      pendingWrite
	conflicted bool // the open handle lost a conditional save
	f          *os.File
	size       int64
	dirty      bool
	refs       int
	last       time.Time // the last write
	newFile    bool      // never uploaded
	excl       bool      // created with O_EXCL: the upload must not replace
	mtimeMs    int64     // an mtime set here, carried by the upload
	retryAt    time.Time
	err        error  // the last upload's failure, reported once by flush
	version    string // the version its bytes started from or were uploaded as
}

// Options configure a Volume.
type Options struct {
	Live, Writable bool
	CacheRoot      string
	CacheMax       int64
	FlushOnRelease bool
	Idle           time.Duration
	LocalOnly      func(name string) bool
}

func OpenVolume(ctx context.Context, api *API, tree *Tree, o Options) (*Volume, error) {
	root := filepath.Join(o.CacheRoot, safe(api.volume))
	v := &Volume{
		api: api, tree: tree, ctx: ctx, live: o.Live, writable: o.Writable,
		cacheDir: filepath.Join(root, "content"), stageDir: filepath.Join(root, "staging"), cacheMax: o.CacheMax,
		flushOnRelease: o.FlushOnRelease, idle: o.Idle, localOnly: o.LocalOnly,
		flights: map[string]*flight{}, dirty: map[*Node]struct{}{}, kickCh: make(chan struct{}, 1),
	}
	if v.idle <= 0 {
		v.idle = time.Second
	}
	for _, d := range []string{v.cacheDir, v.stageDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			return nil, err
		}
	}
	return v, nil
}

func safe(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:8])
}

// keyOf names a file version's bytes in the cache: its version on a shared
// volume (equal versions are equal bytes, wherever the file is), else the
// commit and path (a block commit never changes).
func (v *Volume) keyOf(a Attr) string {
	k := "p:" + a.At + "\x00" + a.Path
	if a.Version != "" {
		k = "v:" + a.Version
	}
	h := sha256.Sum256([]byte(k))
	return filepath.Join(v.cacheDir, hex.EncodeToString(h[:16]))
}

// once runs fetch for key unless the file at key already exists, joining a
// fetch already in flight.
func (v *Volume) once(key string, fetch func() ([]byte, error)) error {
	if _, err := os.Stat(key); err == nil {
		v.CacheHits.Add(1)
		return nil
	}
	v.mu.Lock()
	if f := v.flights[key]; f != nil {
		v.mu.Unlock()
		<-f.done
		return f.err
	}
	f := &flight{done: make(chan struct{})}
	v.flights[key] = f
	v.mu.Unlock()
	defer func() {
		v.mu.Lock()
		delete(v.flights, key)
		v.mu.Unlock()
		close(f.done)
	}()
	if _, err := os.Stat(key); err == nil {
		return nil
	}
	b, err := fetch()
	if err != nil {
		f.err = err
		return err
	}
	v.Fetches.Add(1)
	v.FetchedB.Add(int64(len(b)))
	f.err = writeAtomic(key, b)
	return f.err
}

func writeAtomic(name string, b []byte) error {
	tmp := fmt.Sprintf("%s.tmp%d-%d", name, os.Getpid(), time.Now().UnixNano())
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, name); err != nil {
		os.Remove(tmp)
		return err
	}
	return nil
}

// ReadAt fills dest from the file at off and returns how many bytes it
// read: from its write-back while it has one, else from the cache.
func (v *Volume) ReadAt(n *Node, dest []byte, off int64) (int, error) {
	n.wmu.Lock()
	if wb := n.wb; wb != nil {
		defer n.wmu.Unlock()
		if off >= wb.size {
			return 0, nil
		}
		if int64(len(dest)) > wb.size-off {
			dest = dest[:wb.size-off]
		}
		k, err := wb.f.ReadAt(dest, off)
		if errors.Is(err, io.EOF) {
			err = nil
		}
		return k, err
	}
	n.wmu.Unlock()
	return v.readClean(v.tree.Attr(n), dest, off)
}

// readClean reads a file's committed bytes through the cache.
func (v *Volume) readClean(a Attr, dest []byte, off int64) (int, error) {
	if a.Type != "file" {
		return 0, syscall.EISDIR
	}
	if off >= a.Size || len(dest) == 0 {
		return 0, nil
	}
	if int64(len(dest)) > a.Size-off {
		dest = dest[:a.Size-off]
	}
	key := v.keyOf(a)
	if a.Size <= wholeFileMax {
		if err := v.once(key, func() ([]byte, error) { return v.fetch(a, 0, 0) }); err != nil {
			return 0, err
		}
		return readFileAt(key, dest, off)
	}
	got := 0
	for got < len(dest) {
		pos := off + int64(got)
		blk := pos / blockSize
		bkey := fmt.Sprintf("%s.%d", key, blk)
		if err := v.once(bkey, func() ([]byte, error) { return v.block(a, blk) }); err != nil {
			return got, err
		}
		// read ahead: one block, or four while the reads are sequential
		ahead := int64(1)
		last, _ := v.lastBlk.LoadOrStore(key, new(atomic.Int64))
		if prev := last.(*atomic.Int64).Swap(blk); prev == blk-1 || prev == blk {
			ahead = 4
		}
		for nb := blk + 1; nb <= blk+ahead && nb*blockSize < a.Size; nb++ {
			nk := fmt.Sprintf("%s.%d", key, nb)
			if _, err := os.Stat(nk); err == nil {
				continue
			}
			go func() { _ = v.once(nk, func() ([]byte, error) { return v.block(a, nb) }) }()
		}
		k, err := readFileAt(bkey, dest[got:], pos-blk*blockSize)
		got += k
		if err != nil {
			return got, err
		}
		if k == 0 {
			break
		}
	}
	return got, nil
}

// fetch reads a file version's bytes [off, off+n) (n 0: all of it): at the
// stamp or commit the version was seen at, so the bytes are that version's.
// A stamp the volume no longer keeps is read at the head instead, and kept
// only when the head still has that version.
func (v *Volume) fetch(a Attr, off, n int64) ([]byte, error) {
	b, _, err := v.api.Read(v.ctx, a.At, a.Path, off, n)
	if err != nil && a.Version != "" && codeOf(err) == "read_point_gone" {
		var etag string
		b, etag, err = v.api.Read(v.ctx, "", a.Path, off, n)
		if err == nil && etag != a.Version { // no ETag: the bytes cannot be told to be that version
			v.kick()
			return nil, syscall.ESTALE
		}
	}
	if err != nil {
		return nil, err
	}
	want := a.Size - off
	if n > 0 && n < want {
		want = n
	}
	if int64(len(b)) != want {
		return nil, fmt.Errorf("%s: got %d bytes at %d, want %d", a.Path, len(b), off, want)
	}
	return b, nil
}

func (v *Volume) block(a Attr, blk int64) ([]byte, error) {
	off := blk * blockSize
	want := int64(blockSize)
	if off+want > a.Size {
		want = a.Size - off
	}
	return v.fetch(a, off, want)
}

func readFileAt(name string, dest []byte, off int64) (int, error) {
	f, err := os.Open(name)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	k, err := f.ReadAt(dest, off)
	if err != nil && (k > 0 || errors.Is(err, io.EOF)) {
		err = nil
	}
	return k, err
}

// Readlink returns a symlink's target, from the listing or one stat.
func (v *Volume) Readlink(n *Node) (string, error) {
	a := v.tree.Attr(n)
	if a.Target != nil {
		return *a.Target, nil
	}
	st, err := v.api.Stat(v.ctx, a.At, a.Path)
	if err != nil {
		return "", err
	}
	if st.SymlinkTarget == nil {
		return "", syscall.EINVAL
	}
	v.tree.Update(n, func(n *Node) { t := *st.SymlinkTarget; n.target = &t })
	return *st.SymlinkTarget, nil
}

// ---- writes ---------------------------------------------------------------

func (v *Volume) canWrite() error {
	if !v.writable {
		return syscall.EROFS
	}
	return nil
}

// Handle is one open of a file.
type Handle struct {
	v        *Volume
	n        *Node
	write    bool
	released atomic.Bool
}

// Open opens n; for writing, it gets a write-back holding its current
// bytes (none with trunc).
func (v *Volume) Open(n *Node, write, trunc bool) (*Handle, error) {
	a := v.tree.Attr(n)
	if a.Gone {
		return nil, syscall.ENOENT
	}
	if !write {
		return &Handle{v: v, n: n}, nil
	}
	if err := v.canWrite(); err != nil {
		return nil, err
	}
	if a.Type != "file" {
		return nil, syscall.EISDIR
	}
	n.wmu.Lock()
	defer n.wmu.Unlock()
	// read again under the lock: an upload that just finished moved the
	// version, and the write-back must start from the bytes it uploaded
	if a = v.tree.Attr(n); a.Gone {
		return nil, syscall.ENOENT
	}
	if err := v.writeBackLocked(n, a, trunc); err != nil {
		return nil, err
	}
	n.wb.refs++
	return &Handle{v: v, n: n, write: true}, nil
}

// writeBackLocked makes sure n has a write-back (n.wmu held).
func (v *Volume) writeBackLocked(n *Node, a Attr, trunc bool) error {
	if n.wb != nil && n.wb.conflicted {
		return syscall.ESTALE
	}
	if n.wb == nil {
		f, err := v.stage(n.localOnly)
		if err != nil {
			return err
		}

		wb := &wbuf{f: f, version: a.Version}
		if !trunc && a.Size > 0 {
			if err := v.copyInto(f, a); err != nil {
				os.Remove(f.Name())
				f.Close()
				return err
			}
			wb.size = a.Size
		}
		n.wb = wb
	}
	if trunc && n.wb.size > 0 {
		if err := n.wb.f.Truncate(0); err != nil {
			return err
		}
		n.wb.size = 0
		return v.touched(n, n.wb)
	}
	return nil
}

// copyInto writes a file version's bytes into f, through the cache.
func (v *Volume) copyInto(f *os.File, a Attr) error {
	buf := make([]byte, 1<<20)
	for off := int64(0); off < a.Size; {
		k, err := v.readClean(a, buf, off)
		if err != nil {
			return err
		}
		if k == 0 {
			return fmt.Errorf("%s: short read at %d", a.Path, off)
		}
		if _, err := f.WriteAt(buf[:k], off); err != nil {
			return err
		}
		off += int64(k)
	}
	return nil
}

// touched records a change to n's write-back (n.wmu held).
func (v *Volume) touched(n *Node, wb *wbuf) error {
	wb.dirty, wb.last = true, time.Now()
	size := wb.size
	v.tree.Update(n, func(n *Node) { n.size, n.mtime, n.local = size, time.Now(), pendingStamp })
	v.dmu.Lock()
	v.dirty[n] = struct{}{}
	v.dmu.Unlock()
	a := v.tree.Attr(n)
	if a.Gone || n.localOnly {
		return nil
	}
	return wb.persist(a)
}

func (h *Handle) ReadAt(dest []byte, off int64) (int, error) { return h.v.ReadAt(h.n, dest, off) }

func (h *Handle) WriteAt(data []byte, off int64) (int, error) {
	if !h.write {
		return 0, syscall.EBADF
	}
	n := h.n
	n.wmu.Lock()
	defer n.wmu.Unlock()
	wb := n.wb
	if wb == nil {
		return 0, syscall.EBADF
	}
	if wb.conflicted {
		return 0, syscall.ESTALE
	}
	k, err := wb.f.WriteAt(data, off)
	if end := off + int64(k); end > wb.size {
		wb.size = end
	}
	if k > 0 {
		if e := h.v.touched(n, wb); err == nil {
			err = e
		}
	}
	return k, err
}

// Truncate sets the file's size through this handle.
func (h *Handle) Truncate(size int64) error {
	if !h.write {
		return syscall.EBADF
	}
	return h.v.truncate(h.n, size)
}

func (v *Volume) truncate(n *Node, size int64) error {
	n.wmu.Lock()
	defer n.wmu.Unlock()
	wb := n.wb
	if wb == nil {
		return syscall.EBADF
	}
	if wb.conflicted {
		return syscall.ESTALE
	}
	if err := wb.f.Truncate(size); err != nil {
		return err
	}
	wb.size = size
	return v.touched(n, wb)
}

// Flush uploads the file's changes (close and fsync on FUSE).
func (h *Handle) Flush() error {
	if !h.write {
		return nil
	}
	h.n.wmu.Lock()
	defer h.n.wmu.Unlock()
	err := h.v.flushLocked(h.n)
	if wb := h.n.wb; wb != nil && err == nil && wb.err != nil {
		err, wb.err = wb.err, nil
	}
	return err
}

// Release ends this open. The last one uploads what is left (FUSE) or
// leaves it to the idle flusher (NFS), then drops the write-back once it
// is clean, keeping its bytes in the cache under their new version.
func (h *Handle) Release() error {
	if !h.write || h.released.Swap(true) {
		return nil
	}
	n := h.n
	n.wmu.Lock()
	defer n.wmu.Unlock()
	wb := n.wb
	if wb == nil {
		return nil
	}
	wb.refs--
	if wb.refs > 0 {
		return nil
	}
	var err error
	if wb.dirty && h.v.flushOnRelease {
		err = h.v.flushLocked(n)
	}
	if !wb.dirty {
		h.v.dropLocked(n)
	}
	return err
}

// flushLocked uploads n's write-back when it has changes (n.wmu held).
func (v *Volume) flushLocked(n *Node) error {
	wb := n.wb
	if wb == nil || !wb.dirty {
		return nil
	}
	a := v.tree.Attr(n)
	if a.Gone || n.localOnly {
		wb.forget()
		wb.dirty = false // removed here, or never the volume's: nothing to save
		return nil
	}
	size := wb.size
	w, conflict, err := v.save(wb.f, size, wb.record(a), wb.excl)
	if err != nil {
		backoff := 2 * time.Second
		if !wb.retryAt.IsZero() {
			backoff = min(time.Minute, 2*time.Until(wb.retryAt)+2*time.Second)
		}
		wb.retryAt = time.Now().Add(backoff)
		logf("could not save %s (%d bytes): %v; kept locally, retrying", a.Path, size, err)
		wb.err = err
		return err
	}
	wb.forget()
	v.Uploads.Add(1)
	v.UploadedB.Add(size)
	wb.dirty, wb.newFile, wb.excl, wb.mtimeMs, wb.retryAt, wb.err = false, false, false, 0, time.Time{}, nil
	if conflict {
		// Never label the losing bytes as the original file in the cache.
		wb.conflicted = true
		wb.version = ""
		v.tree.Update(n, func(n *Node) { n.local = "" })
		v.kick()
		return syscall.ESTALE
	}
	wb.version = w.Version
	v.tree.Update(n, func(n *Node) {
		n.version, n.at, n.local = w.Version, w.Stamp, w.Stamp
		if n.size != size {
			n.size = size
		}
	})
	return nil
}

// dropLocked closes a clean write-back, keeping its bytes as the cached
// copy of the version just uploaded (n.wmu held).
func (v *Volume) dropLocked(n *Node) {
	wb := n.wb
	if n.localOnly && !v.tree.Attr(n).Gone {
		return // its bytes live only here
	}
	n.wb = nil
	v.dmu.Lock()
	delete(v.dirty, n)
	v.dmu.Unlock()
	a := v.tree.Attr(n)
	// only as the version these bytes are: a refresh may have moved the
	// node to another machine's write since
	if !a.Gone && a.Version != "" && a.Version == wb.version && a.Size == wb.size && a.Size <= wholeFileMax {
		b := make([]byte, wb.size)
		if k, _ := wb.f.ReadAt(b, 0); int64(k) == wb.size {
			_ = writeAtomic(v.keyOf(a), b)
		}
	}
	wb.forget()
	os.Remove(wb.f.Name())
	wb.f.Close()
}

// flushIdle uploads every write-back with no open handle and no write for
// `idle` (and any not written for 5x that, open or not), then drops the
// clean ones. force: everything dirty now (unmount).
func (v *Volume) flushIdle(force bool) int {
	v.dmu.Lock()
	ns := make([]*Node, 0, len(v.dirty))
	for n := range v.dirty {
		ns = append(ns, n)
	}
	v.dmu.Unlock()
	// as many uploads at once as the API allows requests in flight
	var nfail atomic.Int64
	var wg sync.WaitGroup
	work := make(chan *Node)
	for i := 0; i < cap(v.api.sem); i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for n := range work {
				if !v.flushIfIdle(n, force) {
					nfail.Add(1)
				}
			}
		}()
	}
	for _, n := range ns {
		work <- n
	}
	close(work)
	wg.Wait()
	return int(nfail.Load())
}

// flushIfIdle is flushIdle for one node; false when its upload failed.
func (v *Volume) flushIfIdle(n *Node, force bool) bool {
	n.wmu.Lock()
	defer n.wmu.Unlock()
	wb := n.wb
	ok := true
	switch {
	case wb == nil:
		v.dmu.Lock()
		delete(v.dirty, n)
		v.dmu.Unlock()
		return true
	case wb.dirty && (force || (time.Now().After(wb.retryAt) &&
		((wb.refs == 0 && time.Since(wb.last) >= v.idle) || time.Since(wb.last) >= 5*v.idle))):
		ok = v.flushLocked(n) == nil
	}
	if !wb.dirty && wb.refs == 0 {
		v.dropLocked(n)
	}
	return ok
}

// Flusher runs flushIdle until ctx ends.
func (v *Volume) Flusher(ctx context.Context) {
	t := time.NewTicker(v.idle / 4)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			v.flushIdle(false)
		}
	}
}

// FlushAll uploads every pending change now (unmount); it says how many
// could not be saved.
func (v *Volume) FlushAll() int { return v.flushIdle(true) }

// Pending counts files with changes not uploaded yet.
func (v *Volume) Pending() int {
	v.dmu.Lock()
	defer v.dmu.Unlock()
	return len(v.dirty)
}

// ---- namespace changes ----------------------------------------------------

func childPath(parent Attr, name string) string { return path.Join(parent.Path, name) }

// Create makes parent/name, empty, open for writing. It reaches the volume
// with its first upload (close or fsync, or the idle flush).
func (v *Volume) Create(parent *Node, name string, mode uint32, excl bool) (*Node, *Handle, error) {
	if err := v.canWrite(); err != nil {
		return nil, nil, err
	}
	if cur := v.tree.Child(parent, name); cur != nil {
		if excl {
			return nil, nil, syscall.EEXIST
		}
		h, err := v.Open(cur, true, true)
		return cur, h, err
	}
	if v.tree.Attr(parent).Gone {
		return nil, nil, syscall.ENOENT
	}
	n := v.tree.Insert(parent, name, "file", func(n *Node) {
		n.mode, n.mtime, n.local = mode&0o7777, time.Now(), pendingStamp
		n.localOnly = v.localOnly != nil && v.localOnly(name)
		if n.mode == 0 {
			n.mode = 0o644
		}
	})
	n.wmu.Lock()
	defer n.wmu.Unlock()
	f, err := v.stage(n.localOnly)
	if err != nil {
		v.tree.Remove(n, "")
		return nil, nil, err
	}
	n.wb = &wbuf{f: f, newFile: true, excl: excl, refs: 1}
	if err := v.touched(n, n.wb); err != nil {
		v.tree.Remove(n, "")
		v.dropLocked(n)
		return nil, nil, err
	}
	return n, &Handle{v: v, n: n, write: true}, nil
}

// Mkdir makes parent/name.
func (v *Volume) Mkdir(parent *Node, name string, mode uint32) (*Node, error) {
	if err := v.canWrite(); err != nil {
		return nil, err
	}
	if v.tree.Child(parent, name) != nil {
		return nil, syscall.EEXIST
	}
	w, err := v.api.Mkdir(v.ctx, childPath(v.tree.Attr(parent), name), mode)
	if err != nil {
		return nil, err
	}
	return v.tree.Insert(parent, name, "dir", func(n *Node) {
		n.mode, n.mtime, n.local, n.at = mode&0o7777, time.Now(), w.Stamp, w.Stamp
		if n.mode == 0 {
			n.mode = 0o755
		}
	}), nil
}

// Symlink makes parent/name a link to target.
func (v *Volume) Symlink(parent *Node, name, target string) (*Node, error) {
	if err := v.canWrite(); err != nil {
		return nil, err
	}
	if v.tree.Child(parent, name) != nil {
		return nil, syscall.EEXIST
	}
	w, err := v.api.Symlink(v.ctx, childPath(v.tree.Attr(parent), name), target)
	if err != nil {
		return nil, err
	}
	return v.tree.Insert(parent, name, "symlink", func(n *Node) {
		t := target
		n.target, n.size, n.mode, n.mtime, n.local, n.at = &t, int64(len(target)), 0o777, time.Now(), w.Stamp, w.Stamp
	}), nil
}

// discardLocked drops n's unsaved changes (it is being removed); open
// handles keep working on the local copy, which is never uploaded.
func discardLocked(n *Node) (neverSaved bool) {
	if wb := n.wb; wb != nil {
		wb.forget()
		neverSaved = wb.newFile
		wb.dirty = false
	}
	return neverSaved
}

// Unlink removes the file or link parent/name.
func (v *Volume) Unlink(parent *Node, name string) error {
	if err := v.canWrite(); err != nil {
		return err
	}
	n := v.tree.Child(parent, name)
	if n == nil {
		return syscall.ENOENT
	}
	a := v.tree.Attr(n)
	if a.IsDir() {
		return syscall.EISDIR
	}
	n.wmu.Lock()
	defer n.wmu.Unlock()
	neverSaved := n.localOnly || (n.wb != nil && n.wb.newFile)
	stamp := ""
	if !neverSaved {
		w, err := v.api.Remove(v.ctx, a.Path, false)
		if err != nil && errnoOf(err) != syscall.ENOENT {
			return err // its unsaved changes stay pending
		}
		if w != nil {
			stamp = w.Stamp
		}
	}
	discardLocked(n)
	v.tree.Remove(n, stamp)
	return nil
}

// Rmdir removes the empty folder parent/name.
func (v *Volume) Rmdir(parent *Node, name string) error {
	if err := v.canWrite(); err != nil {
		return err
	}
	n := v.tree.Child(parent, name)
	if n == nil {
		return syscall.ENOENT
	}
	a := v.tree.Attr(n)
	if !a.IsDir() {
		return syscall.ENOTDIR
	}
	if v.tree.HasChildren(n) {
		return syscall.ENOTEMPTY
	}
	w, err := v.api.Remove(v.ctx, a.Path, false)
	if err != nil && errnoOf(err) != syscall.ENOENT {
		return err
	}
	stamp := ""
	if w != nil {
		stamp = w.Stamp
	}
	v.tree.Remove(n, stamp)
	return nil
}

// flushTree uploads the pending changes of n and everything below it, so
// a rename moves saved files.
func (v *Volume) flushTree(n *Node) error {
	var nodes []*Node
	v.tree.mu.RLock()
	var walk func(*Node)
	walk = func(m *Node) {
		nodes = append(nodes, m)
		for _, c := range m.kids {
			walk(c)
		}
	}
	walk(n)
	v.tree.mu.RUnlock()
	sort.Slice(nodes, func(i, j int) bool { return nodes[i].Ino < nodes[j].Ino })
	for _, m := range nodes {
		m.wmu.Lock()
		err := v.flushLocked(m)
		m.wmu.Unlock()
		if err != nil {
			return err
		}
	}
	return nil
}

// Rename moves oldParent/oldName to newParent/newName as rename(2) does;
// noReplace refuses an existing destination.
func (v *Volume) Rename(oldParent *Node, oldName string, newParent *Node, newName string, noReplace bool) error {
	if err := v.canWrite(); err != nil {
		return err
	}
	n := v.tree.Child(oldParent, oldName)
	if n == nil {
		return syscall.ENOENT
	}
	a := v.tree.Attr(n)
	np := v.tree.Attr(newParent)
	if np.Gone {
		return syscall.ENOENT
	}
	if a.IsDir() && (np.Path == a.Path || len(np.Path) > len(a.Path) && np.Path[:len(a.Path)+1] == a.Path+"/") {
		return syscall.EINVAL // into itself
	}
	dst := v.tree.Child(newParent, newName)
	if dst == n {
		return nil
	}
	if dst != nil {
		if noReplace {
			return syscall.EEXIST
		}
		da := v.tree.Attr(dst)
		switch {
		case da.IsDir() && !a.IsDir():
			return syscall.EISDIR
		case !da.IsDir() && a.IsDir():
			return syscall.ENOTDIR
		case da.IsDir() && v.tree.HasChildren(dst):
			return syscall.ENOTEMPTY
		}
	}
	if n.localOnly {
		v.tree.Move(n, newParent, newName, pendingStamp)
		return nil
	}
	// A file is held from its last upload to its move in the tree, so no
	// upload can land at the old path after the server moved it.
	if !a.IsDir() {
		n.wmu.Lock()
		err := v.flushLocked(n)
		if err == nil {
			err = v.moveLocked(n, a, newParent, np, newName, noReplace)
		}
		n.wmu.Unlock()
		if err == nil && dst != nil {
			dst.wmu.Lock()
			discardLocked(dst)
			dst.wmu.Unlock()
		}
		return err
	}
	if err := v.flushTree(n); err != nil {
		return err
	}
	return v.moveLocked(n, a, newParent, np, newName, noReplace)
}

// moveLocked moves n on the volume, then in the tree.
func (v *Volume) moveLocked(n *Node, a Attr, newParent *Node, np Attr, newName string, noReplace bool) error {
	w, err := v.api.Move(v.ctx, a.Path, path.Join(np.Path, newName), !noReplace)
	if err != nil {
		return err
	}
	v.tree.Move(n, newParent, newName, w.Stamp)
	return nil
}

// SetAttr changes a node's mode, size and/or mtime (nil = leave it).
func (v *Volume) SetAttr(n *Node, mode *uint32, size *int64, mtime *time.Time) error {
	if err := v.canWrite(); err != nil {
		return err
	}
	a := v.tree.Attr(n)
	if a.Gone {
		return syscall.ENOENT
	}
	if size != nil {
		if a.IsDir() {
			return syscall.EISDIR
		}
		h, err := v.Open(n, true, *size == 0)
		if err != nil {
			return err
		}
		if *size != 0 {
			if err := h.Truncate(*size); err != nil {
				h.Release()
				return err
			}
		}
		if err := h.Release(); err != nil {
			return err
		}
	}
	var m uint32
	var ms int64
	// A link has no mode of its own (chmod follows it, lchmod is a no-op).
	if mode != nil && a.Type != "symlink" && *mode&0o7777 != a.Mode && *mode&0o7777 != 0 {
		m = *mode & 0o7777
	}
	// An mtime the node already has changes nothing (an NFS client sets
	// atime and resends the mtime it holds).
	if mtime != nil && mtime.UnixMilli() != a.Mtime.UnixMilli() {
		ms = mtime.UnixMilli()
	}
	if m == 0 && ms <= 0 {
		return nil
	}
	// A file with unsaved changes carries them in its upload.
	n.wmu.Lock()
	if wb := n.wb; wb != nil && (wb.dirty || n.localOnly) {
		if ms > 0 {
			wb.mtimeMs = ms
		}
		v.tree.Update(n, func(n *Node) {
			if m != 0 {
				n.mode = m
			}
			if ms > 0 {
				n.mtime = time.UnixMilli(ms)
			}
		})
		var err error
		if !n.localOnly {
			err = wb.persist(v.tree.Attr(n))
		}
		n.wmu.Unlock()
		return err
	}
	n.wmu.Unlock()
	w, err := v.api.SetAttr(v.ctx, a.Path, m, ms)
	if err != nil {
		return err
	}
	v.tree.Update(n, func(n *Node) {
		if m != 0 {
			n.mode = m
		}
		if ms > 0 {
			n.mtime = time.UnixMilli(ms)
		}
		n.local = maxStamp(n.local, w.Stamp)
	})
	return nil
}

// ---- following the head ---------------------------------------------------

// Refresh applies a new listing when the volume's head moved. It is the
// only way another machine's changes reach this mount.
func (v *Volume) Refresh() error {
	if !v.live {
		return nil
	}
	v.refreshMu.Lock()
	defer v.refreshMu.Unlock()
	head, err := v.api.Head(v.ctx)
	if err != nil {
		return err
	}
	if head == v.tree.Commit {
		return nil
	}
	stamp, entries, err := v.api.List(v.ctx, "")
	if err != nil {
		return err
	}
	changes := v.tree.Apply(stamp, entries)
	if len(changes) > 0 && v.onChange != nil {
		v.onChange(changes)
	}
	return nil
}

// kick asks the refresher for a refresh now.
func (v *Volume) kick() {
	select {
	case v.kickCh <- struct{}{}:
	default:
	}
}

// Refresher runs Refresh every interval (and when kicked) until ctx ends.
func (v *Volume) Refresher(ctx context.Context, every time.Duration) {
	if !v.live || every <= 0 {
		return
	}
	t := time.NewTicker(every)
	defer t.Stop()
	fails := 0
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-v.kickCh:
		}
		if err := v.Refresh(); err != nil && ctx.Err() == nil {
			fails++
			if fails == 1 || fails%30 == 0 {
				logf("refresh: %v", err)
			}
		} else {
			fails = 0
		}
	}
}

// PruneCache keeps the content cache under cacheMax bytes, removing the
// least recently fetched files first.
func (v *Volume) PruneCache() {
	if v.cacheMax <= 0 {
		return
	}
	ents, err := os.ReadDir(v.cacheDir)
	if err != nil {
		return
	}
	type fi struct {
		name string
		size int64
		mt   time.Time
	}
	var all []fi
	var total int64
	for _, e := range ents {
		if info, err := e.Info(); err == nil && info.Mode().IsRegular() {
			all = append(all, fi{e.Name(), info.Size(), info.ModTime()})
			total += info.Size()
		}
	}
	if total <= v.cacheMax {
		return
	}
	sort.Slice(all, func(i, j int) bool { return all[i].mt.Before(all[j].mt) })
	for _, f := range all {
		if total <= v.cacheMax*9/10 {
			break
		}
		if os.Remove(filepath.Join(v.cacheDir, f.name)) == nil {
			total -= f.size
		}
	}
}
