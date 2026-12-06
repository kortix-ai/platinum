package nodefs

// Directory leases (nodefswire.FeatureDirLease).
//
// Creating a file in a guest costs five round trips to the host: the
// parent's GETATTR (the guest kernel drops a directory's attributes after
// every create in it, and default_permissions needs them for the next
// one), a LOOKUP of the new name (which answers ENOENT), CREATE, WRITE and
// FLUSH. A guest that holds a lease on the directory answers the first two
// in its relay: it was told the directory was empty when it was made, it
// follows every change it makes, and nobody else changes the directory or
// the files in it while it holds the lease.
//
// Who could change it, and how each waits for the lease to end first:
//
//   - another guest of this host, through any session of the root: every
//     request that changes a directory's names or attributes, or a file's
//     attributes or bytes, calls touch on the directory (the file's parent)
//     before it does, and touch recalls a lease another session holds on
//     it: NoteRevoke, then a wait for the relay's NoteRevoked or for the
//     lease to run out (until). Renames and removals of a directory recall
//     every lease at or below it (touchTree);
//   - another host, through the shared volume's client: a lease is granted
//     only on a directory inside a subtree the host's client holds a lease
//     on at metad, and the client promises (client2 sublease.go) not to
//     release it before the term it gave last ran out, unless the hub
//     lets go first. The hub's keeper asks every keeperEvery while a guest
//     holds a lease there; once the client says "recall", the keeper
//     recalls every guest lease resting on it and then lets go. A relay's
//     lease never outlives the client's term: grants and renewals need
//     the term to last past the lease's own end;
//   - the host itself (Hub.Changed, a Reroot onto another client): they
//     recall the leases first too.
//
// A root without such a client (a local directory) grants no leases.
//
// The relay's clock bounds a lease too: LeaseTerm from when it sent the
// request the lease rests on, a MKDIR or its last NoteRenew. The hub
// counts the same term from when it received that request (later), plus
// leaseMargin, so a relay that never answers a revoke (a lost connection, a
// stuck guest) still stops before the hub moves on. A connection that
// drops ends every lease the relay holds.

import (
	"context"
	"fmt"
	"path"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefswire"
)

const (
	// leaseMargin is added to the relay's term on the hub's side: the
	// guest's clock may run a little slow.
	leaseMargin = 100 * time.Millisecond
	// keeperEvery is how often the hub asks the host client about the
	// subtrees its guests hold leases in.
	keeperEvery = 50 * time.Millisecond
	// subleaseTerm is what one "ok" from the host client is worth
	// (client2 sublease.go gives 2 s); the hub counts it from before it
	// asked, less leaseMargin.
	subleaseTerm = 2*time.Second - leaseMargin
	// maxLeases bounds the leases one session holds.
	maxLeases = 4096
	// subleaseXattr is client2.SubleaseXattr.
	subleaseXattr = "trusted.ptsfs.sublease"
)

type leaseState uint8

const (
	leasePending  leaseState = iota // registered, the grant not sent yet
	leaseGranted                    // the relay may use it
	leaseRevoking                   // NoteRevoke sent, waiting for the answer
	leaseGone
)

// dirLease is one directory leased to one session's relay.
type dirLease struct {
	id   uint64
	s    *Session
	path string // the directory's path below Options.Root
	n    *node
	node uint64 // its FUSE node id in s
	key  *subKey

	mu    sync.Mutex
	state leaseState
	until time.Time // the relay stops using it by then, whatever happens
	ref   uint64    // the outstanding NoteRevoke
	acked chan struct{}
	once  sync.Once
}

func (l *dirLease) ack() { l.once.Do(func() { close(l.acked) }) }

// subKey is a lease of the host client (client2) that guest leases rest on.
type subKey struct {
	name   string
	until  time.Time // the client keeps it at least until then
	probe  *dirLease // a lease to ask through (any of the key's)
	leases map[*dirLease]struct{}
}

