package client2

import (
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func (c *Client) pushEvents(es wire2.Events) { c.pushEventsAt(es, time.Now().UnixNano()) }

// pushEventsAt queues a frame received at now (unix ns) for the applier.
func (c *Client) pushEventsAt(es wire2.Events, now int64) {
	if len(es.Events) > 0 {
		// a read whose response follows these events on the wire must not
		// be cached even if the applier has not reached them yet (a hostd
		// sends "late" events right before the response they race)
		c.evGen.Add(1)
	}
	c.emu.Lock()
	c.evq = append(c.evq, es)
	c.evqT = append(c.evqT, now)
	c.pendSince.CompareAndSwap(0, now)
	c.econd.Signal()
	c.emu.Unlock()
}

func (c *Client) pushResync(head string) {
	c.resyncing.Store(true)
	c.emu.Lock()
	c.resyncs = append(c.resyncs, head)
	c.econd.Signal()
	c.emu.Unlock()
}

func (c *Client) closed() bool {
	select {
	case <-c.stop:
		return true
	default:
		return false
	}
}

func (c *Client) applier() {
	for {
		c.emu.Lock()
		for len(c.evq) == 0 && len(c.resyncs) == 0 {
			c.econd.Wait()
		}
		q, qt, rs := c.evq, c.evqT, c.resyncs
		c.evq, c.evqT, c.resyncs = nil, nil, nil
		c.applying = q // visible to interestSnapshot until applied
		c.emu.Unlock()
		if len(qt) > 0 {
			c.stats.frameWait.add(time.Duration(time.Now().UnixNano() - qt[0]))
		}
		for c.testHold.Load() && !c.closed() {
			time.Sleep(time.Millisecond)
		}
		if c.closed() {
			return // a closed client applies nothing more
		}
		if len(rs) > 0 {
			c.recoverStream(rs[len(rs)-1]) // catch up by diff, else drop all (catchup.go)
		}
		for qi, es := range q {
			if qi < len(qt) {
				c.pendSince.Store(qt[qi]) // the oldest frame still to apply
			}
			for i := range es.Events {
				if c.olderThanApplied(es.Events[i].Stamp) {
					// out of order: a hostd's late event, sent before the
					// response it raced, can be older than events already
					// applied here. Its records are new to this client
					// (or already newer than the event), so applying it
					// could only roll the cache back (an old mkdir resets
					// the dir's listing to empty); it only has to keep
					// that response out of the cache, which the evGen bump
					// on receipt did.
					c.evGen.Add(1)
					c.stats.eventsLate.Add(1)
					continue
				}
				if d := c.testApplyDelay.Load(); d > 0 {
					time.Sleep(time.Duration(d))
				}
				c.fillMu.Lock()
				c.applyEvent(&es.Events[i])
				c.setApplied(es.Events[i].Stamp)
				if lastOfStamp(es.Events, i) {
					c.setDone(es.Events[i].Stamp)
				}
				c.fillMu.Unlock()
			}
			if n := len(es.Events); n > 0 {
				c.setDone(es.Events[n-1].Stamp) // a frame ends on a whole stamp
			}
			if es.Head != "" {
				c.k.stamp.Store(es.Head)
				c.setCaught(es.Head)
			} else if n := len(es.Events); n > 0 {
				c.k.stamp.Store(es.Events[n-1].Stamp)
				c.setCaught(es.Events[n-1].Stamp)
			}
		}
		c.emu.Lock()
		c.applying = nil
		if len(c.evqT) > 0 {
			c.pendSince.Store(c.evqT[0])
		} else {
			c.pendSince.Store(0)
		}
		c.emu.Unlock()
	}
}

// lastOfStamp: es[i] is the last event of its stamp in es (the events of a
// shared group share one stamp and arrive together, in group order).
func lastOfStamp(es []wire2.Event, i int) bool {
	return i+1 >= len(es) || es[i+1].Stamp != es[i].Stamp
}

// listedL: the cached record of ino comes from a listing that has the change with
// this stamp already (dirc.asOf). c.mu held.
func (c *Client) listedL(ino uint64, stamp string) bool {
	return c.dirs[ino].has(stamp) || c.dirs[c.parentOfLocked(ino)].has(stamp)
}

// stillListedL: the same for an inode that lost a name in dir with this change. A
// listing that has the change says nothing of ino unless it has another name of it,
// and then the cached record is older. c.mu held.
func (c *Client) stillListedL(ino, dir uint64, stamp string) bool {
	d := c.dirs[dir]
	if !d.has(stamp) || c.parentOfLocked(ino) != dir {
		return c.listedL(ino, stamp)
	}
	for _, e := range d.ents {
		if e.Ino == ino {
			return true
		}
	}
	return false
}

// applyEvent updates caches for one committed mutation and queues the kernel
// invalidation (never called with a FUSE op waiting on us; the notify itself
// runs on the notifier goroutine).
func (c *Client) applyEvent(e *wire2.Event) {
	if h := testEventHook.Load(); h != nil {
		(*h)(c, e)
	}
	c.stats.events.Add(1)
	own := e.By == c.cfg.ID && e.Epoch == c.epoch
	if e.Kind == wire2.EvPublish && e.Overwrote != "" {
		c.stats.overwrites.Add(1)
		c.logf("overwrite ino=%d ver=%d by=%s (previous version by %s)", e.Ino, verOf(e), e.By, e.Overwrote)
	}
	c.evGen.Add(1)
	if own && c.ownBatchSkip(e) {
		return // applied locally under our lease (and maybe superseded since)
	}
	// own events update the caches too (in stamp order) but never the kernel:
	// the FUSE op that caused them already did.
	kern := !own || c.wasAbandoned(e)
	defer c.afterEvent(e, own) // dir versions, change notifications (notify.go)
	if !own && e.WallNs > 0 {
		c.stats.applyLag.add(time.Duration(WallNow() - e.WallNs))
	}
	switch e.Kind {
	case wire2.EvCreate, wire2.EvMkdir, wire2.EvSymlink, wire2.EvLink:
		if e.Inode != nil {
			c.mu.Lock()
			if d := c.dirs[e.Parent]; !d.has(e.Stamp) {
				if d != nil {
					d.set(e.Name, wire2.Dirent{Name: e.Name, Ino: e.Inode.Ino, Type: e.Inode.Type})
				}
				listed := c.listedL(e.Inode.Ino, e.Stamp)
				if !listed {
					c.setParent(e.Inode.Ino, e.Parent)
				}
				if _, cached := c.inodes[e.Inode.Ino]; !listed && (cached || d != nil) {
					cp := *e.Inode
					c.putInodeL(e.Inode.Ino, &cp)
				}
				if e.Kind == wire2.EvMkdir && !c.dirs[e.Inode.Ino].has(e.Stamp) {
					c.putDirL(e.Inode.Ino, &dirc{ents: map[string]wire2.Dirent{}, complete: true})
				}
			}
			c.mu.Unlock()
		}
		if kern {
			c.notif.content(e.Parent) // the kernel may cache the listing
			c.notif.entry(e.Parent, e.Name, 0)
			if e.Kind == wire2.EvLink && e.Inode != nil {
				c.notif.content(e.Inode.Ino) // nlink changed
			}
		}
	case wire2.EvUnlink, wire2.EvRmdir:
		c.mu.Lock()
		d := c.dirs[e.Parent]
		late := d.has(e.Stamp)
		if d != nil && !late {
			d.del(e.Name)
		}
		if e.Inode != nil {
			if _, ok := c.inodes[e.Ino]; ok && !c.listedL(e.Ino, e.Stamp) {
				cp := *e.Inode
				c.putInodeL(e.Ino, &cp)
			} else if ok && !c.stillListedL(e.Ino, e.Parent, e.Stamp) {
				delete(c.inodes, e.Ino) // this mount may have removed another name since
			}
		} else {
			delete(c.inodes, e.Ino)
		}
		if e.Kind == wire2.EvRmdir {
			delete(c.dirs, e.Ino)
		}
		c.mu.Unlock()
		if kern {
			if pk := c.knode(e.Parent); pk != nil && (!late || pk.names(e.Name, e.Ino)) {
				pk.RmChild(e.Name)
			}
			c.notif.del(e.Parent, e.Name, e.Ino)
			c.notif.content(e.Parent)
		}
		if e.Inode == nil && e.Kind == wire2.EvUnlink {
			c.dropFile(e.Ino)
		}
	case wire2.EvRename:
		var moved *wire2.Inode
		if e.Inode != nil {
			moved = e.Inode
		} else if in := c.cachedInode(e.Ino); in != nil {
			moved = in
		}
		var other *wire2.Inode
		if e.Ino2 != 0 {
			other = c.cachedInode(e.Ino2)
			if other == nil {
				other = &wire2.Inode{Ino: e.Ino2, Nlink: 1}
			}
		}
		c.mu.Lock()
		late1, late2 := c.dirs[e.Parent].has(e.Stamp), c.dirs[e.Parent2].has(e.Stamp)
		listed := late2 || c.listedL(e.Ino, e.Stamp)
		c.mu.Unlock()
		c.applyRename(e.Parent, e.Name, e.Parent2, e.Name2, e.Flags, e.Ino, moved, other, false, e.Stamp)
		if e.Flags&2 == 0 && !listed {
			c.setParent(e.Ino, e.Parent2)
		}
		if !kern {
			break
		}
		p1, p2 := c.knode(e.Parent), c.knode(e.Parent2)
		switch {
		case late1 || late2: // each name by itself: it may stand for a newer file by now
			if p1 != nil && p1.names(e.Name, e.Ino) {
				p1.RmChild(e.Name)
			}
			if p2 != nil && !late2 {
				p2.RmChild(e.Name2)
			}
		case p1 != nil && p2 != nil && e.Flags&2 != 0:
			p1.ExchangeChild(e.Name, &p2.Inode, e.Name2)
		case p1 != nil && p2 != nil:
			p1.MvChild(e.Name, &p2.Inode, e.Name2, true)
		case p1 != nil:
			p1.RmChild(e.Name)
		case p2 != nil:
			p2.RmChild(e.Name2)
		}
		c.notif.entry(e.Parent, e.Name, 0)
		c.notif.entry(e.Parent2, e.Name2, 0)
		c.notif.content(e.Parent)
		c.notif.content(e.Parent2)
	case wire2.EvAttr, wire2.EvPublish:
		if e.Inode == nil {
			c.mu.Lock()
			if !c.listedL(e.Ino, e.Stamp) {
				delete(c.inodes, e.Ino)
			}
			c.mu.Unlock()
		} else {
			c.mu.Lock()
			if old, ok := c.inodes[e.Inode.Ino]; (!ok || old.Ver <= e.Inode.Ver) && !c.listedL(e.Inode.Ino, e.Stamp) {
				cp := *e.Inode
				c.putInodeL(e.Inode.Ino, &cp)
			}
			c.mu.Unlock()
			if fd := c.fileIf(e.Inode.Ino); fd != nil {
				fd.observe(e.Inode)
			}
		}
		ino := e.Ino
		if ino == 0 && e.Inode != nil {
			ino = e.Inode.Ino
		}
		if kern {
			c.notif.content(ino)
		}
	}
}

func verOf(e *wire2.Event) uint64 {
	if e.Inode != nil {
		return e.Inode.Ver
	}
	return 0
}

// resync: the stream lost events. Drop every cache and invalidate the kernel;
// everything revalidates lazily from metad.
func (c *Client) resync(head string) {
	c.stats.resyncs.Add(1)
	c.logf("RESYNC: dropping caches (head=%s)", head)
	defer c.afterResync()
	c.mu.Lock()
	root := c.inodes[wire2.RootIno]
	c.inodes = map[uint64]*wire2.Inode{}
	if root != nil {
		c.putInodeL(wire2.RootIno, root)
	}
	c.dirs = map[uint64]*dirc{}
	c.xc.mu.Lock()
	c.xc.m = nil // xattr changes in the gap logged events this mount never saw
	c.xc.mu.Unlock()
	c.resetBudgetsL()
	var files []*fileData
	for _, fd := range c.files {
		files = append(files, fd)
	}
	var kns []uint64
	for ino := range c.knodes {
		kns = append(kns, ino)
	}
	c.mu.Unlock()
	for _, fd := range files {
		fd.mu.Lock()
		if !fd.isDirty() {
			fd.have = false // next open re-reads the inode and adopts it
		}
		fd.mu.Unlock()
	}
	if head != "" {
		c.k.stamp.Store(head)
		c.setCaught(head) // nothing cached is older: the caches are empty
	}
	c.resyncing.Store(false)
	for _, ino := range kns {
		c.notif.content(ino)
		c.notif.allEntries(ino)
	}
}

// ---- notifier ----

type ntask struct {
	kind  int // 0 entry, 1 delete, 2 content, 3 all entries of a dir
	ino   uint64
	name  string
	child uint64
}

type notifier struct {
	c    *Client
	mu   sync.Mutex
	cond *sync.Cond
	q    []ntask
	hold bool // tests: the kernel invalidations queue up (a busy notifier)
	// attrQ counts, per inode, the queued invalidations of its kernel
	// attributes (content, attrs) not delivered yet (queued)
	attrQ map[uint64]int
	// watch replay (-notify): setxattr(user.pt.notify) through the mount so
	// the kernel raises IN_ATTRIB for inotify watchers of remote changes.
	wq chan string
}

func newNotifier(c *Client) *notifier {
	n := &notifier{c: c, wq: make(chan string, 8192), attrQ: map[uint64]int{}}
	n.cond = sync.NewCond(&n.mu)
	return n
}

func (n *notifier) watch(kn *node, name string) {
	if !n.c.cfg.Notify {
		return
	}
	p := filepath.Join(n.c.cfg.Mountpoint, kn.Path(nil), name)
	select {
	case n.wq <- p:
	default: // replay is best effort
	}
}

func (n *notifier) replay() {
	for p := range n.wq {
		if err := unix.Lsetxattr(p, "user.pt.notify", []byte("1"), 0); err != nil {
			n.c.vlogf("watch replay %s: %v", p, err)
		}
	}
}

func (n *notifier) push(t ntask) {
	if n.c.server == nil {
		return
	}
	n.mu.Lock()
	n.q = append(n.q, t)
	if t.kind == 2 || t.kind == 4 {
		n.attrQ[t.ino]++
	}
	n.cond.Signal()
	n.mu.Unlock()
}

// queued says an invalidation of ino's kernel attributes is queued and not
// delivered yet: what the kernel holds of them may be older than the
// caches (an event applied them, its invalidation is behind others).
func (n *notifier) queued(ino uint64) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.attrQ[ino] > 0
}

