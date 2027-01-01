package client2

// Direct answers outrank the cache.
//
// Rule: a client never contradicts what the server last told it directly.
// The caches are kept by the event stream, which can lag the server by any
// amount; an op that goes to metad regardless of the cache (every shared
// mutation, and a read the cache could not answer) can get an answer that
// is newer than everything the stream has applied: mkdir answers EEXIST for a
// name the cache still lists as absent (another client made it a moment
// ago), unlink answers ENOENT for a name the cache still holds, rmdir answers
// ENOTEMPTY for a dir whose cached listing is empty, a lookup returns a name
// that a complete cached listing lacks. Answering the next lookup or readdir
// from that cache would tell the caller the opposite of what the server just
// said (git: mkdir objects/ab -> EEXIST, then open objects/ab/tmp_obj ->
// ENOENT, "unable to create temporary file").
//
// So every reply that states a fact about a name (any errno of a namespace
// mutation, a no-op answer such as create's existing inode, a lookup or
// getattr result) carries At, the log head its transaction saw (wire2.Resp).
// The client then, at once and before the op returns:
//   - forgets what it cached about each name, listing or inode the reply
//     speaks for (or stores the reply's own record when it has one), so no
//     cached state older than the reply survives for it;
//   - pins them until the stream has applied the log through At: while
//     pinned, lookup / getattr / readdir of them skip the cache and ask metad
//     (events still apply, but a lagging stream can only replay states older
//     than the reply, which must not be served);
//   - queues the kernel invalidation (dentry, listing, attrs), and negative
//     dentries in shared dirs are not cached by the kernel at all (fs.go
//     Lookup): the kernel's own negative dentry from the lookup that preceded
//     a mkdir cannot be invalidated synchronously (the mkdir holds the
//     parent's lock), so it must not exist.
// Enforced in: ops.go (mutation replies), client.go lookup/getattr/readdir
// (read replies and the pin checks), events.go applier (stream position),
// fs.go Lookup (kernel negative entries).

