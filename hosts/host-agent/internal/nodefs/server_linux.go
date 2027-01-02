package nodefs

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log"
	"maps"
	"net"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefswire"
	"golang.org/x/sys/unix"
)

// MaxWrite is the largest WRITE payload (and READ reply) a session
// negotiates with a relay that does not offer nodefswire.FeatureBigIO. It
// bounds the messages on the session's internal seqpacket pair to go-fuse,
// whose send buffer must hold one whole. Such a relay sizes its buffers from
// the same number.
const MaxWrite = 128 << 10

// bufSize holds any FUSE message either way of a MaxWrite session: a WRITE
// request or READ reply (headers plus MaxWrite) with room to spare.
const bufSize = MaxWrite + 64<<10

// bigBufSize holds any FUSE message of a big-I/O session (BigIO payloads).
const bigBufSize = nodefswire.BigIO + 64<<10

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
	// Logger receives go-fuse's diagnostics and session events. Nil
	// discards them.
	Logger *log.Logger
	// Debug logs every FUSE request and reply to Logger.
	Debug bool
}

// Attachment is one share a peer may mount: what its HELLO names by ID.
type Attachment struct {
	ID string
	Options
}

// Authorizer returns the attachments a peer may use. The peer label is
// whatever the caller of ServeConn says the connection is (in production,
// the per-sandbox listener it arrived on, e.g. the jail's vsock socket
// path), never something the guest sends. It is asked on every HELLO, so a
// revoked attachment cannot be resumed either.
type Authorizer func(peer string) ([]Attachment, error)

// Config is how a Hub serves.
type Config struct {
	// Authorize decides which attachments a peer may use. Nil refuses all.
	Authorize Authorizer
	// Linger is how long a session whose connection was lost keeps
	// everything it holds (host fds, locks, files a peer deleted while this
	// guest had them open) waiting for the guest to reconnect. After that
	// it goes dormant: its host fds are closed, which releases its locks,
	// and its open files are reopened by path on their next use. Zero means
	// one minute.
	Linger time.Duration
	// DormantTTL is how long a dormant session may still be resumed. After
	// that it is gone, and a guest that comes back is refused (its relay
	// aborts the mount). Zero means 24 hours.
	DormantTTL time.Duration
	// MaxInFlight bounds the requests of one session being served at once,
	// so one guest cannot take every server thread from the others on the
	// same root. Zero means 64. Requests waiting for a lock do not count.
	MaxInFlight int
	// MaxLockWaits bounds the requests waiting for a lock on this host, each
	// of which takes a thread, and MaxLockWaitsPerPeer those of one guest:
	// more get ENOLCK at once. Zero means 4096 and 256.
	MaxLockWaits, MaxLockWaitsPerPeer int
	// MaxQueued bounds the bytes of requests a session holds beyond
	// MaxInFlight; past it the server stops reading that guest. Zero means
	// 8 MiB.
	MaxQueued int
	// MaxRetained bounds the bytes of replies a session keeps for its
	// guest to acknowledge (the buffers they hold, which a resume
	// resends). A correct relay acknowledges within a millisecond; a guest
	// that does not would grow the server's memory, which every volume on
	// the host shares, so past it the session ends. Zero means 256 MiB.
	MaxRetained int
	// MaxRetainedPerPeer bounds the bytes of unacknowledged replies one
	// peer's sessions keep together: MaxRetained alone lets a guest hold
	// MaxSessionsPerPeer times it. Past it, the peer's session keeping the
	// most ends; its other sessions and other guests go on. Zero means 1 GiB.
	MaxRetainedPerPeer int
	// HandshakeTimeout bounds the wait for HELLO and for INIT. Zero means
	// 10 seconds.
	HandshakeTimeout time.Duration
	// MaxHandlesPerPeer bounds the files and directory streams one peer's
	// sessions hold open at once; past it OPEN, CREATE and OPENDIR answer
	// EMFILE. Each holds a host fd in this process, whose fd limit every
	// guest on the host shares: without a bound one guest opening files
	// until it runs out of its own limit takes the host's. Zero means 16384.
	MaxHandlesPerPeer int
	// MaxSessionsPerPeer bounds the sessions one peer holds (attached,
	// waiting or dormant). A dormant session keeps its root fd and its
	// socket pair for DormantTTL, so a guest that connects and drops in a
	// loop would otherwise pile them up. A new session past the bound
	// ends the peer's oldest detached one, or is refused if all are
	// attached. Zero means 64.
	MaxSessionsPerPeer int
}

// Hub serves guest channels and groups the sessions that serve the same
// roots, so a change made through one session can invalidate what the
// others' guests cache.
type Hub struct {
	cfg Config

	mu       sync.Mutex
	groups   map[string]*group
	sessions map[uint64]*Session
	// alias: a root path -> the share root it names; served: a share root
	// -> the path it is served from, when another (Reroot, reroot_linux.go).
	alias  map[string]string
	served map[string]string
	// moving: a share root -> the gate of the Reroot moving its sessions'
	// files (a session that starts meanwhile waits behind it too)
	moving map[string]*rerootGate
	// rerootMu orders Reroots.
	rerootMu sync.Mutex

	obs observed // observe_linux.go

	// handles: peer -> *atomic.Int64, the files and directory streams its
	// sessions hold (Config.MaxHandlesPerPeer)
	handles sync.Map
	// waits: peer -> *atomic.Int64, the requests of its sessions that wait for
	// a lock (Config.MaxLockWaitsPerPeer); lockWaits is all of them
	waits     sync.Map
	lockWaits atomic.Int64
	// retained: peer -> *peerRetained, the reply bytes its sessions keep
	// unacknowledged (Config.MaxRetainedPerPeer)
	retained sync.Map

	// Directory leases (lease_linux.go): the table of each root, lease
	// ids, and the keeper that watches the host client's leases.
	lmu        sync.Mutex
	leaseTabs  map[string]*leaseTable
	leaseIDs   atomic.Uint64
	keeperOnce sync.Once
}

