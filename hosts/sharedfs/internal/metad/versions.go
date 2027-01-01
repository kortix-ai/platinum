package metad

import (
	"bytes"
	"sort"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// OVersions: the contents a name has had, from the MVCC history rows.
//
// A name's history is its dirent's timeline (("dh", parent, name)|stamp),
// and while it names inode X, X's timeline (("ih", X)|stamp): a save in
// place shows as a new inode version, a save by rename-over as a new inode.
// Timelines are read through the session's layers as reads at a point are
// (vfut.Get): own rows, then each ancestor's up to its fork stamp; a
// collapsed key (no history rows, live row holds) is one entry at stamp 0.
// Consecutive entries with the same (inode, data version) are one version.
//
// Each version gets a read point At that sees it and that a time-travel
// session accepts: its own stamp, else a GC floor or a snapshot / fork pin
// inside its lifetime. History GC (metad-gc -keep) deletes the rows of
// versions superseded before its cutoff, unless pinned: those are no longer
// listed. The version current at the cutoff stays readable (at the floor).

// versionClock: stores whose versions advance with wall time (FDB ≈ 1e6/s),
// so a time maps to a read point (StampAtAge, as metad-gc -keep does).
type versionClock interface{ VersionClock() bool }

type tlEntry struct {
	st  []byte
	val []byte // nil = absent (tombstone)
}

// timeline: the change points of one versioned key as this session reads it.
func (c *txc) timeline(kd vkind, parts ...any) []tlEntry {
	ls := c.layers()
	per := make([][]tlEntry, len(ls))
	var pts [][]byte
	for i, l := range ls {
		hp := l.k.vhist(kd, parts...)
		end := cat(hp, bytes.Repeat([]byte{0xff}, stampLen+1))
		if l.at != nil {
			end = cat(hp, l.at, []byte{0x00})
		}
		for _, kv := range mustRange(c.tx.GetRange(hp, end, 0)) {
			if len(kv.Key) != len(hp)+stampLen {
				continue
			}
			st := append([]byte(nil), kv.Key[len(hp):]...)
			var v []byte
			if !isTomb(kv.Value) {
				v = append([]byte(nil), kv.Value...)
			}
			per[i] = append(per[i], tlEntry{st, v})
			pts = append(pts, st)
		}
		if len(per[i]) == 0 && !c.hasHist(hp) {
			if v := must(c.tx.Get(l.k.vcur(kd, parts...))); v != nil {
				if isTomb(v) {
					v = nil
				}
				per[i] = append(per[i], tlEntry{zeroStamp, v})
				pts = append(pts, zeroStamp)
			}
		}
	}
	sort.Slice(pts, func(i, j int) bool { return bytes.Compare(pts[i], pts[j]) < 0 })
	var out []tlEntry
	for i, p := range pts {
		if i > 0 && bytes.Equal(p, pts[i-1]) {
			continue
		}
		// effective value at p: the first layer with a row at or before p
		var val []byte
		found := false
		for _, rows := range per {
			j := sort.Search(len(rows), func(j int) bool { return bytes.Compare(rows[j].st, p) > 0 })
			if j > 0 {
				val, found = rows[j-1].val, true
				break
			}
		}
		if !found {
			continue
		}
		if n := len(out); n > 0 && bytes.Equal(out[n-1].val, val) {
			continue
		}
		if len(out) == 0 && val == nil {
			continue
		}
		out = append(out, tlEntry{p, val})
	}
	return out
}

func stampMax(a, b []byte) []byte {
	if bytes.Compare(a, b) >= 0 {
		return a
	}
	return b
}

// nameVersions: the versions of parent/name, oldest first.
func (c *txc) nameVersions(parent uint64, name string) []wire2.Version {
	type ver struct {
		st []byte
		in *wire2.Inode // nil = gone
	}
	var vs []ver
	dts := c.timeline(kD, parent, name)
	for i, d := range dts {
		if d.val == nil {
			vs = append(vs, ver{d.st, nil})
			continue
		}
		ino, _, err := decDent(d.val)
		if err != nil {
			continue
		}
		var next []byte
		if i+1 < len(dts) {
			next = dts[i+1].st
		}
		its := c.timeline(kI, ino)
		for j, it := range its {
			if next != nil && bytes.Compare(it.st, next) >= 0 {
				break
			}
			if j+1 < len(its) && bytes.Compare(its[j+1].st, d.st) <= 0 {
				continue // superseded before the name pointed here
			}
			in, _ := decInode(it.val)
			if in == nil {
				continue
			}
			vs = append(vs, ver{stampMax(it.st, d.st), in})
		}
	}
	// one entry per content: (inode, data version) or gone
	var out []ver
	for _, v := range vs {
		if n := len(out); n > 0 {
			p := out[n-1].in
			if (p == nil && v.in == nil) || (p != nil && v.in != nil && p.Ino == v.in.Ino && p.Ver == v.in.Ver) {
				continue
			}
		}
		out = append(out, v)
	}
	// candidate read points: floors and pins of every layer
	var cands [][]byte
	for _, l := range c.layers() {
		if fl := must(c.tx.Get(l.k.gcFloorKey())); fl != nil {
			cands = append(cands, fl)
		}
		for _, n := range []string{"snap", "child"} {
			b, e := prefixRange(cat(l.k.p, pack(n)))
			for _, kv := range mustRange(c.tx.GetRange(b, e, 0)) {
				cands = append(cands, kv.Value)
			}
		}
	}
	sort.Slice(cands, func(i, j int) bool { return bytes.Compare(cands[i], cands[j]) < 0 })
	res := make([]wire2.Version, 0, len(out))
	for i, v := range out {
		end := c.at // exclusive upper bound of this version's life (nil = none)
		if i+1 < len(out) {
			end = out[i+1].st
		} else if end != nil {
			end = cat(end, []byte{0x00})
		}
		r := wire2.Version{Stamp: stampHex(v.st), Gone: v.in == nil}
		if v.in != nil {
			in := *v.in
			in.Inline = nil
			r.Inode = &in
			try := append([][]byte{v.st}, cands...)
			for _, p := range try {
				if bytes.Equal(p, zeroStamp) || bytes.Compare(p, v.st) < 0 || (end != nil && bytes.Compare(p, end) >= 0) {
					continue
				}
				if (&txc{v: c.v, k: c.k, tx: c.tx, req: &wire2.Req{}, at: p}).checkHistFloor() == nil {
					r.At = stampHex(p)
					break
				}
			}
		}
		res = append(res, r)
	}
	return res
}

func (v *Volume) versions(at []byte, r *wire2.ReqL) *wire2.RespL {
	out := &wire2.RespL{}
	if !v.mvcc {
		out.Errno, out.Detail = wire2.EINVAL, "volume predates MVCC: no history"
		return out
	}
	if r.AtTime != 0 {
		vc, ok := v.srv.kv.(versionClock)
		if !ok || !vc.VersionClock() {
			out.Errno, out.Detail = wire2.EINVAL, "this store has no version clock: give a stamp"
			return out
		}
		st, err := StampAtAge(v.srv.kv, time.Since(time.Unix(0, r.AtTime)))
		if err != nil {
			out.Errno, out.Detail = wire2.EIO, err.Error()
			return out
		}
		out.Stamp = stampHex(st)
	}
	if r.Name == "" {
		return out
	}
	res, err := v.srv.kv.Read(func(tx Tx) (any, error) {
		c := &txc{v: v, k: v.k, tx: tx, req: &wire2.Req{}, at: at}
		return c.nameVersions(r.Parent, r.Name), nil
	})
	if err != nil {
		out.Errno, out.Detail = kvErrno(err), err.Error()
		return out
	}
	out.Versions = res.([]wire2.Version)
	return out
}
