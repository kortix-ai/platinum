package nodefs

// Directory leases (nodefswire.FeatureDirLease).
//
// Creating a file in a guest costs five round trips to the host: the
// parent's GETATTR (the guest kernel drops a directory's attributes after
// every create in it, and default_permissions needs them for the next
// one), a LOOKUP of the new name (which answers ENOENT), CREATE, WRITE and
// FLUSH. A guest that holds a lease on the directory answers the first two
// in its relay: it was told the directory was empty when it was made (or
// sent the list of its names: grantDir, on a LOOKUP that found nothing or
// an UNLINK or RMDIR there), it follows every change it makes, and nobody
// else changes the directory or the files in it while it holds the lease.
//
// It answers the FLUSH of a file in the directory too, and sends it on
// marked (nodefswire.FeatureFlushBehind): the guest's close waits on
// nothing here. The close must still look, to everyone, as if it had
// waited for the publish the FLUSH makes:
//
//   - the guest itself: a later fsync, or change of names or attributes,
//     of its session waits in the queue until the FLUSH is done (channel
//     behindFence), so it comes after the publish, as before;
//   - other guests of this host read through the same host client, which
//     has every byte written before the close (WRITEs were answered);
//   - another host sees the file only through metad, after this host's
//     client lets its lease go, which waits for the guest leases resting
//     on it: the end of a lease waits for every FLUSH its relay answered
//     while holding it (settleBehind, mark), and publishes the session's
//     open files itself if one is late or the relay never answered.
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
//     lets go first. The hub hears of a recall as it happens (waiter: a
//     getxattr the client answers when one of its leases stops being
//     active), or, from a client without that, from the keeper, which asks
//     every keeperEvery while a guest holds a lease there; once the client
//     says "recall", the hub recalls every guest lease resting on it and
//     then lets go. A relay's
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
	// maxGrantNames bounds the names of a directory leased with its list
	// (grantDir); a bigger one is tried again after bigDirRetry.
	maxGrantNames = 1024
	bigDirRetry   = 30 * time.Second
	// grantRetry spaces the tries on one directory that got no lease (a
	// try costs one host-local getxattr when the host client holds no
	// lease there yet).
	grantRetry = 100 * time.Millisecond
	// behindWait bounds how long a recall waits, past the lease's own end,
	// for the FLUSHes the relay answered itself; then it publishes the
	// session's files itself.
	behindWait = 2 * time.Second
	// behindSlack: the publishing is over this long before the host
	// client's term ends.
	behindSlack = 500 * time.Millisecond
	// behindOff: after a FLUSH the relay answered fails here, the session
	// gets no lease for this long, so its closes wait for the host and
	// report what fails.
	behindOff = 30 * time.Second
	// subleaseXattr is client2.SubleaseXattr.
	subleaseXattr = "trusted.ptsfs.sublease"
	// subleaseWaitXattr is client2.SubleaseWaitXattr.
	subleaseWaitXattr = "trusted.ptsfs.subwait"
	// renewAhead: with recalls pushed (waiter), the keeper renews a term
	// with less than this left (about every 400 ms).
	renewAhead = subleaseTerm - 400*time.Millisecond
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
	mark  uint64    // the relay's last request Seq when it let go (NoteRevoked, NoteRenew)
	acked chan struct{}
	once  sync.Once

	// moved: a request of l.s itself changed the directory while the
	// grant was being made (t.mu).
	moved bool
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
	epoch  atomic.Uint64     // +1 per lease registered (touchKid)

	keepMu  sync.Mutex  // one keep at a time (keeper, waiter)
	waiting atomic.Bool // the waiter runs
	push    atomic.Bool // the waiter hears of recalls as they happen
	noPush  atomic.Bool // the host client has no SubleaseWaitXattr

	kept keepers // who keeps pages under these leases (keepers_linux.go)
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
		if l := t.byPath[d]; l != nil {
			l.moved = true // its own grant (grantDir) must start over
		}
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
	t := s.leaseTab()
	e := t.epoch.Load()
	if t.n.Load() == 0 {
		if h := testKidHook.Load(); h != nil {
			(*h)()
		}
		// A lease registered meanwhile (grantDir reads a directory that
		// has files) may have let its guest cache this file's attributes
		// from before the change: recall it once the change is made.
		return func() {
			if t.epoch.Load() != e {
				s.touch(false, parentOf(n.volPath()))()
			}
		}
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

// soleLease is the id of the lease s holds on directory dir (a path below
// Options.Root), or 0. Until that lease ends, only s changes the names in
// dir and, by those names, the files: any other guest ends it first (touch),
// and another host waits for the host client, whose term must not have run
// out. A guest that has such a file open under another name changes it all the
// same (keepers_linux.go).
// The client gives terms on one key only while it has held that lease at
// metad without a break, so the same id found later means nobody else came
// in between.
func (s *Session) soleLease(dir string) uint64 {
	t := s.leaseTab()
	if t.n.Load() == 0 {
		return 0
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	l := t.byPath[dir]
	now := time.Now()
	if l == nil || l.s != s || l.key == nil || !now.Before(l.key.until) {
		return 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.state != leaseGranted || !now.Before(l.until) {
		return 0
	}
	return l.id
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
	ok := true
	if d := time.Until(until); d > 0 {
		tm := time.NewTimer(d)
		select {
		case <-acked:
		case <-tm.C:
			l.s.leaseTimeouts.Add(1)
			ok = false
		}
		tm.Stop()
	} else {
		select {
		case <-acked:
		default:
			ok = false
		}
	}
	l.mu.Lock()
	l.state = leaseGone
	mark := l.mark
	l.mu.Unlock()
	// The host client holds its release for the guests only until the
	// term it gave last runs out: whatever is published for this lease
	// must be by then.
	by := until.Add(behindWait)
	t.mu.Lock()
	if k := l.key; k != nil {
		if u := k.until.Add(-behindSlack); u.Before(by) {
			by = u
		}
	}
	t.mu.Unlock()
	l.s.settleBehind(ok, mark, by)
	t.forget(l)
}

// settleBehind: a lease of s ended. Every FLUSH its relay answered itself
// while holding it must be done before anyone else may go on, as if the
// guest had waited for it: the relay sent each before it let go (its
// request Seq is at most mark), so they are waited for, until by at the
// latest. If the relay never said (ok false: cut off, stuck) or they are
// not done by then, every file the session has open for writing is
// published here: the guest's writes all arrived before it closed, only
// the FLUSH may not have.
func (s *Session) settleBehind(ok bool, mark uint64, by time.Time) {
	if !s.behindOK.Load() {
		return
	}
	if ok && s.ch.waitBehind(mark, by) {
		return
	}
	s.behindPublishes.Add(1)
	s.publishWriters()
}

// behindFailed: a FLUSH s's relay answered itself failed here. The guest
// was told the close succeeded; the host client keeps the bytes dirty, and
// an fsync of the file publishes them again and reports the error, as a
// local file system reports a failed writeback. From now on, for
// behindOff, its closes wait for the host again: every lease of s is
// recalled and none is granted.
func (s *Session) behindFailed() {
	s.noGrant.Store(time.Now().Add(behindOff).UnixNano())
	s.leaseMu.Lock()
	ls := make([]*dirLease, 0, len(s.leases))
	for _, l := range s.leases {
		ls = append(ls, l)
	}
	s.leaseMu.Unlock()
	s.leaseTab().recallAll(ls)
}

// grantsOff: s takes no lease now (behindFailed).
func (s *Session) grantsOff() bool { return time.Now().UnixNano() < s.noGrant.Load() }

// testBehindDelay, when set (tests), holds each FLUSH the relay answered
// itself back this long (ns) before it is served.
var testBehindDelay atomic.Int64

// publishWriters publishes every file s has open for writing (a FLUSH on
// its host fd), skipping handles that are not open here (dormant).
func (s *Session) publishWriters() {
	s.filesMu.Lock()
	ws := make([]*file, 0, len(s.files))
	for f := range s.files {
		if writable(f.flags) {
			ws = append(ws, f)
		}
	}
	s.filesMu.Unlock()
	for _, f := range ws {
		f.io.RLock()
		if h := f.cur.Load(); h != nil {
			h.lf.Flush(context.Background())
		}
		f.io.RUnlock()
	}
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
	if s.moving.Load() != nil || nodeID == 0 || s.grantsOff() {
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
		t.keys[pl.key.name] == pl.key && time.Until(pl.key.until) > nodefswire.LeaseTerm+2*leaseMargin {
		key = pl.key // still live: one taken off is being recalled (asked below instead)
	}
	t.mu.Unlock()
	if h := testGrantKeyHook.Load(); h != nil && key != nil {
		(*h)(g.path, key.name)
	}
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
		(name != "" && t.gone[name] >= seq) || (key != nil && t.keys[key.name] != key) {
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
			t.startWaiter()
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
	t.epoch.Add(1)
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
				l.mark = m.Node
				l.ack()
			}
			l.mu.Unlock()
		}
	case nodefswire.NoteRenew:
		// Off the reader (its NoteRenewed write may wait on the guest), but
		// at most maxRenews at once: past that the reader waits, so the
		// guest's connection is not read. A correct relay sends one every
		// renewEvery.
		h := time.Now()
		select {
		case s.renewSlots <- struct{}{}:
		case <-s.teardown:
			return
		}
		go func() {
			defer func() { <-s.renewSlots }()
			s.renew(h, m)
		}()
	}
}

// maxRenews bounds the NoteRenews of one session being answered at once.
const maxRenews = 4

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
			// The relay gave it up by itself before it sent this. A lease
			// already revoking has its recall; one more per NoteRenew that
			// names it again would pile up goroutines.
			l.mu.Lock()
			st := l.state
			if st == leaseGranted {
				l.state = leaseRevoking
				l.mark = m.Node
				l.ack()
			}
			l.mu.Unlock()
			if st == leaseGranted || st == leasePending {
				go t.recall(l)
			}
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
		revoked := l.state == leaseGranted
		if revoked {
			l.state = leaseRevoking
			l.ref = t.revoke.Add(1)
			s.leaseNote(nodefswire.NoteMsg{Kind: nodefswire.NoteRevoke, Lease: l.id, Ref: l.ref})
			s.leaseRevokes.Add(1)
		}
		l.mu.Unlock()
		if revoked {
			go t.recall(l)
		}
	}
	s.leaseNote(nodefswire.NoteMsg{Kind: nodefswire.NoteRenewed, Ref: m.Ref})
}