// leaseTable is the leases of one root (all sessions of a group). It
// outlives the group, so a lease of a session that ended still holds
// others off until it runs out.
type leaseTable struct {
	mu     sync.Mutex
	byPath map[string]*dirLease
	keys   map[string]*subKey
	busy   map[string]int    // directories a request is changing (touch)
	trees  map[string]int    // directories a request is moving or removing (touchTree)
	n      atomic.Int64      // len(byPath)
	frozen atomic.Int32      // a Reroot is moving the root: no grants
	seqs   map[string]uint64 // the latest term the host client gave, by lease
	gone   map[string]uint64 // the terms let go of, by lease (a grant asked before is void)
	revoke atomic.Uint64     // NoteRevoke refs
}

func (h *Hub) leasesOf(key string) *leaseTable {
	h.lmu.Lock()
	defer h.lmu.Unlock()
	if h.leaseTabs == nil {
		h.leaseTabs = map[string]*leaseTable{}
	}
	t := h.leaseTabs[key]
	if t == nil {
		t = &leaseTable{byPath: map[string]*dirLease{}, keys: map[string]*subKey{},
			busy: map[string]int{}, trees: map[string]int{}, seqs: map[string]uint64{}, gone: map[string]uint64{}}
		h.leaseTabs[key] = t
	}
	return t
}

func (s *Session) leaseTab() *leaseTable {
	if t := s.lt.Load(); t != nil {
		return t
	}
	t := s.hub.leasesOf(s.groupKey)
	s.lt.Store(t)
	return t
}

func noop() {}

// touch is called before a request of s changes the names or attributes of
// the directories dirs (paths below Options.Root), or the attributes or
// bytes of a file in one of them. Another session's lease on any of them
// is recalled first. done is called once the change is made: it pushes
// the new attributes of a directory s itself holds a lease on (attrs), so
// the relay's GETATTR answers stay current.
func (s *Session) touch(attrs bool, dirs ...string) (done func()) {
	t := s.leaseTab()
	t.mu.Lock()
	for i := 0; i < len(dirs); {
		if l := t.byPath[dirs[i]]; l != nil && l.s != s {
			t.mu.Unlock()
			t.recall(l)
			t.mu.Lock()
			continue // look again: it may have been granted anew meanwhile
		}
		i++
	}
	for _, d := range dirs {
		t.busy[d]++
	}
	t.mu.Unlock()
	return func() {
		var own []*dirLease
		t.mu.Lock()
		for _, d := range dirs {
			if t.busy[d]--; t.busy[d] <= 0 {
				delete(t.busy, d)
			}
			if l := t.byPath[d]; attrs && l != nil && l.s == s {
				own = append(own, l)
			}
		}
		t.mu.Unlock()
		for _, l := range own {
			s.pushAttr(l)
		}
	}
}

// touchKid is touch for a request that changes the file n's bytes or
// attributes only (a write, an open for writing). No lease is granted on
// a directory that has files in it, so there is nothing to count when no
// lease is held at all.
func (s *Session) touchKid(n *node) (done func()) {
	if s.leaseTab().n.Load() == 0 {
		return noop
	}
	return s.touch(false, parentOf(n.volPath()))
}

// touchTree is called before a request of s renames or removes the
// directory p: every lease at or below it is recalled, this session's own
// included (they are keyed by path), and no lease is granted there until
// done.
func (s *Session) touchTree(p string) (done func()) {
	t := s.leaseTab()
	t.mu.Lock()
	t.trees[p]++
	var hit []*dirLease
	if t.n.Load() > 0 {
		for q, l := range t.byPath {
			if q == p || strings.HasPrefix(q, p+"/") || p == "" {
				hit = append(hit, l)
			}
		}
	}
	t.mu.Unlock()
	t.recallAll(hit)
	return func() {
		t.mu.Lock()
		if t.trees[p]--; t.trees[p] <= 0 {
			delete(t.trees, p)
		}
		t.mu.Unlock()
	}
}

