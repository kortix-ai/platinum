package client2

// Disk-filesystem behaviour that tools and a guest-serving layer expect:
// open-but-unlinked files, stable directory offsets with "." and "..",
// directory versions (dirver.go), user.* xattrs stored in metad, FIFOs and
// sockets, fallocate, honest st_blocks, atime, directory nlink.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"hash/fnv"
	"math"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

var (
	_ fs.NodeMknoder       = (*node)(nil)
	_ fs.NodeListxattrer   = (*node)(nil)
	_ fs.NodeRemovexattrer = (*node)(nil)
	_ fs.FileAllocater     = (*handle)(nil)
	_ fs.FileGetattrer     = (*handle)(nil)
	_ fs.FileReaddirenter  = (*dirHandle)(nil)
	_ fs.FileSeekdirer     = (*dirHandle)(nil)
	_ fs.FileFsyncdirer    = (*dirHandle)(nil)
	_ fs.FileReleasedirer  = (*dirHandle)(nil)
)

// ---------------- open-but-unlinked files ----------------

// goneAttr: the attrs of an inode whose last link went away while this mount
// still has it open: it stays readable/writable until the last close and
// reports nlink 0 (as on a local disk). nil if not such an inode.
func (c *Client) goneAttr(ino uint64) *wire2.Inode {
	fd := c.fileIf(ino)
	if fd == nil {
		return nil
	}
	fd.mu.Lock()
	defer fd.mu.Unlock()
	if !fd.gone || fd.opens == 0 || fd.last == nil {
		return nil
	}
	in := *fd.last
	in.Nlink = 0
	in.Size = fd.length()
	if fd.mtime > 0 {
		in.Mtime = fd.mtime
	}
	return &in
}

// ---------------- attrs ----------------

const typeMask = syscall.S_IFMT

func typeOfMode(t string) uint32 {
	switch t {
	case "p":
		return syscall.S_IFIFO
	case "s":
		return syscall.S_IFSOCK
	}
	return 0
}

var (
	zeroShaMu sync.Mutex
	zeroShas  = map[int64]string{}
)

// zeroSha: the chunk sha of n zero bytes (a hole after punch / sparse extend).
func zeroSha(n int64) string {
	zeroShaMu.Lock()
	defer zeroShaMu.Unlock()
	if s, ok := zeroShas[n]; ok {
		return s
	}
	h := sha256.Sum256(zeroChunk[:n]) // n ≤ cs
	s := hex.EncodeToString(h[:])
	if len(zeroShas) < 4096 {
		zeroShas[n] = s
	}
	return s
}

var zeroChunk = make([]byte, cs) // never written

// blocks: 512-byte units stored for a file. Chunks that are all zero (holes
// from fallocate punch, sparse extends) cost nothing (content addressed),
// so they are not counted; unknown chunk lists fall back to the size.
func (c *Client) blocks(in *wire2.Inode, size uint64) uint64 {
	if in.Type != "f" || in.NChunks == 0 {
		return (size + 511) / 512
	}
	fd := c.fileIf(in.Ino)
	if fd == nil {
		return (size + 511) / 512
	}
	fd.mu.Lock()
	defer fd.mu.Unlock()
	if !fd.shasKnown || fd.baseInline || fd.ver != in.Ver {
		return (size + 511) / 512
	}
	clean, length := !fd.isDirty(), fd.length()
	if clean && fd.blocksVer == fd.ver && fd.blocksSize == length && fd.blocksN == len(fd.shas) {
		return fd.blocksVal // same committed version: same answer
	}
	var b int64
	for i, s := range fd.shas {
		ln := cs
		if rem := length - int64(i)*cs; rem < ln {
			ln = rem
		}
		if ln > 0 && (fd.dirty[i] || s != zeroSha(ln)) {
			b += ln
		}
	}
	if clean {
		fd.blocksVer, fd.blocksSize, fd.blocksN, fd.blocksVal = fd.ver, length, len(fd.shas), uint64(b+511)/512
	}
	return uint64(b+511) / 512
}