// peerHandles is the open-handle count of peer's sessions.
func (h *Hub) peerHandles(peer string) *atomic.Int64 { return peerCount(&h.handles, peer) }

func peerCount(m *sync.Map, peer string) *atomic.Int64 {
	if v, ok := m.Load(peer); ok {
		return v.(*atomic.Int64)
	}
	v, _ := m.LoadOrStore(peer, new(atomic.Int64))
	return v.(*atomic.Int64)
}

// peerRetained is what one peer's sessions keep unacknowledged together.
type peerRetained struct {
	bytes  atomic.Int64
	ending atomic.Bool // a session is being ended for MaxRetainedPerPeer
}

// add moves the account by n bytes and returns it (0 with none: a session
// made without a hub).
func (p *peerRetained) add(n int) int64 {
	if p == nil {
		return 0
	}
	return p.bytes.Add(int64(n))
}

// peerRetainedOf is peer's retained-reply account.
func (h *Hub) peerRetainedOf(peer string) *peerRetained {
	if v, ok := h.retained.Load(peer); ok {
		return v.(*peerRetained)
	}
	v, _ := h.retained.LoadOrStore(peer, new(peerRetained))
	return v.(*peerRetained)
}

// endBiggestRetainer ends the session of peer that keeps the most reply
// bytes unacknowledged: the peer is over Config.MaxRetainedPerPeer.
func (h *Hub) endBiggestRetainer(peer string) {
	if h.peerRetainedOf(peer).bytes.Load() <= int64(h.cfg.MaxRetainedPerPeer) {
		return // a session ended meanwhile
	}
	h.mu.Lock()
	var victim *Session
	most := 0
	for _, s := range h.sessions {
		if s.peer != peer {
			continue
		}
		s.ch.rmu.Lock()
		n := s.ch.retainedBytes
		s.ch.rmu.Unlock()
		if n > most {
			victim, most = s, n
		}
	}
	h.mu.Unlock()
	if victim == nil {
		return
	}
	victim.ch.overRetained.Store(true)
	victim.opts.Logger.Printf("nodefs: session %x: its guest's sessions left more than %d bytes of replies unacknowledged (%d in this one); ending the session", victim.id, h.cfg.MaxRetainedPerPeer, most)
	victim.end(nodefswire.RejectClosed, "too many unacknowledged replies")
}

// NewHub returns an empty Hub.
func NewHub(cfg Config) *Hub {
	if cfg.Linger <= 0 {
		cfg.Linger = time.Minute
	}
	if cfg.DormantTTL <= 0 {
		cfg.DormantTTL = 24 * time.Hour
	}
	if cfg.MaxInFlight <= 0 {
		cfg.MaxInFlight = 64
	}
	if cfg.MaxLockWaits <= 0 {
		cfg.MaxLockWaits = 4096
	}
	if cfg.MaxLockWaitsPerPeer <= 0 {
		cfg.MaxLockWaitsPerPeer = 256
	}
	if cfg.MaxQueued <= 0 {
		cfg.MaxQueued = 8 << 20
	}
	if cfg.MaxRetained <= 0 {
		cfg.MaxRetained = 256 << 20
	}
	if cfg.MaxRetainedPerPeer <= 0 {
		cfg.MaxRetainedPerPeer = 1 << 30
	}
	if cfg.HandshakeTimeout <= 0 {
		cfg.HandshakeTimeout = 10 * time.Second
	}
	if cfg.MaxHandlesPerPeer <= 0 {
		cfg.MaxHandlesPerPeer = 16384
	}
	if cfg.MaxSessionsPerPeer <= 0 {
		cfg.MaxSessionsPerPeer = 64
	}
	return &Hub{cfg: cfg, groups: make(map[string]*group), sessions: make(map[uint64]*Session),
		alias: make(map[string]string), served: make(map[string]string), moving: make(map[string]*rerootGate)}
}

// group is the live sessions of one Root.
type group struct {
	mu       sync.RWMutex
	sessions map[*Session]struct{}
}

