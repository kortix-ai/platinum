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

func (v *Volume) writeLocks(tx Tx, ino uint64, ls []lockEnt, me *lockEnt) {
	if len(ls) == 0 {
		tx.Clear(v.k.lk(ino))
	} else {
		b, _ := json.Marshal(ls)
		tx.Set(v.k.lk(ino), b)
	}
	mine := false
	for i := range ls {
		if ls[i].Cid == me.Cid && ls[i].Ep == me.Ep {
			mine = true
		}
	}
	if mine {
		tx.Set(v.k.lkby(me.Cid, me.Ep, ino), nil)
	} else {
		tx.Clear(v.k.lkby(me.Cid, me.Ep, ino))
	}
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
			raw := must(tx.Get(v.k.lk(r.Ino)))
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
func (v *Volume) renewLocks(tx Tx, cid, ep string, now, exp int64) int {
	pre := v.k.lkbyPrefix(cid, ep)
	b, e := prefixRange(pre)
	n := 0
	for _, kv := range mustRange(tx.GetRange(b, e, 0)) {
		ino, _, err := decodeInt(kv.Key[len(pre):])
		if err != nil {
			continue
		}
		ls := decLocks(must(tx.Get(v.k.lk(ino))), now)
		mine := false
		for i := range ls {
			if ls[i].Cid == cid && ls[i].Ep == ep {
				ls[i].Exp, mine = exp, true
				n++
			}
		}
		if !mine {
			tx.Clear(kv.Key)
		}
		if len(ls) == 0 {
			tx.Clear(v.k.lk(ino))
		} else {
			bb, _ := json.Marshal(ls)
			tx.Set(v.k.lk(ino), bb)
		}
	}
	return n
}