// atime: relatime-like and per mount. Reads never write to metad (a read
// stays read-only everywhere); this mount moves an inode's atime to "now"
// when it is opened for reading and its atime is older than its mtime/ctime
// or than 24 h (Linux relatime). Never read on this mount: atime = mtime.
type atimes struct {
	mu sync.Mutex
	m  map[uint64]int64
}

func (a *atimes) touch(ino uint64, mt, ct int64) {
	now := time.Now().UnixNano()
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.m == nil || len(a.m) > 1<<20 {
		a.m = map[uint64]int64{}
	}
	cur := a.m[ino]
	if cur == 0 {
		cur = mt
	}
	if cur <= mt || cur <= ct || now-cur > int64(24*time.Hour) {
		a.m[ino] = now
	}
}

func (a *atimes) set(ino uint64, t int64) {
	a.mu.Lock()
	if a.m == nil {
		a.m = map[uint64]int64{}
	}
	a.m[ino] = t
	a.mu.Unlock()
}

func (a *atimes) get(ino uint64) int64 {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.m[ino]
}

// dirNlink: 2 + subdirectories, from a complete cached listing (metad keeps
// 2; counting there would make every mkdir write its parent).
func (c *Client) dirNlink(ino uint64) uint32 {
	c.mu.Lock()
	defer c.mu.Unlock()
	d := c.dirs[ino]
	if d == nil || !d.complete {
		return 0
	}
	return uint32(2 + d.subdirs)
}

// ---------------- directory listing ----------------

// dirHandle lists a directory with stable offsets: entries are ordered by a
// 62-bit hash of the name and each entry's offset is its own hash, so a
// listing resumed at a saved offset (telldir/seekdir, or a new open +
// lseek) neither repeats nor skips entries that existed throughout. "." and
// ".." come first (offsets 1 and 2).
type dirHandle struct {
	n    *node
	mu   sync.Mutex
	ents []fuse.DirEntry // sorted by Off; may be shared with n.lc: read only
	pos  int
	// per-handle answers for the READDIRPLUS lookups of its entries (one
	// request when the kernel does not send OPENDIR): the dir's lease state
	// and search permission are the same for every entry
	lkAt     time.Time
	lkLoaded bool
	lkHide   bool
}

// listCache: a dir's sorted listing as last built (listing()). It is keyed
// by what the build read: the dir's cached dirc and its ver (moved by every
// change to that dir's entries, from events, own ops or lease ops), the
// parent served as "..". A change
// in one dir never invalidates another dir's listing; a resync or a reload
// replaces the dirc, so a listing never outlives the dirc it came from.
type listCache struct {
	d      *dirc
	ver    uint64
	parent uint64
	ents   []fuse.DirEntry
}

func nameCookie(name string) uint64 {
	h := fnv.New64a()
	h.Write([]byte(name))
	return h.Sum64()>>2 + 3 // 3 .. 2^62+2: never 0 (start), 1 ("."), 2 ("..")
}

// listServable: readdir(dir) would answer from the cached dirc now (the
// same test readdir makes), without loading a lease first.
func (c *Client) listServable(dir uint64) bool {
	if c.isLoaded(dir) {
		return true
	}
	if l := c.leaseFor(dir); l != nil && l.usableNow() {
		return false // readdir loads it first
	}
	return c.fresh() && !c.namePinned(dir, "")
}

// dirSnap: the cached dirc of dir and its ver, if complete.
func (c *Client) dirSnap(dir uint64) (*dirc, uint64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if d := c.dirs[dir]; d != nil && d.complete {
		c.touchDirL(dir)
		return d, d.ver
	}
	return nil, 0
}

func (n *node) listing() ([]fuse.DirEntry, syscall.Errno) {
	c := n.c
	parent := c.parentOf(n.ino)
	ok := c.listServable(n.ino)
	d, ver := c.dirSnap(n.ino)
	if lc := n.lc.Load(); ok && d != nil && lc != nil && lc.d == d && lc.ver == ver && lc.parent == parent {
		c.stats.listCacheHits.Add(1)
		c.lcTouch(n)
		return lc.ents, 0
	}
	c.stats.listCacheMiss.Add(1)
	out, src, sver, errno := n.buildListing()
	// cache it if it is exactly the content of a dirc still installed and
	// unchanged (cached, or installed by this very fetch); a hit is served
	// only while readdir would answer from that dirc (listServable)
	if errno == 0 && src != nil && c.parentOf(n.ino) == parent {
		if d2, ver2 := c.dirSnap(n.ino); d2 == src && ver2 == sver {
			n.lc.Store(&listCache{d: src, ver: sver, parent: parent, ents: out})
			c.lcAdd(n, len(out))
		}
	}
	return out, errno
}

