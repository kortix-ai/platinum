package metad

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// MVCC namespace, forks and time travel.
//
// Live rows stay as before (("i", ino), ("d", parent, name), ("pa", ino)), so
// live reads on an ordinary volume are unchanged single gets. Every write of
// one of them ALSO appends a history row keyed by the txn's versionstamp:
// ("ih", ino)|stamp, ("dh", parent, name)|stamp, ("pah", ino)|stamp, with a
// tombstone for deletes. A read at readpoint R = reverse range read of the
// history ≤ R, limit 1.
//
// A fork child has its own prefix. Reads: child live rows first (deletes in a
// child write a tombstone there, hiding the parent), then the parent's
// history as of the fork stamp, then the grandparent's as of
// min(fork stamps), … (≤ 8 levels). Writes only go to the child.
// Chunk rows ("c", ino, ver, idx) are immutable per (ino, ver); a version
// marker ("cv", ino, ver) says which layer owns a chunked version.

type vkind struct{ cur, hist string }

var (
	kI  = vkind{"i", "ih"}
	kD  = vkind{"d", "dh"}
	kPA = vkind{"pa", "pah"}
	// kX: all of an inode's xattrs in one versioned row (xattr.go), so forks
	// and time travel see them as of their stamp
	kX = vkind{"xa", "xah"}
)

var tomb = []byte{0xff, 0x00}

func isTomb(v []byte) bool { return len(v) == 2 && v[0] == 0xff && v[1] == 0 }

func (k *keys) vcur(kd vkind, parts ...any) []byte {
	return cat(k.p, pack(append([]any{kd.cur}, parts...)...))
}
func (k *keys) vhist(kd vkind, parts ...any) []byte {
	return cat(k.p, pack(append([]any{kd.hist}, parts...)...))
}
func (k *keys) cver(ino, ver uint64) []byte { return cat(k.p, pack("cv", ino, ver)) }
func (k *keys) snap(name string) []byte     { return cat(k.p, pack("snap", name)) }
func (k *keys) child(name string) []byte    { return cat(k.p, pack("child", name)) }

const maxForkDepth = 8

type volRec struct {
	Root      uint64 `json:"root"`
	Created   int64  `json:"created"`
	MVCC      bool   `json:"mvcc,omitempty"`
	Parent    string `json:"parent,omitempty"`
	ForkStamp string `json:"fork_stamp,omitempty"`
	BaseFiles int64  `json:"base_files,omitempty"` // parent stats copied at fork (land applies the delta)
	BaseBytes int64  `json:"base_bytes,omitempty"`
	// HistBase: history GC may collapse a key's last history row into its
	// live row (histcollapse.go); writers and readers follow that contract.
	HistBase bool `json:"hb,omitempty"`
	// FamIno: a fork that allocates inode numbers only from its fork
	// family's counter (the root volume's), so the inodes it creates are
	// unique across every volume of the family and land keeps their
	// numbers. A fork without it (made before) may share numbers with a
	// sibling: land renumbers the inodes it created (landremap.go).
	FamIno bool `json:"fi,omitempty"`
}

type chainLink struct {
	name string
	k    *keys
	fork []byte // stamp at which the previous link forked from this one (nil for link 0)
	hb   bool   // volume record HistBase
}

type layer struct {
	k  *keys
	at []byte // nil = live rows
	hb bool   // collapsed keys possible: no history rows = the live row holds
}

func minStamp(a, b []byte) []byte {
	if a == nil {
		return b
	}
	if b == nil || bytes.Compare(a, b) <= 0 {
		return a
	}
	return b
}

// layers for this txn: own live rows (or own history at c.at), then ancestors
// at min(fork stamps[, c.at]).
func (c *txc) layers() []layer {
	if c.ls != nil {
		return c.ls
	}
	ch := c.v.chain
	if len(ch) == 0 {
		ch = []chainLink{{k: c.k, hb: c.v.hb}}
	}
	at := c.at
	c.ls = append(c.ls, layer{k: ch[0].k, at: at, hb: ch[0].hb})
	for _, l := range ch[1:] {
		at = minStamp(at, l.fork)
		c.ls = append(c.ls, layer{k: l.k, at: at, hb: l.hb})
	}
	return c.ls
}

func (c *txc) isFork() bool { return len(c.v.chain) > 1 }

