package metad

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"sort"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Land: three-way merge of a fork back into its (direct) parent.
//
//	base   = parent as of the child's fork stamp (parent history)
//	ours   = parent now
//	theirs = child now
//
// Cost is O(changes): the child's changes are exactly its own live rows
// ("d"/"i"/"pa" keys in the child prefix, tombstones = deletes); the
// parent's changes come from its log since the fork stamp (versionstamp
// ordered). Only keys changed on both sides are compared.
//
// Atomicity (apply): metad takes internal leases on the roots of the parent
// and the child. Every mutation in either volume fences on them and waits
// (recall wait) until the land releases. Reads are never fenced: what a
// reader can see is set by the apply's staging + flip (landapply.go): rows
// of inodes the child created are staged unreachable, then everything a
// reader can reach changes in one transaction (when it fits; Atomic in the
// result), with all of the land's events.

const landHolder = wire2.LandBy

type landKey struct {
	kind byte // 'd' dentry, 'i' inode, 'p' parent pointer, 'x' an inode's xattr row
	p    uint64
	name string
	ino  uint64
}

type landChange struct {
	key    landKey
	theirs []byte // raw child live value (tomb = delete)
	cino   uint64 // the inode's number in the child when land renumbered it (landremap.go); 0 = key.ino
}

// childIno: the inode's number in the child.
func (ch *landChange) childIno() uint64 {
	if ch.cino != 0 {
		return ch.cino
	}
	return ch.key.ino
}

type parentChanges struct {
	d      map[landKey]bool
	i      map[uint64]bool
	pa     map[uint64]bool
	rmdir  map[uint64]bool
	dirch  map[uint64]bool
	events int
	xm     map[uint64]*xmerge // per inode with a child xattr change (landConflicts)
}

// xmerge: one inode's xattrs on the three sides of a land. nil value = the key
// is absent on that side.
type xmerge struct {
	base, ours, theirs map[string][]byte
	conflict           map[string]bool // keys both sides changed to different values
}

func decXattrRow(v []byte) map[string][]byte {
	m := map[string][]byte{}
	if v == nil || isTomb(v) {
		return m
	}
	var xs []wire2.Xattr
	if json.Unmarshal(v, &xs) == nil {
		for _, x := range xs {
			m[x.Name] = x.Value
		}
	}
	return m
}

// resolve: ours with the child's per-key changes applied. A key changed on
// both sides to different values takes the child's value unless parentWins.
func (x *xmerge) resolve(parentWins bool) map[string][]byte {
	out := map[string][]byte{}
	for k, v := range x.ours {
		out[k] = v
	}
	keys := map[string]bool{}
	for k := range x.base {
		keys[k] = true
	}
	for k := range x.theirs {
		keys[k] = true
	}
	for k := range keys {
		bv, bok := x.base[k]
		tv, tok := x.theirs[k]
		if bok == tok && bytes.Equal(bv, tv) {
			continue // the child did not change this key
		}
		if x.conflict[k] && parentWins {
			continue
		}
		if tok {
			out[k] = tv
		} else {
			delete(out, k)
		}
	}
	return out
}

func encXattrMap(m map[string][]byte) []byte {
	if len(m) == 0 {
		return []byte{0xff, 0} // a tombstone: no xattrs left
	}
	xs := make([]wire2.Xattr, 0, len(m))
	for n, v := range m {
		xs = append(xs, wire2.Xattr{Name: n, Value: v})
	}
	sort.Slice(xs, func(i, j int) bool { return xs[i].Name < xs[j].Name })
	b, _ := json.Marshal(xs)
	return b
}

func xattrMapsEqual(a, b map[string][]byte) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		if w, ok := b[k]; !ok || !bytes.Equal(v, w) {
			return false
		}
	}
	return true
}