// delivered: t reached the kernel.
func (n *notifier) delivered(t ntask) {
	if t.kind != 2 && t.kind != 4 {
		return
	}
	n.mu.Lock()
	if n.attrQ[t.ino]--; n.attrQ[t.ino] <= 0 {
		delete(n.attrQ, t.ino)
	}
	n.mu.Unlock()
}

// holdQueue: tests only: while on, queued invalidations wait (as behind a
// notifier busy with other dirs).
func (n *notifier) holdQueue(on bool) {
	n.mu.Lock()
	n.hold = on
	n.cond.Signal()
	n.mu.Unlock()
}

func (n *notifier) entry(parent uint64, name string, _ int) {
	n.push(ntask{kind: 0, ino: parent, name: name})
}
func (n *notifier) del(parent uint64, name string, child uint64) {
	n.push(ntask{kind: 1, ino: parent, name: name, child: child})
}
func (n *notifier) content(ino uint64)    { n.push(ntask{kind: 2, ino: ino}) }
func (n *notifier) allEntries(ino uint64) { n.push(ntask{kind: 3, ino: ino}) }

// attrs invalidates only the kernel's attributes (FUSE_NOTIFY_INVAL_INODE
// with a negative offset keeps the page cache).
func (n *notifier) attrs(ino uint64) { n.push(ntask{kind: 4, ino: ino}) }