// vfut is a layered read; Get returns nil for missing or tombstoned.
type vfut struct {
	c     *txc
	kd    vkind
	parts []any
	first Future
	layer int // which layer answered (after Get)
	done  bool
	val   []byte
}

func (c *txc) vget(kd vkind, parts ...any) *vfut {
	f := &vfut{c: c, kd: kd, parts: parts}
	if ls := c.layers(); ls[0].at == nil {
		f.first = c.tx.Get(ls[0].k.vcur(kd, parts...))
	}
	return f
}

func (f *vfut) Get() ([]byte, error) {
	if f.done {
		return f.val, nil
	}
	f.done = true
	for i, l := range f.c.layers() {
		var v []byte
		if l.at == nil {
			if i == 0 && f.first != nil {
				v = must(f.first)
			} else {
				v = must(f.c.tx.Get(l.k.vcur(f.kd, f.parts...)))
			}
		} else {
			hp := l.k.vhist(f.kd, f.parts...)
			kvs := mustRange(f.c.tx.GetRangeRev(hp, cat(hp, l.at, []byte{0x00}), 1))
			if len(kvs) == 1 && len(kvs[0].Key) == len(hp)+stampLen {
				v = kvs[0].Value
			} else if l.hb && !f.c.hasHist(hp) {
				v = must(f.c.tx.Get(l.k.vcur(f.kd, f.parts...))) // collapsed: live holds since before l.at
			}
		}
		if v != nil {
			f.layer = i
			if isTomb(v) {
				return nil, nil
			}
			f.val = v
			return v, nil
		}
	}
	return nil, nil
}

func (c *txc) roCheck() error {
	if c.at != nil {
		return fail(wire2.EROFS, "time-travel session is read-only")
	}
	return writable(c.tx.Get(c.k.conversion()))
}

// vset writes a live row and, on an MVCC volume, its history row.
func (c *txc) vset(kd vkind, val []byte, parts ...any) {
	if kd == kD && len(parts) == 2 {
		if name, ok := parts[1].(string); ok && strings.HasPrefix(name, ".pt-put-") {
			key := cat(c.k.p, pack("conversion-upload", parts[0], name))
			c.tx.Set(key, []byte{1})
		}
	}
	c.uncollapse(kd, parts...)
	c.tx.Set(c.k.vcur(kd, parts...), val)
	if !c.v.mvcc {
		return
	}
	hp := c.k.vhist(kd, parts...)
	c.tx.SetVersionstampedKey(cat(hp, make([]byte, stampLen)), len(hp), val)
}

// vclear deletes: live row cleared (tombstoned in a fork, to hide the
// parent's row), history tombstone.
func (c *txc) vclear(kd vkind, parts ...any) {
	if kd == kD && len(parts) == 2 {
		if name, ok := parts[1].(string); ok && strings.HasPrefix(name, ".pt-put-") {
			key := cat(c.k.p, pack("conversion-upload", parts[0], name))
			c.tx.Clear(key)
		}
	}
	c.uncollapse(kd, parts...)
	if c.isFork() {
		c.tx.Set(c.k.vcur(kd, parts...), tomb)
	} else {
		c.tx.Clear(c.k.vcur(kd, parts...))
	}
	if !c.v.mvcc {
		return
	}
	hp := c.k.vhist(kd, parts...)
	c.tx.SetVersionstampedKey(cat(hp, make([]byte, stampLen)), len(hp), tomb)
}

// cget: unversioned own-or-ancestor live row (writer ids).
func (c *txc) cget(key func(*keys) []byte) []byte {
	for _, l := range c.layers() {
		if v := must(c.tx.Get(key(l.k))); v != nil {
			return v
		}
	}
	return nil
}

// chunkKeys: the layer owning chunked version (ino, ver).
func (c *txc) chunkKeys(ino, ver uint64) *keys {
	ls := c.layers()
	if len(ls) == 1 {
		return ls[0].k
	}
	for _, l := range ls {
		if must(c.tx.Get(l.k.cver(ino, ver))) != nil {
			return l.k
		}
	}
	for _, l := range ls { // legacy data without markers
		cp := l.k.chunkPrefix(ino, ver)
		b, e := prefixRange(cp)
		if len(mustRange(c.tx.GetRange(b, e, 1))) > 0 {
			return l.k
		}
	}
	return ls[0].k
}

