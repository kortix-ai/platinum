package client2

// Kernel-side caching and round trips the kernel can skip (fastfuse).
//
// Leased subtree (exp "leasettl"): while this mount holds the lease nobody
// else changes the subtree (a recall flushes first, and every later remote
// change is pushed as an invalidation), so entries, attrs and negative
// entries of loaded dirs live 24 h in the kernel. The cache ends exactly
// when the lease does: release and loss invalidate every loaded dir's
// entries and listing, its children's attrs, and every negative entry this
// mount handed out under the lease (remembered per lease, up to negMax;
// past that, negatives get leasedNegShort).
//
// Close without FLUSH (exp "noflush"): read-only opens have nothing to
// flush.

import (
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"
)

const (
	longTTL        = 24 * time.Hour
	leasedNegShort = 5 * time.Second
	negMax         = 1 << 16
)

// leasedTTL: kernel entry/attr timeout inside a loaded leased dir.
func (c *Client) leasedTTL() time.Duration {
	if c.exp("leasettl") {
		return longTTL
	}
	return leasedTimeout
}

// leasedEntry marks a reply for a child of parent as cacheable for the
// lease's life when parent is loaded under our lease.
func (c *Client) leasedEntry(parent uint64, out *fuse.EntryOut) {
	if !c.isLoaded(parent) {
		return
	}
	t := c.leasedTTL()
	out.SetEntryTimeout(t)
	out.SetAttrTimeout(t)
}

type negKey struct {
	parent uint64
	name   string
}

// leasedNeg sets the timeout of a negative entry for name in a loaded
// leased dir, remembering it so the lease's end can drop it by name.
func (c *Client) leasedNeg(parent uint64, name string, out *fuse.EntryOut) {
	l := c.leaseFor(parent)
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.readable() || !l.loaded[parent] {
		return
	}
	if !c.exp("leasettl") {
		out.SetEntryTimeout(leasedTimeout)
		return
	}
	k := negKey{parent, name}
	if _, ok := l.negs[k]; !ok && len(l.negs) >= negMax {
		out.SetEntryTimeout(leasedNegShort)
		return
	}
	if l.negs == nil {
		l.negs = map[negKey]struct{}{}
	}
	l.negs[k] = struct{}{}
	out.SetEntryTimeout(longTTL)
}

// invalidateLoaded ends the kernel's lease-long caching of l's subtree.
// Called once the lease no longer covers the subtree (release, loss).
func (c *Client) invalidateLoaded(l *lease, loaded map[uint64]bool) {
	if !c.exp("leasettl") {
		return
	}
	l.mu.Lock()
	negs := l.negs
	l.negs = nil
	l.mu.Unlock()
	var kids []uint64
	c.mu.Lock()
	for d := range loaded {
		if dc := c.dirs[d]; dc != nil {
			for _, e := range dc.ents {
				kids = append(kids, e.Ino)
			}
		}
	}
	c.mu.Unlock()
	for d := range loaded {
		c.notif.allEntries(d)
		c.notif.content(d)
	}
	for _, k := range kids {
		c.notif.attrs(k)
	}
	for k := range negs {
		c.notif.entry(k.parent, k.name, 0)
	}
}

// openFlags: FOPEN_* bits for a new handle on an sfs file. A read-only
// close has nothing to publish. (Write opens keep FLUSH: publishing at
// RELEASE instead ran up to max_background publishes concurrently with the
// tool's own requests on 2 vCPUs and measured slower: tar x 6.8 → 9.3 s.)
func (c *Client) openFlags(parent uint64, write bool) uint32 {
	if c.exp("noflush") && !write {
		return fuse.FOPEN_NOFLUSH
	}
	return 0
}