// buildListing: the sorted listing; src, ver as readdirC.
func (n *node) buildListing() (_ []fuse.DirEntry, src *dirc, ver uint64, _ syscall.Errno) {
	c := n.c
	ents, src, ver, errno := c.readdirC(n.ino)
	if errno != 0 {
		return nil, nil, 0, errno
	}
	out := make([]fuse.DirEntry, 0, len(ents)+2)
	parent := c.parentOf(n.ino)
	if n.ino == wire2.RootIno || parent == 0 {
		parent = n.ino
	}
	out = append(out, fuse.DirEntry{Name: ".", Ino: n.ino, Mode: syscall.S_IFDIR, Off: 1},
		fuse.DirEntry{Name: "..", Ino: parent, Mode: syscall.S_IFDIR, Off: 2})
	var rest []fuse.DirEntry
	for _, e := range ents {
		if isTrashName(e.Name) {
			continue // trash is hidden
		}
		rest = append(rest, fuse.DirEntry{Name: e.Name, Ino: e.Ino, Mode: typeMode(e.Type)})
	}
	for i := range rest {
		rest[i].Off = nameCookie(rest[i].Name)
	}
	sort.Slice(rest, func(i, j int) bool {
		if rest[i].Off != rest[j].Off {
			return rest[i].Off < rest[j].Off
		}
		return rest[i].Name < rest[j].Name
	})
	return append(out, rest...), src, ver, 0
}

// Lookup (fs.FileLookuper): the bridge's per-entry lookup for READDIRPLUS.
// Same answer as node.Lookup, with the dir-wide parts (lease state, search
// permission of the dir for the traversal rule) computed once per handle
// and reused for 1 ms.
func (d *dirHandle) Lookup(ctx context.Context, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	d.n.c.revalOther(ctx, "lookup_rdplus", d.n.ino)
	defer track("lookup_rdplus").done()
	n := d.n
	c := n.c
	if isTrashName(name) {
		return nil, syscall.ENOENT
	}
	if errno := c.may(ctx, n, mayExec); errno != 0 {
		return nil, errno
	}
	if now := time.Now(); now.Sub(d.lkAt) > time.Millisecond {
		d.lkAt = now
		d.lkLoaded = c.isLoaded(n.ino)
		var probe fuse.EntryOut
		probe.SetEntryTimeout(time.Hour)
		n.traversal(&probe)
		d.lkHide = probe.EntryValid == 0 && probe.EntryValidNsec == 1
	}
	in, errno := c.lookup(n.ino, name)
	if errno != 0 {
		if errno == syscall.ENOENT {
			c.leasedNeg(n.ino, name, out)
			if d.lkHide {
				out.SetEntryTimeout(time.Nanosecond)
			}
		}
		return nil, errno
	}
	ch := n.child(ctx, name, in, out)
	if d.lkLoaded {
		t := c.leasedTTL()
		out.SetEntryTimeout(t)
		out.SetAttrTimeout(t)
	}
	if d.lkHide {
		out.SetEntryTimeout(time.Nanosecond)
	}
	return ch, 0
}

func (d *dirHandle) Readdirent(ctx context.Context) (*fuse.DirEntry, syscall.Errno) {
	d.n.c.revalOther(ctx, "readdirent", d.n.ino)
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.pos >= len(d.ents) {
		return nil, 0
	}
	e := d.ents[d.pos]
	d.pos++
	return &e, 0
}