func (v *Volume) land(cid, ep string, r *wire2.ReqL) (*wire2.RespL, int) {
	errL := func(errno int, f string, a ...any) *wire2.RespL {
		return &wire2.RespL{Resp: wire2.Resp{Errno: errno, Detail: fmt.Sprintf(f, a...)}}
	}
	mode := r.LandMode
	if mode == "" {
		mode = wire2.LandCheck
	}
	onc := r.OnConflict
	if onc == "" {
		onc = wire2.ConflictFail
	}
	cv, _, err := v.srv.volume(r.Name2, false)
	if err != nil {
		if errors.Is(err, errNoVolume) {
			return errL(wire2.ENOENT, "%v", err), 0
		}
		return errL(kvErrno(err), "%v (outcome unknown; re-run)", err), 0
	}
	if len(cv.chain) < 2 || cv.chain[1].name != v.name {
		return errL(wire2.EINVAL, "%s is not a fork of %s", r.Name2, v.name), 0
	}
	fork := cv.chain[1].fork
	t0 := time.Now()
	var gens [2]uint64
	if mode == wire2.LandApply {
		for i, vol := range []*Volume{v, cv} {
			g, _ := vol.grantOpt(landHolder, cv.name, wire2.RootIno, true)
			gens[i] = g.Gen
			if g.Errno != 0 {
				if vol == cv {
					v.unlease(landHolder, cv.name, wire2.RootIno, 0)
				}
				return errL(wire2.EBUSY, "land needs %s quiescent: %s", vol.name, g.Detail), 0
			}
		}
		defer v.unlease(landHolder, cv.name, wire2.RootIno, 0)
		defer cv.unlease(landHolder, cv.name, wire2.RootIno, 0)
	}
	sc, err := v.landScan(cv, fork, mode)
	if err != nil {
		return errL(kvErrno(err), "%v", err), 0
	}
	changes, pc, conflicts, skip := sc.changes, sc.pc, sc.conflicts, sc.skip
	res := &wire2.LandResult{ChildChanges: len(changes), ParentChanges: pc.events}
	for _, ch := range changes {
		if ch.key.kind == 'x' && !skip[ch.key] {
			res.XattrChanges++
		}
	}
	out := &wire2.RespL{Conflicts: conflicts, Land: res}
	if mode == wire2.LandCheck {
		res.Skipped = len(skip)
		return out, 1
	}
	if len(conflicts) > 0 && onc == wire2.ConflictFail {
		out.Errno, out.Detail = wire2.ESTALE, fmt.Sprintf("%d conflicts", len(conflicts))
		return out, 1
	}
	conflicted, err := v.linkedConflicts(changes, conflicts)
	if err != nil {
		return errL(kvErrno(err), "conflicts: %v", err), 0
	}
	for _, c := range conflicts {
		switch c.Kind {
		case "dentry":
			conflicted[landKey{kind: 'd', p: c.Parent, name: c.Name}] = true
		case "inode", "dir-delete":
			conflicted[landKey{kind: 'i', ino: c.Ino}] = true
		case "parent":
			conflicted[landKey{kind: 'p', ino: c.Ino}] = true
		}
	}
	// order: inodes, parent pointers, dentries (a dentry never points at an
	// inode that is not there yet)
	var apply []landChange
	for _, pass := range []byte{'i', 'p', 'x', 'd'} {
		for _, ch := range changes {
			if ch.key.kind != pass || skip[ch.key] {
				continue
			}
			if pass == 'x' {
				// the merged list: ours plus the child's per-key changes
				// (a key both changed takes the child's value unless the
				// parent wins); an inode whose change the parent won is
				// left alone
				if conflicted[landKey{kind: 'i', ino: ch.key.ino}] && onc == wire2.ConflictParentWins {
					res.Skipped++
					continue
				}
				if xm := pc.xm[ch.key.ino]; xm != nil {
					ch.theirs = encXattrMap(xm.resolve(onc == wire2.ConflictParentWins))
				}
			}
			if conflicted[ch.key] && onc == wire2.ConflictParentWins {
				res.Skipped++
				continue
			}
			apply = append(apply, ch)
		}
	}
	res.Skipped += len(skip)
	ap := &landApplier{v: v, cv: cv, cid: cid, ep: ep, gens: gens, res: res}
	if err := ap.apply(apply); err != nil {
		out.Errno, out.Detail = kvErrno(err), err.Error()
		var ee *errnoErr
		if errors.As(err, &ee) {
			// an op error inside the apply (EBUSY: the land lease was lost,
			// nothing visible changed): its own errno, so the caller knows
			// to re-run instead of reading EIO
			out.Errno = ee.r.Errno
		}
		return out, 1
	}
	b, _ := json.Marshal(map[string]any{"at": time.Now().UnixNano(), "fork_stamp": stampHex(fork), "result": res, "conflicts": len(conflicts), "on_conflict": onc})
	v.srv.kv.Update(func(tx Tx) (any, error) { tx.Set(cat(v.k.p, pack("land", cv.name)), b); return nil, nil })
	out.Stamp = res.Stamp
	log.Printf("metad vol=%s land child=%s changes=%d parent_changes=%d applied=%d conflicts=%d txns=%d in %v",
		v.name, cv.name, len(changes), pc.events, res.Applied, len(conflicts), res.Txns, time.Since(t0).Round(time.Millisecond))
	return out, 1
}