func parentOf(p string) string {
	d := path.Dir(p)
	if d == "." || d == "/" {
		return ""
	}
	return d
}

// recallAll recalls ls at once and waits for all of them.
func (t *leaseTable) recallAll(ls []*dirLease) {
	if len(ls) == 1 {
		t.recall(ls[0])
		return
	}
	var wg sync.WaitGroup
	for _, l := range ls {
		wg.Add(1)
		go func() { defer wg.Done(); t.recall(l) }()
	}
	wg.Wait()
}

// recall ends l: once it returns, l's relay no longer answers anything
// from it.
func (t *leaseTable) recall(l *dirLease) {
	l.mu.Lock()
	switch l.state {
	case leasePending:
		l.state = leaseGone // its grant is never sent
		l.ack()
	case leaseGranted:
		l.state = leaseRevoking
		l.ref = t.revoke.Add(1)
		l.s.leaseNote(nodefswire.NoteMsg{Kind: nodefswire.NoteRevoke, Lease: l.id, Ref: l.ref})
		l.s.leaseRevokes.Add(1)
	}
	until, acked := l.until, l.acked
	l.mu.Unlock()
	if d := time.Until(until); d > 0 {
		tm := time.NewTimer(d)
		select {
		case <-acked:
		case <-tm.C:
			l.s.leaseTimeouts.Add(1)
		}
		tm.Stop()
	}
	l.mu.Lock()
	l.state = leaseGone
	l.mu.Unlock()
	t.forget(l)
}

// forget removes l (ended) from the table. If it was the last guest lease
// resting on its host client lease, the client is let go at once: the
// request that recalled l may be about to wait for it (a removal of the
// client's lease root releases that lease).
func (t *leaseTable) forget(l *dirLease) {
	var last *subKey
	t.mu.Lock()
	if t.byPath[l.path] == l {
		delete(t.byPath, l.path)
		t.n.Add(-1)
	}
	if k := l.key; k != nil {
		delete(k.leases, l)
		if k.probe == l {
			k.probe = nil
			for o := range k.leases {
				k.probe = o
				break
			}
		}
		if len(k.leases) == 0 && t.keys[k.name] == k {
			delete(t.keys, k.name)
			last = k
		}
	}
	t.mu.Unlock()
	if last != nil {
		t.letGo(l.s, last.name)
	}
	s := l.s
	s.leaseMu.Lock()
	delete(s.leases, l.id)
	if s.leaseByNode[l.node] == l {
		delete(s.leaseByNode, l.node)
	}
	s.leaseMu.Unlock()
}

// leaseNote sends a lease message to s's relay, if connected.
func (s *Session) leaseNote(m nodefswire.NoteMsg) {
	s.ch.wmu.Lock()
	defer s.ch.wmu.Unlock()
	s.ch.write(nodefswire.Note, 0, m.Encode())
}

// attrBytes is fuse_attr of the directory n as a GETATTR would answer it
// (go-fuse's bridge sets the inode number and fills in the blocks).
func (n *node) attrBytes() ([]byte, syscall.Errno) {
	var a fuse.Attr
	errno := n.withFdNote(false, func(fd int, st *syscall.Stat_t) syscall.Errno {
		a.FromStat(st)
		return 0
	})
	if errno != 0 {
		return nil, errno
	}
	sa := n.StableAttr()
	a.Ino = sa.Ino
	a.Mode = a.Mode&07777 | sa.Mode
	if a.Mode&07777 == 0 {
		a.Mode |= 0o755
	}
	if a.Blksize == 0 {
		a.Blksize = 4096
		a.Blocks = (a.Size + 4095) / 4096 * 8
	}
	b := unsafe.Slice((*byte)(unsafe.Pointer(&a)), unsafe.Sizeof(a))
	if len(b) != nodefswire.AttrLen {
		return nil, syscall.EINVAL
	}
	return append([]byte(nil), b...), 0
}