// startKeeper starts the hub's keeper once.
func (h *Hub) startKeeper() {
	h.keeperOnce.Do(func() { go h.keeper() })
}

// keeper asks the host client, every keeperEvery, about each lease of its
// that guest leases rest on: "ok" extends what the hub counts on, anything
// else recalls the guest leases and then lets the client go on. While the
// table's waiter hears of recalls as they happen (push), it asks only to
// renew a term that has less than renewAhead left.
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
				t.keep(k, false)
			}
		}
	}
}

// keep asks about k: always if force, else only if the term needs it or
// recalls are not pushed.
func (t *leaseTable) keep(k *subKey, force bool) {
	t.keepMu.Lock()
	defer t.keepMu.Unlock()
	t.mu.Lock()
	probe := k.probe
	fresh := time.Until(k.until) > renewAhead
	t.mu.Unlock()
	if probe == nil || (fresh && !force && (t.push.Load() || testKeeperRenewOnly.Load())) {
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

// testKeeperRenewOnly, when set (tests), keeps the keeper from asking
// about a fresh term, as when recalls are pushed: only the waiter hears of
// a recall before the next renewal.
var testKeeperRenewOnly atomic.Bool

// testGrantKeyHook, when set (tests), runs in grant once it chose the
// parent's host client lease (path, its key).
var testGrantKeyHook atomic.Pointer[func(path, key string)]

// startWaiter starts t's waiter if it is not running.
func (t *leaseTable) startWaiter() {
	if t.noPush.Load() || !t.waiting.CompareAndSwap(false, true) {
		return
	}
	go t.waiter()
}

// waiter keeps a SubleaseWaitXattr call outstanding at the host client
// while guest leases rest on one of its leases, and asks about every such
// lease (keep) the moment the client says one stopped being active: a
// recall reaches the guests at once, not at the keeper's next round. A
// client that does not know the name (ENODATA) leaves the keeper polling.
func (t *leaseTable) waiter() {
	var seen uint64
	for {
		s := t.anySession()
		if s == nil {
			t.push.Store(false)
			t.waiting.Store(false)
			// A key added meanwhile found the waiter still running.
			if t.anySession() == nil || !t.waiting.CompareAndSwap(false, true) {
				return
			}
			continue
		}
		n, errno := s.subWait(seen)
		switch {
		case errno == syscall.ENODATA || errno == syscall.EOPNOTSUPP:
			t.noPush.Store(true)
			t.push.Store(false)
			t.waiting.Store(false)
			return
		case errno != 0:
			// The root is moving or the session ended: poll until it works.
			t.push.Store(false)
			time.Sleep(keeperEvery)
			continue
		}
		t.push.Store(true)
		if n != seen && seen != 0 {
			t.keepAll()
		}
		seen = n
	}
}

// anySession is a session holding a lease of t, nil if none does.
func (t *leaseTable) anySession() *Session {
	t.mu.Lock()
	defer t.mu.Unlock()
	for _, k := range t.keys {
		if k.probe != nil {
			return k.probe.s
		}
	}
	return nil
}

// keepAll asks the host client about every lease guest leases rest on.
func (t *leaseTable) keepAll() {
	t.mu.Lock()
	keys := make([]*subKey, 0, len(t.keys))
	for _, k := range t.keys {
		keys = append(keys, k)
	}
	t.mu.Unlock()
	for _, k := range keys {
		t.keep(k, true)
	}
}

// subWait calls SubleaseWaitXattr on s's root with the count of recalls
// last seen: it returns at the next recall, or within a second.
func (s *Session) subWait(seen uint64) (uint64, syscall.Errno) {
	r := s.rootGet()
	if r == deadRoot {
		r.put()
		return 0, syscall.ENOENT
	}
	// Not holding the root: a Reroot waits for the ops on the old one.
	// Close-on-exec: a process started meanwhile (a new client) must not
	// inherit it and keep the old mount busy for its whole life.
	fd, err := unix.FcntlInt(uintptr(r.fd), unix.F_DUPFD_CLOEXEC, 0)
	r.put()
	if err != nil {
		return 0, fs.ToErrno(err)
	}
	defer unix.Close(fd)
	buf := make([]byte, 32)
	sz, err := unix.Getxattr(procFd(fd), subleaseWaitXattr+"."+strconv.FormatUint(seen, 10), buf)
	if err != nil {
		return 0, fs.ToErrno(err)
	}
	n, err := strconv.ParseUint(string(buf[:sz]), 10, 64)
	if err != nil {
		return 0, syscall.EINVAL
	}
	return n, 0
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

// LeaseStats is what a session's directory leases did. Listed: grants
// on a directory that had names; Behind: FLUSHes the relay answered
// itself; BehindErrs: those that failed here; BehindPublishes: ends of a
// lease that published the session's files itself.
type LeaseStats struct {
	Grants, Revokes, Timeouts, Listed   uint64
	Behind, BehindErrs, BehindPublishes uint64
	Held                                int
}

// Leases reports s's directory leases.
func (s *Session) Leases() LeaseStats {
	s.leaseMu.Lock()
	held := len(s.leases)
	s.leaseMu.Unlock()
	return LeaseStats{Grants: s.leaseGrants.Load(), Revokes: s.leaseRevokes.Load(),
		Timeouts: s.leaseTimeouts.Load(), Listed: s.leaseListed.Load(),
		Behind: s.ch.behindN.Load(), BehindErrs: s.ch.behindErr.Load(),
		BehindPublishes: s.behindPublishes.Load(), Held: held}
}

// noteMiss records a LOOKUP of s that found no such name in the directory
// n, or an UNLINK or RMDIR in it, for grantDir (rawFS): a guest about to
// make files in a directory that has some already, looking for files
// that are not there (ignore files, import paths), or removing a tree,
// asks the host nothing more about names the directory lacks, nor about
// its attributes, while it holds a lease on it.
func (s *Session) noteMiss(ctx context.Context, n *node) {
	if !s.namesOK.Load() || time.Now().UnixNano() < n.grantAt.Load() {
		return
	}
	if fc, ok := ctx.(*fuse.Context); ok {
		s.misses.Store(fc.Cancel, n)
	}
}

// grantDir leases the directory n (FUSE node id nodeID), which may have
// names, to s's relay with the list of its names, ahead of the reply to
// the LOOKUP, UNLINK or RMDIR unique (the lease's start on the relay's
// side). As grant,
// but the names are read after the lease is registered, and any change
// another session makes from then on recalls it, any change s makes
// itself voids it (moved), so the list is exact when the grant goes out:
// a change of s that starts later has its reply sent after the grant, and
// the relay applies it to the list.
func (s *Session) grantDir(unique, nodeID uint64, n *node) {
	if s.moving.Load() != nil || nodeID == 0 || n.IsRoot() || s.grantsOff() {
		return
	}
	retry := func(d time.Duration) { n.grantAt.Store(time.Now().Add(d).UnixNano()) }
	retry(grantRetry)
	p := n.volPath()
	s.leaseMu.Lock()
	full := len(s.leases) >= maxLeases
	_, have := s.leaseByNode[nodeID]
	s.leaseMu.Unlock()
	t := s.leaseTab()
	t.mu.Lock()
	taken := t.byPath[p] != nil
	var key *subKey
	if pl := t.byPath[parentOf(p)]; pl != nil && pl.s == s && pl.key != nil &&
		t.keys[pl.key.name] == pl.key && time.Until(pl.key.until) > nodefswire.LeaseTerm+2*leaseMargin {
		key = pl.key // still live: one taken off is being recalled (asked below instead)
	}
	t.mu.Unlock()
	if full || have || taken {
		return // another guest's lease is not taken from it for this
	}
	var name string
	var asked time.Time
	var seq uint64
	if key == nil {
		asked = time.Now()
		r, ok := t.ask(n)
		if !ok || r.state != "ok" {
			return
		}
		name, seq = r.key, r.seq
	}

	l := &dirLease{id: s.hub.leaseIDs.Add(1), s: s, path: p, n: n, node: nodeID, acked: make(chan struct{})}
	t.mu.Lock()
	if t.byPath[p] != nil || t.busy[p] > 0 || t.treeBusy(p) || t.frozen.Load() > 0 ||
		(name != "" && t.gone[name] >= seq) || (key != nil && t.keys[key.name] != key) {
		t.mu.Unlock()
		if name != "" {
			t.settle(s, name)
		}
		return
	}
	if key == nil {
		key = t.keys[name]
		if key == nil {
			key = &subKey{name: name, leases: map[*dirLease]struct{}{}}
			t.keys[name] = key
			s.hub.startKeeper()
			t.startWaiter()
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
	t.byPath[p] = l
	t.n.Add(1)
	t.epoch.Add(1)
	l.until = time.Now().Add(nodefswire.LeaseTerm + leaseMargin)
	t.mu.Unlock()
	s.leaseMu.Lock()
	s.leases[l.id] = l
	s.leaseByNode[nodeID] = l
	s.leaseMu.Unlock()

	// Registered: another session's change from now on recalls it, one of
	// s's own sets moved. One that started before is still counted busy.
	names, a, big, ok := n.dirNames(maxGrantNames)
	if h := testGrantHook.Load(); h != nil {
		(*h)(1)
	}
	t.mu.Lock()
	if !ok || l.moved || t.busy[p] > 0 || t.treeBusy(p) || t.frozen.Load() > 0 ||
		time.Until(key.until) < nodefswire.LeaseTerm+2*leaseMargin {
		t.mu.Unlock()
		if big {
			retry(bigDirRetry)
		}
		t.recall(l)
		return
	}
	// Under t.mu until the grant is written: no request of s starts a
	// change here before it is out, so each one's reply follows it.
	l.mu.Lock()
	if l.state != leasePending {
		l.mu.Unlock()
		t.mu.Unlock()
		t.recall(l)
		return
	}
	if h := testGrantHook.Load(); h != nil {
		(*h)(2)
	}
	l.state = leaseGranted
	l.until = time.Now().Add(nodefswire.LeaseTerm + leaseMargin)
	s.leaseNote(nodefswire.NoteMsg{Kind: nodefswire.NoteGrant, Lease: l.id, Node: nodeID, Ref: unique, Attr: a, Names: names})
	s.leaseGrants.Add(1)
	s.leaseListed.Add(1)
	l.mu.Unlock()
	t.mu.Unlock()
}

// testKidHook, when set (tests), is called by touchKid when no lease is
// held at all, before the change is made.
var testKidHook atomic.Pointer[func()]

// testGrantHook, when set (tests), is called by grantDir once it has read
// the names (1) and, under the table's lock, before the grant goes out (2).
var testGrantHook atomic.Pointer[func(stage int)]

// dirNames reads the names in the directory n (at most max of them, and
// at most nodefswire.MaxNoteNameBytes) and its attributes. big: it has
// more.
func (n *node) dirNames(limit int) (names []string, attr []byte, big, ok bool) {
	r := n.s.rootGet()
	defer r.put()
	errno := n.withFdAt(r, false, func(fd int, st *syscall.Stat_t) syscall.Errno {
		if st.Mode&syscall.S_IFMT != syscall.S_IFDIR {
			return syscall.ENOTDIR
		}
		dfd, err := unix.Openat(unix.AT_FDCWD, procFd(fd), unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
		if err != nil {
			return fs.ToErrno(err)
		}
		defer unix.Close(dfd)
		buf := make([]byte, 32<<10)
		size := 0
		for {
			k, err := unix.Getdents(dfd, buf)
			if err != nil {
				return fs.ToErrno(err)
			}
			if k == 0 {
				return 0
			}
			prev := len(names)
			_, _, names = unix.ParseDirent(buf[:k], -1, names)
			for _, nm := range names[prev:] {
				size += len(nm) + 1
			}
			if len(names) > limit || size > nodefswire.MaxNoteNameBytes {
				big = true
				return syscall.E2BIG
			}
		}
	})
	if errno != 0 {
		return nil, nil, big, false
	}
	for _, nm := range names {
		if len(nm) == 0 || len(nm) > 255 {
			return nil, nil, false, false
		}
	}
	a, e := n.attrBytes()
	return names, a, false, e == 0
}