// childChanges scans the child's own live rows.
func (cv *Volume) childChanges() ([]landChange, error) {
	var out []landChange
	for _, kd := range []struct {
		tag  string
		kind byte
	}{{"i", 'i'}, {"pa", 'p'}, {"xa", 'x'}, {"d", 'd'}} {
		pre := cat(cv.k.p, pack(kd.tag))
		b, e := prefixRange(pre)
		for {
			r, err := cv.srv.kv.Read(func(tx Tx) (any, error) { return mustRange(tx.GetRange(b, e, 5000)), nil })
			if err != nil {
				return nil, err
			}
			kvs := r.([]KVPair)
			for _, kv := range kvs {
				rest := kv.Key[len(pre):]
				var lk landKey
				lk.kind = kd.kind
				if kd.kind == 'd' {
					p, rest2, err := decodeInt(rest)
					if err != nil {
						continue
					}
					n, _, err := decodeStr(rest2)
					if err != nil {
						continue
					}
					lk.p, lk.name = p, n
				} else {
					ino, _, err := decodeInt(rest)
					if err != nil {
						continue
					}
					lk.ino = ino
				}
				out = append(out, landChange{key: lk, theirs: append([]byte(nil), kv.Value...)})
			}
			if len(kvs) < 5000 {
				break
			}
			b = cat(kvs[len(kvs)-1].Key, []byte{0x00})
		}
	}
	return out, nil
}

// parentChanges reads the parent's log after the fork stamp.
func (v *Volume) parentChanges(fork []byte, child string) (*parentChanges, error) {
	pc := &parentChanges{d: map[landKey]bool{}, i: map[uint64]bool{}, pa: map[uint64]bool{},
		rmdir: map[uint64]bool{}, dirch: map[uint64]bool{}}
	cur := fork
	for {
		evs, next, more, err := readLog(v.srv.kv, v.k, cur, tailBatch)
		if err != nil {
			return nil, err
		}
		for _, e := range evs {
			// this child's own earlier land is not a parent change; a
			// sibling's land is (an event from before lands named the
			// child carries no epoch: skipped, as then)
			if e.By == landHolder && (e.Epoch == "" || e.Epoch == child) {
				continue
			}
			pc.events++
			dent := func(p uint64, n string) {
				pc.d[landKey{kind: 'd', p: p, name: n}] = true
				pc.dirch[p] = true
			}
			switch e.Kind {
			case wire2.EvCreate, wire2.EvMkdir, wire2.EvSymlink, wire2.EvLink, wire2.EvUnlink:
				dent(e.Parent, e.Name)
				pc.i[e.Ino] = true
				pc.pa[e.Ino] = true
			case wire2.EvRmdir:
				dent(e.Parent, e.Name)
				pc.i[e.Ino] = true
				pc.rmdir[e.Ino] = true
			case wire2.EvRename:
				dent(e.Parent, e.Name)
				dent(e.Parent2, e.Name2)
				pc.pa[e.Ino] = true
				if e.Ino2 != 0 {
					pc.i[e.Ino2] = true
					pc.pa[e.Ino2] = true
				}
			case wire2.EvAttr, wire2.EvPublish:
				pc.i[e.Ino] = true
			}
		}
		if !more || bytes.Equal(next, cur) {
			break
		}
		cur = next
	}
	return pc, nil
}

