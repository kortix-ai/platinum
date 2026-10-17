package nodefs

import (
	"context"
	"fmt"
	"io"
	"log"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
	"golang.org/x/sys/unix"
)

// MaxWrite is the largest WRITE payload (and READ reply) a session
// negotiates. One FUSE message is one seqpacket message, and a unix
// seqpacket send larger than the socket's send buffer (default ~208 KiB)
// fails with EMSGSIZE, as does a vsock one larger than its buffer size
// (default 256 KiB). 128 KiB plus headers fits both. The guest relay sizes
// its buffers from the same number.
const MaxWrite = 128 << 10

// Options says what one guest channel serves.
type Options struct {
	// Root is the host directory shared by every session of a Hub that names
	// it: the node replica's mount. Sessions with the same Root invalidate
	// each other's caches.
	Root string
	// Subdir, if set, roots this session at Root/Subdir (a child's
	// "children/a"). It is resolved beneath Root without following symlinks,
	// and the session cannot reach anything outside it.
	Subdir string
	// ReadOnly refuses every change with EROFS.
	ReadOnly bool
	// EntryTimeout is how long a guest may cache a name. Correctness does not
	// depend on it (a stale name answers ESTALE and is looked up again);
	// it trades LOOKUP round trips for how long a renamed name can still
	// open its old inode. Zero means one second.
	EntryTimeout time.Duration
	// DirAttrTimeout is how long a guest may cache a directory's attributes
	// (mtime, nlink). File attributes are never cached. Zero means one second.
	DirAttrTimeout time.Duration
	// Logger receives go-fuse's diagnostics. Nil discards them.
	Logger *log.Logger
	// Debug logs every FUSE request and reply to Logger.
	Debug bool
}

// Hub groups the sessions that serve the same roots, so a change made
// through one session can invalidate what the others' guests cache.
type Hub struct {
	mu     sync.Mutex
	groups map[string]*group
}

// NewHub returns an empty Hub.
func NewHub() *Hub { return &Hub{groups: make(map[string]*group)} }

// group is the live sessions of one Root.
type group struct {
	mu       sync.RWMutex
	sessions map[*Session]struct{}
}

// Session is one guest channel being served.
type Session struct {
	hub      *Hub
	group    *group
	groupKey string
	opts     Options
	subdir   string // cleaned Subdir, "" for the whole root

	rootFd  int    // O_PATH directory fd of Root/Subdir
	rootDev uint64 // st_dev of the root: lookups never cross a mount
	root    *node

	server *fuse.Server

	// ctl is a dup of the channel fd that go-fuse does not own: the
	// monitor polls it for hangup and Close shuts the socket down through it.
	ctlMu     sync.Mutex
	ctl       int
	ctlClosed bool

	filesMu sync.Mutex
	files   map[*file]struct{}

	events  chan event
	dropped atomic.Uint64

	byPath sync.Map // cancel channel of a GETATTR sent without a handle

	torn     sync.Once
	done     chan struct{}
	served   chan struct{}
	teardown chan struct{}
}

