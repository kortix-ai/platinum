package metad

// Extended attributes (user.* only; wire2/posix.go). All of an inode's
// xattrs live in ONE versioned row, kX ("xa", ino) -> JSON list, written
// through the MVCC layer (vset/vclear): a fork or a time-travel session reads
// them as of its stamp, like inodes and dirents, and a fork's change hides
// the parent's row (a removal of the last one is a tombstone). A change bumps
// the inode's ctime and logs EvAttr with the inode, so other mounts drop
// their cached xattrs.
//
// Volumes written before kX kept one unversioned row per name ("x", ino,
// name); those are still read (own layer, over the kX list) and are folded
// into the kX row by the next set or remove on that inode.
//
// Usage: an inode's xattrs (names + values) count in the volume's logical
// bytes, ("stat", "bytes"), like file contents: statfs, the usage the
// control plane meters and the byte quota all see them, and a set that
// would take the volume past its quota answers ENOSPC. Each set and remove
// moves the counter by the change in the inode's list, and an inode's
// reaping takes its list off. Lists written before this was counted were
// never added: changing or dropping one takes off bytes that were never
// put on (the counter can read low by at most what existed then).

import (
	"encoding/json"
	"sort"
	"strings"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func (k *keys) xattr(ino uint64, name string) []byte { return cat(k.p, pack("x", ino, name)) }
func (k *keys) xattrPrefix(ino uint64) []byte        { return cat(k.p, pack("x", ino)) }

// xused exists once any inode of the volume got an xattr: until then an
// unlink skips the per-inode range clear (a range clear per reaped inode cost
// ~15% of batch throughput).
func (k *keys) xused() []byte { return cat(k.p, pack("xused")) }

// xattrsUsed: snapshot read, once per txc. Safe without a conflict range: a
// setxattr on the inode being reaped writes that inode, which the reaping
// txn read, so one of the two aborts and retries after the other.
func (c *txc) xattrsUsed() bool {
	if c.xused == 0 {
		c.xused = 1
		if must(c.tx.SnapGet(c.k.xused())) != nil {
			c.xused = 2
		}
	}
	return c.xused == 2
}

// xattrsInherited: whether a volume this one was forked from ever had an
// xattr: its files' lists are read through to it. Read once per volume: one
// set there after the fork is not this volume's.
func (c *txc) xattrsInherited() bool {
	if !c.v.isFork() {
		return false
	}
	if c.v.xinherit.Load() == 0 {
		n := int32(1)
		for _, l := range c.v.chain[1:] {
			if must(c.tx.SnapGet(l.k.xused())) != nil {
				n = 2
			}
		}
		c.v.xinherit.Store(n)
	}
	return c.v.xinherit.Load() == 2
}

func (c *txc) xattrList(ino uint64) []wire2.Xattr {
	out, _ := c.xattrListL(ino)
	return out
}

// xattrListL: the merged list, and whether legacy per-name rows exist.
func (c *txc) xattrListL(ino uint64) ([]wire2.Xattr, bool) {
	m := map[string][]byte{}
	if v, _ := c.vget(kX, ino).Get(); v != nil {
		var xs []wire2.Xattr
		if err := json.Unmarshal(v, &xs); err == nil {
			for _, x := range xs {
				m[x.Name] = x.Value
			}
		}
	}
	pre := c.k.xattrPrefix(ino)
	b, e := prefixRange(pre)
	legacy := false
	for _, kv := range mustRange(c.tx.GetRange(b, e, 0)) {
		name, _, err := decodeStr(kv.Key[len(pre):])
		if err != nil {
			continue
		}
		legacy = true
		m[name] = kv.Value
	}
	if len(m) == 0 {
		return nil, legacy
	}
	out := make([]wire2.Xattr, 0, len(m))
	for n, v := range m {
		out = append(out, wire2.Xattr{Name: n, Value: v})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, legacy
}

// xattrsAny: whether each inode has xattrs (what getxattrs would list), all
// rows requested together: one round trip for a readdir page. A volume
// none of whose layers ever had one (xused) reads nothing more.
func (c *txc) xattrsAny(inos []uint64) []bool {
	out := make([]bool, len(inos))
	used := false
	for _, l := range c.layers() {
		if must(c.tx.SnapGet(l.k.xused())) != nil {
			used = true
			break
		}
	}
	if !used {
		return out
	}
	type pend struct {
		x   *vfut
		leg RangeFuture
	}
	ps := make([]pend, len(inos))
	for i, ino := range inos {
		b, e := prefixRange(c.k.xattrPrefix(ino))
		ps[i] = pend{c.vget(kX, ino), c.tx.GetRange(b, e, 1)}
	}
	for i, p := range ps {
		v, _ := p.x.Get()
		out[i] = v != nil || len(mustRange(p.leg)) > 0
	}
	return out
}

// writeXattrs stores ino's whole list as its kX row (a tombstone when empty)
// and folds away any legacy per-name rows.
func (c *txc) writeXattrs(ino uint64, xs []wire2.Xattr, legacy bool) {
	if legacy {
		b, e := prefixRange(c.k.xattrPrefix(ino))
		c.tx.ClearRange(b, e)
	}
	if len(xs) == 0 {
		c.vclear(kX, ino)
		return
	}
	v, _ := json.Marshal(xs)
	c.vset(kX, v, ino)
}

// xattrBytes: what a list counts in the volume's bytes.
func xattrBytes(xs []wire2.Xattr) int64 {
	var n int64
	for _, x := range xs {
		n += int64(len(x.Name) + len(x.Value))
	}
	return n
}

// xattrRowBytes: what a stored kX row's list counts (nil: none).
func xattrRowBytes(v []byte) int64 {
	if v == nil {
		return 0
	}
	var xs []wire2.Xattr
	if json.Unmarshal(v, &xs) != nil {
		return 0
	}
	return xattrBytes(xs)
}

// addXattrBytes moves the volume's bytes by an xattr change. Not through
// statAdd: a client's quota grant is spent on the file growth it makes
// itself (quota.go addGrow), and an xattr set is not one.
func (c *txc) addXattrBytes(d int64) {
	if d == 0 {
		return
	}
	if c.batch || c.grouped {
		c.dBytes += d
		return
	}
	c.tx.Add(c.k.stat("bytes"), d)
}

// xattrGone takes the xattrs of an inode being reaped off the volume's
// bytes. Their row is requested now, before clearXattrs writes it, and
// used at the end of the transaction (finishUncollapse) with the other
// deferred reads, so reaping many inodes adds no round trip per inode.
func (c *txc) xattrGone(ino uint64) {
	f := c.vget(kX, ino)
	if c.uc != nil && c.uc.deferred {
		c.uc.xgone = append(c.uc.xgone, f)
		return
	}
	v, _ := f.Get()
	c.addXattrBytes(-xattrRowBytes(v))
}

func xattrNameOK(n string) bool {
	return strings.HasPrefix(n, "user.") && len(n) > len("user.") && len(n) <= wire2.XattrNameMax && !strings.ContainsRune(n, 0)
}

func (c *txc) getxattrs() (any, error) {
	r := c.req
	if in := c.inode(r.Ino); in == nil {
		return nil, fail(wire2.ENOENT, "ino %d", r.Ino)
	}
	return &wire2.Resp{Xattrs: c.xattrList(r.Ino)}, nil
}

func (c *txc) setxattr() (*wire2.Resp, error) {
	r := c.req
	if !xattrNameOK(r.Name) {
		return nil, fail(wire2.ENOTSUP, "xattr name %q: only user.* (≤ %d bytes)", r.Name, wire2.XattrNameMax)
	}
	if len(r.Data) > wire2.XattrSizeMax {
		return nil, fail(wire2.E2BIG, "xattr value %d bytes > %d", len(r.Data), wire2.XattrSizeMax)
	}
	in := c.inode(r.Ino)
	if in == nil {
		return nil, fail(wire2.ENOENT, "ino %d", r.Ino)
	}
	cur, legacy := c.xattrListL(r.Ino)
	total, exists := 0, false
	next := make([]wire2.Xattr, 0, len(cur)+1)
	for _, x := range cur {
		if x.Name == r.Name {
			exists = true
			continue
		}
		total += len(x.Name) + len(x.Value)
		next = append(next, x)
	}
	if r.Flags&wire2.XattrCreate != 0 && exists {
		return nil, fail(wire2.EEXIST, "xattr %s exists", r.Name)
	}
	if r.Flags&wire2.XattrReplace != 0 && !exists {
		return nil, fail(wire2.ENODATA, "xattr %s missing", r.Name)
	}
	if total+len(r.Name)+len(r.Data) > wire2.XattrListMax {
		return nil, fail(wire2.ENOSPC, "xattrs of ino %d would exceed %d bytes", r.Ino, wire2.XattrListMax)
	}
	grow := int64(total+len(r.Name)+len(r.Data)) - xattrBytes(cur)
	if max := c.v.quotaMax(); grow > 0 && max >= 0 {
		// against the volume's bytes as committed (a snapshot read: no
		// conflict with every write that moves them), as a grant is
		used := leInt(must(c.tx.SnapGet(c.k.stat("bytes")))) + c.dBytes
		if used+grow > max {
			return nil, fail(wire2.ENOSPC, "xattr of %d bytes: the volume holds %d of its %d byte quota", grow, used, max)
		}
	}
	if !c.xattrsUsed() {
		c.tx.Set(c.k.xused(), []byte{1})
		c.xused = 2
	}
	next = append(next, wire2.Xattr{Name: r.Name, Value: append([]byte{}, r.Data...)})
	sort.Slice(next, func(i, j int) bool { return next[i].Name < next[j].Name })
	c.writeXattrs(r.Ino, next, legacy)
	c.addXattrBytes(grow)
	in.Ctime = c.now
	c.putInode(in)
	c.logEvent(&wire2.Event{Kind: wire2.EvAttr, Ino: in.Ino, Inode: in})
	return &wire2.Resp{Inode: in}, nil
}

func (c *txc) removexattr() (*wire2.Resp, error) {
	r := c.req
	in := c.inode(r.Ino)
	if in == nil {
		return nil, fail(wire2.ENOENT, "ino %d", r.Ino)
	}
	cur, legacy := c.xattrListL(r.Ino)
	next := make([]wire2.Xattr, 0, len(cur))
	for _, x := range cur {
		if x.Name != r.Name {
			next = append(next, x)
		}
	}
	if len(next) == len(cur) {
		return nil, fail(wire2.ENODATA, "xattr %s missing", r.Name)
	}
	c.writeXattrs(r.Ino, next, legacy)
	c.addXattrBytes(xattrBytes(next) - xattrBytes(cur))
	in.Ctime = c.now
	c.putInode(in)
	c.logEvent(&wire2.Event{Kind: wire2.EvAttr, Ino: in.Ino, Inode: in})
	return &wire2.Resp{Inode: in}, nil
}

func (c *txc) clearXattrs(ino uint64) {
	b, e := prefixRange(c.k.xattrPrefix(ino))
	c.tx.ClearRange(b, e)
	c.vclear(kX, ino)
}