func sameContent(a, b *wire2.Inode, ac, bc []string) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	if a.Type != b.Type || a.Mode != b.Mode || a.Uid != b.Uid || a.Gid != b.Gid || a.Size != b.Size ||
		a.Target != b.Target || !bytes.Equal(a.Inline, b.Inline) || a.NChunks != b.NChunks || a.Nlink != b.Nlink {
		return false
	}
	if len(ac) != len(bc) {
		return false
	}
	for i := range ac {
		if ac[i] != bc[i] {
			return false
		}
	}
	return true
}

func (c *txc) chunkList(in *wire2.Inode) []string {
	if in == nil || in.NChunks == 0 {
		return nil
	}
	l, err := c.listRange(in, 0, in.NChunks)
	if err != nil {
		panic(kvPanic{err})
	}
	return l
}

// landConflicts compares keys changed on both sides. skip: child changes
// that equal the parent's current value (nothing to write).
func (v *Volume) landConflicts(cv *Volume, fork []byte, changes []landChange, pc *parentChanges) ([]wire2.Conflict, map[landKey]bool, error) {
	var conflicts []wire2.Conflict
	skip := map[landKey]bool{}
	var cand []landChange
	childDirs := map[uint64]bool{} // dirs the child has dentry changes in
	for _, ch := range changes {
		if ch.key.kind == 'd' {
			childDirs[ch.key.p] = true
		}
		switch ch.key.kind {
		case 'd':
			if pc.d[ch.key] {
				cand = append(cand, ch)
			}
		case 'i':
			if pc.i[ch.key.ino] || (isTomb(ch.theirs) && pc.dirch[ch.key.ino]) {
				cand = append(cand, ch)
			}
		case 'p':
			if pc.pa[ch.key.ino] {
				cand = append(cand, ch)
			}
		case 'x':
			cand = append(cand, ch) // per-key comparison against the fork-time list
		}
	}
	pc.xm = map[uint64]*xmerge{}
	for d := range pc.rmdir {
		if childDirs[d] {
			conflicts = append(conflicts, wire2.Conflict{Kind: "dir-delete", Ino: d, Detail: "parent removed a dir the child changed entries in"})
		}
	}
	var xmu sync.Mutex
	for off := 0; off < len(cand); off += 500 {
		part := cand[off:min(off+500, len(cand))]
		r, err := v.srv.kv.Read(func(tx Tx) (any, error) {
			ours := &txc{v: v, k: v.k, tx: tx, req: &wire2.Req{}}
			theirs := &txc{v: cv, k: cv.k, tx: tx, req: &wire2.Req{}}
			base := &txc{v: v, k: v.k, tx: tx, req: &wire2.Req{}, at: fork}
			var cs []wire2.Conflict
			for _, ch := range part {
				switch ch.key.kind {
				case 'd':
					o := must(ours.vget(kD, ch.key.p, ch.key.name))
					t := ch.theirs
					if isTomb(t) {
						t = nil
					}
					if bytes.Equal(o, t) {
						skip[ch.key] = true
						continue
					}
					cs = append(cs, wire2.Conflict{Kind: "dentry", Parent: ch.key.p, Name: ch.key.name, Detail: "entry changed on both sides"})
				case 'i':
					o := ours.inode(ch.key.ino)
					var t *wire2.Inode
					if !isTomb(ch.theirs) {
						t, _ = decInode(ch.theirs)
					}
					if pc.dirch[ch.key.ino] && t == nil {
						cs = append(cs, wire2.Conflict{Kind: "dir-delete", Ino: ch.key.ino, Detail: "child removed a dir the parent changed entries in"})
						continue
					}
					var tcl []string
					if t != nil {
						tc := *t
						tc.Ino = ch.childIno()
						tcl = theirs.chunkList(&tc)
					}
					if sameContent(o, t, ours.chunkList(o), tcl) {
						skip[ch.key] = true
						continue
					}
					d := "data/attrs changed on both sides"
					if o == nil || t == nil {
						d = "deleted on one side, modified on the other"
					}
					cs = append(cs, wire2.Conflict{Kind: "inode", Ino: ch.key.ino, Detail: d})
				case 'x':
					xm := &xmerge{base: decXattrRow(must(base.vget(kX, ch.key.ino))), ours: decXattrRow(must(ours.vget(kX, ch.key.ino))),
						theirs: decXattrRow(ch.theirs), conflict: map[string]bool{}}
					if xattrMapsEqual(xm.ours, xm.resolve(false)) {
						skip[ch.key] = true // nothing the parent lacks
						continue
					}
					keys := map[string]bool{}
					for k := range xm.base {
						keys[k] = true
					}
					for k := range xm.theirs {
						keys[k] = true
					}
					var names []string
					for k := range keys {
						names = append(names, k)
					}
					sort.Strings(names)
					for _, k := range names {
						bv, bok := xm.base[k]
						tv, tok := xm.theirs[k]
						ov, ook := xm.ours[k]
						if bok == tok && bytes.Equal(bv, tv) {
							continue // not changed by the child
						}
						if (ook != bok || !bytes.Equal(ov, bv)) && (ook != tok || !bytes.Equal(ov, tv)) {
							xm.conflict[k] = true
							cs = append(cs, wire2.Conflict{Kind: "xattr", Ino: ch.key.ino, Name: k, Detail: "xattr changed on both sides"})
						}
					}
					xmu.Lock()
					pc.xm[ch.key.ino] = xm
					xmu.Unlock()
				case 'p':
					o := must(ours.vget(kPA, ch.key.ino))
					t := ch.theirs
					if isTomb(t) {
						t = nil
					}
					if bytes.Equal(o, t) {
						skip[ch.key] = true
						continue
					}
					cs = append(cs, wire2.Conflict{Kind: "parent", Ino: ch.key.ino, Detail: "moved to different dirs on both sides"})
				}
			}
			return cs, nil
		})
		if err != nil {
			return nil, nil, err
		}
		conflicts = append(conflicts, r.([]wire2.Conflict)...)
	}
	return conflicts, skip, nil
}