// Seekdir: 0 = rewind (a fresh listing, as rewinddir must show changes);
// else continue after the entry whose offset is off.
func (d *dirHandle) Seekdir(ctx context.Context, off uint64) syscall.Errno {
	d.n.c.revalOther(ctx, "seekdir", d.n.ino)
	d.mu.Lock()
	defer d.mu.Unlock()
	if off == 0 {
		ents, errno := d.n.listing()
		if errno != 0 {
			return errno
		}
		d.ents, d.pos = ents, 0
		return 0
	}
	d.pos = sort.Search(len(d.ents), func(i int) bool { return d.ents[i].Off > off })
	return 0
}

func (d *dirHandle) Fsyncdir(ctx context.Context, flags uint32) syscall.Errno {
	d.n.c.revalOther(ctx, "fsyncdir", d.n.ino)
	return d.n.c.flushFor(d.n.ino)
}

func (d *dirHandle) Releasedir(ctx context.Context, flags uint32) {}

// ---------------- xattrs ----------------

// xattrCache: each inode's xattr list (nil: none), as getxattrs answered,
// as a readdir-plus page said (none), or empty for an inode number this
// mount just allocated (no op naming it has run yet). Served only while the
// event stream is fresh; EvAttr (every xattr change) drops the entry, and a
// fill that raced an applied event is not written (evGen, fillMu).
type xattrCache struct {
	mu sync.Mutex
	m  map[uint64][]wire2.Xattr
}

func (x *xattrCache) put(xs []wire2.Xattr, inos ...uint64) {
	if len(inos) == 0 {
		return
	}
	x.mu.Lock()
	if x.m == nil || len(x.m)+len(inos) > 100000 {
		x.m = map[uint64][]wire2.Xattr{}
	}
	for _, ino := range inos {
		x.m[ino] = xs
	}
	x.mu.Unlock()
}

func (x *xattrCache) drop(ino uint64) {
	x.mu.Lock()
	delete(x.m, ino)
	x.mu.Unlock()
}

func (c *Client) xattrs(ino uint64) ([]wire2.Xattr, syscall.Errno) {
	c.xc.mu.Lock()
	xs, ok := c.xc.m[ino]
	c.xc.mu.Unlock()
	if ok && c.fresh() {
		return xs, 0
	}
	if errno := c.flushFor(ino); errno != 0 { // an inode created under our lease must exist first
		return nil, errno
	}
	gen := c.evGen.Load()
	r, errno := c.call(wire2.Req{Op: wire2.OGetxattrs, Ino: ino})
	if errno == syscall.ENOENT && r != nil {
		c.distrustInode(ino, r.At) // the inode is gone (proof.go)
	}
	if errno != 0 {
		return nil, errno
	}
	c.cacheRead(gen, func() { c.xc.put(r.Xattrs, ino) })
	return r.Xattrs, 0
}

func xattrOut(v []byte, dest []byte) (uint32, syscall.Errno) {
	if len(dest) == 0 {
		return uint32(len(v)), 0 // size probe
	}
	if len(dest) < len(v) {
		return uint32(len(v)), syscall.ERANGE
	}
	return uint32(copy(dest, v)), 0
}

func (n *node) Getxattr(ctx context.Context, attr string, dest []byte) (uint32, syscall.Errno) {
	if attr == SubleaseXattr {
		v, errno := n.c.sublease(n.ino)
		if errno != 0 {
			return 0, errno
		}
		return xattrOut(v, dest)
	}
	if arg, ok := strings.CutPrefix(attr, SubleaseWaitXattr+"."); ok {
		return xattrOut(n.c.subWait(ctx, arg), dest)
	}
	n.c.revalOther(ctx, "getxattr", n.ino)
	defer track("getxattr").done()
	if errno := n.c.may(ctx, n, mayRead); errno != 0 {
		return 0, errno
	}
	c := n.c
	if attr == DirVerXattr {
		in := c.cachedInode(n.ino)
		if (in != nil && in.Type == "d") || n.IsDir() {
			return xattrOut([]byte(c.DirVersion(n.ino)), dest)
		}
		return 0, syscall.ENODATA
	}
	if !strings.HasPrefix(attr, "user.") {
		return 0, syscall.ENODATA // security.capability & co: answered here, every write asks
	}
	if c.goneAttr(n.ino) != nil {
		return 0, syscall.ENODATA
	}
	xs, errno := c.xattrs(n.ino)
	if errno != 0 {
		return 0, stale(errno)
	}
	for _, x := range xs {
		if x.Name == attr {
			return xattrOut(x.Value, dest)
		}
	}
	return 0, syscall.ENODATA
}

