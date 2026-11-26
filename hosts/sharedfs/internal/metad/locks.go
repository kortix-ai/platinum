package metad

import (
	"encoding/json"
	"math"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// flock / fcntl (POSIX) / OFD locks shared by every client of a volume.
//
// One row per inode: ("lk", ino) → JSON list of lock entries. flock locks
// live in their own space; posix and OFD locks share one space (as on
// Linux). Owner = (client, epoch, owner id chosen by the client: pid for
// posix, open-file id for OFD/flock). Every entry has a lease expiry renewed
// by the client's ORenew; a dead client's locks vanish at expiry. Blocking
// requests watch the lock row (or sleep until the earliest conflicting
// expiry) and retry.

type lockEnt struct {
	Kind  string `json:"k"`
	Type  string `json:"t"`
	Start int64  `json:"s"`
	End   int64  `json:"e"` // exclusive; MaxInt64 = EOF
	Cid   string `json:"c"`
	Ep    string `json:"ep"`
	Owner uint64 `json:"o"`
	Exp   int64  `json:"x"`
}

// maxLockEnts bounds the entries of one inode's lock row. The row is one
// value, read and rewritten whole by every lock, unlock and renewal, so an
// owner locking disjoint ranges of one file (byte 0, byte 2, byte 4, ...)
// would otherwise grow it without bound: each op costing more than the
// last, on a store every volume shares. Past the bound a lock answers
// ENOLCK, as Linux does when its lock table is full. FoundationDB's value
// limit (100 kB) holds about 900 entries.
const maxLockEnts = 512

// maxLockedInodes and maxClientLockEnts bound what one client (id, epoch)
// holds across the volume: the files it has a lock entry on, and its own
// entries summed over them. Its renew (renewLocks, every lease interval
// while it holds any) reads and rewrites the lock row of every such file,
// in a transaction that shares its partition's commit group with other
// tenants' volumes. Unbounded, a guest that flocks ten thousand files made
// each renew run past the group's time, and every renew queued behind it
// with it (their clients fence themselves when renews keep failing). Past
// either bound a lock answers ENOLCK, as Linux does when its lock table is
// full; locks on files the client already holds still change.
const (
	maxLockedInodes   = 1024
	maxClientLockEnts = 4096
)

func (k *keys) lk(ino uint64) []byte                   { return cat(k.p, pack("lk", ino)) }
func (k *keys) lkby(cid, ep string, ino uint64) []byte { return cat(k.p, pack("lkby", cid, ep, ino)) }
func (k *keys) lkbyPrefix(cid, ep string) []byte       { return cat(k.p, pack("lkby", cid, ep)) }

func lockSpace(kind string) string {
	if kind == wire2.LockFlock {
		return "f"
	}
	return "p"
}

func (a *lockEnt) sameOwner(b *lockEnt) bool {
	return a.Cid == b.Cid && a.Ep == b.Ep && a.Owner == b.Owner && lockSpace(a.Kind) == lockSpace(b.Kind)
}

func (a *lockEnt) conflicts(b *lockEnt) bool {
	return lockSpace(a.Kind) == lockSpace(b.Kind) && !a.sameOwner(b) &&
		a.Start < b.End && b.Start < a.End && (a.Type == wire2.LockWrite || b.Type == wire2.LockWrite)
}

func (a *lockEnt) info() *wire2.LockInfo {
	l := a.End - a.Start
	if a.End == math.MaxInt64 {
		l = 0
	}
	return &wire2.LockInfo{Kind: a.Kind, Type: a.Type, Start: a.Start, Len: l, Cid: a.Cid, Ep: a.Ep, Owner: a.Owner, Exp: a.Exp}
}

func decLocks(v []byte, now int64) []lockEnt {
	var ls []lockEnt
	if v != nil {
		json.Unmarshal(v, &ls)
	}
	out := ls[:0]
	for _, l := range ls {
		if l.Exp > now {
			out = append(out, l)
		}
	}
	return out
}

// carve removes owner's coverage of [s, e) from ls (POSIX split semantics).
func carve(ls []lockEnt, me *lockEnt) []lockEnt {
	var out []lockEnt
	for _, l := range ls {
		if !l.sameOwner(me) || l.End <= me.Start || me.End <= l.Start {
			out = append(out, l)
			continue
		}
		if l.Start < me.Start {
			left := l
			left.End = me.Start
			out = append(out, left)
		}
		if me.End < l.End {
			right := l
			right.Start = me.End
			out = append(out, right)
		}
	}
	return out
}

// ownLocks: how many entries of ls (cid, ep) holds.
func ownLocks(ls []lockEnt, cid, ep string) int {
	n := 0
	for i := range ls {
		if ls[i].Cid == cid && ls[i].Ep == ep {
			n++
		}
	}
	return n
}

// lkbyCount: the entries a ("lkby", cid, ep, ino) row says its client holds
// on ino (its value; a row written before it carried one counts 1).
func lkbyCount(v []byte) int {
	if len(v) != 8 {
		return 1
	}
	return max(1, int(leInt(v)))
}

func (v *Volume) writeLocks(tx Tx, ino uint64, ls []lockEnt, me *lockEnt) {
	if len(ls) == 0 {
		tx.Clear(v.k.lk(ino))
	} else {
		b, _ := json.Marshal(ls)
		tx.Set(v.k.lk(ino), b)
	}
	if n := ownLocks(ls, me.Cid, me.Ep); n > 0 {
		tx.Set(v.k.lkby(me.Cid, me.Ep, ino), leBytes(int64(n)))
	} else {
		tx.Clear(v.k.lkby(me.Cid, me.Ep, ino))
	}
}

// heldElsewhere: the files other than ino (cid, ep) holds lock entries on,
// and its entries on them, from its ("lkby") rows (a snapshot read: a
// bound, not a fence; a lock racing another of the same client may pass
// it by the requests in flight).
func (v *Volume) heldElsewhere(rows []KVPair, pre []byte, ino uint64) (files, ents int) {
	for _, kv := range rows {
		i, _, err := decodeInt(kv.Key[len(pre):])
		if err != nil || i == ino {
			continue
		}
		files++
		ents += lkbyCount(kv.Value)
	}
	return files, ents
}

func (v *Volume) lockReq(cid, ep string, r *wire2.ReqL) *lockEnt {
	kind := r.LockKind
	if kind == "" {
		kind = wire2.LockPosix
	}
	end := int64(math.MaxInt64)
	if r.LockLen > 0 && r.LockStart <= math.MaxInt64-r.LockLen {
		end = r.LockStart + r.LockLen
	}
	start := r.LockStart
	if kind == wire2.LockFlock {
		start, end = 0, math.MaxInt64
	}
	return &lockEnt{Kind: kind, Type: r.LockType, Start: start, End: end, Cid: cid, Ep: ep, Owner: r.LockOwner}
}

func (v *Volume) lock(cid, ep string, r *wire2.ReqL) (*wire2.RespL, int) {
	me := v.lockReq(cid, ep, r)
	if me.Type != wire2.LockRead && me.Type != wire2.LockWrite {
		return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EINVAL, Detail: "lock type must be r or w"}}, 0
	}
	if me.Start < 0 || r.LockLen < 0 {
		return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EINVAL, Detail: "bad range"}}, 0
	}
	waitMs := r.LockWaitMs
	if waitMs <= 0 {
		waitMs = 30000
	}
	deadline := time.Now().Add(time.Duration(waitMs) * time.Millisecond)
	attempts := 0
	for {
		type res struct {
			out     *wire2.RespL
			blocked *lockEnt
			raw     []byte
		}
		rr, _, n, err := v.srv.kv.Update(func(tx Tx) (any, error) {
			now := time.Now().UnixNano()
			if (&txc{v: v, k: v.k, tx: tx, req: &r.Req}).inode(r.Ino) == nil {
				return nil, fail(wire2.ENOENT, "ino %d", r.Ino)
			}
			rowF := tx.Get(v.k.lk(r.Ino))
			pre := v.k.lkbyPrefix(cid, ep)
			var heldF RangeFuture
			if !r.LockTest { // read with the row: no round trip of its own
				b, e := prefixRange(pre)
				heldF = tx.SnapGetRange(b, e, maxLockedInodes+1)
			}
			raw := must(rowF)
			ls := decLocks(raw, now)
			for i := range ls {
				if ls[i].conflicts(me) {
					cp := ls[i]
					if r.LockTest {
						return res{out: &wire2.RespL{Lock: cp.info()}}, nil
					}
					return res{blocked: &cp, raw: raw}, nil
				}
			}
			if r.LockTest {
				return res{out: &wire2.RespL{}}, nil
			}
			me.Exp = now + int64(v.ttl())
			ls = append(carve(ls, me), *me)
			if len(ls) > maxLockEnts {
				return nil, fail(wire2.ENOLCK, "ino %d holds %d lock entries, the most one file keeps", r.Ino, maxLockEnts)
			}
			files, ents := v.heldElsewhere(mustRange(heldF), pre, r.Ino)
			if files >= maxLockedInodes {
				return nil, fail(wire2.ENOLCK, "client holds locks on %d files, the most one client keeps", files)
			}
			if own := ownLocks(ls, cid, ep); ents+own > maxClientLockEnts {
				return nil, fail(wire2.ENOLCK, "client would hold %d lock entries, the most one client keeps is %d", ents+own, maxClientLockEnts)
			}
			v.writeLocks(tx, r.Ino, ls, me)
			return res{out: &wire2.RespL{Expires: me.Exp}}, nil // the holder renews before then
		})
		attempts += n
		if err != nil {
			return resultL(nil, err), attempts
		}
		x := rr.(res)
		if x.out != nil {
			return x.out, attempts
		}
		if !r.LockWait || time.Now().After(deadline) {
			d := "lock held"
			if r.LockWait {
				d = "lock wait timed out"
			}
			return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EAGAIN, Detail: d}, Lock: x.blocked.info()}, attempts
		}
		wait := time.Until(deadline)
		if ex := time.Until(time.Unix(0, x.blocked.Exp)) + 10*time.Millisecond; ex < wait {
			wait = ex
		}
		ch, cancel := v.srv.kv.Watch(v.k.lk(r.Ino), x.raw)
		select {
		case <-ch:
		case <-time.After(wait):
		case <-v.srv.quit:
		}
		cancel()
	}
}