func (n *notifier) run() {
	c := n.c
	for {
		n.mu.Lock()
		for len(n.q) == 0 || n.hold {
			n.cond.Wait()
		}
		q := n.q
		n.q = nil
		n.mu.Unlock()
		for _, t := range q {
			kn := c.knode(t.ino)
			if kn == nil {
				n.delivered(t)
				continue
			}
			switch t.kind {
			case 0:
				kn.NotifyEntry(t.name)
				n.watch(kn, t.name)
			case 1:
				if ch := c.knode(t.child); ch != nil {
					kn.NotifyDelete(t.name, &ch.Inode)
				} else {
					kn.NotifyEntry(t.name)
				}
				n.watch(kn, "")
			case 2:
				kn.NotifyContent(0, 0)
				n.watch(kn, "")
			case 3:
				for name := range kn.Children() {
					kn.NotifyEntry(name)
				}
			case 4:
				kn.NotifyContent(-1, 0)
			case 5: // drop a cold dentry (cachebudget.go): no watch replay
				kn.NotifyEntry(t.name)
			}
			n.delivered(t)
		}
	}
}

var _ = fs.OK

// testRacedRead: tests only: every server lookup reply is treated as raced by
// an event frame (as on a busy volume), so its result is not cached.
var testRacedRead atomic.Bool