func (n *node) Listxattr(ctx context.Context, dest []byte) (uint32, syscall.Errno) {
	n.c.revalOther(ctx, "listxattr", n.ino)
	defer track("listxattr").done()
	if errno := n.c.may(ctx, n, mayRead); errno != 0 {
		return 0, errno
	}
	if n.c.goneAttr(n.ino) != nil {
		return 0, 0
	}
	xs, errno := n.c.xattrs(n.ino)
	if errno != 0 {
		return 0, stale(errno)
	}
	var b []byte
	for _, x := range xs {
		b = append(append(b, x.Name...), 0)
	}
	return xattrOut(b, dest)
}

func (n *node) Setxattr(ctx context.Context, attr string, data []byte, flags uint32) syscall.Errno {
	if attr == SubleaseXattr {
		return n.c.subleaseRelease(n.ino, data)
	}
	n.c.revalOther(ctx, "setxattr", n.ino)
	defer track("setxattr").done()
	if errno := n.c.may(ctx, n, mayWrite); errno != 0 {
		return errno
	}
	if attr == "user.pt.notify" { // watch replay no-op
		return 0
	}
	if attr == DirVerXattr {
		return syscall.EPERM // derived, read-only
	}
	if !strings.HasPrefix(attr, "user.") {
		return syscall.ENOTSUP
	}
	if len(attr) > wire2.XattrNameMax {
		return syscall.ERANGE
	}
	if len(data) > wire2.XattrSizeMax {
		return syscall.E2BIG
	}
	return n.c.xattrOp(wire2.Req{Op: wire2.OSetxattr, Ino: n.ino, Name: attr, Data: append([]byte(nil), data...), Flags: flags & 3})
}

func (n *node) Removexattr(ctx context.Context, attr string) syscall.Errno {
	n.c.revalOther(ctx, "removexattr", n.ino)
	defer track("removexattr").done()
	if errno := n.c.may(ctx, n, mayWrite); errno != 0 {
		return errno
	}
	if !strings.HasPrefix(attr, "user.") {
		return syscall.ENOTSUP
	}
	return n.c.xattrOp(wire2.Req{Op: wire2.ORemovexattr, Ino: n.ino, Name: attr})
}

// xattrOp: shared mode (after the covering lease committed what it queued).
func (c *Client) xattrOp(req wire2.Req) syscall.Errno {
	done, errno := c.shared(c.parentOf(req.Ino), req.Ino)
	if errno != 0 {
		return errno
	}
	defer done()
	r, errno := c.call(req)
	c.xc.drop(req.Ino)
	if errno != 0 {
		if errno == syscall.Errno(wire2.ENODATA) {
			return syscall.ENODATA
		}
		return errno
	}
	if !c.settle(r.Stamp) {
		c.applyLate(r.Stamp, func() { c.putInode(r.Inode) })
	}
	return 0
}

// ---------------- mknod ----------------

func (n *node) Mknod(ctx context.Context, name string, mode uint32, dev uint32, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	n.c.revalOther(ctx, "mknod", n.ino)
	defer track("mknod").done()
	if errno := n.c.may(ctx, n, mayWrite|mayExec); errno != 0 {
		return nil, errno
	}
	switch mode & typeMask {
	case syscall.S_IFIFO, syscall.S_IFSOCK:
	case syscall.S_IFREG, 0:
		return n.mkfile(ctx, name, mode, out)
	default:
		return nil, syscall.EPERM // no device nodes on a shared volume
	}
	uid, gid := caller(ctx)
	in, _, errno := n.c.createEntry(wire2.OMknod, n.ino, name, mode, uid, gid, true, "", dev)
	if errno != 0 {
		return nil, errno
	}
	ch := n.child(ctx, name, in, out)
	n.traversal(out)
	return ch, 0
}

