package nodefs

// Rerooting: the file system a root is served from is replaced, while its
// guests keep their mounts, by another mount that serves the same files
// with the same inode numbers (a shared volume's client upgraded on this
// host: the new client mounts at its own path and takes over). Hub.Reroot
// moves every session of the old root onto the new one:
//
//   - the session's root fd is swapped. Ops resolve every path from it, so
//     the next op of every node lands on the new mount; an op already
//     resolving on the old root finishes there, holding its rootRef, and
//     the old fd closes after the last such op.
//   - every open file is moved: once no op is running on its host fd
//     (file.io), the old fd is closed, which flushes what was written
//     through it on the old mount (FUSE FLUSH; the old client publishes),
//     and its next use opens it again by path on the new mount. Close
//     before reopen is what makes the new mount's open see every byte the
//     old one took (close-to-open between the two clients).
//   - a file the new mount cannot find by its path (unlinked while open, or
//     replaced under its name) stays on its old fd: its data is reachable
//     only there. The old mount keeps serving it until the guest closes it.
//   - every directory stream is suspended and reopens at its offset.
//
// Locks taken through a moved file's old fd are released with it, as
// after dormancy: a guest that held one must assume it lost it.
//
// Sessions keep their Root (their share's identity: grants, groups and
// resumes compare it). The hub remembers which path a root is served from
// (Hub.served) and which roots name the same share (Hub.alias), so a
// guest resuming with a grant that still names the old path, or one that
// already names the new path, gets the same session, and a new session of
// either path opens the new mount.

import (
	"context"
	"fmt"
	"path/filepath"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// rootRef is one O_PATH fd of a session's root. refs counts the session's
// hold (1 while it is the session's root) plus every op using fd; the fd
// closes when it reaches 0, never while an op resolves through it.
type rootRef struct {
	fd   int
	dev  uint64
	refs atomic.Int64
	gone chan struct{}
}

func newRootRef(fd int, dev uint64) *rootRef {
	r := &rootRef{fd: fd, dev: dev, gone: make(chan struct{})}
	r.refs.Store(1)
	return r
}

// deadRoot answers every op of a session whose root has closed (EBADF).
var deadRoot = func() *rootRef {
	r := &rootRef{fd: -1, gone: make(chan struct{})}
	r.refs.Store(1 << 40)
	close(r.gone)
	return r
}()

func (r *rootRef) put() {
	if r == deadRoot {
		return
	}
	if r.refs.Add(-1) == 0 {
		unix.Close(r.fd)
		close(r.gone)
	}
}

// rootGet takes a reference on the session's current root. Every op that
// resolves a path holds one for as long as it uses the fd.
func (s *Session) rootGet() *rootRef {
	for {
		r := s.rootp.Load()
		n := r.refs.Load()
		if n > 0 {
			if r.refs.CompareAndSwap(n, n+1) {
				return r
			}
			continue
		}
		if s.rootp.Load() == r {
			return deadRoot // the session's root closed (it ended)
		}
	}
}

// withRoot runs fn on the session's root fd and dev.
func (s *Session) withRoot(fn func(fd int, dev uint64) error) error {
	r := s.rootGet()
	defer r.put()
	return fn(r.fd, r.dev)
}

// closeRoot drops the session's hold on its root (it stopped serving).
func (s *Session) closeRoot() {
	s.rootMu.Lock()
	s.rootClosed = true
	s.rootMu.Unlock()
	s.rootp.Load().put()
}

// openRoot opens root/sub as a session root.
func openRoot(root, sub string) (int, uint64, error) {
	base, err := unix.Open(root, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, 0, fmt.Errorf("nodefs: open root: %w", err)
	}
	fd := base
	if sub != "" {
		fd, err = unix.Openat2(base, sub, &unix.OpenHow{
			Flags:   unix.O_PATH | unix.O_DIRECTORY | unix.O_CLOEXEC | unix.O_NOFOLLOW,
			Resolve: resolveFlags,
		})
		unix.Close(base)
		if err != nil {
			return -1, 0, fmt.Errorf("nodefs: open subdir %q: %w", sub, err)
		}
	}
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		unix.Close(fd)
		return -1, 0, fmt.Errorf("nodefs: stat root: %w", err)
	}
	return fd, st.Dev, nil
}

// canonLocked is the share root p names (h.mu held).
func (h *Hub) canonLocked(p string) string {
	p = filepath.Clean(p)
	if k, ok := h.alias[p]; ok {
		return k
	}
	return p
}

// servedLocked is the path the share root key is served from (h.mu held).
func (h *Hub) servedLocked(key string) string {
	if p, ok := h.served[key]; ok {
		return p
	}
	return key
}

// RerootStats is what one Reroot did.
type RerootStats struct {
	Sessions int `json:"sessions"`
	// Moved is the open files whose old host fd was closed (they reopen on
	// the new mount at their next use); Kept the ones left on the old mount
	// (not found there by path: unlinked or replaced while open).
	Moved int `json:"moved"`
	Kept  int `json:"kept"`
	Dirs  int `json:"dirs"`
	// Lingering is the sessions whose old root fd was still in use by an op
	// when wait ran out: it closes when that op returns.
	Lingering int `json:"lingering"`
}