// histInode finds version ver's inode record: the current record if it has
// that version, else ("hist", ino, ver) in the first layer that has it.
func (c *txc) histInode(ino, ver uint64) *wire2.Inode {
	if in := c.inode(ino); in != nil && in.Ver == ver {
		return in
	}
	for _, l := range c.layers() {
		if h, _ := decInode(must(c.tx.Get(l.k.hist(ino, ver)))); h != nil {
			return h
		}
	}
	// MVCC volumes keep old versions only in the inode history rows: the
	// newest row (at or before the layer's read point) carrying that Ver
	for _, l := range c.layers() {
		hp := l.k.vhist(kI, ino)
		end := cat(hp, []byte{0xff})
		if l.at != nil {
			end = cat(hp, l.at, []byte{0x00})
		}
		for _, kv := range mustRange(c.tx.GetRangeRev(hp, end, 4096)) {
			if isTomb(kv.Value) {
				continue
			}
			if h, _ := decInode(kv.Value); h != nil && h.Ver == ver {
				return h
			}
		}
	}
	return nil
}

// ---------------- merged readdir ----------------

type dent struct {
	name string
	val  []byte
}

// layerDir lists up to m names after cursor in one layer (tombstones kept).
// more = the scan stopped early; front is then the last name it covered
// (every name in (cursor, front] is settled; front may not be in the list).
func (c *txc) layerDir(l layer, dir uint64, cursor string, m int) (ents []dent, front string, more bool) {
	return c.layerDirSeen(l, dir, cursor, m, nil)
}

// layerDirSeen: layerDir; a history scan also records in seen every name
// that has history rows (scanned so far).
func (c *txc) layerDirSeen(l layer, dir uint64, cursor string, m int, seen map[string]bool) ([]dent, string, bool) {
	if l.at == nil {
		dp := l.k.dirPrefix(dir)
		b, e := prefixRange(dp)
		if cursor != "" {
			b = cat(l.k.dent(dir, cursor), []byte{0x00})
		}
		kvs := mustRange(c.tx.GetRange(b, e, m))
		out := make([]dent, 0, len(kvs))
		front := ""
		for _, kv := range kvs {
			name, _, err := decodeStr(kv.Key[len(dp):])
			if err == nil {
				out = append(out, dent{name, kv.Value})
				front = name
			}
		}
		return out, front, len(kvs) == m
	}
	hp := l.k.vhist(kD, dir)
	b, e := prefixRange(hp)
	if cursor != "" {
		b = cat(l.k.vhist(kD, dir, cursor), bytes.Repeat([]byte{0xff}, stampLen+1))
	}
	var out []dent
	var curName string
	var curVal []byte
	have := false
	flush := func() bool {
		if have && curVal != nil {
			out = append(out, dent{curName, curVal})
		}
		return len(out) >= m
	}
	for {
		kvs := mustRange(c.tx.GetRange(b, e, 1000))
		for _, kv := range kvs {
			rest := kv.Key[len(hp):]
			name, st, err := decodeStr(rest)
			if err != nil || len(st) != stampLen {
				continue
			}
			if !have || name != curName {
				if flush() {
					return out, out[len(out)-1].name, true
				}
				curName, curVal, have = name, nil, true
				if seen != nil {
					seen[name] = true
				}
			}
			if bytes.Compare(st, l.at) <= 0 {
				curVal = kv.Value
			}
		}
		if len(kvs) < 1000 {
			break
		}
		b = cat(kvs[len(kvs)-1].Key, []byte{0x00})
	}
	flush()
	return out, "", false
}

// dirList: names after cursor, merged across layers (upper layer wins,
// tombstones hide). next = cursor to continue ("" = done). A page is never
// empty while names remain: pages that a layer's frontier or tombstones
// left empty are skipped here (a client stops at an empty page).
func (c *txc) dirList(dir uint64, cursor string, n int) ([]wire2.Dirent, string, error) {
	for {
		out, next, err := c.dirPage(dir, cursor, n)
		if err != nil || len(out) > 0 || next == "" {
			return out, next, err
		}
		if next <= cursor {
			return nil, "", fail(wire2.EIO, "readdir made no progress")
		}
		cursor = next
	}
}