// Session is one guest mount being served. It outlives connections: a
// guest that reconnects within Linger (or DormantTTL) resumes it, with the
// same nodes and handles its kernel knows.
type Session struct {
	hub      *Hub
	group    *group
	groupKey string
	opts     Options
	subdir   string // cleaned Subdir, "" for the whole root
	// maxIO is the session's max_write and largest READ: MaxWrite, or
	// nodefswire.BigIO for a relay that offers it. Set before INIT.
	maxIO int

	id       uint64
	token    nodefswire.Token
	peer     string
	attachID string
	born     time.Time
	// handles counts the open files and directory streams of every
	// session of peer (Hub.peerHandles), this one's included.
	handles *atomic.Int64

	// rootp is the O_PATH directory fd of Root/Subdir and its st_dev
	// (lookups never cross a mount), swapped by a Reroot; rootMu orders a
	// swap with the session's end (rootClosed).
	rootp      atomic.Pointer[rootRef]
	rootMu     sync.Mutex
	rootClosed bool
	// moving is set while a Reroot moves this session's files onto its new
	// root: ops that resolve from the root wait for it (rerootGate).
	moving atomic.Pointer[rerootGate]
	root   *node

	server *fuse.Server
	ch     channel

	filesMu sync.Mutex
	files   map[*file]struct{}      // nil once torn down
	dirs    map[*dirStream]struct{} // nil once torn down

	// lockMu guards what is known of the guest's locks, and is held for no I/O:
	// away are the files that wait for theirs, asleep says that the guest is
	// away itself (regain_linux.go).
	lockMu sync.Mutex
	away   map[*awaySet]struct{}
	asleep bool

	events  chan event
	evSeq   atomic.Uint64 // the last number enqueue gave an event
	dropped atomic.Uint64
	notes   notes // what the guest's kernel has done of what was sent (confirm_linux.go)

	byPath  sync.Map // cancel channel of a GETATTR sent without a handle
	dirOpen sync.Map // cancel channel of an OPENDIR -> *uint32 open flags
	// staleArms: guest thread id -> staleArm, the last ESTALE it got for a
	// replaced file (secondStale)
	staleArms sync.Map
	// stalePaths: path -> time of the last ESTALE for a replaced file there
	// (secondStale)
	stalePaths sync.Map
	// staleLog*: noteStale's rate limit
	staleLogSec     atomic.Int64
	staleLogN       atomic.Int64
	staleLogDropped atomic.Int64

	// fileAttr is how long the guest may cache a file's attributes, in
	// nanoseconds (attr_linux.go): fileAttrTimeout if its relay delivers
	// attribute invalidations in order, else 0. Set at every HELLO.
	fileAttr atomic.Int64
	// storeOK: the guest's relay writes a FUSE_NOTIFY_STORE in line
	// (store_linux.go); stores counts the ones sent. Set at every HELLO.
	storeOK atomic.Bool
	stores  atomic.Uint64

	// What the guest may hold of its files' attributes (attr_linux.go
	// sentAttrs): the record by FUSE node id, the numbering of requests
	// answering with attributes, whether a READDIRPLUS was answered (its
	// entries are not recorded, so no open trusts the record after one),
	// the node id of each OPEN being served (by cancel channel), how many
	// opens kept the guest's attributes, and how many replies were found
	// stale after one did.
	sentMu    sync.Mutex
	sent      map[uint64]sentAttrs
	attrSeq   atomic.Uint64
	plusSeen  atomic.Bool
	openID    sync.Map
	locking   sync.Map // cancel channel of a SETLK or SETLKW -> *lockGrant
	attrSkips atomic.Uint64
	attrStale atomic.Uint64

	// Directory leases (lease_linux.go): whether the relay takes them, the
	// root's table, this session's leases by id and by FUSE node id, the
	// directories its MKDIRs made (by cancel channel, for the grant), and
	// counts.
	leaseOK         atomic.Bool
	namesOK         atomic.Bool // grants may list names (FeatureLeaseNames)
	behindOK        atomic.Bool // FLUSHes may be answered by the relay (FeatureFlushBehind)
	lt              atomic.Pointer[leaseTable]
	noKeeper        bool // the session is over (keepers.mu)
	leaseMu         sync.Mutex
	leases          map[uint64]*dirLease
	leaseByNode     map[uint64]*dirLease
	mkdirs          sync.Map
	misses          sync.Map // LOOKUPs that found nothing, by cancel channel: the directory (grantDir)
	leaseGrants     atomic.Uint64
	leaseRevokes    atomic.Uint64
	leaseTimeouts   atomic.Uint64
	leaseListed     atomic.Uint64
	behindPublishes atomic.Uint64
	noGrant         atomic.Int64  // no lease before then (unix ns): an answered close failed (behindFailed)
	renewSlots      chan struct{} // NoteRenews being answered (maxRenews)

	torn     sync.Once
	done     chan struct{}
	served   chan struct{}
	teardown chan struct{}
}

// ErrUnauthorized is a HELLO for an attachment the peer may not use.
var ErrUnauthorized = errors.New("nodefs: attachment not allowed for this peer")

// ErrUnknownSession is a resume of a session the hub does not have.
var ErrUnknownSession = errors.New("nodefs: unknown session")

// Serve accepts connections from ln until it fails, serving each as a
// channel from peer (one listener per sandbox: the listener is the peer's
// identity).
func (h *Hub) Serve(ln net.Listener, peer string) error {
	for {
		c, err := ln.Accept()
		if err != nil {
			return err
		}
		go h.ServeConn(context.Background(), c, peer)
	}
}

// ServeConn serves one connection from peer: it reads the HELLO, checks it
// against the authorizer, and opens a new session or resumes the one the
// HELLO names. It takes ownership of conn and returns once the session is
// attached; the session then runs until it is closed or expires. ctx bounds
// only the handshake.
func (h *Hub) ServeConn(ctx context.Context, conn net.Conn, peer string) (*Session, error) {
	deadline := time.Now().Add(h.cfg.HandshakeTimeout)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	conn.SetDeadline(deadline)
	stop := context.AfterFunc(ctx, func() { conn.SetDeadline(time.Now()) })
	buf := make([]byte, nodefswire.MaxPayload)
	hd, p, err := nodefswire.ReadFrame(conn, buf)
	stop()
	if err == nil && hd.Type != nodefswire.Hello {
		err = nodefswire.ErrMalformed
	}
	var hello nodefswire.HelloMsg
	if err == nil {
		hello, err = nodefswire.DecodeHello(p)
	}
	if err != nil {
		code := nodefswire.RejectMalformed
		if errors.Is(err, nodefswire.ErrVersion) {
			code = nodefswire.RejectVersion
		}
		reject(conn, code, err.Error())
		return nil, fmt.Errorf("nodefs: hello: %w", err)
	}
	conn.SetDeadline(time.Time{})

	att, err := h.authorize(peer, hello.Attachment)
	if err != nil {
		reject(conn, nodefswire.RejectUnauthorized, "")
		return nil, err
	}

	if hello.Session != 0 {
		h.mu.Lock()
		s := h.sessions[hello.Session]
		// A grant may name its root by the path it was served from before
		// a Reroot or by the one it is served from now: the same share.
		att.Options.Root = h.canonLocked(att.Options.Root)
		h.mu.Unlock()
		// One answer for every mismatch: a guest learns nothing about
		// sessions that are not its own.
		if s == nil || s.peer != peer || s.attachID != att.ID || !s.token.Equal(hello.Token) {
			reject(conn, nodefswire.RejectUnknownSession, "")
			return nil, ErrUnknownSession
		}
		if !sameShare(s.opts, att.Options) {
			// The attachment changed under the session (made read-only,
			// another subdir): what the guest holds is no longer what it
			// may have.
			s.end(nodefswire.RejectUnauthorized, "attachment changed")
			reject(conn, nodefswire.RejectUnauthorized, "attachment changed")
			return nil, ErrUnauthorized
		}
		s.setFeatures(hello.Features)
		if err := s.attach(conn, hello.Recv, true); err != nil {
			return nil, err
		}
		return s, nil
	}

	s, err := h.newSession(att, peer, hello.Features&nodefswire.FeatureBigIO != 0)
	if err != nil {
		reject(conn, nodefswire.RejectUnauthorized, err.Error())
		return nil, err
	}
	s.setFeatures(hello.Features)
	if err := s.attach(conn, 0, false); err != nil {
		s.end(nodefswire.RejectClosed, "")
		return nil, err
	}
	go s.start()
	return s, nil
}

