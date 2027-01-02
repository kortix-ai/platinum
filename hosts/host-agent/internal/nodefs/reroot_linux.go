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
//     and it is opened again by path on the new mount (or at its next use,
//     if that fails). Close before reopen is what makes the new mount's
//     open see every byte the old one took (close-to-open between the two
//     clients), and that open also drops what the new mount's kernel
//     cached of the file before the close.
//   - a file the new mount cannot find by its path (unlinked while open, or
//     replaced under its name) stays on its old fd: its data is reachable
//     only there. The old mount keeps serving it until the guest closes it.
//     One the guest made a moment ago the new mount may only hear of: it is
//     asked again for a while (lateNameMax).
//   - every directory stream is suspended and reopens at its offset.
//   - until every session's files are moved, nothing resolves on the new
//     root (rerootGate): an op that would open, stat or look up a file
//     there waits. A file still open on the old mount may hold writes the
//     old client acknowledged and has not published yet (it publishes them
//     when the old fd closes), and an open on the new mount before that
//     would see the file without them: a size behind what was written,
//     and an empty tail.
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
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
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

// get takes one more reference on r, if it is still open.
func (r *rootRef) get() bool {
	for {
		n := r.refs.Load()
		if n <= 0 {
			return false
		}
		if r.refs.CompareAndSwap(n, n+1) {
			return true
		}
	}
}

func (r *rootRef) put() {
	if r == deadRoot {
		return
	}
	if r.refs.Add(-1) == 0 {
		unix.Close(r.fd)
		close(r.gone)
	}
}

// rerootGate holds the ops of the sessions a Reroot is moving until their
// open files are off the old mount.
type rerootGate struct {
	open chan struct{}
	once sync.Once
}

func (g *rerootGate) release() { g.once.Do(func() { close(g.open) }) }