// dirPage: one dirList page; it may be empty with next != "".
func (c *txc) dirPage(dir uint64, cursor string, n int) ([]wire2.Dirent, string, error) {
	ls := c.layers()
	if len(ls) == 1 && ls[0].at == nil {
		ents, _, more := c.layerDir(ls[0], dir, cursor, n+1)
		out := make([]wire2.Dirent, 0, len(ents))
		next := ""
		for i, d := range ents {
			if i == n {
				next = out[len(out)-1].Name
				break
			}
			ino, typ, err := decDent(d.val)
			if err != nil {
				return nil, "", fail(wire2.EIO, "bad dentry")
			}
			out = append(out, wire2.Dirent{Name: d.name, Ino: ino, Type: typ})
		}
		_ = more
		return out, next, nil
	}
	merged := map[string][]byte{}
	safe, truncated := "", false
	for _, l := range ls {
		ents, front, more := c.layerDirHB(l, dir, cursor, n+1)
		for _, d := range ents {
			if _, ok := merged[d.name]; !ok {
				merged[d.name] = d.val
			}
		}
		if more {
			// the layer's scan frontier, not its last returned name: a
			// layer can stop early having returned nothing (every name it
			// scanned is hidden at its read point)
			if front <= cursor {
				return nil, "", fail(wire2.EIO, "readdir: layer listing made no progress")
			}
			if !truncated || front < safe {
				safe = front
			}
			truncated = true
		}
	}
	names := make([]string, 0, len(merged))
	for nm := range merged {
		if !truncated || nm <= safe {
			names = append(names, nm)
		}
	}
	sort.Strings(names)
	out := make([]wire2.Dirent, 0, n)
	next := ""
	for _, nm := range names {
		v := merged[nm]
		if isTomb(v) {
			continue
		}
		if len(out) == n {
			next = out[n-1].Name
			break
		}
		ino, typ, err := decDent(v)
		if err != nil {
			return nil, "", fail(wire2.EIO, "bad dentry")
		}
		out = append(out, wire2.Dirent{Name: nm, Ino: ino, Type: typ})
	}
	if next == "" && truncated {
		next = safe
		if len(out) > 0 && out[len(out)-1].Name > safe {
			next = out[len(out)-1].Name
		}
	}
	return out, next, nil
}

func (c *txc) dirNonEmpty(dir uint64) bool {
	cur := ""
	for {
		ents, next, err := c.dirList(dir, cur, 1)
		if err != nil {
			panic(err)
		}
		if len(ents) > 0 {
			return true
		}
		if next == "" || next == cur {
			return false
		}
		cur = next
	}
}

// ---------------- volume chain ----------------

func readVolRec(tx Tx, k *keys) (*volRec, error) {
	v := must(tx.Get(k.vol()))
	if v == nil {
		return nil, nil
	}
	var r volRec
	if err := json.Unmarshal(v, &r); err != nil {
		return nil, err
	}
	return &r, nil
}

// loadChain reads the vol records up the fork chain (immutable once written).
func (v *Volume) loadChain() error {
	v.initMu.Lock() // the first hellos of a volume can arrive together
	defer v.initMu.Unlock()
	if v.chain != nil {
		return nil
	}
	r, err := v.srv.kv.Read(func(tx Tx) (any, error) { return v.chainTx(tx) })
	if err != nil {
		return err
	}
	v.chain = r.([]chainLink)
	return nil
}

// chainTx reads the vol records up the fork chain in tx (and sets mvcc, hb
// and famIno from the volume's own).
func (v *Volume) chainTx(tx Tx) (any, error) {
	ch := []chainLink{{name: v.name, k: v.k}}
	rec, err := readVolRec(tx, v.k)
	if err != nil || rec == nil {
		return nil, fmt.Errorf("vol record: %v", err)
	}
	v.mvcc, v.hb, v.famIno = rec.MVCC, rec.HistBase, rec.FamIno
	ch[0].hb = rec.HistBase
	for rec.Parent != "" {
		if len(ch) > maxForkDepth {
			return nil, errors.New("fork chain too deep")
		}
		fs, err := parseStamp(rec.ForkStamp)
		if err != nil {
			return nil, err
		}
		pk, err := volKeysTx(tx, v.srv.cfg.Prefix, rec.Parent, false)
		if err != nil {
			return nil, fmt.Errorf("parent vol %s: %v", rec.Parent, err)
		}
		ch = append(ch, chainLink{name: rec.Parent, k: pk, fork: fs})
		if rec, err = readVolRec(tx, pk); err != nil || rec == nil {
			return nil, fmt.Errorf("parent vol %s missing", ch[len(ch)-1].name)
		}
		ch[len(ch)-1].hb = rec.HistBase
	}
	return ch, nil
}