func (h *Hub) authorize(peer, id string) (Attachment, error) {
	if h.cfg.Authorize == nil {
		return Attachment{}, ErrUnauthorized
	}
	atts, err := h.cfg.Authorize(peer)
	if err != nil {
		return Attachment{}, fmt.Errorf("nodefs: authorize %q: %w", peer, err)
	}
	for _, a := range atts {
		if a.ID == id {
			return a, nil
		}
	}
	return Attachment{}, ErrUnauthorized
}

// sameShare says two attachments serve the same files the same way.
func sameShare(a, b Options) bool {
	sa, _ := cleanSubdir(a.Subdir)
	sb, _ := cleanSubdir(b.Subdir)
	return filepath.Clean(a.Root) == filepath.Clean(b.Root) && sa == sb && a.ReadOnly == b.ReadOnly
}

func reject(conn net.Conn, code nodefswire.RejectCode, msg string) {
	conn.SetWriteDeadline(time.Now().Add(time.Second))
	conn.Write(nodefswire.AppendFrame(nil, nodefswire.Reject, 0, 0, nodefswire.EncodeReject(code, msg)))
	conn.Close()
}

// newSession opens a session; bigIO: the relay offers nodefswire.FeatureBigIO.
func (h *Hub) newSession(att Attachment, peer string, bigIO bool) (*Session, error) {
	opts := att.Options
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
	if err := h.makeRoomFor(peer); err != nil {
		return nil, err
	}

	// A root moved by a Reroot is served from where it went; the session
	// keeps the root its grant names as its share's identity.
	h.mu.Lock()
	key := h.canonLocked(opts.Root)
	servedAt := h.servedLocked(key)
	h.mu.Unlock()
	opts.Root = key
	rootFd, rootDev, err := openRoot(servedAt, sub)
	if err != nil && errors.Is(err, unix.ENOENT) && sub != "" && !opts.ReadOnly {
		// A writable mount of a folder that does not exist yet starts it
		// empty, as a block volume's sub_path mount does.
		if merr := mkdirBeneath(servedAt, sub); merr != nil {
			return nil, merr
		}
		rootFd, rootDev, err = openRoot(servedAt, sub)
	}
	if err != nil {
		return nil, err
	}
	// go-fuse speaks to a SOCK_SEQPACKET pair, one FUSE message per socket
	// message, exactly as on P0's seqpacket channel; the session's
	// channel (channel_linux.go) moves messages between it and the stream.
	pair, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_SEQPACKET|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		unix.Close(rootFd)
		return nil, fmt.Errorf("nodefs: socketpair: %w", err)
	}
	askFd, err := unix.FcntlInt(uintptr(pair[0]), unix.F_DUPFD_CLOEXEC, 0)
	if err != nil {
		unix.Close(rootFd)
		unix.Close(pair[0])
		unix.Close(pair[1])
		return nil, fmt.Errorf("nodefs: dup: %w", err)
	}
	bigOK := growSocketBuffers(pair[0])
	bigOK = growSocketBuffers(pair[1]) && bigOK

	s := &Session{
		hub:      h,
		groupKey: key,
		opts:     opts,
		subdir:   sub,
		peer:     peer,
		attachID: att.ID,
		born:     time.Now(),
		handles:  h.peerHandles(peer),
		files:    make(map[*file]struct{}),
		away:     make(map[*awaySet]struct{}),
		dirs:     make(map[*dirStream]struct{}),
		events:   make(chan event, 4096),
		done:     make(chan struct{}),
		served:   make(chan struct{}),
		teardown: make(chan struct{}),

		leases:      map[uint64]*dirLease{},
		leaseByNode: map[uint64]*dirLease{},
		renewSlots:  make(chan struct{}, maxRenews),
	}
	s.ch.peerRetained = h.peerRetainedOf(peer)
	s.rootp.Store(newRootRef(rootFd, rootDev))
	s.root = &node{s: s}
	// The transfer size is fixed for the session's life (INIT is answered
	// once, and a resume keeps it), before the channel's goroutines start.
	s.maxIO = MaxWrite
	if bigIO && bigOK {
		s.maxIO = nodefswire.BigIO
	}
	s.ch.askFd = askFd
	s.ch.init(s, pair[0], pair[1])
	rand.Read(s.token[:])

	h.mu.Lock()
	for s.id == 0 || h.sessions[s.id] != nil {
		var b [8]byte
		rand.Read(b[:])
		s.id = binary.LittleEndian.Uint64(b[:])
	}
	h.sessions[s.id] = s
	now := h.servedLocked(key)
	if g := h.moving[key]; g != nil {
		s.moving.Store(g)
	}
	h.mu.Unlock()
	if now != servedAt {
		// Rerooted while this session opened its root: no op has run on it
		// yet, so it simply takes the new one.
		if fd, dev, err := openRoot(now, sub); err == nil {
			s.rootp.Swap(newRootRef(fd, dev)).put()
		}
	}
	return s, nil
}