// Serve serves one guest channel. fd is a connected SOCK_SEQPACKET socket
// (vsock or unix); Serve takes ownership of it and switches it to blocking
// mode, so the caller must not use it or anything sharing its file
// description again. Serve returns once the guest's INIT is answered, and
// the session then runs until the channel closes or Close is called. ctx
// bounds only the wait for INIT.
func (h *Hub) Serve(ctx context.Context, fd int, opts Options) (*Session, error) {
	s, err := h.newSession(fd, opts)
	if err != nil {
		unix.Close(fd)
		return nil, err
	}

	// fuse.NewServer reads and answers INIT synchronously. A guest that
	// never sends it would block us forever, so wait in a goroutine and
	// shut the socket down when ctx ends: the blocked read then sees EOF.
	type result struct {
		srv *fuse.Server
		err error
	}
	ch := make(chan result, 1)
	go func() {
		srv, err := fuse.NewServer(s.rawFS(), fmt.Sprintf("/dev/fd/%d", fd), s.mountOptions())
		ch <- result{srv, err}
	}()
	var r result
	lateInit := false
	select {
	case r = <-ch:
	case <-ctx.Done():
		s.shutdown()
		r = <-ch
		lateInit = r.err == nil
	}
	if r.err != nil {
		// NewServer closes fd itself once it owns it.
		s.closeCtl()
		unix.Close(s.rootFd)
		return nil, fmt.Errorf("nodefs: init: %w", r.err)
	}
	s.server = r.srv
	h.join(s)

	go s.notifier()
	go s.monitor()
	go func() {
		s.server.Serve()
		close(s.served)
		s.tearDown()
		// Only now is no handler running, so the root fd can no longer be
		// in use by a resolve: closing it earlier could hand its number to
		// another open and point a resolve somewhere else.
		unix.Close(s.rootFd)
		close(s.done)
	}()
	if lateInit {
		// INIT raced ctx: the socket is already shut down, so this session
		// ends at once; run it down through the normal path.
		s.Close()
		return nil, fmt.Errorf("nodefs: init: %w", ctx.Err())
	}
	return s, nil
}

func (h *Hub) newSession(fd int, opts Options) (*Session, error) {
	if opts.Root == "" || !filepath.IsAbs(opts.Root) {
		return nil, fmt.Errorf("nodefs: root %q must be an absolute path", opts.Root)
	}
	if opts.EntryTimeout == 0 {
		opts.EntryTimeout = time.Second
	}
	if opts.DirAttrTimeout == 0 {
		opts.DirAttrTimeout = time.Second
	}
	if opts.Logger == nil {
		opts.Logger = log.New(io.Discard, "", 0)
	}
	sub, err := cleanSubdir(opts.Subdir)
	if err != nil {
		return nil, err
	}

	// go-fuse reads with plain read(2) on a thread and treats EAGAIN as a
	// dead channel, so the socket must block. A socket from Go's net
	// package is non-blocking; that is why ownership moves to us.
	if err := unix.SetNonblock(fd, false); err != nil {
		return nil, fmt.Errorf("nodefs: channel fd: %w", err)
	}
	if typ, err := unix.GetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_TYPE); err != nil || typ != unix.SOCK_SEQPACKET {
		return nil, fmt.Errorf("nodefs: channel fd is not a SOCK_SEQPACKET socket")
	}
	growSocketBuffers(fd)

	base, err := unix.Open(opts.Root, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, fmt.Errorf("nodefs: open root: %w", err)
	}
	rootFd := base
	if sub != "" {
		rootFd, err = unix.Openat2(base, sub, &unix.OpenHow{
			Flags:   unix.O_PATH | unix.O_DIRECTORY | unix.O_CLOEXEC | unix.O_NOFOLLOW,
			Resolve: resolveFlags,
		})
		unix.Close(base)
		if err != nil {
			return nil, fmt.Errorf("nodefs: open subdir %q: %w", sub, err)
		}
	}
	var st unix.Stat_t
	if err := unix.Fstat(rootFd, &st); err != nil {
		unix.Close(rootFd)
		return nil, fmt.Errorf("nodefs: stat root: %w", err)
	}
	ctl, err := unix.FcntlInt(uintptr(fd), unix.F_DUPFD_CLOEXEC, 0)
	if err != nil {
		unix.Close(rootFd)
		return nil, fmt.Errorf("nodefs: dup channel: %w", err)
	}

	s := &Session{
		hub:      h,
		groupKey: filepath.Clean(opts.Root),
		opts:     opts,
		subdir:   sub,
		rootFd:   rootFd,
		rootDev:  st.Dev,
		ctl:      ctl,
		files:    make(map[*file]struct{}),
		events:   make(chan event, 4096),
		done:     make(chan struct{}),
		served:   make(chan struct{}),
		teardown: make(chan struct{}),
	}
	s.root = &node{s: s}
	return s, nil
}