// linkedConflicts: a conflicted inode drags along the child's dentry
// deletes that point at it (otherwise parent-wins would keep the parent's
// edited file but still unlink its name, or drop a dir the parent filled).
func (v *Volume) linkedConflicts(changes []landChange, conflicts []wire2.Conflict) (map[landKey]bool, error) {
	out := map[landKey]bool{}
	inos := map[uint64]bool{}
	for _, c := range conflicts {
		if c.Kind == "inode" || c.Kind == "dir-delete" {
			inos[c.Ino] = true
		}
	}
	if len(inos) == 0 {
		return out, nil
	}
	var tombs []landKey
	for _, ch := range changes {
		if ch.key.kind == 'd' && isTomb(ch.theirs) {
			tombs = append(tombs, ch.key)
		}
	}
	for off := 0; off < len(tombs); off += 1000 {
		part := tombs[off:min(off+1000, len(tombs))]
		_, err := v.srv.kv.Read(func(tx Tx) (any, error) {
			c := &txc{v: v, k: v.k, tx: tx, req: &wire2.Req{}}
			fs := make([]*vfut, len(part))
			for i, k := range part {
				fs[i] = c.vget(kD, k.p, k.name)
			}
			for i, f := range fs {
				if ino, _, ok := c.dent(f); ok && inos[ino] {
					out[part[i]] = true
				}
			}
			return nil, nil
		})
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}

// applyLand writes one child change into the parent (c = parent txc in
// batch mode, cc = child txc for chunk lookups).
func (c *txc) applyLand(cc *txc, ch landChange, lt *landTxn) {
	switch ch.key.kind {
	case 'i':
		ino := ch.key.ino
		ours := c.inode(ino)
		if isTomb(ch.theirs) {
			if ours != nil {
				c.tx.Set(c.k.hist(ino, ours.Ver), encInode(ours))
				c.vclear(kI, ino)
			}
			return
		}
		t, err := decInode(ch.theirs)
		if err != nil || t == nil {
			return
		}
		if ours != nil && ours.Ver != t.Ver {
			c.tx.Set(c.k.hist(ino, ours.Ver), encInode(ours))
		}
		if t.NChunks > 0 && !c1Only(t) && t.LR == "" { // a list tree needs no copy: its blocks are shared
			cino := ch.childIno()
			if ck := cc.chunkKeys(cino, t.Ver); bytes.Equal(ck.p, cc.k.p) { // child-owned version: copy its chunk rows
				cp := ck.chunkPrefix(cino, t.Ver)
				for _, kv := range lt.chunkRows(c, cp, cino, t.Ver) {
					c.tx.Set(cat(c.k.chunkPrefix(ino, t.Ver), kv.Key[len(cp):]), kv.Value)
				}
				c.tx.Set(c.k.cver(ino, t.Ver), []byte{1})
			}
		}
		c.claimRefs(t)
		c.vset(kI, ch.theirs, ino)
		if ours != nil {
			kind := wire2.EvAttr
			if ours.Ver != t.Ver {
				kind = wire2.EvPublish
			}
			c.events = append(c.events, &wire2.Event{Kind: kind, Ino: ino, Inode: t, Prev: ours.Ver, By: landHolder})
		}
	case 'x':
		ino := ch.key.ino
		if c.inode(ino) == nil {
			return // the inode is gone (or never landed): no orphan xattr row
		}
		xs := []wire2.Xattr(nil)
		if !isTomb(ch.theirs) {
			json.Unmarshal(ch.theirs, &xs)
		}
		_, legacy := c.xattrListL(ino)
		if !c.xattrsUsed() {
			c.tx.Set(c.k.xused(), []byte{1})
			c.xused = 2
		}
		c.writeXattrs(ino, xs, legacy)
		c.events = append(c.events, &wire2.Event{Kind: wire2.EvAttr, Ino: ino, Inode: c.inode(ino), By: landHolder})
	case 'p':
		if isTomb(ch.theirs) {
			c.vclear(kPA, ch.key.ino)
		} else {
			c.vset(kPA, ch.theirs, ch.key.ino)
		}
	case 'd':
		p, n := ch.key.p, ch.key.name
		if isTomb(ch.theirs) {
			ino, typ, ok := c.dent(c.vget(kD, p, n))
			if !ok {
				return
			}
			c.vclear(kD, p, n)
			k := wire2.EvUnlink
			if typ == "d" {
				k = wire2.EvRmdir
			}
			c.events = append(c.events, &wire2.Event{Kind: k, Parent: p, Name: n, Ino: ino, By: landHolder})
			return
		}
		ino, typ, err := decDent(ch.theirs)
		if err != nil {
			return
		}
		c.vset(kD, ch.theirs, p, n)
		k := wire2.EvCreate
		switch typ {
		case "d":
			k = wire2.EvMkdir
		case "l":
			k = wire2.EvSymlink
		}
		c.events = append(c.events, &wire2.Event{Kind: k, Parent: p, Name: n, Ino: ino, Inode: lt.inode(c, ino), By: landHolder})
	}
}

// finishLand: stats delta and the inode counter.
func (c *txc) finishLand(cv *Volume) {
	rec, _ := readVolRec(c.tx, cv.k)
	if rec != nil {
		cf := leInt(must(c.tx.Get(cv.k.stat("files"))))
		cb := leInt(must(c.tx.Get(cv.k.stat("bytes"))))
		c.tx.Add(c.k.stat("files"), cf-rec.BaseFiles)
		c.tx.Add(c.k.stat("bytes"), cb-rec.BaseBytes)
	}
	// atomic max: the parent's counter may be its fork family's, which every
	// volume of the family allocates from; a read of it would abort the flip
	// whenever any of them allocates
	if ci := leInt(must(c.tx.Get(cv.k.ialloc()))); ci > 0 {
		c.tx.Max(c.k.ialloc(), ci)
	}
}