// pushAttr sends the relay the current attributes of the directory it
// holds l on, after a request of its own changed them. Held under l.mu
// from the read to the send, so the notes go out in the order the
// attributes were read, each after the change it follows.
func (s *Session) pushAttr(l *dirLease) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.state != leaseGranted {
		return
	}
	a, errno := l.n.attrBytes()
	if errno != 0 {
		// Cannot say: the relay must not answer from what it has.
		go s.leaseTab().recall(l)
		return
	}
	s.leaseNote(nodefswire.NoteMsg{Kind: nodefswire.NoteAttr, Lease: l.id, Attr: a})
}

// mkdirGrant is what node.Mkdir leaves for rawFS.Mkdir to grant.
type mkdirGrant struct {
	path string
	n    *node
}

// noteMkdir records a directory s just made, for grant (rawFS.Mkdir).
func (s *Session) noteMkdir(ctx context.Context, p string, ch *fs.Inode) {
	if !s.leaseOK.Load() || ch == nil {
		return
	}
	fc, ok := ctx.(*fuse.Context)
	if !ok {
		return
	}
	n, ok := ch.Operations().(*node)
	if !ok {
		return
	}
	s.mkdirs.Store(fc.Cancel, mkdirGrant{path: p, n: n})
}

// grant leases the directory a MKDIR of s just made (node id, path) to
// its relay, ahead of the MKDIR's reply, if the root's host client holds
// a lease on it and nothing else is going on there.
func (s *Session) grant(unique, nodeID uint64, g mkdirGrant) {
	if s.moving.Load() != nil || nodeID == 0 {
		return
	}
	s.leaseMu.Lock()
	full := len(s.leases) >= maxLeases
	s.leaseMu.Unlock()
	if full {
		return
	}
	t := s.leaseTab()
	// The host client's lease: the parent's if this session leases it and
	// its term is fresh, else ask.
	var key *subKey
	t.mu.Lock()
	if pl := t.byPath[parentOf(g.path)]; pl != nil && pl.s == s && pl.key != nil &&
		time.Until(pl.key.until) > nodefswire.LeaseTerm+2*leaseMargin {
		key = pl.key
	}
	t.mu.Unlock()
	var name string
	var asked time.Time
	var seq uint64
	if key == nil {
		asked = time.Now()
		r, ok := t.ask(g.n)
		if !ok || r.state != "ok" {
			return
		}
		name, seq = r.key, r.seq
	}

	l := &dirLease{id: s.hub.leaseIDs.Add(1), s: s, path: g.path, n: g.n, node: nodeID, acked: make(chan struct{})}
	t.mu.Lock()
	if t.byPath[g.path] != nil || t.busy[g.path] > 0 || t.treeBusy(g.path) || t.frozen.Load() > 0 ||
		(name != "" && t.gone[name] >= seq) {
		t.mu.Unlock()
		if name != "" {
			t.settle(s, name) // asked for nothing
		}
		return
	}
	if key == nil {
		key = t.keys[name]
		if key == nil {
			key = &subKey{name: name, leases: map[*dirLease]struct{}{}}
			t.keys[name] = key
			s.hub.startKeeper()
		}
		if u := asked.Add(subleaseTerm); u.After(key.until) {
			key.until = u
		}
	}
	l.key = key
	key.leases[l] = struct{}{}
	if key.probe == nil {
		key.probe = l
	}
	t.byPath[g.path] = l
	t.n.Add(1)
	l.until = time.Now().Add(nodefswire.LeaseTerm + leaseMargin)
	t.mu.Unlock()
	s.leaseMu.Lock()
	s.leases[l.id] = l
	s.leaseByNode[nodeID] = l
	s.leaseMu.Unlock()

	// Registered: a change that starts from now on recalls it. One that
	// started before is either still counted busy (refused above) or made:
	// the directory must still be empty.
	a, ok := g.n.emptyDirAttr()
	t.mu.Lock()
	keyUntil := key.until
	t.mu.Unlock()
	l.mu.Lock()
	if !ok || l.state != leasePending || time.Until(keyUntil) < nodefswire.LeaseTerm+2*leaseMargin {
		l.mu.Unlock()
		t.recall(l)
		return
	}
	l.state = leaseGranted
	l.until = time.Now().Add(nodefswire.LeaseTerm + leaseMargin)
	s.leaseNote(nodefswire.NoteMsg{Kind: nodefswire.NoteGrant, Lease: l.id, Node: nodeID, Ref: unique, Attr: a})
	s.leaseGrants.Add(1)
	l.mu.Unlock()
}