func (v *Volume) unlock(cid, ep string, r *wire2.ReqL) (*wire2.RespL, int) {
	me := v.lockReq(cid, ep, r)
	_, _, n, err := v.srv.kv.Update(func(tx Tx) (any, error) {
		ls := decLocks(must(tx.Get(v.k.lk(r.Ino))), time.Now().UnixNano())
		v.writeLocks(tx, r.Ino, carve(ls, me), me)
		return nil, nil
	})
	if err != nil {
		return resultL(nil, err), n
	}
	return &wire2.RespL{}, n
}

// holdsLocks: (cid, ep) has a lock entry, by a read without the volume's
// lock. A lock taken after it was read has its own fresh expiry and is
// extended by the next renew. A failed read says yes (the renew goes on).
func (v *Volume) holdsLocks(cid, ep string) bool {
	b, e := prefixRange(v.k.lkbyPrefix(cid, ep))
	r, err := v.srv.kv.ReadHi(func(tx Tx) (any, error) {
		return len(mustRange(tx.GetRange(b, e, 1))) > 0, nil
	})
	return err != nil || r.(bool)
}

// renewLocks extends every lock entry of (cid, ep); called from ORenew.
// Every lock row is requested before any is used, so a store that batches
// pending reads (Postgres: one statement) answers them in one round trip,
// not one per locked file.
func (v *Volume) renewLocks(tx Tx, cid, ep string, now, exp int64) int {
	pre := v.k.lkbyPrefix(cid, ep)
	b, e := prefixRange(pre)
	type held struct {
		by  KVPair
		ino uint64
		row Future
	}
	var hs []held
	for _, kv := range mustRange(tx.GetRange(b, e, 0)) {
		ino, _, err := decodeInt(kv.Key[len(pre):])
		if err != nil {
			continue
		}
		hs = append(hs, held{by: kv, ino: ino, row: tx.Get(v.k.lk(ino))})
	}
	n := 0
	for _, h := range hs {
		ls := decLocks(must(h.row), now)
		own := 0
		for i := range ls {
			if ls[i].Cid == cid && ls[i].Ep == ep {
				ls[i].Exp = exp
				own++
			}
		}
		n += own
		switch {
		case own == 0:
			tx.Clear(h.by.Key)
		case len(h.by.Value) != 8 || lkbyCount(h.by.Value) != own:
			// some expired meanwhile, or the row predates its count
			tx.Set(h.by.Key, leBytes(int64(own)))
		}
		if len(ls) == 0 {
			tx.Clear(v.k.lk(h.ino))
		} else {
			bb, _ := json.Marshal(ls)
			tx.Set(v.k.lk(h.ino), bb)
		}
	}
	return n
}