// ---------------- fork / snapshots ----------------

// testLegacyFork: fork writes a pre-family fork record, and a volume without
// FamIno allocates from its own counter only, as before (tests only).
var testLegacyFork bool

func (v *Volume) fork(cid, ep string, r *wire2.ReqL) (*wire2.RespL, int) {
	child := r.Name2
	if !validVolName(child) {
		return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EINVAL, Detail: "bad volume name"}}, 0
	}
	if !v.mvcc {
		return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EINVAL, Detail: "volume predates MVCC; cannot fork"}}, 0
	}
	if len(v.chain) >= maxForkDepth {
		return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EINVAL, Detail: fmt.Sprintf("a branch can be at most %d levels below the original volume", maxForkDepth-1)}}, 0
	}
	at, err := parseStamp(r.AtStamp)
	if err != nil {
		return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EINVAL, Detail: err.Error()}}, 0
	}
	if v.beforeFork(at) {
		return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EINVAL, Detail: beforeForkDetail}}, 0
	}
	var res any
	n, err := v.atPoint(at, func(pc *pointCount) (n int, err error) {
		res, _, n, err = v.srv.kv.Update(func(tx Tx) (any, error) { return v.forkTx(tx, child, at, pc) })
		return n, err
	})
	var ee *errnoErr
	if err != nil && !errors.As(err, &ee) {
		// a store error: the fork may or may not exist; EUNKNOWN tells the client to re-run (EEXIST = it did)
		return &wire2.RespL{Resp: wire2.Resp{Errno: kvErrno(err), Detail: err.Error()}}, n
	}
	return resultL(res, err), n
}

// forkTx writes, in tx, the fork of v named child as of at (nil: v's head).
// pc: the counters at at (countPoint).
func (v *Volume) forkTx(tx Tx, child string, at []byte, pc *pointCount) (any, error) {
	// a source being dropped takes no new fork (drop.go): read here, so a
	// fork either commits before the drop's mark (and the drop sees its
	// pin) or is refused
	if must(tx.Get(dropKey(v.srv.cfg.Prefix, v.name))) != nil {
		return nil, fail(wire2.ENOENT, "volume %s deleted", v.name)
	}
	if _, err := volKeysTx(tx, v.srv.cfg.Prefix, child, false); err == nil {
		return nil, fail(wire2.EEXIST, "volume %s exists", child)
	}
	ck, err := volKeysTx(tx, v.srv.cfg.Prefix, child, true)
	if errors.Is(err, errVolumeDropped) {
		return nil, fail(wire2.EEXIST, "volume %s was deleted; its name is not reused", child)
	}
	if err != nil {
		return nil, err
	}
	// snapshot reads: a fork never conflicts with ongoing parent writes;
	// every parent txn ≤ head is committed and visible.
	head := must(tx.SnapGet(v.k.head()))
	stamp := head
	if at != nil {
		if bytes.Compare(at, head) > 0 {
			return nil, fail(wire2.EINVAL, "fork stamp is in the future")
		}
		// the child reads the parent as of at: refused below its
		// history floor (unless at is a pin), like a time-travel session
		if err := (&txc{v: v, k: v.k, tx: tx, req: &wire2.Req{}, at: at}).checkHistFloor(); err != nil {
			return nil, err
		}
		stamp = at
	}
	ialloc := leInt(must(tx.SnapGet(v.k.ialloc())))
	files, bytesN, err := countersAt(tx, v.k, at, head, pc)
	if err != nil {
		return nil, err
	}
	rec, _ := json.Marshal(volRec{Root: wire2.RootIno, Created: time.Now().UnixNano(), MVCC: true, HistBase: true,
		Parent: v.name, ForkStamp: stampHex(stamp), BaseFiles: files, BaseBytes: bytesN, FamIno: true})
	tx.Set(ck.vol(), rec)
	// the child allocates from the family counter (allocInos), as its
	// parent does from now on: no sibling, parent or ancestor can be
	// handed a number it gets. A parent made before family allocation
	// has its own counter ahead of the family's: lift the family's to it.
	if testLegacyFork {
		// a fork as made before family allocation (tests of old volumes)
		var r volRec
		json.Unmarshal(rec, &r)
		r.FamIno = false
		rec, _ = json.Marshal(r)
		tx.Set(ck.vol(), rec)
		tx.Set(ck.ialloc(), leBytes(ialloc+1<<24))
	} else if fk := v.famKey(); !bytes.Equal(fk, v.k.ialloc()) {
		tx.Max(fk, ialloc)
	}
	tx.Set(ck.stat("files"), leBytes(files))
	tx.Set(ck.stat("bytes"), leBytes(bytesN))
	tx.SetVersionstampedValue(ck.head(), make([]byte, stampLen), 0)
	tx.Set(v.k.child(child), stamp) // GC pin in the parent
	// the child starts with the parent's tree as of stamp, global trash
	// included: let a reclaimer look once (the keyspace scan finds it)
	tx.Add(trashPendKey(v.srv.cfg.Prefix, child), 1)
	return &wire2.RespL{Resp: wire2.Resp{Stamp: stampHex(stamp), Statfs: &wire2.Statfs{Files: files, Bytes: bytesN}}}, nil
}