// rootGet takes a reference on the session's current root. Every op that
// resolves a path holds one for as long as it uses the fd. While a Reroot
// moves the session's files it waits for that first (rerootGate). An op
// that already holds a root resolves from it (the *At variants), never
// through rootGet again, so it cannot wait on a Reroot that waits for it.
func (s *Session) rootGet() *rootRef {
	if g := s.moving.Load(); g != nil {
		<-g.open
	}
	for {
		r := s.rootp.Load()
		if r.get() {
			return r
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

// mkdirBeneath creates each missing directory of sub under root, one
// component at a time with the session walk's resolve flags, so a symlink
// or mount planted in the share can never send the create outside root.
func mkdirBeneath(root, sub string) error {
	fd, err := unix.Open(root, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("nodefs: open root: %w", err)
	}
	for _, c := range strings.Split(sub, "/") {
		if c == "" || c == "." {
			continue
		}
		if err := unix.Mkdirat(fd, c, 0o755); err != nil && !errors.Is(err, unix.EEXIST) {
			unix.Close(fd)
			return fmt.Errorf("nodefs: create subdir %q: %w", sub, err)
		}
		next, err := unix.Openat2(fd, c, &unix.OpenHow{
			Flags:   unix.O_PATH | unix.O_DIRECTORY | unix.O_CLOEXEC | unix.O_NOFOLLOW,
			Resolve: resolveFlags,
		})
		unix.Close(fd)
		if err != nil {
			return fmt.Errorf("nodefs: open subdir %q: %w", sub, err)
		}
		fd = next
	}
	unix.Close(fd)
	return nil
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

// lateNameMax: for how long a Reroot asks the new mount again for files it does not
// find. It hears of a file made or renamed on the old mount some milliseconds later.
const lateNameMax = time.Second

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

	// Guest directory leases rest on the old client's lease (lease_linux.go):
	// end them before any op is served from the new one, and before the
	// gate goes up (ending one lets the old client go, through a root).
	lt := h.leasesOf(key)
	lt.frozen.Add(1)
	defer lt.frozen.Add(-1)
	h.endLeases(key, nil)

	// From here new sessions of the share open to (newSession checks again
	// once it is registered), and every registered one is moved.
	type swap struct {
		s   *Session
		ref *rootRef
	}
	var swaps []swap
	// The gate is up before any session's root is swapped and comes down
	// once every session's files are moved: an open in one session must
	// not see the new mount while another session's write is still only on
	// the old one (a session that starts meanwhile waits too: newSession).
	gate := &rerootGate{open: make(chan struct{})}
	var gated []*Session
	defer func() {
		gate.release()
		h.mu.Lock()
		if h.moving[key] == gate {
			delete(h.moving, key)
		}
		h.mu.Unlock()
		for _, s := range gated {
			s.moving.CompareAndSwap(gate, nil)
		}
	}()
	h.mu.Lock()
	h.moving[key] = gate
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

	// The gate comes down gateMax after the swap at the latest, so a file
	// whose old fd never comes free cannot hold every guest for ever.
	gateMax := 2*wait + 5*time.Second
	stuck := time.AfterFunc(gateMax, func() {
		for _, w := range swaps {
			w.s.opts.Logger.Printf("nodefs: session %x: reroot onto %s: files still moving after %v; serving the new mount", w.s.id, to, gateMax)
		}
		gate.release()
	})
	defer stuck.Stop()
	var olds []*rootRef
	for _, w := range swaps {
		s := w.s
		s.rootMu.Lock()
		if s.rootClosed {
			s.rootMu.Unlock()
			w.ref.put()
			continue
		}
		s.moving.Store(gate)
		old := s.rootp.Swap(w.ref)
		s.rootMu.Unlock()
		old.put()
		olds = append(olds, old)
		gated = append(gated, s)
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
	// Every moved file is closed on the old mount before any is opened on
	// the new one: an open there sees what the old client published at
	// those closes, so all of them must have happened (two handles of one
	// file, in two sessions, close at different moments).
	type reopen struct {
		f *file
		r *rootRef
	}
	var reopens []reopen
	var regain sync.WaitGroup
	defer regain.Wait()
	regains := []func(){}
	until := time.Now().Add(lateNameMax)
	for _, w := range swaps {
		plain, sets, kept, dirs := w.s.rehomeFiles(w.ref, until)
		st.Moved += len(plain.files)
		st.Kept += kept
		st.Dirs += dirs
		for _, a := range plain.files {
			reopens = append(reopens, reopen{a.f, w.ref})
		}
		for _, set := range sets {
			st.Moved += len(set.files)
			if w.ref.get() {
				regains = append(regains, func() { defer w.ref.put(); set.regain(w.ref) })
			}
		}
	}
	for _, f := range regains {
		regain.Go(f)
	}
	for _, o := range reopens {
		o.f.reopenMoved(o.r)
	}
	return st, nil
}

// rehomeFiles closes the session's open files on any root but r and suspends
// its directory streams. The ones it returns are to be opened on r: plain with
// reopenMoved, the sets, that a lock is for, with regain. A file that r does not
// find is looked for again until then.
func (s *Session) rehomeFiles(r *rootRef, until time.Time) (plain *awaySet, sets []*awaySet, kept, dirs int) {
	files, ds := s.openHandles()
	var moved []*file
	for len(files) > 0 {
		var late []*file
		last := time.Now().After(until)
		for _, f := range files {
			switch f.rehome(r, last) {
			case rehomeMoved:
				moved = append(moved, f)
			case rehomeKept:
				kept++
			case rehomeLate:
				late = append(late, f)
			}
		}
		if files = late; len(files) > 0 {
			time.Sleep(5 * time.Millisecond)
		}
	}
	plain, sets = s.takeAway(moved)
	for _, set := range append(sets, plain) {
		set.letGo()
	}
	plain.end(0)
	for _, d := range ds {
		d.suspend()
		dirs++
	}
	return plain, sets, kept, dirs
}

const (
	rehomeNone = iota
	rehomeMoved
	rehomeKept
	rehomeLate // not found on r, but it may be soon
)

// rehome says whether f is to move to r: its host fd was opened through another
// root, and its path names the same file on r. It is closed on the old mount once
// the ops running on it are over (letGo), which flushes what they wrote.
// Until the file is opened again (reopenMoved, regain, or its next use) its ops
// wait for the Reroot (host: rootGet). last: r is not asked again.
func (f *file) rehome(r *rootRef, last bool) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	h := f.cur.Load()
	if f.released || h == nil || h.root == r || h.kept {
		return rehomeNone // not open on any mount: its next use opens it on r
	}
	errno := f.n.withFdAt(r, false, func(fd int, st *syscall.Stat_t) syscall.Errno {
		if st.Mode&syscall.S_IFMT != syscall.S_IFREG {
			return syscall.ESTALE
		}
		return 0
	})
	if errno == syscall.ESTALE && !last {
		if _, dir := f.n.Parent(); dir != nil { // else unlinked by the guest
			return rehomeLate
		}
	}
	if errno != 0 {
		h.kept = true
		f.n.s.opts.Logger.Printf("nodefs: session %x: reroot: %q stays on the old mount (%v)", f.n.s.id, f.n.rel(), errno)
		return rehomeKept
	}
	return rehomeMoved
}

// reopenMoved opens a file rehome closed on the new root r, once every
// moved file is closed on the old mount: the new client's open asks metad
// for the version the old one published at those closes, and drops what
// its kernel cached of the file before (rehome's path check looked it up
// there, with the size from before the close). A stat by path after the
// Reroot then sees every byte, not only the next use of this handle.
// Failing here, the next use tries again (host).
func (f *file) reopenMoved(r *rootRef) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.cur.Load() == nil && !f.released && !f.gone {
		f.reopenAt(r)
	}
}