import (
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// pin: until the stream has applied the log through at ("" = a server that
// sends no At: until a fixed time instead).
type pin struct {
	at    string
	until time.Time
}

type proofs struct {
	names map[uint64]map[string]pin // dir -> name ("" = the dir's listing)
	attrs map[uint64]pin
	gone  map[uint64]pin // inodes metad answered do not exist (distrustInode)
	n     int
}

// noAtPin: how long a pin without At holds (the settle bound).
const noAtPin = 2 * time.Second

func (c *Client) caughtUp() string {
	c.smu.Lock()
	defer c.smu.Unlock()
	return c.caught
}

// setCaught: the stream has applied everything up to st (a frame's head).
func (c *Client) setCaught(st string) {
	c.smu.Lock()
	if st > c.caught {
		c.caught = st
	}
	c.smu.Unlock()
}

func (p pin) live(caught string, now time.Time) bool {
	if p.at != "" {
		return caught < p.at
	}
	return now.Before(p.until)
}

// newPin returns false when the stream already covers at (nothing to pin).
func (c *Client) newPin(at string) (pin, bool) {
	if at == "" {
		return pin{until: time.Now().Add(noAtPin)}, true
	}
	if c.caughtUp() >= at {
		return pin{}, false
	}
	return pin{at: at}, true
}

// pinNameLocked: c.mu held.
func (c *Client) pinNameLocked(dir uint64, name string, p pin) {
	if c.pf.names == nil {
		c.pf.names = map[uint64]map[string]pin{}
		c.pf.attrs = map[uint64]pin{}
	}
	m := c.pf.names[dir]
	if m == nil {
		m = map[string]pin{}
		c.pf.names[dir] = m
	}
	if old, ok := m[name]; !ok || old.at < p.at || (p.at == "" && old.at == "") {
		if !ok {
			c.pf.n++
		}
		m[name] = p
	}
	c.sweepPinsLocked()
}

func (c *Client) pinAttrLocked(ino uint64, p pin) {
	if c.pf.attrs == nil {
		c.pf.names = map[uint64]map[string]pin{}
		c.pf.attrs = map[uint64]pin{}
	}
	if old, ok := c.pf.attrs[ino]; !ok || old.at < p.at || (p.at == "" && old.at == "") {
		if !ok {
			c.pf.n++
		}
		c.pf.attrs[ino] = p
	}
	c.sweepPinsLocked()
}

// sweepPinsLocked drops released pins once there are many (they are also
// dropped lazily when checked).
func (c *Client) sweepPinsLocked() {
	if c.pf.n < 4096 {
		return
	}
	caught, now := c.caughtUp(), time.Now()
	n := 0
	for d, m := range c.pf.names {
		for k, p := range m {
			if !p.live(caught, now) {
				delete(m, k)
			}
		}
		if len(m) == 0 {
			delete(c.pf.names, d)
		}
		n += len(m)
	}
	for k, p := range c.pf.attrs {
		if !p.live(caught, now) {
			delete(c.pf.attrs, k)
		}
	}
	for k, p := range c.pf.gone {
		if !p.live(caught, now) {
			delete(c.pf.gone, k)
		}
	}
	c.pf.n = n + len(c.pf.attrs) + len(c.pf.gone)
	if c.pf.n >= 2048 {
		c.pf.n = 2048 // sweep again after 2048 more, not on every insert
	}
}

// namePinned: the cache must not answer for dir/name (nor for dir's listing
// when name == "": any pin in dir counts, a listing holds every name).
func (c *Client) namePinned(dir uint64, name string) bool {
	caught, now := c.caughtUp(), time.Now()
	c.mu.Lock()
	defer c.mu.Unlock()
	m := c.pf.names[dir]
	if m == nil {
		return false
	}
	live := false
	for k, p := range m {
		if name != "" && k != name && k != "" {
			continue
		}
		if p.live(caught, now) {
			live = true
		} else {
			delete(m, k)
			c.pf.n--
		}
	}
	if len(m) == 0 {
		delete(c.pf.names, dir)
	}
	return live
}

func (c *Client) attrPinned(ino uint64) bool {
	caught, now := c.caughtUp(), time.Now()
	c.mu.Lock()
	defer c.mu.Unlock()
	p, ok := c.pf.attrs[ino]
	if !ok {
		return false
	}
	if p.live(caught, now) {
		return true
	}
	delete(c.pf.attrs, ino)
	c.pf.n--
	return false
}

// distrustName: the server just spoke for dir/name without a record for it:
// drop the cached dentry (the parent listing is no longer known complete),
// pin it, and invalidate the kernel's dentry.
func (c *Client) distrustName(dir uint64, name string, at string) {
	p, need := c.newPin(at)
	c.mu.Lock()
	if d := c.dirs[dir]; d != nil {
		d.del(name)
		d.incomplete()
	}
	if need {
		c.pinNameLocked(dir, name, p)
	}
	c.mu.Unlock()
	c.dirChanged(dir)
	c.notif.entry(dir, name, 0)
}

// nameExists: the server just answered that dir/name exists (EEXIST,
// ENOTDIR, EISDIR) without a record for it. A dir loaded under our lease
// answers lookups from its cache alone (no pin is consulted), so the name
// must not be dropped from it: the shared op that got the answer may have
// raced a grant of dir, whose load then read the name from metad (and
// nobody else can change dir while we hold it). Dropping it made the next
// lookup on this mount answer ENOENT, and a later O_EXCL create of the
// name succeed locally. A loaded cache that lacks the name is behind
// metad: it stops being authoritative until loaded again.
func (c *Client) nameExists(dir uint64, name string, at string) {
	if l := c.leaseFor(dir); l != nil {
		l.mu.Lock()
		if l.readable() && l.loaded[dir] {
			c.mu.Lock()
			ok := false
			if d := c.dirs[dir]; d != nil {
				_, ok = d.ents[name]
			}
			c.mu.Unlock()
			if ok {
				l.mu.Unlock()
				c.notif.entry(dir, name, 0) // the kernel's (negative) dentry predates the answer
				return
			}
			delete(l.loaded, dir)
		}
		l.mu.Unlock()
	}
	c.distrustName(dir, name, at)
}

// unload: dir's cache was contradicted by a direct answer: if it is loaded
// under our lease, it is no longer authoritative (the next leased op in it
// loads it again from metad).
func (c *Client) unload(dir uint64) {
	if l := c.leaseFor(dir); l != nil {
		l.mu.Lock()
		delete(l.loaded, dir)
		l.mu.Unlock()
	}
}

// distrustDir: the server spoke for dir's contents (ENOTEMPTY) or existence
// (ENOENT for a parent): drop its listing, pin it.
func (c *Client) distrustDir(dir uint64, at string, gone bool) {
	c.unload(dir)
	p, need := c.newPin(at)
	c.mu.Lock()
	if d := c.dirs[dir]; d != nil {
		d.incomplete()
		if gone {
			delete(c.dirs, dir)
		}
	}
	var gp uint64
	var gname string
	if gone {
		delete(c.inodes, dir)
		// and its dentry in its parent (dirs have one parent)
		if gp = c.parentOfLocked(dir); gp != 0 {
			if d := c.dirs[gp]; d != nil {
				for n, e := range d.ents {
					if e.Ino == dir {
						gname = n
						d.del(n)
						d.incomplete()
						break
					}
				}
			}
		}
	}
	if need {
		c.pinNameLocked(dir, "", p)
		if gone {
			c.pinAttrLocked(dir, p)
			if gname != "" {
				c.pinNameLocked(gp, gname, p)
			}
		}
	}
	c.mu.Unlock()
	if gname != "" {
		c.notif.entry(gp, gname, 0)
	}
	c.dirChanged(dir)
	c.notif.content(dir)
}

// parentOfLocked: c.mu held (dl.lmu nests inside it, as in applyEvent).
func (c *Client) parentOfLocked(ino uint64) uint64 { return c.parentOf(ino) }

func (c *Client) distrustAttr(ino uint64, at string) {
	p, need := c.newPin(at)
	c.mu.Lock()
	delete(c.inodes, ino)
	if need {
		c.pinAttrLocked(ino, p)
	}
	c.mu.Unlock()
	c.notif.content(ino)
}

// goneLocked: metad answered that ino does not exist and the stream has not
// applied that yet (c.mu held). A cached dentry naming ino is never served.
func (c *Client) goneLocked(ino uint64) bool {
	p, ok := c.pf.gone[ino]
	if !ok {
		return false
	}
	if p.live(c.caughtUp(), time.Now()) {
		return true
	}
	delete(c.pf.gone, ino)
	c.pf.n--
	return false
}

// distrustInode: metad answered that ino does not exist (getattr / setattr /
// getxattrs ENOENT). Every cached name that points at it is as old as the
// cached record, and a lagging stream can still replay states older than the
// answer (a binding to ino, or the writer's intermediate state naming another
// inode that is just as dead: tmp -> f, then f replaced again). So, before
// the op returns: drop the record and every cached dentry naming ino, pin
// those names and ino until the stream has applied the log through at (the
// next lookup of any of them asks metad and gets the current inode or a true
// ENOENT), and queue the kernel's dentry and attr invalidations. A file this
// mount has open stays readable and fstat-able until close (as after the
// unlink event: dropFile marks it gone; it is never switched to the new file).
// Cost: only on this path; a scan of the parent's cached listing (every
// listing if the parent is unknown or the inode had hard links) and one
// lookup round trip per pinned name until the stream catches up.
func (c *Client) distrustInode(ino uint64, at string) {
	if ino == 0 || ino == wire2.RootIno {
		return
	}
	type dname struct {
		dir  uint64
		name string
	}
	var names []dname
	p, need := c.newPin(at)
	c.mu.Lock()
	old := c.inodes[ino]
	delete(c.inodes, ino)
	scan := func(dir uint64, d *dirc) {
		for n, e := range d.ents {
			if e.Ino == ino {
				names = append(names, dname{dir, n})
				d.del(n)
				d.incomplete()
			}
		}
	}
	pdir := c.parentOfLocked(ino)
	if d := c.dirs[pdir]; d != nil {
		scan(pdir, d)
	}
	if pdir == 0 || old == nil || old.Nlink > 1 {
		for dir, d := range c.dirs {
			if dir != pdir {
				scan(dir, d)
			}
		}
	}
	if need {
		c.pinAttrLocked(ino, p)
		if c.pf.gone == nil {
			c.pf.gone = map[uint64]pin{}
		}
		if _, ok := c.pf.gone[ino]; !ok {
			c.pf.n++
		}
		c.pf.gone[ino] = p
		for _, x := range names {
			c.pinNameLocked(x.dir, x.name, p)
		}
	}
	c.mu.Unlock()
	for _, x := range names {
		c.dirChanged(x.dir)
		c.notif.entry(x.dir, x.name, 0)
	}
	c.dropFile(ino) // an open file becomes gone (stays readable); else its data cache goes
	c.notif.content(ino)
}

// distrustGone: ino was the cached child of a name the server says is gone
// (unlink/rmdir/rename ENOENT): its record may be gone too. The kernel may
// still hold a positive dentry and attrs for it, and the dentry cannot be
// invalidated before the op returns (the parent is locked); its attrs can,
// synchronously (no lock): the next stat then asks us, getattr asks metad
// (pinned), ENOENT becomes ESTALE and the kernel walks again with a fresh
// lookup, which asks metad (pinned name) and gets ENOENT.
func (c *Client) distrustGone(ino uint64, at string) {
	if ino == 0 || ino == wire2.RootIno {
		return
	}
	p, need := c.newPin(at)
	c.mu.Lock()
	delete(c.inodes, ino)
	if need {
		c.pinAttrLocked(ino, p)
	}
	c.mu.Unlock()
	if c.server != nil {
		if kn := c.knode(ino); kn != nil {
			kn.NotifyContent(-1, 0) // attrs only: never waits on a page or inode lock
		}
	}
}

// pinRead: a read reply (lookup/getattr) newer than the stream: pin what it
// spoke for so a lagging stream's older states are not served after it.
func (c *Client) pinRead(dir uint64, name string, ino uint64, at string) {
	if at == "" {
		return
	}
	p, need := c.newPin(at)
	if !need {
		return
	}
	c.mu.Lock()
	if name != "" {
		c.pinNameLocked(dir, name, p)
	}
	if ino != 0 {
		c.pinAttrLocked(ino, p)
	}
	c.mu.Unlock()
}

// learnFailed: a shared namespace mutation was refused (nothing committed):
// its errno proves facts about the names it named. p2/n2: rename's target.
func (c *Client) learnFailed(op string, p1 uint64, n1 string, p2 uint64, n2 string, ino uint64, r *wire2.Resp, errno syscall.Errno) {
	at := ""
	if r != nil {
		at = r.At
	}
	switch errno {
	case syscall.EEXIST, syscall.ENOTDIR, syscall.EISDIR:
		// the name exists (and is / is not a dir)
		if op == wire2.ORename {
			c.nameExists(p2, n2, at)
			c.nameExists(p1, n1, at)
		} else {
			c.nameExists(p1, n1, at)
		}
	case syscall.ENOENT:
		switch op {
		case wire2.OUnlink, wire2.ORmdir:
			c.distrustName(p1, n1, at)
			c.distrustGone(ino, at)
		case wire2.ORename: // the source (or exchange target, or target dir) is gone
			c.distrustName(p1, n1, at)
			c.distrustGone(ino, at)
			c.distrustName(p2, n2, at)
			c.distrustDir(p2, at, false)
		case wire2.OLink: // the source inode or the target dir is gone
			c.distrustAttr(ino, at)
			c.distrustName(p1, n1, at)
			c.distrustDir(p1, at, false)
		default: // create, mkdir, symlink, mknod: the parent dir is gone
			c.distrustName(p1, n1, at)
			c.distrustDir(p1, at, true)
		}
	case syscall.ENOTEMPTY:
		// the dir named (rmdir's victim, rename's target) has children
		dir, name := p1, n1
		if op == wire2.ORename {
			dir, name = p2, n2
		}
		ch := c.childDir(dir, name)
		if r != nil && r.Inode != nil && r.Inode.Ino != 0 {
			ch = r.Inode.Ino // metad names the non-empty dir (our cache may not know it)
		}
		if ch != 0 {
			c.distrustDir(ch, at, false)
		}
		c.distrustName(dir, name, at)
	}
}