func (v *Volume) snapshot(name string) (*wire2.RespL, int) {
	return v.snapshotOpt(name, "", nil, false)
}

func (v *Volume) snapshots() ([]wire2.Snap, error) {
	r, err := v.srv.kv.Read(func(tx Tx) (any, error) { return readSnaps(tx, v.k), nil })
	if err != nil {
		return nil, err
	}
	s, _ := r.([]wire2.Snap)
	return s, nil
}

func (v *Volume) snapStamp(name string) ([]byte, error) {
	r, err := v.srv.kv.Read(func(tx Tx) (any, error) { return must(tx.Get(v.k.snap(name))), nil })
	if err != nil {
		return nil, err
	}
	b, _ := r.([]byte)
	if b == nil {
		return nil, fmt.Errorf("no snapshot %q", name)
	}
	return b, nil
}

// ---------------- GC ----------------

// stampClock: a store whose stamps are not a clock and that records when
// each was current instead (PostgreSQL: kv_pgclock.go).
type stampClock interface {
	StampAt(ns int64) ([]byte, error)
}

// clockMarker: a store whose clock a running metad has to mark.
type clockMarker interface {
	StartClock(quit <-chan struct{})
}

// StampAtAge converts "keep this long" into a versionstamp cutoff: no write
// younger than age has a stamp at or below it. A store with a stamp clock
// answers from its marks; otherwise the version clock is used (FDB versions
// advance ≈1e6 per second).
func StampAtAge(kv KV, age time.Duration) ([]byte, error) {
	if sc, ok := kv.(stampClock); ok {
		return sc.StampAt(time.Now().Add(-age).UnixNano())
	}
	rv, err := kv.ReadVersion()
	if err != nil {
		return nil, err
	}
	v := rv - int64(age/time.Microsecond)
	if v < 0 {
		v = 0
	}
	b := make([]byte, stampLen)
	binary.BigEndian.PutUint64(b, uint64(v))
	return b, nil
}

type GCStats struct {
	Pins      int   `json:"pins"`
	Scanned   int64 `json:"scanned"`
	Deleted   int64 `json:"deleted"`
	Collapsed int64 `json:"collapsed"`  // last rows folded into the live row (HistBase volumes)
	LandSwept int   `json:"land_swept"` // staged inodes of lands that died before their flip (landsweep.go)
	// children whose land inode maps were removed (no longer pre-family forks of the volume: landremap.go)
	LandMapsSwept int `json:"land_maps_swept"`
}