// start answers the guest's INIT and serves the session. fuse.NewServer
// reads and answers INIT synchronously; a guest that never sends it ends
// the session after HandshakeTimeout.
func (s *Session) start() {
	type result struct {
		srv *fuse.Server
		err error
	}
	ch := make(chan result, 1)
	go func() {
		srv, err := fuse.NewServer(s.rawFS(), fmt.Sprintf("/dev/fd/%d", s.ch.fuseFd), s.mountOptions())
		ch <- result{srv, err}
	}()
	var r result
	select {
	case r = <-ch:
	case <-time.After(s.hub.cfg.HandshakeTimeout):
		s.end(nodefswire.RejectMalformed, "no INIT")
		r = <-ch
		if r.err == nil {
			r.err = errors.New("no INIT")
		}
	case <-s.teardown:
		r = <-ch
		if r.err == nil {
			r.err = errors.New("closed before INIT")
		}
	}
	if r.err != nil {
		// NewServer closes the fd itself once it owns it.
		s.opts.Logger.Printf("nodefs: session %x: init: %v", s.id, r.err)
		s.end(nodefswire.RejectClosed, "init failed")
		close(s.served)
		s.ch.noQuestions()
		s.closeRoot()
		close(s.done)
		return
	}
	s.server = r.srv
	s.hub.join(s)

	go s.notifier()
	s.server.Serve()
	close(s.served)
	s.ch.noQuestions()
	s.tearDown()
	// Only now is no handler running, so the root fd can no longer be in
	// use by a resolve: closing it earlier could hand its number to another
	// open and point a resolve somewhere else.
	s.closeRoot()
	close(s.done)
}