// settle lets the host client go on key name if no guest lease rests on
// it (any more): a term was asked for and nothing came of it. A term left
// standing would hold the client's next release of that lease for up to
// subleaseTerm.
func (t *leaseTable) settle(s *Session, name string) {
	t.mu.Lock()
	k := t.keys[name]
	idle := k == nil || len(k.leases) == 0
	t.mu.Unlock()
	if idle {
		t.letGo(s, name)
	}
}

// treeBusy: a rename or removal of p or an ancestor is in progress. t.mu held.
func (t *leaseTable) treeBusy(p string) bool {
	for q := range t.trees {
		if q == "" || q == p || strings.HasPrefix(p, q+"/") {
			return true
		}
	}
	return false
}

// sub is a host client's answer: "ok" or "recall", the lease it names, and
// the term's number.
type sub struct {
	state, key string
	seq        uint64
}

// ask asks the host client for a term on the lease covering n and records
// the term's number.
func (t *leaseTable) ask(n *node) (sub, bool) {
	v, ok := n.askSublease()
	if !ok {
		return sub{}, false
	}
	var r sub
	f := strings.Fields(v)
	if len(f) < 2 {
		return sub{}, false
	}
	r.state, r.key = f[0], f[1]
	if r.state == "ok" {
		if len(f) != 3 {
			return sub{}, false
		}
		var err error
		if r.seq, err = strconv.ParseUint(f[2], 10, 64); err != nil {
			return sub{}, false
		}
		t.mu.Lock()
		if r.seq > t.seqs[r.key] {
			t.seqs[r.key] = r.seq
		}
		t.mu.Unlock()
	}
	return r, true
}

// letGo tells the host client, through s's root, that no guest relies on
// key any more, for every term given on it so far.
func (t *leaseTable) letGo(s *Session, key string) {
	t.mu.Lock()
	seq := t.seqs[key]
	delete(t.seqs, key)
	if len(t.gone) >= 1<<14 {
		t.gone = map[string]uint64{} // old leases' entries; a grant asks again within microseconds
	}
	if seq > t.gone[key] {
		t.gone[key] = seq
	}
	t.mu.Unlock()
	s.root.letGo(key, seq)
}

// askSublease asks the host client for a term on the lease covering the
// directory n (client2 sublease.go).
func (n *node) askSublease() (string, bool) {
	var v string
	errno := n.withFdNote(false, func(fd int, st *syscall.Stat_t) syscall.Errno {
		if st.Mode&syscall.S_IFMT != syscall.S_IFDIR {
			return syscall.ENOTDIR
		}
		buf := make([]byte, 128)
		sz, err := unix.Getxattr(procFd(fd), subleaseXattr, buf)
		if err != nil {
			return fs.ToErrno(err)
		}
		v = string(buf[:sz])
		return 0
	})
	return v, errno == 0
}

// letGo tells the host client the terms on key up to seq are not relied on.
func (n *node) letGo(key string, seq uint64) {
	n.withFdNote(false, func(fd int, st *syscall.Stat_t) syscall.Errno {
		return fs.ToErrno(unix.Setxattr(procFd(fd), subleaseXattr, []byte(fmt.Sprintf("release %s %d", key, seq)), 0))
	})
}