// Reroot moves every session served from the share root that from names
// onto to, a mount of the same files (see the top of this file). New
// sessions of either path are served from to. It returns once every
// session was moved, or with an error (and nothing moved) if to cannot be
// opened as every session's root. wait bounds how long it waits for ops
// still running on the old mount.
func (h *Hub) Reroot(from, to string, wait time.Duration) (RerootStats, error) {
	var st RerootStats
	from, to = filepath.Clean(from), filepath.Clean(to)
	if !filepath.IsAbs(from) || !filepath.IsAbs(to) {
		return st, fmt.Errorf("nodefs: reroot %q -> %q: paths must be absolute", from, to)
	}
	h.rerootMu.Lock()
	defer h.rerootMu.Unlock()

	// Open the new root of every session first: a failure changes nothing.
	pre := map[*Session]*rootRef{}
	drop := func() {
		for _, r := range pre {
			r.put()
		}
	}
	h.mu.Lock()
	key := h.canonLocked(from)
	match := func(s *Session) bool {
		k := h.canonLocked(s.groupKey)
		return k == key || k == h.canonLocked(to)
	}
	var known []*Session
	for _, s := range h.sessions {
		if match(s) {
			known = append(known, s)
		}
	}
	h.mu.Unlock()
	probe, _, err := openRoot(to, "")
	if err != nil {
		return st, err
	}
	unix.Close(probe)
	for _, s := range known {
		fd, dev, err := openRoot(to, s.subdir)
		if err != nil {
			drop()
			return st, err
		}
		pre[s] = newRootRef(fd, dev)
	}

	// From here new sessions of the share open to (newSession checks again
	// once it is registered), and every registered one is moved.
	type swap struct {
		s   *Session
		ref *rootRef
	}
	var swaps []swap
	h.mu.Lock()
	if to == key {
		delete(h.served, key)
	} else {
		h.served[key] = to
		h.alias[to] = key
	}
	if from != key {
		h.alias[from] = key
	}
	var late []*Session
	for _, s := range h.sessions {
		if !match(s) {
			continue
		}
		if r := pre[s]; r != nil {
			swaps = append(swaps, swap{s, r})
			delete(pre, s)
		} else {
			late = append(late, s)
		}
	}
	h.mu.Unlock()
	drop() // sessions that ended meanwhile
	for _, s := range late {
		fd, dev, err := openRoot(to, s.subdir)
		if err != nil {
			s.opts.Logger.Printf("nodefs: session %x: reroot onto %s: %v (stays on the old mount)", s.id, to, err)
			continue
		}
		swaps = append(swaps, swap{s, newRootRef(fd, dev)})
	}

	var olds []*rootRef
	for _, w := range swaps {
		s := w.s
		s.rootMu.Lock()
		if s.rootClosed {
			s.rootMu.Unlock()
			w.ref.put()
			continue
		}
		old := s.rootp.Swap(w.ref)
		s.rootMu.Unlock()
		old.put()
		olds = append(olds, old)
		st.Sessions++
	}
	// Ops that resolved on an old root may still be opening files there:
	// once its last op returns, every file opened through it is in its
	// session's table, so the pass below moves it.
	deadline := time.After(wait)
	for _, old := range olds {
		select {
		case <-old.gone:
		case <-deadline:
			st.Lingering++
		}
	}
	for _, w := range swaps {
		moved, kept, dirs := w.s.rehomeFiles(w.ref)
		st.Moved += moved
		st.Kept += kept
		st.Dirs += dirs
	}
	return st, nil
}

// rehomeFiles moves the session's open files and directory streams off
// any root but r.
func (s *Session) rehomeFiles(r *rootRef) (moved, kept, dirs int) {
	s.filesMu.Lock()
	files := make([]*file, 0, len(s.files))
	for f := range s.files {
		files = append(files, f)
	}
	ds := make([]*dirStream, 0, len(s.dirs))
	for d := range s.dirs {
		ds = append(ds, d)
	}
	s.filesMu.Unlock()
	for _, f := range files {
		switch f.rehome(r) {
		case rehomeMoved:
			moved++
		case rehomeKept:
			kept++
		}
	}
	for _, d := range ds {
		d.suspend()
		dirs++
	}
	return moved, kept, dirs
}

const (
	rehomeNone = iota
	rehomeMoved
	rehomeKept
)

// rehome closes f's host fd if it was opened through another root than r and f's
// path names the same file on the session's (new) root, so its next use
// reopens it there. It waits for the ops running on the old fd; the close
// flushes what they wrote.
func (f *file) rehome(r *rootRef) int {
	f.io.Lock()
	defer f.io.Unlock()
	f.mu.Lock()
	h := f.cur.Load()
	if f.released || h == nil || h.root == r || h.kept {
		f.mu.Unlock()
		return rehomeNone
	}
	errno := f.n.withFdNote(false, func(fd int, st *syscall.Stat_t) syscall.Errno {
		if st.Mode&syscall.S_IFMT != syscall.S_IFREG {
			return syscall.ESTALE
		}
		return 0
	})
	if errno != 0 {
		h.kept = true
		f.mu.Unlock()
		f.n.s.opts.Logger.Printf("nodefs: session %x: reroot: %q stays on the old mount (%v)", f.n.s.id, f.n.rel(), errno)
		return rehomeKept
	}
	f.cur.Store(nil)
	f.mu.Unlock()
	h.lf.Release(context.Background())
	return rehomeMoved
}