func (s *Session) rawFS() fuse.RawFileSystem {
	return &rawFS{s: s, RawFileSystem: fs.NewNodeFS(s.root, &fs.Options{
		// Mode 000 is explicit. The bridge otherwise replaces it with 0644/0755.
		NullPermissions: true,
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
	start := r.s.attrStart()
	st := r.RawFileSystem.GetAttr(cancel, in, out)
	if st == fuse.OK && r.s.noteAttrs(in.NodeId, &out.Attr, start) {
		r.s.staleAttrs(in.NodeId)
	}
	return st
}

// The requests below answer with a file's attributes: each is numbered
// before it reads them, and its reply is recorded before it is sent
// (attr_linux.go sentAttrs).

func (r *rawFS) entry(start uint64, st fuse.Status, out *fuse.EntryOut) fuse.Status {
	if st == fuse.OK && r.s.noteAttrs(out.NodeId, &out.Attr, start) {
		r.s.staleAttrs(out.NodeId)
	}
	return st
}

func (r *rawFS) Lookup(cancel <-chan struct{}, h *fuse.InHeader, name string, out *fuse.EntryOut) fuse.Status {
	start := r.s.attrStart()
	st := r.entry(start, r.RawFileSystem.Lookup(cancel, h, name, out), out)
	if n, ok := r.s.misses.LoadAndDelete(cancel); ok {
		// The grant goes out ahead of this reply (lease_linux.go).
		r.s.grantDir(h.Unique, h.NodeId, n.(*node))
	}
	return st
}

func (r *rawFS) Unlink(cancel <-chan struct{}, h *fuse.InHeader, name string) fuse.Status {
	st := r.RawFileSystem.Unlink(cancel, h, name)
	if n, ok := r.s.misses.LoadAndDelete(cancel); ok {
		r.s.grantDir(h.Unique, h.NodeId, n.(*node))
	}
	return st
}

func (r *rawFS) Rmdir(cancel <-chan struct{}, h *fuse.InHeader, name string) fuse.Status {
	st := r.RawFileSystem.Rmdir(cancel, h, name)
	if n, ok := r.s.misses.LoadAndDelete(cancel); ok {
		r.s.grantDir(h.Unique, h.NodeId, n.(*node))
	}
	return st
}

// Flush holds a FLUSH the relay answered itself back by
// testBehindDelay (tests).
func (r *rawFS) Flush(cancel <-chan struct{}, in *fuse.FlushIn) fuse.Status {
	if in.Unused == nodefswire.FlushBehindMark {
		if d := testBehindDelay.Load(); d > 0 {
			time.Sleep(time.Duration(d))
		}
	}
	return r.RawFileSystem.Flush(cancel, in)
}

// Read leaves go-fuse an empty reply to send, which pump swaps for the one
// with the bytes. They must not go through go-fuse's socket: the kernel
// wants most of a seqpacket message in one contiguous piece, and a host
// short of those refuses it (ENOBUFS). go-fuse only logs a reply it could
// not write, and the guest then waits for it forever, the page locked.
//
// The file is read into buf, which is page aligned as a host fd opened
// O_DIRECT needs, and copied behind the reply's header.
func (r *rawFS) Read(cancel <-chan struct{}, in *fuse.ReadIn, buf []byte) (fuse.ReadResult, fuse.Status) {
	res, st := r.RawFileSystem.Read(cancel, in, buf)
	if st != fuse.OK {
		return nil, st
	}
	defer res.Done()
	b, st := res.Bytes(buf)
	if st != fuse.OK {
		return nil, st
	}
	const hdr = nodefswire.FuseOutHeaderLen
	msg := getBuf(hdr + len(b))[:hdr+len(b)]
	copy(msg[hdr:], b)
	r.s.ch.putRead(in.Unique, msg)
	return fuse.ReadResultData(nil), fuse.OK
}

// Write gets the bytes from the channel, which kept them (channel.toFuse).
func (r *rawFS) Write(cancel <-chan struct{}, in *fuse.WriteIn, data []byte) (uint32, fuse.Status) {
	if b, ok := r.s.ch.takeWrite(in.Unique); ok {
		defer putBuf(b)
		data = b
	}
	return r.RawFileSystem.Write(cancel, in, data)
}

func (r *rawFS) Create(cancel <-chan struct{}, in *fuse.CreateIn, name string, out *fuse.CreateOut) fuse.Status {
	start := r.s.attrStart()
	return r.entry(start, r.RawFileSystem.Create(cancel, in, name, out), &out.EntryOut)
}

func (r *rawFS) Mknod(cancel <-chan struct{}, in *fuse.MknodIn, name string, out *fuse.EntryOut) fuse.Status {
	start := r.s.attrStart()
	return r.entry(start, r.RawFileSystem.Mknod(cancel, in, name, out), out)
}

func (r *rawFS) Mkdir(cancel <-chan struct{}, in *fuse.MkdirIn, name string, out *fuse.EntryOut) fuse.Status {
	start := r.s.attrStart()
	st := r.entry(start, r.RawFileSystem.Mkdir(cancel, in, name, out), out)
	if g, ok := r.s.mkdirs.LoadAndDelete(cancel); ok && st == fuse.OK {
		// The grant goes out ahead of this reply (lease_linux.go).
		r.s.grant(in.Unique, out.NodeId, g.(mkdirGrant))
	}
	return st
}

func (r *rawFS) Link(cancel <-chan struct{}, in *fuse.LinkIn, name string, out *fuse.EntryOut) fuse.Status {
	start := r.s.attrStart()
	return r.entry(start, r.RawFileSystem.Link(cancel, in, name, out), out)
}

func (r *rawFS) Symlink(cancel <-chan struct{}, h *fuse.InHeader, target, name string, out *fuse.EntryOut) fuse.Status {
	start := r.s.attrStart()
	return r.entry(start, r.RawFileSystem.Symlink(cancel, h, target, name, out), out)
}

func (r *rawFS) SetAttr(cancel <-chan struct{}, in *fuse.SetAttrIn, out *fuse.AttrOut) fuse.Status {
	start := r.s.attrStart()
	st := r.RawFileSystem.SetAttr(cancel, in, out)
	if st == fuse.OK && r.s.noteAttrs(in.NodeId, &out.Attr, start) {
		r.s.staleAttrs(in.NodeId)
	}
	return st
}

func (r *rawFS) Statx(cancel <-chan struct{}, in *fuse.StatxIn, out *fuse.StatxOut) fuse.Status {
	start := r.s.attrStart()
	st := r.RawFileSystem.Statx(cancel, in, out)
	if r.s.unknownAttrs(in.NodeId, start) {
		r.s.staleAttrs(in.NodeId)
	}
	return st
}

func (r *rawFS) ReadDirPlus(cancel <-chan struct{}, in *fuse.ReadIn, out *fuse.DirEntryList) fuse.Status {
	r.s.plusSeen.Store(true) // not offered (mountOptions); its entries are not recorded
	return r.RawFileSystem.ReadDirPlus(cancel, in, out)
}

func (r *rawFS) Forget(nodeid, nlookup uint64) {
	r.s.forgetAttrs(nodeid)
	r.s.leaseForget(nodeid)
	r.RawFileSystem.Forget(nodeid, nlookup)
}

// SetLk and SetLkw keep what they grant with the reply (lockGrant).
func (r *rawFS) SetLk(cancel <-chan struct{}, in *fuse.LkIn) fuse.Status {
	return r.setLk(cancel, in, r.RawFileSystem.SetLk)
}

func (r *rawFS) SetLkw(cancel <-chan struct{}, in *fuse.LkIn) fuse.Status {
	if in.Lk.Typ != syscall.F_UNLCK {
		over := r.s.lockWait()
		if over == nil {
			return fuse.Status(syscall.ENOLCK)
		}
		defer over()
	}
	return r.setLk(cancel, in, r.RawFileSystem.SetLkw)
}

// lockWait counts a request that may wait for a lock until over is called, or
// returns nil if the guest or the host has too many of them already.
func (s *Session) lockWait() (over func()) {
	mine, all := peerCount(&s.hub.waits, s.peer), &s.hub.lockWaits
	over = func() { mine.Add(-1); all.Add(-1) }
	m, a := mine.Add(1), all.Add(1)
	if m > int64(s.hub.cfg.MaxLockWaitsPerPeer) || a > int64(s.hub.cfg.MaxLockWaits) {
		over()
		return nil
	}
	return over
}

func (r *rawFS) setLk(cancel <-chan struct{}, in *fuse.LkIn, set func(<-chan struct{}, *fuse.LkIn) fuse.Status) fuse.Status {
	g := lockGrant{unique: in.Unique}
	r.s.locking.Store(cancel, &g)
	defer r.s.locking.Delete(cancel)
	st := set(cancel, in)
	if st == fuse.OK && g.h != nil {
		c := &r.s.ch
		c.qmu.Lock()
		c.grants[in.Unique] = &g
		c.qmu.Unlock()
	}
	return st
}

// Open makes the open's node id known to the node (openNodeID).
func (r *rawFS) Open(cancel <-chan struct{}, in *fuse.OpenIn, out *fuse.OpenOut) fuse.Status {
	r.s.openID.Store(cancel, in.NodeId)
	defer r.s.openID.Delete(cancel)
	return r.RawFileSystem.Open(cancel, in, out)
}

// OpenDir sets the reply's open flags to exactly what the node chose: the
// bridge turns FOPEN_CACHE_DIR into FOPEN_CACHE_DIR|FOPEN_KEEP_CACHE, and
// a guest whose listing changed must refill its cache, not keep it.
func (r *rawFS) OpenDir(cancel <-chan struct{}, in *fuse.OpenIn, out *fuse.OpenOut) fuse.Status {
	var flags uint32
	r.s.dirOpen.Store(cancel, &flags)
	defer r.s.dirOpen.Delete(cancel)
	st := r.RawFileSystem.OpenDir(cancel, in, out)
	if st == fuse.OK {
		out.OpenFlags = flags
	}
	return st
}

func (s *Session) setOpendirFlags(ctx context.Context, flags uint32) {
	if fc, ok := ctx.(*fuse.Context); ok {
		if p, ok := s.dirOpen.Load(fc.Cancel); ok {
			*p.(*uint32) = flags
		}
	}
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
		MaxWrite:      s.maxIO,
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
		// No READDIRPLUS. It answers each listing page with a host lookup
		// and a new inode (and a FORGET later) per entry, about 22 entries
		// per 4 KiB page instead of about 128: a 300-entry listdir took 14
		// round trips and 7 ms. What it saves is a LOOKUP per entry when
		// the guest then stats them, but file attributes are never cached
		// here, so every stat is a GETATTR anyway (ls -l of 300 entries:
		// 300 GETATTRs either way, same time).
		DisableReadDirPlus: true,
		// No AUTO_INVAL_DATA: with file attrs never cached it makes the
		// kernel send a GETATTR before every read(2) (measured: a 1 MiB
		// read went from 8 ms to under 1 ms without it). It is not needed
		// for close-to-open: every open drops the page cache, a read past
		// the cached size refreshes it, and a short READ shrinks it. Pages
		// of a file another guest keeps open are dropped by our explicit
		// FUSE_NOTIFY_INVAL_INODE too.
		//
		// Nor EXPLICIT_INVAL_DATA: without it the guest kernel drops a
		// file's pages itself when an attribute reply changes its size.
		// That is what keeps a reader with the file open from reading
		// zeros: a short READ ends inside a page, which the kernel fills
		// with zeros past the end and caches; when another writer (a
		// peer guest, or another host's client of a shared volume, which
		// no notification of ours covers) grows the file, the guest's
		// next GETATTR, up to fileAttrTimeout later, brings the new
		// size, and with that page still cached its zeros would be read
		// as the bytes written there. Our FUSE_NOTIFY_INVAL_INODE is
		// asynchronous and comes later or never; the kernel's own drop
		// happens in the syscall that learns the size, before it reads.
		//
		// Passthrough registers backing fds with an ioctl on /dev/fuse,
		// which a socket does not have. Writeback caching would let a
		// guest pick O_APPEND offsets from its own cached size.
		DisabledCapabilities: fuse.CAP_PASSTHROUGH | fuse.CAP_WRITEBACK_CACHE | fuse.CAP_AUTO_INVAL_DATA | fuse.CAP_EXPLICIT_INVAL_DATA,
		// ASYNC_DIO: an asynchronous direct I/O (io_submit, io_uring)
		// goes out as a background request and returns, so a guest
		// with 16 reads queued has 16 in flight here, not one. Without
		// it the guest kernel waits for each reply before io_submit
		// returns, and any queue depth runs as depth 1. The kernel still
		// sends a write that extends the file synchronously, and each
		// request is a pread/pwrite on the host fd, as before.
		ExtraCapabilities: fuse.CAP_ASYNC_DIO,
		Logger:            s.opts.Logger,
		Debug:             s.opts.Debug,
	}
}

// Close ends the session: the guest is told (its relay aborts the FUSE
// connection, so callers get ENOTCONN, never a hang), and every host fd
// and lock the guest held is released.
func (s *Session) Close() error {
	s.end(nodefswire.RejectClosed, "closed by the host")
	return nil
}

// Done is closed once the session has stopped serving.
func (s *Session) Done() <-chan struct{} { return s.done }

// ID is the session id the guest resumes with.
func (s *Session) ID() uint64 { return s.id }

// Dropped is how many invalidations this session's guest missed because
// its queue was full (a paused or wedged guest). The guest's caches still
// expire (EntryTimeout, DirAttrTimeout) and stale nodes answer ESTALE.
func (s *Session) Dropped() uint64 { return s.dropped.Load() }

// tearDown releases what the guest held: its open host fds (and with them
// its flock and OFD locks) and its place in the group. It runs once,
// whichever of end or the end of Serve comes first.
func (s *Session) tearDown() {
	s.torn.Do(func() {
		// its replies' bytes leave the peer's account before it leaves the
		// hub: endBiggestRetainer never sees the account over for a
		// session it can no longer find
		s.ch.releaseRetained()
		s.hub.leave(s)
		close(s.teardown)
		s.endLeases()
		s.endKeepers()
		s.filesMu.Lock()
		files, dirs := s.files, s.dirs
		s.files, s.dirs = nil, nil
		s.handles.Add(-int64(len(files) + len(dirs)))
		s.filesMu.Unlock()
		for f := range files {
			f.close()
		}
		// go-fuse closes a directory stream only on RELEASEDIR, which a
		// guest that went away never sends.
		for d := range dirs {
			d.close()
		}
	})
}

func (h *Hub) join(s *Session) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.sessions[s.id] != s {
		return // ended before INIT was answered
	}
	g := h.groups[s.groupKey]
	if g == nil {
		g = &group{sessions: make(map[*Session]struct{})}
		h.groups[s.groupKey] = g
	}
	g.mu.Lock()
	g.sessions[s] = struct{}{}
	g.mu.Unlock()
	s.group = g
}

func (h *Hub) leave(s *Session) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.sessions[s.id] == s {
		delete(h.sessions, s.id)
	}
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

// CloseAttachment ends every session peer holds on attachment id (a
// detach): its guest's mount aborts and its host fds and locks are released.
// It waits up to wait for each session to stop serving, so the root is no
// longer held open when it returns, and reports how many it ended.
func (h *Hub) CloseAttachment(peer, id string, wait time.Duration) int {
	return h.closeWhere(func(s *Session) bool { return s.peer == peer && s.attachID == id }, wait)
}

// ClosePeer ends every session of peer (its VM is gone for good: a cold
// boot or a delete, after which nothing can resume them).
func (h *Hub) ClosePeer(peer string, wait time.Duration) int {
	return h.closeWhere(func(s *Session) bool { return s.peer == peer }, wait)
}

// CloseRoot ends every session served from root, whoever holds it, so the
// file system mounted there can be unmounted. A dormant session holds its
// root open until it expires; a root about to go away must not wait for that.
func (h *Hub) CloseRoot(root string, wait time.Duration) int {
	h.mu.Lock()
	key := h.canonLocked(root)
	h.mu.Unlock()
	return h.closeWhere(func(s *Session) bool { return s.groupKey == key }, wait)
}

// CloseAll ends every session the hub holds.
func (h *Hub) CloseAll(wait time.Duration) int {
	return h.closeWhere(func(*Session) bool { return true }, wait)
}

func (h *Hub) closeWhere(match func(*Session) bool, wait time.Duration) int {
	h.mu.Lock()
	var hit []*Session
	for _, s := range h.sessions {
		if match(s) {
			hit = append(hit, s)
		}
	}
	h.mu.Unlock()
	for _, s := range hit {
		s.end(nodefswire.RejectClosed, "detached by the host")
	}
	deadline := time.After(wait)
	for _, s := range hit {
		select {
		case <-s.done:
		case <-deadline:
			return len(hit)
		}
	}
	return len(hit)
}

// Sessions is how many sessions the hub holds (attached, waiting or
// dormant).
func (h *Hub) Sessions() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.sessions)
}