func (s *Session) rawFS() fuse.RawFileSystem {
	return &rawFS{s: s, RawFileSystem: fs.NewNodeFS(s.root, &fs.Options{
		// Timeouts are set per reply (files 0, directories DirAttrTimeout),
		// so the bridge's global defaults stay nil: it only fills in a
		// timeout a reply left at zero, which is exactly the file case.
		Logger: s.opts.Logger,
	})}
}

// rawFS is go-fuse's bridge with one correction. For a GETATTR without a
// file handle the bridge substitutes any handle the guest has open on the
// node. The kernel sends no handle for stat(2) and fstat(2) alike, and a
// guest's own just-closed handle is still open here (RELEASE is sent
// asynchronously), so a stat of a file another guest had just deleted
// would fstat the unlinked inode and succeed. GETATTRs sent without a
// handle are marked, and the node answers them by path first (see
// node.Getattr).
type rawFS struct {
	fuse.RawFileSystem
	s *Session
}

func (r *rawFS) GetAttr(cancel <-chan struct{}, in *fuse.GetAttrIn, out *fuse.AttrOut) fuse.Status {
	if in.Flags()&fuse.FUSE_GETATTR_FH == 0 {
		r.s.byPath.Store(cancel, struct{}{})
		defer r.s.byPath.Delete(cancel)
	}
	return r.RawFileSystem.GetAttr(cancel, in, out)
}

// getattrByPath says whether the GETATTR running under ctx came without a
// file handle from the kernel (see rawFS).
func (s *Session) getattrByPath(ctx context.Context) bool {
	fc, ok := ctx.(*fuse.Context)
	if !ok {
		return false
	}
	_, by := s.byPath.Load(fc.Cancel)
	return by
}

func (s *Session) mountOptions() *fuse.MountOptions {
	return &fuse.MountOptions{
		MaxWrite:      MaxWrite,
		MaxBackground: 64,
		Name:          "nodefs",
		FsName:        "nodefs",
		// Locks are the point of a shared file system: forward flock and
		// fcntl to us, where they become host locks on the host fd and so
		// conflict across guests.
		EnableLocks: true,
		// Splice moves READ data through a pipe into the fd, which assumes
		// /dev/fuse; on a seqpacket socket it could split one reply into
		// several messages.
		DisableSplice: true,
		// No AUTO_INVAL_DATA: with file attrs never cached it makes the
		// kernel send a GETATTR before every read(2) (measured: a 1 MiB
		// read went from 8 ms to under 1 ms without it). It is not needed
		// for close-to-open: every open drops the page cache, a read past
		// the cached size refreshes it, and a short READ shrinks it. Pages
		// of a file another guest keeps open are dropped by our explicit
		// FUSE_NOTIFY_INVAL_INODE instead.
		ExplicitDataCacheControl: true,
		// Passthrough registers backing fds with an ioctl on /dev/fuse,
		// which a socket does not have. Writeback caching would let a
		// guest pick O_APPEND offsets from its own cached size.
		DisabledCapabilities: fuse.CAP_PASSTHROUGH | fuse.CAP_WRITEBACK_CACHE,
		Logger:               s.opts.Logger,
		Debug:                s.opts.Debug,
	}
}

// Close ends the session: the guest sees its channel close (its relay
// aborts the FUSE connection, so callers get ENOTCONN, never a hang), and
// every host fd and lock the guest held is released.
func (s *Session) Close() error {
	s.shutdown()
	s.tearDown()
	return nil
}

// Done is closed once the session has stopped serving.
func (s *Session) Done() <-chan struct{} { return s.done }

// Dropped is how many invalidations this session's guest missed because
// its queue was full (a paused or wedged guest). The guest's caches still
// expire (EntryTimeout, DirAttrTimeout) and stale nodes answer ESTALE.
func (s *Session) Dropped() uint64 { return s.dropped.Load() }

func (s *Session) shutdown() {
	s.ctlMu.Lock()
	defer s.ctlMu.Unlock()
	if !s.ctlClosed {
		unix.Shutdown(s.ctl, unix.SHUT_RDWR)
	}
}