// emptyDirAttr reads the directory n's attributes and checks it has no
// entries.
func (n *node) emptyDirAttr() ([]byte, bool) {
	r := n.s.rootGet()
	defer r.put()
	empty := false
	n.withFdAt(r, false, func(fd int, st *syscall.Stat_t) syscall.Errno {
		dfd, err := unix.Openat(unix.AT_FDCWD, procFd(fd), unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
		if err != nil {
			return fs.ToErrno(err)
		}
		defer unix.Close(dfd)
		buf := make([]byte, 4096)
		k, err := unix.Getdents(dfd, buf)
		if err != nil {
			return fs.ToErrno(err)
		}
		_, _, names := unix.ParseDirent(buf[:k], -1, nil)
		empty = len(names) == 0
		if empty {
			// one more read: nothing past the first block either
			k, err = unix.Getdents(dfd, buf)
			empty = err == nil && k == 0
		}
		return 0
	})
	if !empty {
		return nil, false
	}
	a, errno := n.attrBytes()
	return a, errno == 0
}

// onNote handles a lease message from s's relay (channel reader).
func (s *Session) onNote(p []byte) {
	m, err := nodefswire.DecodeNote(p)
	if err != nil {
		return
	}
	switch m.Kind {
	case nodefswire.NoteRevoked:
		s.leaseMu.Lock()
		l := s.leases[m.Lease]
		s.leaseMu.Unlock()
		if l != nil {
			l.mu.Lock()
			if l.state == leaseRevoking && l.ref == m.Ref {
				l.ack()
			}
			l.mu.Unlock()
		}
	case nodefswire.NoteRenew:
		// Off the reader: a recall may wait.
		go s.renew(time.Now(), m)
	}
}

// renew answers NoteRenew m, received at h: every lease of s the host
// client's term still covers lasts until h + LeaseTerm (+ margin); the
// others are recalled first, so their NoteRevoke reaches the relay before
// the NoteRenewed.
func (s *Session) renew(h time.Time, m nodefswire.NoteMsg) {
	t := s.leaseTab()
	dropped := map[uint64]bool{}
	for _, id := range m.IDs {
		dropped[id] = true
	}
	s.leaseMu.Lock()
	ls := make([]*dirLease, 0, len(s.leases))
	for _, l := range s.leases {
		ls = append(ls, l)
	}
	s.leaseMu.Unlock()
	end := h.Add(nodefswire.LeaseTerm + leaseMargin)
	var stale []*dirLease
	for _, l := range ls {
		if dropped[l.id] {
			// The relay gave it up by itself before it sent this.
			l.mu.Lock()
			if l.state == leaseGranted {
				l.state = leaseRevoking
				l.ack()
			}
			l.mu.Unlock()
			go t.recall(l)
			continue
		}
		t.mu.Lock()
		ok := l.key != nil && !l.key.until.Before(end.Add(leaseMargin))
		t.mu.Unlock()
		l.mu.Lock()
		if l.state == leaseGranted {
			if ok {
				if end.After(l.until) {
					l.until = end
				}
			} else {
				stale = append(stale, l)
			}
		}
		l.mu.Unlock()
	}
	for _, l := range stale {
		// Send its NoteRevoke now (in recall), before the NoteRenewed.
		l.mu.Lock()
		if l.state == leaseGranted {
			l.state = leaseRevoking
			l.ref = t.revoke.Add(1)
			s.leaseNote(nodefswire.NoteMsg{Kind: nodefswire.NoteRevoke, Lease: l.id, Ref: l.ref})
			s.leaseRevokes.Add(1)
		}
		l.mu.Unlock()
		go t.recall(l)
	}
	s.leaseNote(nodefswire.NoteMsg{Kind: nodefswire.NoteRenewed, Ref: m.Ref})
}

// startKeeper starts the hub's keeper once.
func (h *Hub) startKeeper() {
	h.keeperOnce.Do(func() { go h.keeper() })
}

// keeper asks the host client, every keeperEvery, about each lease of its
// that guest leases rest on: "ok" extends what the hub counts on, anything
// else recalls the guest leases and then lets the client go on.
func (h *Hub) keeper() {
	tk := time.NewTicker(keeperEvery)
	defer tk.Stop()
	for range tk.C {
		h.lmu.Lock()
		tabs := make([]*leaseTable, 0, len(h.leaseTabs))
		for _, t := range h.leaseTabs {
			tabs = append(tabs, t)
		}
		h.lmu.Unlock()
		for _, t := range tabs {
			t.mu.Lock()
			keys := make([]*subKey, 0, len(t.keys))
			for name, k := range t.keys {
				if len(k.leases) == 0 {
					delete(t.keys, name)
					continue
				}
				keys = append(keys, k)
			}
			t.mu.Unlock()
			for _, k := range keys {
				t.keep(k)
			}
		}
	}
}

func (t *leaseTable) keep(k *subKey) {
	t.mu.Lock()
	probe := k.probe
	t.mu.Unlock()
	if probe == nil {
		return
	}
	asked := time.Now()
	r, ok := t.ask(probe.n)
	if !ok {
		// The directory asked through may be gone (removed or moved, its
		// lease is being recalled): ask through another of the key's.
		t.mu.Lock()
		for l := range k.leases {
			if l != probe {
				k.probe = l
				break
			}
		}
		again := k.probe != probe
		t.mu.Unlock()
		if again {
			return // next round
		}
	}
	if ok && r.state == "ok" && r.key == k.name {
		t.mu.Lock()
		if u := asked.Add(subleaseTerm); u.After(k.until) {
			k.until = u
		}
		t.mu.Unlock()
		t.settle(probe.s, k.name) // the last lease may have ended meanwhile
		return
	}
	// Recalled (or gone): end every guest lease resting on it, then let the
	// client release.
	t.mu.Lock()
	ls := make([]*dirLease, 0, len(k.leases))
	for l := range k.leases {
		ls = append(ls, l)
	}
	if t.keys[k.name] == k {
		delete(t.keys, k.name)
	}
	t.mu.Unlock()
	t.recallAll(ls)
	// Through the session's root: the client finds the lease by key, and
	// the directory asked through may be gone.
	t.letGo(probe.s, k.name)
}

// endLeases recalls every lease of the root key (a Reroot, Hub.Changed of
// paths, nil for all).
func (h *Hub) endLeases(key string, paths []string) {
	t := h.leasesOf(key)
	t.mu.Lock()
	var hit []*dirLease
	for q, l := range t.byPath {
		if paths == nil {
			hit = append(hit, l)
			continue
		}
		for _, p := range paths {
			if q == p || q == parentOf(p) || strings.HasPrefix(q, p+"/") {
				hit = append(hit, l)
				break
			}
		}
	}
	t.mu.Unlock()
	t.recallAll(hit)
}

// leaseForget: the guest forgot node id; a lease on it is no use any more.
func (s *Session) leaseForget(id uint64) {
	s.leaseMu.Lock()
	hit := s.leaseByNode[id]
	s.leaseMu.Unlock()
	if hit != nil {
		go s.leaseTab().recall(hit)
	}
}

// endLeases recalls s's leases (the session ended). Each still holds the
// others off until its relay answers or it runs out.
func (s *Session) endLeases() {
	s.leaseMu.Lock()
	ls := make([]*dirLease, 0, len(s.leases))
	for _, l := range s.leases {
		ls = append(ls, l)
	}
	s.leaseMu.Unlock()
	if len(ls) > 0 {
		go s.leaseTab().recallAll(ls)
	}
}

// LeaseStats is what a session's directory leases did.
type LeaseStats struct {
	Grants, Revokes, Timeouts uint64
	Held                      int
}

// Leases reports s's directory leases.
func (s *Session) Leases() LeaseStats {
	s.leaseMu.Lock()
	held := len(s.leases)
	s.leaseMu.Unlock()
	return LeaseStats{Grants: s.leaseGrants.Load(), Revokes: s.leaseRevokes.Load(),
		Timeouts: s.leaseTimeouts.Load(), Held: held}
}