// ErrTooManySessions refuses a new session of a peer that holds
// Config.MaxSessionsPerPeer sessions, every one of them attached.
var ErrTooManySessions = errors.New("nodefs: the peer holds too many sessions")

// makeRoomFor keeps peer under Config.MaxSessionsPerPeer before it opens a
// new session: past it, the peer's oldest detached session (dormant or
// waiting for its guest) ends. One still in its handshake is not taken.
func (h *Hub) makeRoomFor(peer string) error {
	for {
		h.mu.Lock()
		n := 0
		var victim *Session
		for _, s := range h.sessions {
			if s.peer != peer {
				continue
			}
			n++
			if s.Attached() || time.Since(s.born) < h.cfg.HandshakeTimeout {
				continue
			}
			if victim == nil || s.born.Before(victim.born) {
				victim = s
			}
		}
		h.mu.Unlock()
		if n < h.cfg.MaxSessionsPerPeer {
			return nil
		}
		if victim == nil {
			return ErrTooManySessions
		}
		victim.end(nodefswire.RejectClosed, "the guest holds too many sessions") // leaves h.sessions (tearDown)
	}
}

// addFile puts f in the session's table: 0, EIO (the session was torn down
// while the open was in flight) or EMFILE (the peer holds
// Config.MaxHandlesPerPeer handles).
func (s *Session) addFile(f *file) syscall.Errno {
	s.filesMu.Lock()
	defer s.filesMu.Unlock()
	if s.files == nil {
		return syscall.EIO
	}
	if !s.takeHandle() {
		return syscall.EMFILE
	}
	s.files[f] = struct{}{}
	return 0
}