// mkfile: mknod(S_IFREG) = an exclusive create without an open handle.
func (n *node) mkfile(ctx context.Context, name string, mode uint32, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	uid, gid := caller(ctx)
	in, _, errno := n.c.createEntry(wire2.OCreate, n.ino, name, mode, uid, gid, true, "", 0)
	if errno != 0 {
		return nil, errno
	}
	n.c.unholdCreate(in.Ino) // no handle: nothing to wait for
	ch := n.child(ctx, name, in, out)
	n.traversal(out)
	return ch, 0
}

// ---------------- fallocate ----------------

const (
	fallocKeepSize  = 0x01
	fallocPunchHole = 0x02
	fallocZeroRange = 0x10
)

// Allocate: mode 0 / KEEP_SIZE (extend; no space is reserved: storage is
// content addressed and zero chunks are free), PUNCH_HOLE|KEEP_SIZE and
// ZERO_RANGE (the range reads as zeros; st_blocks drops for whole zero
// chunks after the next publish). Collapse/insert range: EOPNOTSUPP.
func (h *handle) Allocate(ctx context.Context, off uint64, size uint64, mode uint32) syscall.Errno {
	h.fd.c.revalOther(ctx, "allocate", h.fd.ino)
	defer track("fallocate").done()
	if h.fd.isLost() || h.writeLost() {
		return syscall.EIO
	}
	if !h.write {
		return syscall.EBADF
	}
	fd := h.fd
	end := int64(off + size)
	switch mode &^ fallocKeepSize {
	case 0:
		fd.mu.Lock()
		cur := fd.length()
		fd.mu.Unlock()
		if mode&fallocKeepSize == 0 && end > cur {
			if err := fd.truncateBy(h, end); err != nil {
				return ioErrno(err)
			}
		}
		return 0
	case fallocPunchHole, fallocZeroRange:
		if mode&^fallocKeepSize == fallocPunchHole && mode&fallocKeepSize == 0 {
			return syscall.EINVAL // punch must keep the size (as on Linux)
		}
		if off > math.MaxInt64 || size > math.MaxInt64-off {
			return syscall.EFBIG
		}
		return fd.zeroRange(ctx, h, int64(off), int64(size), mode&fallocKeepSize == 0)
	}
	return syscall.EOPNOTSUPP
}

// zeroRangeMax bounds the bytes one PUNCH_HOLE or ZERO_RANGE writes zeros
// over. The zeros are written (and cached, and published) like data, so
// without a bound one fallocate(2) of a few bytes from a guest made this
// client write for as long as the range was large (a file truncated to
// exabytes, which costs nothing): a request the guest cannot even cancel.
// Past it the call answers EOPNOTSUPP, which callers of both modes take as
// "write the zeros yourself" (many Linux file systems answer it).
const zeroRangeMax = 1 << 30

// zeroRange writes zeros over [off, off+n) (clipped to the size unless
// grow). Zeros past the size are a truncate up, not writes.
func (fd *fileData) zeroRange(ctx context.Context, h *handle, off, n int64, grow bool) syscall.Errno {
	fd.mu.Lock()
	size := fd.length()
	fd.mu.Unlock()
	end := off + n
	wend := min(end, size) // zeros written; past the size a grow extends
	if wend-off > zeroRangeMax {
		return syscall.EOPNOTSUPP
	}
	if wend > off {
		buf := make([]byte, min(wend-off, cs))
		for p := off; p < wend; {
			if ctx.Err() != nil {
				return syscall.EINTR
			}
			m := min(wend-p, int64(len(buf)))
			if _, err := fd.writeBy(h, buf[:m], p); err != nil {
				return ioErrno(err)
			}
			p += m
		}
	}
	if grow {
		fd.mu.Lock()
		cur := fd.length()
		fd.mu.Unlock()
		if end > cur { // only ever extends (a write may have grown it meanwhile)
			if err := fd.truncateBy(h, end); err != nil {
				return ioErrno(err)
			}
		}
	}
	return 0
}

// Getattr through an open handle (fstat): also works after the last unlink.
func (h *handle) Getattr(ctx context.Context, out *fuse.AttrOut) syscall.Errno {
	h.fd.c.revalGetattr(ctx, h.fd.ino)
	return h.n.Getattr(ctx, h, out)
}

const oNoatime = 0o1000000 // Linux O_NOATIME
