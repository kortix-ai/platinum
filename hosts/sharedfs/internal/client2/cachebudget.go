package client2

// Memory budgets for the per-mount metadata caches: inode records
// (c.inodes), directory entries (c.dirs) and sorted listings (node.lc).
// Each is a CLOCK (second chance) ring over the keys: a hit sets the entry's
// reference bit, the hand clears set bits and evicts the first clear entry
// it may drop. A dropped entry is refetched from metad on its next use, as
// if it had never been cached; nothing is evicted that the cache cannot
// recreate:
//   - an inode whose file is open or holds dirty or unpublished data
//     (fileData.busy), or one under a lease of ours (the lease's local state is the only
//     copy of its unflushed changes),
//   - a dir listing under a lease of ours (loaded = authoritative),
//   - the root inode.
// Kernel-referenced nodes (knodes) are never touched: the kernel decides
// when to FORGET them. Budget 0 = unbounded (the default).

import (
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Approximate bytes per entry, used to split a byte budget into counts
// (map slot + record + clock slot; a dirent: map slot + Dirent + name).
const (
	inodeCost   = 240
	direntCost  = 120
	listEntCost = 64
)

// CacheBudget splits bytes across the caches (inodes 35%, dir entries 30%,
// listings 10%) and returns the per-cache entry counts. The other 25% is
// InlineBudget's.
func CacheBudget(bytes int64) (inodes, dirents, listEnts int) {
	if bytes <= 0 {
		return 0, 0, 0
	}
	return int(bytes * 35 / 100 / inodeCost), int(bytes * 30 / 100 / direntCost), int(bytes * 10 / 100 / listEntCost)
}

// InlineBudget: the bytes of small files' contents the inode records may
// carry (25% of the budget). A small file's record arrives with its bytes
// (readdirplus, lookup, getattr: metad smallfiles.go) so that reading it
// costs no chunk fetch. Those bytes are up to InlineMax per record, and
// counting them as part of a record (inodeCost) let a listing of many
// small files hold gigabytes the budget never saw. They are a partition of
// their own: over it, the oldest records lose their bytes (the records
// stay; the next open's check brings the bytes again), and no other cache
// gives way.
func InlineBudget(bytes int64) int64 {
	if bytes <= 0 {
		return 0
	}
	return bytes * 25 / 100
}

type clock struct {
	keys []uint64
	ref  []bool
	pos  map[uint64]int
	hand int
}

func (k *clock) add(x uint64) {
	if k.pos == nil {
		k.pos = map[uint64]int{}
	}
	if i, ok := k.pos[x]; ok {
		k.ref[i] = true
		return
	}
	k.pos[x] = len(k.keys)
	k.keys = append(k.keys, x)
	// a new entry starts referenced: it is about to be used (a listing's
	// entries are looked up right after the fill), so the hand passes it
	// once before it can go; else a scan evicts what it just fetched
	k.ref = append(k.ref, true)
}

func (k *clock) touch(x uint64) {
	if i, ok := k.pos[x]; ok && !k.ref[i] {
		k.ref[i] = true
	}
}

func (k *clock) remove(x uint64) {
	i, ok := k.pos[x]
	if !ok {
		return
	}
	last := len(k.keys) - 1
	if i != last {
		k.keys[i], k.ref[i] = k.keys[last], k.ref[last]
		k.pos[k.keys[i]] = i
	}
	k.keys, k.ref = k.keys[:last], k.ref[:last]
	delete(k.pos, x)
	if k.hand > len(k.keys) {
		k.hand = 0
	}
}

func (k *clock) reset() { *k = clock{} }

// sweep advances the hand over at most limit slots and returns keys to
// evict (removed from the ring), at most n. live(x): x is still in the
// cache (a slot whose key was deleted elsewhere is dropped); keep(x): x may
// not be evicted now.
func (k *clock) sweep(n, limit int, live, keep func(uint64) bool) []uint64 {
	var out []uint64
	for steps := 0; steps < limit && len(out) < n && len(k.keys) > 0; steps++ {
		if k.hand >= len(k.keys) {
			k.hand = 0
		}
		x := k.keys[k.hand]
		switch {
		case !live(x):
			k.remove(x) // the slot now holds another key: do not advance
			continue
		case k.ref[k.hand]:
			k.ref[k.hand] = false
		case keep(x):
		default:
			k.remove(x)
			out = append(out, x)
			continue
		}
		k.hand++
	}
	return out
}

type budgets struct {
	maxInodes, maxDirents, maxListEnts int
	maxInline                          int64 // InlineBudget (0 = unbounded)
	inlineAdded                        int64 // inline bytes cached since the last count
	strippedInline                     int64
	ic, dc, lc                         clock
	dirents                            int // ents in c.dirs as last counted (+ installs since)
	listEnts                           int // ents in cached listings (approx: +add, -evict)
	listLen                            map[uint64]int
	kick                               chan struct{}
	evictedInodes, evictedDirs         int64
	evictedLists                       int64
}

func (c *Client) budgetsOn() bool {
	b := &c.bud
	return b.maxInodes > 0 || b.maxDirents > 0 || b.maxListEnts > 0 || b.maxInline > 0
}

func (c *Client) initBudgets() {
	b := &c.bud
	b.maxInodes, b.maxDirents, b.maxListEnts = c.cfg.MaxInodes, c.cfg.MaxDirents, c.cfg.MaxListEnts
	if c.cfg.CacheBytes > 0 {
		b.maxInodes, b.maxDirents, b.maxListEnts = CacheBudget(c.cfg.CacheBytes)
		b.maxInline = InlineBudget(c.cfg.CacheBytes)
	}
	b.listLen = map[uint64]int{}
	b.kick = make(chan struct{}, 1)
	if c.budgetsOn() {
		go c.evictor()
	}
}

func (c *Client) kickEvict() {
	select {
	case c.bud.kick <- struct{}{}:
	default:
	}
}

// putInodeL installs an inode record (c.mu held).
func (c *Client) putInodeL(ino uint64, in *wire2.Inode) {
	c.inodes[ino] = in
	if b := &c.bud; b.maxInline > 0 && len(in.Inline) > 0 {
		b.inlineAdded += int64(len(in.Inline))
		if b.inlineAdded > b.maxInline/8 {
			c.kickEvict()
		}
	}
	if b := &c.bud; b.maxInodes > 0 {
		b.ic.add(ino)
		if len(c.inodes) > b.maxInodes {
			c.kickEvict()
		}
	}
}

// putDirL installs a dir's dentry cache (c.mu held).
func (c *Client) putDirL(dir uint64, d *dirc) {
	c.dirs[dir] = d
	if b := &c.bud; b.maxDirents > 0 {
		b.dc.add(dir)
		b.dirents += len(d.ents) + 1
		if b.dirents > b.maxDirents {
			c.kickEvict()
		}
	}
}

// touchInodeL / touchDirL: a cache hit (c.mu held).
func (c *Client) touchInodeL(ino uint64) {
	if c.bud.maxInodes > 0 {
		c.bud.ic.touch(ino)
	}
}

func (c *Client) touchDirL(dir uint64) {
	if c.bud.maxDirents > 0 {
		c.bud.dc.touch(dir)
	}
}

func (c *Client) lcTouch(n *node) {
	if c.bud.maxListEnts > 0 {
		c.mu.Lock()
		c.bud.lc.touch(n.ino)
		c.mu.Unlock()
	}
}

func (c *Client) lcAdd(n *node, ents int) {
	b := &c.bud
	if b.maxListEnts <= 0 {
		return
	}
	c.mu.Lock()
	b.lc.add(n.ino)
	b.listEnts += ents - b.listLen[n.ino]
	b.listLen[n.ino] = ents
	over := b.listEnts > b.maxListEnts
	c.mu.Unlock()
	if over {
		c.kickEvict()
	}
}

// resetBudgetsL: every cache was dropped (resync; c.mu held).
func (c *Client) resetBudgetsL() {
	b := &c.bud
	b.ic.reset()
	b.dc.reset()
	b.dirents = 0
	if b.maxInodes > 0 {
		for ino := range c.inodes {
			b.ic.add(ino)
		}
	}
}

func (c *Client) evictor() {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	for {
		select {
		case <-c.stop:
			return
		case <-c.bud.kick:
		case <-t.C:
		}
		c.evictOnce()
	}
}

const evictBatch = 2048

// evictOnce brings every cache down to 90% of its budget, in batches so a
// FUSE op never waits long for c.mu.
func (c *Client) evictOnce() {
	b := &c.bud
	c.trimInline()
	if b.maxInodes > 0 {
		for {
			c.mu.Lock()
			over := len(c.inodes) - b.maxInodes*9/10
			if len(c.inodes) <= b.maxInodes && len(b.ic.keys) <= 2*b.maxInodes || over <= 0 {
				c.mu.Unlock()
				break
			}
			leased := c.anyLease()
			vs := b.ic.sweep(min(over, evictBatch), 4*evictBatch,
				func(x uint64) bool { _, ok := c.inodes[x]; return ok },
				func(x uint64) bool { return c.keepInodeL(x, leased) })
			for _, x := range vs {
				delete(c.inodes, x)
			}
			b.evictedInodes += int64(len(vs))
			c.mu.Unlock()
			c.dropKernelEntries(vs)
			if len(vs) == 0 {
				break // everything left is pinned
			}
		}
	}
	if b.maxDirents > 0 {
		c.mu.Lock()
		n := 0
		for _, d := range c.dirs {
			n += len(d.ents) + 1
		}
		b.dirents = n
		c.mu.Unlock()
		for {
			c.mu.Lock()
			if b.dirents <= b.maxDirents && len(b.dc.keys) <= 2*len(c.dirs)+evictBatch {
				c.mu.Unlock()
				break
			}
			target := b.maxDirents * 9 / 10
			leased := c.anyLease()
			vs := b.dc.sweep(evictBatch/16+1, 4*evictBatch,
				func(x uint64) bool { _, ok := c.dirs[x]; return ok },
				func(x uint64) bool { return leased && c.leaseFor(x) != nil })
			for _, x := range vs {
				b.dirents -= len(c.dirs[x].ents) + 1
				delete(c.dirs, x)
			}
			b.evictedDirs += int64(len(vs))
			done := b.dirents <= target
			c.mu.Unlock()
			if len(vs) == 0 || done {
				break
			}
		}
	}
	if b.maxListEnts > 0 {
		for {
			c.mu.Lock()
			if b.listEnts <= b.maxListEnts*9/10 {
				c.mu.Unlock()
				break
			}
			vs := b.lc.sweep(evictBatch/16+1, 4*evictBatch,
				func(x uint64) bool { return true },
				func(x uint64) bool { return false })
			for _, x := range vs {
				if kn := c.knodes[x]; kn != nil {
					kn.lc.Store(nil)
				}
				b.listEnts -= b.listLen[x]
				delete(b.listLen, x)
			}
			b.evictedLists += int64(len(vs))
			c.mu.Unlock()
			if len(vs) == 0 {
				break
			}
		}
	}
}

// rideAlong: the record carries a small file's bytes besides naming its
// chunk (metad smallfiles.go), so dropping them loses nothing.
func rideAlong(in *wire2.Inode) bool {
	return in != nil && len(in.Inline) > 0 && in.NChunks == 1 && in.C1 != ""
}

// trimInline brings the small-file bytes the inode records carry down to
// 90% of InlineBudget once enough were added since the last count: the
// records the inode clock's hand reaches first lose their bytes (the
// records stay). A record whose bytes are the file itself (no chunk) keeps
// them.
func (c *Client) trimInline() {
	b := &c.bud
	c.mu.Lock()
	defer c.mu.Unlock()
	if b.maxInline <= 0 || b.inlineAdded <= b.maxInline/8 {
		return
	}
	b.inlineAdded = 0
	var total int64
	for _, in := range c.inodes {
		if rideAlong(in) {
			total += int64(len(in.Inline))
		}
	}
	if total <= b.maxInline {
		return
	}
	target := b.maxInline * 9 / 10
	strip := func(x uint64) {
		if in := c.inodes[x]; rideAlong(in) {
			total -= int64(len(in.Inline))
			cp := *in
			cp.Inline = nil
			c.inodes[x] = &cp
			b.strippedInline++
		}
	}
	if n := len(b.ic.keys); n > 0 { // oldest first: from the clock's hand on
		for i := 0; i < n && total > target; i++ {
			strip(b.ic.keys[(b.ic.hand+i)%n])
		}
	}
	for x := range c.inodes { // records outside the clock (no inode budget)
		if total <= target {
			break
		}
		strip(x)
	}
}

// dropKernelEntries asks the kernel to drop the dentries of evicted
// records no handle has open. The kernel only FORGETs a node when it drops
// its dentry, which it otherwise does only under memory pressure, and every
// node it holds keeps a go-fuse inode and our node alive (most of a large
// tree's memory). Cost: the next use of the name is a LOOKUP again.
func (c *Client) dropKernelEntries(inos []uint64) {
	if c.server == nil {
		return
	}
	for _, x := range inos {
		c.mu.Lock()
		kn := c.knodes[x]
		fd := c.files[x]
		c.mu.Unlock()
		if kn == nil || (fd != nil && fd.busy()) {
			continue
		}
		name, p := kn.Parent()
		if p == nil {
			continue
		}
		c.notif.push(ntask{kind: 5, ino: p.StableAttr().Ino, name: name})
		c.stats.kernDrops.Add(1)
	}
}

// busy: fd is open, or holds data or a request not yet published (an
// in-flight state takes fd.mu: if it is held, the file counts as busy).
// Never waits for fd.mu (callers may hold c.mu; the lock order is fd.mu
// then c.mu).
func (fd *fileData) busy() bool {
	if !fd.mu.TryLock() {
		return true
	}
	defer fd.mu.Unlock()
	return fd.opens > 0 || fd.writers > 0 || fd.isDirty() || len(fd.appendBuf) > 0 || fd.unk != nil ||
		fd.pubRunning || fd.appending || fd.lost || len(fd.pre) > 0
}

func (c *Client) anyLease() bool {
	c.dl.lmu.Lock()
	defer c.dl.lmu.Unlock()
	return len(c.dl.leases) > 0
}

// keepInodeL: ino must stay cached (c.mu held).
func (c *Client) keepInodeL(ino uint64, leased bool) bool {
	if ino == wire2.RootIno {
		return true
	}
	if fd := c.files[ino]; fd != nil && fd.busy() {
		return true // open, dirty or unpublished file state refers to it
	}
	if !leased {
		return false
	}
	return c.leaseFor(ino) != nil || c.leaseFor(c.parentOf(ino)) != nil
}