// takeHandle counts one more open handle of the peer, unless it holds as
// many as it may.
func (s *Session) takeHandle() bool {
	if s.handles.Add(1) > int64(s.hub.cfg.MaxHandlesPerPeer) {
		s.handles.Add(-1)
		return false
	}
	return true
}

// handlesFull: the peer may open no more handles now.
func (s *Session) handlesFull() bool {
	return s.handles.Load() >= int64(s.hub.cfg.MaxHandlesPerPeer)
}

func (s *Session) removeFile(f *file) {
	s.filesMu.Lock()
	defer s.filesMu.Unlock()
	if _, ok := s.files[f]; ok {
		delete(s.files, f)
		s.handles.Add(-1)
	}
}

func (s *Session) addDir(d *dirStream) syscall.Errno {
	s.filesMu.Lock()
	defer s.filesMu.Unlock()
	if s.dirs == nil {
		return syscall.EIO
	}
	if !s.takeHandle() {
		return syscall.EMFILE
	}
	s.dirs[d] = struct{}{}
	return 0
}

func (s *Session) removeDir(d *dirStream) {
	s.filesMu.Lock()
	defer s.filesMu.Unlock()
	if _, ok := s.dirs[d]; ok {
		delete(s.dirs, d)
		s.handles.Add(-1)
	}
}

// testSuspendHook, when set (tests), runs before the host fds are closed.
var testSuspendHook atomic.Pointer[func()]

// suspendFiles closes the host fd of every open file (releasing its locks)
// and directory, and leaves each to be reopened by path on its next use, but one
// that a lock is for to guestIsBack. freed is called as soon as no op finds a
// host fd of before. The locks go a little later, and the fds are closed: that
// can take as long as publishing what was written.
// An op running on an old fd keeps it open until it returns (os.File defers the
// close), so no op ever lands on a reused fd number.
func (s *Session) suspendFiles(freed func()) {
	files, dirs := s.openHandles()
	s.lockMu.Lock()
	s.asleep = true
	s.lockMu.Unlock()
	plain, sets := s.takeAway(files)
	plain.end(0)
	freed()
	for _, set := range sets {
		go set.letGo()
	}
	if h := testSuspendHook.Load(); h != nil {
		(*h)()
	}
	for _, a := range plain.files {
		a.h.lf.Release(context.Background())
		a.f.gateLeave() // the guest's locks on the file are gone with the fd
	}
	for _, d := range dirs {
		d.suspend()
	}
}

// openHandles are the session's open files and directories.
func (s *Session) openHandles() (files []*file, dirs []*dirStream) {
	s.filesMu.Lock()
	defer s.filesMu.Unlock()
	return slices.Collect(maps.Keys(s.files)), slices.Collect(maps.Keys(s.dirs))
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
// wmem_max with the FORCE variants; failure only costs throughput. It says
// whether the send buffer holds a few big-I/O messages (bigBufSize): only
// then may the session negotiate nodefswire.BigIO.
func growSocketBuffers(fd int) bool {
	const want = 4 << 20
	if unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_SNDBUFFORCE, want) != nil {
		unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_SNDBUF, want)
	}
	if unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_RCVBUFFORCE, want) != nil {
		unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_RCVBUF, want)
	}
	// Linux reports twice what was set (the bookkeeping overhead).
	got, err := unix.GetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_SNDBUF)
	return err == nil && got >= 4*bigBufSize
}