// GC deletes history rows of vol that no read at a point ≥ cutoff, at a
// snapshot, or at a child's fork stamp can reach: per key, a version older
// than cutoff is kept only if it is the newest version ≤ some pin (or ≤ the
// cutoff itself). Tombstones follow the same rule.
func GC(kv KV, prefix, vol string, cutoff []byte, dry bool) (GCStats, error) {
	k, err := volKeys(kv, prefix, vol, false)
	var st GCStats
	if err != nil {
		return st, err
	}
	// the floor first: a time-travel session or fork at a point below it is
	// refused from now on, and one that registered a pin before this commit
	// is in the pin read below
	if !dry {
		if err := setGCFloor(kv, k, cutoff); err != nil {
			return st, err
		}
		if st.LandSwept, err = sweepLands(kv, k, ""); err != nil {
			return st, err
		}
		if st.LandMapsSwept, err = sweepLandMaps(kv, prefix, k, vol); err != nil {
			return st, err
		}
	}
	hb := false
	r, err := kv.Read(func(tx Tx) (any, error) {
		if rec, err := readVolRec(tx, k); err == nil && rec != nil {
			hb = rec.HistBase && rec.MVCC
		}
		var pins [][]byte
		for _, name := range []string{"snap", "child"} {
			pre := cat(k.p, pack(name))
			b, e := prefixRange(pre)
			for _, kv := range mustRange(tx.GetRange(b, e, 0)) {
				pins = append(pins, append([]byte(nil), kv.Value...))
			}
		}
		return pins, nil
	})
	if err != nil {
		return st, err
	}
	pins := r.([][]byte)
	st.Pins = len(pins)
	pinsOnly := append([][]byte(nil), pins...)
	pins = append(pins, cutoff)
	sort.Slice(pins, func(i, j int) bool { return bytes.Compare(pins[i], pins[j]) < 0 })

	for _, kd := range []vkind{kI, kD, kPA, kX} {
		pre := cat(k.p, pack(kd.hist))
		b, e := prefixRange(pre)
		for {
			rr, err := kv.Read(func(tx Tx) (any, error) { return mustRange(tx.GetRange(b, e, 5000)), nil })
			if err != nil {
				return st, err
			}
			kvs := rr.([]KVPair)
			done := len(kvs) < 5000
			// process whole key groups only; the last group carries into the next page
			end := len(kvs)
			if !done {
				lk := kvs[len(kvs)-1].Key
				base := lk[:len(lk)-stampLen]
				for end > 0 && bytes.HasPrefix(kvs[end-1].Key, base) && len(kvs[end-1].Key) == len(lk) {
					end--
				}
				if end == 0 { // one key with ≥5000 versions: process it all anyway
					end = len(kvs)
				}
			}
			var del [][]byte
			var cands []collapseCand
			for i := 0; i < end; {
				base := kvs[i].Key[:len(kvs[i].Key)-stampLen]
				j := i
				for j < end && len(kvs[j].Key) == len(kvs[i].Key) && bytes.HasPrefix(kvs[j].Key, base) {
					j++
				}
				d := gcGroup(kvs[i:j], pins, cutoff)
				del = append(del, d...)
				if hb && gcCollapse(kvs[i:j], d, pinsOnly, cutoff) {
					last := kvs[j-1]
					if lk := liveKeyOf(k, last.Key); lk != nil {
						cands = append(cands, collapseCand{hist: last.Key, live: lk, val: last.Value})
					}
				}
				st.Scanned += int64(j - i)
				i = j
			}
			if !dry && len(del) > 0 {
				if err := inParts(len(del), 2000, func(a, b int) error {
					_, _, _, err := kv.Update(func(tx Tx) (any, error) {
						for _, d := range del[a:b] {
							tx.Clear(d)
						}
						return nil, nil
					})
					return err
				}); err != nil {
					return st, err
				}
			}
			st.Deleted += int64(len(del))
			if !dry {
				if err := inParts(len(cands), 1000, func(a, b int) error {
					r, _, _, err := kv.Update(func(tx Tx) (any, error) { return collapseTx(tx, cands[a:b]), nil })
					if err == nil {
						st.Collapsed += int64(r.(int))
					}
					return err
				}); err != nil {
					return st, err
				}
			} else {
				st.Collapsed += int64(len(cands))
			}
			if done {
				break
			}
			b = kvs[end-1].Key
			b = cat(b, []byte{0x00})
		}
	}
	return st, nil
}

// gcGroup: versions of one key, ascending by stamp.
func gcGroup(vs []KVPair, pins [][]byte, cutoff []byte) [][]byte {
	stamp := func(i int) []byte { k := vs[i].Key; return k[len(k)-stampLen:] }
	keep := make([]bool, len(vs))
	for i := range vs {
		if bytes.Compare(stamp(i), cutoff) > 0 {
			keep[i] = true
		}
	}
	for _, p := range pins {
		best := -1
		for i := range vs {
			if bytes.Compare(stamp(i), p) <= 0 {
				best = i
			}
		}
		if best >= 0 {
			keep[best] = true
		}
	}
	var del [][]byte
	for i := range vs {
		if !keep[i] {
			del = append(del, vs[i].Key)
		}
	}
	return del
}