func (s *Session) closeCtl() {
	s.ctlMu.Lock()
	defer s.ctlMu.Unlock()
	if !s.ctlClosed {
		s.ctlClosed = true
		unix.Close(s.ctl)
	}
}

// monitor notices the guest going away. go-fuse's Serve only returns when
// every handler has returned, and a handler blocked in F_SETLKW waits for a
// lock that may be held by another fd of the same dead guest, which only
// our teardown closes. So hangup is detected here, independently of Serve.
func (s *Session) monitor() {
	fds := []unix.PollFd{{Fd: int32(s.ctl), Events: unix.POLLRDHUP}}
	for {
		_, err := unix.Poll(fds, -1)
		if err == unix.EINTR {
			continue
		}
		if err != nil || fds[0].Revents&(unix.POLLRDHUP|unix.POLLHUP|unix.POLLERR|unix.POLLNVAL) != 0 {
			break
		}
	}
	s.shutdown()
	s.tearDown()
}

// tearDown releases what the guest held: its open host fds (and with them
// its flock and OFD locks) and its place in the group. It runs once,
// whichever of hangup, Close or the end of Serve comes first.
func (s *Session) tearDown() {
	s.torn.Do(func() {
		s.hub.leave(s)
		close(s.teardown)
		s.filesMu.Lock()
		files := s.files
		s.files = nil
		s.filesMu.Unlock()
		for f := range files {
			f.close()
		}
		go func() {
			<-s.served
			s.closeCtl()
		}()
	})
}

func (h *Hub) join(s *Session) {
	h.mu.Lock()
	g := h.groups[s.groupKey]
	if g == nil {
		g = &group{sessions: make(map[*Session]struct{})}
		h.groups[s.groupKey] = g
	}
	g.mu.Lock()
	g.sessions[s] = struct{}{}
	g.mu.Unlock()
	s.group = g
	h.mu.Unlock()
}

func (h *Hub) leave(s *Session) {
	h.mu.Lock()
	defer h.mu.Unlock()
	g := s.group
	if g == nil {
		return
	}
	g.mu.Lock()
	delete(g.sessions, s)
	empty := len(g.sessions) == 0
	g.mu.Unlock()
	if empty && h.groups[s.groupKey] == g {
		delete(h.groups, s.groupKey)
	}
}

func (s *Session) addFile(f *file) bool {
	s.filesMu.Lock()
	defer s.filesMu.Unlock()
	if s.files == nil {
		return false // torn down while the open was in flight
	}
	s.files[f] = struct{}{}
	return true
}

func (s *Session) removeFile(f *file) {
	s.filesMu.Lock()
	defer s.filesMu.Unlock()
	if s.files != nil {
		delete(s.files, f)
	}
}

// cleanSubdir checks a subdir is relative and stays below the root before
// anything is opened. openat2(RESOLVE_BENEATH) would refuse an escape
// anyway; this turns the mistake into a clear error.
func cleanSubdir(sub string) (string, error) {
	if sub == "" {
		return "", nil
	}
	if path.IsAbs(sub) {
		return "", fmt.Errorf("nodefs: subdir %q must be relative", sub)
	}
	c := path.Clean(sub)
	if c == "." {
		return "", nil
	}
	if c == ".." || strings.HasPrefix(c, "../") {
		return "", fmt.Errorf("nodefs: subdir %q leaves the root", sub)
	}
	return c, nil
}

// growSocketBuffers makes room for many messages in flight. A unix
// seqpacket message must also fit the send buffer whole. Root may exceed
// wmem_max with the FORCE variants; failure only costs throughput.
func growSocketBuffers(fd int) {
	const want = 4 << 20
	if unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_SNDBUFFORCE, want) != nil {
		unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_SNDBUF, want)
	}
	if unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_RCVBUFFORCE, want) != nil {
		unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_RCVBUF, want)
	}
}