// testEventHook: tests only (records what a client applied).
// Atomic: clients of earlier tests may still be applying events when a test
// sets it.
var testEventHook atomic.Pointer[func(c *Client, e *wire2.Event)]

// recvGate (tests only): while on, event frames are held before this client
// receives them, as when the lag is upstream (metad's tailer, a hostd, the
// network): the client has no frame waiting, so fresh() stays true while its
// caches are seconds behind the server.
type recvGate struct {
	mu  sync.Mutex
	on  bool
	buf []wire2.Events
}

func (g *recvGate) held(es wire2.Events) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.on {
		return false
	}
	g.buf = append(g.buf, es)
	return true
}

func (g *recvGate) hold() { g.mu.Lock(); g.on = true; g.mu.Unlock() }

// release delivers the held frames in order up to (not including) the first
// event for which stop is true (nil: all of them, and the gate opens).
func (c *Client) releaseRecv(stop func(*wire2.Event) bool) {
	g := &c.testRecv
	g.mu.Lock()
	defer g.mu.Unlock()
	for len(g.buf) > 0 {
		es := g.buf[0]
		cut := -1
		for i := range es.Events {
			if stop != nil && stop(&es.Events[i]) {
				cut = i
				break
			}
		}
		if cut < 0 {
			g.buf = g.buf[1:]
			c.pushEvents(es)
			continue
		}
		if cut > 0 {
			c.pushEvents(wire2.Events{Events: es.Events[:cut]})
			g.buf[0] = wire2.Events{Head: es.Head, Events: es.Events[cut:]}
		}
		return
	}
	if stop == nil {
		g.on = false
	}
}
