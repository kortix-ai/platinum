package metad

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// flock / fcntl (POSIX) / OFD locks shared by every client of a volume.
//
// One row per inode: ("lk", ino) → JSON list of lock entries. flock locks
// live in their own space; posix and OFD locks share one space (as on
// Linux). Owner = (client, epoch, owner id chosen by the client: pid for
// posix, open-file id for OFD/flock). Blocking requests watch the lock row
// (or sleep until the earliest conflicting expiry) and retry.
//
// Expiry: a client (id, epoch) holding locks has one lock lease, ("lkl",
// cid, ep) → (gen, exp), and every entry it takes rides on it (Gen). The
// client's ORenew moves that one expiry, however many files it holds locks
// on. An entry is live while its own expiry (Exp, a TTL from when it was
// taken) has not passed, or its lease still has its generation and has not
// expired. An expired lease is never extended: its client's next renew or
// lock starts a new generation and moves onto it only the entries still
// live on their own expiry, so a dead client's locks vanish at expiry and
// stay gone. A rewrite of a lock row stores in each entry its lease's
// expiry as of then, so a reader looks up a lease only for an entry whose
// own expiry has passed.
//
// ("lkby", cid, ep, ino) → the entries the client holds on ino, and ("lkn",
// cid, ep, "f" | "e") → its files and entries over them (atomic adds), read
// by the bounds.
//
// A lock or unlock of one client on one file reads its client's lease and
// sums as snapshots and adds to the sums, so locks of one client (a host's
// sandboxes all share it) on different files never conflict. The lease is
// written by its client's renew and when a generation starts; it and the
// sums go with the client's last unlock, the renew that finds nothing
// live, or TrimLocks (the GC pass) once it has expired.
//
// Late requests. A client sends a request again after a reconnect, and gives
// up at its deadline without an answer, so a copy of a lock or an unlock may
// run here long after its caller went on. Each acts only as of its place in
// the caller's order, which is its id: an unlock leaves what the same owner
// took with a later request (Acq); a lock is not granted after its deadline
// (Dl), nor after its client declared it over (OLockEnd, lockEnd). For that
// lockEnd leaves a mark, ("lke", cid, ep, id) → the time (ns) from which nothing
// needs it, a little after that deadline. Later OLockEnds of the client clear the
// marks that are past it, and TrimLocks those of a client that sends none.

// Late publishes. The bytes a client wrote under a lock may reach metad when
// that lock has expired, and another client has locked and changed the file:
// laid over it they would undo the change. Such a publish names the lock
// lease its lock rode on (HeldGen, HeldVer) and is checked against it in its
// own transaction (lockHeld).

type lockEnt struct {
	Kind  string `json:"k"`
	Type  string `json:"t"`
	Start int64  `json:"s"`
	End   int64  `json:"e"` // exclusive; MaxInt64 = EOF
	Cid   string `json:"c"`
	Ep    string `json:"ep"`
	Owner uint64 `json:"o"`
	Exp   int64  `json:"x"`
	// Gen: the generation of its holder's lock lease the entry rides on; 0
	// for an entry written before lock leases (its own Exp only, until its
	// client's next renew or lock moves it onto a lease)
	Gen int64 `json:"g,omitempty"`
	// Acq: the id of the request that took it (of its client's epoch, where
	// ids only grow); 0 for an entry written before there was one
	Acq uint64 `json:"a,omitempty"`
}

// maxLockEnts bounds the entries of one inode's lock row. The row is one
// value, read and rewritten whole by every lock and unlock, so an owner
// locking disjoint ranges of one file (byte 0, byte 2, byte 4, ...) would
// otherwise grow it without bound: each op costing more than the last, on
// a store every volume shares. Past the bound a lock answers ENOLCK, as
// Linux does when its lock table is full. FoundationDB's value limit
// (100 kB) holds about 750 entries.
const maxLockEnts = 512

// maxLockedInodes and maxClientLockEnts bound what one client (id, epoch)
// holds across the volume: the files it has a lock entry on, and its own
// entries summed over them. A host runs one client per volume for all its
// sandboxes, so these are bounds of a host: 16384 files is a hundred
// sandboxes with over 150 locked files each. A renew moves one lease, not
// the files, so they bound the ("lkby") rows a client keeps and what a new
// generation (after its lease expired) or TrimLocks rewrites at once. Past
// either bound a lock answers ENOLCK, as Linux does when its lock table is
// full; locks on files the client already holds still change. The sums are
// snapshot reads: a bound, not a fence (locks racing each other may pass it
// by the requests in flight). (Variables for tests.)
var (
	maxLockedInodes   = 16384
	maxClientLockEnts = 65536
)

func (k *keys) lk(ino uint64) []byte                   { return cat(k.p, pack("lk", ino)) }
func (k *keys) lkby(cid, ep string, ino uint64) []byte { return cat(k.p, pack("lkby", cid, ep, ino)) }
func (k *keys) lkbyPrefix(cid, ep string) []byte       { return cat(k.p, pack("lkby", cid, ep)) }
func (k *keys) lkl(cid, ep string) []byte              { return cat(k.p, pack("lkl", cid, ep)) }
func (k *keys) lkePrefix(cid, ep string) []byte        { return cat(k.p, pack("lke", cid, ep)) }
func (k *keys) lke(cid, ep string, id uint64) []byte   { return cat(k.p, pack("lke", cid, ep, id)) }
func (k *keys) lknFiles(cid, ep string) []byte         { return cat(k.p, pack("lkn", cid, ep, "f")) }
func (k *keys) lknEnts(cid, ep string) []byte          { return cat(k.p, pack("lkn", cid, ep, "e")) }

// lockLease: a client's lock lease ("lkl"); gen 0 = none.
type lockLease struct{ gen, exp int64 }

func decLockLease(v []byte) lockLease {
	if len(v) != 16 {
		return lockLease{}
	}
	return lockLease{leInt(v[:8]), leInt(v[8:])}
}

func (l lockLease) enc() []byte { return append(leBytes(l.gen), leBytes(l.exp)...) }

func (l lockLease) live(now int64) bool { return l.gen != 0 && l.exp > now }

// lockCount: a client's ("lkn") sums over its ("lkby") rows.
type lockCount struct{ files, ents int }

func (c lockCount) plus(d lockCount) lockCount { return lockCount{c.files + d.files, c.ents + d.ents} }

func readCount(tx Tx, k *keys, cid, ep string) func() lockCount {
	f, e := tx.SnapGet(k.lknFiles(cid, ep)), tx.SnapGet(k.lknEnts(cid, ep))
	return func() lockCount { return lockCount{int(leInt(must(f))), int(leInt(must(e)))} }
}

func addCount(tx Tx, k *keys, cid, ep string, d lockCount) {
	if d.files != 0 {
		tx.Add(k.lknFiles(cid, ep), int64(d.files))
	}
	if d.ents != 0 {
		tx.Add(k.lknEnts(cid, ep), int64(d.ents))
	}
}

func setCount(tx Tx, k *keys, cid, ep string, c lockCount) {
	if c.files <= 0 {
		tx.Clear(k.lknFiles(cid, ep))
		tx.Clear(k.lknEnts(cid, ep))
		return
	}
	tx.Set(k.lknFiles(cid, ep), leBytes(int64(c.files)))
	tx.Set(k.lknEnts(cid, ep), leBytes(int64(max(c.ents, 0))))
}

type lockHolder [2]string // (cid, ep)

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

func decEnts(v []byte) []lockEnt {
	var ls []lockEnt
	if v != nil {
		json.Unmarshal(v, &ls)
	}
	return ls
}

// liveLocks decodes a lock row and keeps its live entries, each with its
// expiry as of now: its own, or its lease's when that is later. known holds
// leases already read; the others an entry needs (its own expiry passed)
// are read as snapshots, all in one round trip: a lease seen expired cannot
// come back, and one seen live may only move on.
func (v *Volume) liveLocks(tx Tx, raw []byte, now int64, known map[lockHolder]lockLease) []lockEnt {
	ls := decEnts(raw)
	var futs map[lockHolder]Future
	for i := range ls {
		l := &ls[i]
		h := lockHolder{l.Cid, l.Ep}
		if l.Exp > now || l.Gen == 0 {
			continue
		}
		if _, ok := known[h]; ok {
			continue
		}
		if futs == nil {
			futs = map[lockHolder]Future{}
		}
		if futs[h] == nil {
			futs[h] = tx.SnapGet(v.k.lkl(l.Cid, l.Ep))
		}
	}
	leases := known
	if len(futs) > 0 {
		leases = make(map[lockHolder]lockLease, len(known)+len(futs))
		for h, l := range known {
			leases[h] = l
		}
		for h, f := range futs {
			leases[h] = decLockLease(must(f))
		}
	}
	out := ls[:0]
	for _, l := range ls {
		if l.Gen != 0 {
			if le, ok := leases[lockHolder{l.Cid, l.Ep}]; ok && le.gen == l.Gen && le.exp > l.Exp {
				l.Exp = le.exp
			}
		}
		if l.Exp > now {
			out = append(out, l)
		}
	}
	return out
}

// before: the entries of ls that me's owner did not take after request id
// (id 0: a caller that has none, all of them), and the others.
func before(ls []lockEnt, me *lockEnt, id uint64) (old, later []lockEnt) {
	for _, l := range ls {
		if id != 0 && l.Acq > id && l.sameOwner(me) {
			later = append(later, l)
		} else {
			old = append(old, l)
		}
	}
	return old, later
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
// on ino (its value; a row written before it carried one counts 1); 0 for
// no row.
func lkbyCount(v []byte) int {
	if v == nil {
		return 0
	}
	if len(v) != 8 {
		return 1
	}
	return max(1, int(leInt(v)))
}

// writeLocks stores ino's lock row and me's client's ("lkby") row for it,
// and returns how that client's sums move, from had entries on ino before.
func (v *Volume) writeLocks(tx Tx, ino uint64, ls []lockEnt, me *lockEnt, had int) lockCount {
	if len(ls) == 0 {
		tx.Clear(v.k.lk(ino))
	} else {
		b, _ := json.Marshal(ls)
		tx.Set(v.k.lk(ino), b)
	}
	n := ownLocks(ls, me.Cid, me.Ep)
	if n > 0 {
		tx.Set(v.k.lkby(me.Cid, me.Ep, ino), leBytes(int64(n)))
	} else {
		tx.Clear(v.k.lkby(me.Cid, me.Ep, ino))
	}
	d := lockCount{ents: n - had}
	switch {
	case n > 0 && had == 0:
		d.files = 1
	case n == 0 && had > 0:
		d.files = -1
	}
	return d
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
	return &lockEnt{Kind: kind, Type: r.LockType, Start: start, End: end, Cid: cid, Ep: ep, Owner: r.LockOwner, Acq: r.ID}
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
	t0 := time.Now()
	deadline := t0.Add(time.Duration(waitMs) * time.Millisecond)
	attempts := 0
	for {
		type res struct {
			out     *wire2.RespL
			blocked *lockEnt
			raw     []byte
		}
		var le *leasedErr
		rr, _, n, err := v.srv.kv.Update(func(tx Tx) (any, error) {
			now := time.Now().UnixNano()
			le = nil // this attempt's own answer (the txn may run again)
			tc := &txc{v: v, k: v.k, tx: tx, req: &r.Req, cid: cid, ep: ep, now: now, mut: true}
			if tc.inode(r.Ino) == nil {
				return nil, fail(wire2.ENOENT, "ino %d", r.Ino)
			}
			if r.LockDeleg {
				return v.delegCheck(tc, r)
			}
			rowF, dlF := tx.Get(v.k.lk(r.Ino)), tx.Get(v.k.lkd(r.Ino))
			var endF Future
			if !r.LockTest && r.ID != 0 {
				endF = tx.Get(v.k.lke(cid, ep, r.ID)) // lockEnd's mark
			}
			var byF, leaseF Future
			var heldF RangeFuture
			var cntF func() lockCount
			byB, byE := prefixRange(v.k.lkbyPrefix(cid, ep))
			if !r.LockTest { // read with the row: no round trip of their own
				byF = tx.SnapGet(v.k.lkby(cid, ep, r.Ino))
				leaseF = tx.SnapGet(v.k.lkl(cid, ep))
				cntF = readCount(tx, v.k, cid, ep)
				heldF = tx.SnapGetRange(byB, byE, 2) // other files held: only a new generation needs it
			}
			if endF != nil && must(endF) != nil {
				return nil, fail(wire2.ETIMEDOUT, "its client declared it over: not granted")
			}
			if !r.LockTest && r.Dl != 0 && now > r.Dl {
				return nil, fail(wire2.ETIMEDOUT, "client deadline passed: not granted")
			}
			// a lease holder may serve the locks of a file under its lease
			// itself (client2 dlocks.go) once delegCheck marked the file:
			// another client's lock or lock test then recalls that lease
			// first, so the holder's locks are in the row before this
			// request reads it
			if err := tc.delegFence(r.Ino, decDeleg(must(dlF))); err != nil {
				if errors.As(err, &le) {
					return nil, nil // recalled below, then tried again
				}
				return nil, err
			}
			raw := must(rowF)
			var lease lockLease
			var known map[lockHolder]lockLease
			if !r.LockTest {
				lease = decLockLease(must(leaseF))
				known = map[lockHolder]lockLease{{cid, ep}: lease}
			}
			ls := v.liveLocks(tx, raw, now, known)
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
			exp := now + int64(v.ttl())
			had := lkbyCount(must(byF))
			cnt := cntF()
			fresh := !lease.live(now)
			if fresh {
				// no live lease: start a generation, moving onto it what the
				// client still holds on its own expiry. A lock or unlock of
				// the client racing this one conflicts here and retries
				// (onto this lease); the steady path never comes here.
				tx.AddReadConflictKey(v.k.lkl(cid, ep))
				tx.AddReadConflictRange(byB, byE)
				lease = lockLease{max(now, lease.gen+1), exp}
				cnt = lockCount{}
				pre := v.k.lkbyPrefix(cid, ep)
				for _, kv := range mustRange(heldF) {
					if ino, _, err := decodeInt(kv.Key[len(pre):]); err != nil || ino != r.Ino {
						cnt = adoptLocks(tx, v.k, cid, ep, lease.gen, exp, now, r.Ino).count
						break
					}
				}
				had = 0 // ino's row is not in cnt
				tx.Set(v.k.lkl(cid, ep), lease.enc())
			}
			for i := range ls { // this file's own entries ride on the lease
				if ls[i].Cid == cid && ls[i].Ep == ep && ls[i].Gen != lease.gen {
					ls[i].Gen, ls[i].Exp = lease.gen, max(ls[i].Exp, exp)
				}
			}
			me.Exp, me.Gen = exp, lease.gen
			ls = append(carve(ls, me), *me)
			if len(ls) > maxLockEnts {
				return nil, fail(wire2.ENOLCK, "ino %d holds %d lock entries, the most one file keeps", r.Ino, maxLockEnts)
			}
			files, ents := cnt.files, cnt.ents-had // on files other than ino
			if had > 0 {
				files--
			}
			if files >= maxLockedInodes {
				return nil, fail(wire2.ENOLCK, "client holds locks on %d files, the most one client keeps", files)
			}
			if own := ownLocks(ls, cid, ep); ents+own > maxClientLockEnts {
				return nil, fail(wire2.ENOLCK, "client would hold %d lock entries, the most one client keeps is %d", ents+own, maxClientLockEnts)
			}
			d := v.writeLocks(tx, r.Ino, ls, me, had)
			if fresh {
				setCount(tx, v.k, cid, ep, cnt.plus(d))
			} else {
				addCount(tx, v.k, cid, ep, d)
			}
			// the holder renews before then; LockWait and LockTTL let it
			// bound the expiry on its own clock, LockGen names the lease
			// the entry rides on (client2 locks.go)
			return res{out: &wire2.RespL{Expires: me.Exp, LockTTL: int64(v.ttl()), LockWait: max(0, now-t0.UnixNano()), LockGen: me.Gen}}, nil
		})
		attempts += n
		if err != nil {
			return resultL(nil, err), attempts
		}
		if le != nil {
			if time.Now().After(deadline.Add(v.ttl())) {
				return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EAGAIN, Detail: le.Error()}}, attempts
			}
			v.srv.stats.lockRecalls.Add(1)
			v.recallAndWait(le, cid)
			continue
		}
		if dr, ok := rr.(*wire2.RespL); ok { // delegCheck
			return dr, attempts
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

// delegCheck answers a LockDeleg request (wire2): the sender's lease
// r.Lease (gen r.Gen) is live and covers the file, no lock entry is live on
// it and no other live lease serves its locks. Then it marks the file
// ("lkd", ino): every other lock or lock test reads that mark with the lock
// row (delegFence), so one that commits after this either read the file
// before the mark (its commit conflicts and it runs again) or after it (it
// recalls the lease). The mark outlives the lease harmlessly: a mark whose
// lease row is gone or re-granted is stale and dropped by whoever reads it.
func (v *Volume) delegCheck(tc *txc, r *wire2.ReqL) (any, error) {
	busy := func(f string, a ...any) (any, error) {
		return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EBUSY, Detail: fmt.Sprintf(f, a...)}}, nil
	}
	if r.Lease == 0 {
		return busy("no lease named")
	}
	rowF, dlF := tc.tx.Get(v.k.lk(r.Ino)), tc.tx.Get(v.k.lkd(r.Ino))
	tc.batchLease, tc.mut = r.Lease, false
	if err := tc.fenceIno(r.Ino); err != nil {
		return busy("not under lease %d: %v", r.Lease, err)
	}
	l, _ := leaseGet(tc.tx, v.k, r.Lease, false).get()
	if l == nil || !tc.mine(l) || l.Gen != r.Gen || !tc.live(l) {
		return busy("lease %d gen %d not held", r.Lease, r.Gen)
	}
	if ls := v.liveLocks(tc.tx, must(rowF), tc.now, nil); len(ls) > 0 {
		return busy("ino %d has %d live lock entries", r.Ino, len(ls))
	}
	if dl := decDeleg(must(dlF)); dl != nil && (dl.Dir != r.Lease || dl.Gen != r.Gen || dl.Cid != tc.cid || dl.Ep != tc.ep) {
		if o, _ := leaseGet(tc.tx, v.k, dl.Dir, false).get(); dl.servedBy(o) && !tc.mine(o) {
			return busy("ino %d is served under lease %d of %s", r.Ino, dl.Dir, dl.Cid)
		}
	}
	tc.tx.Set(v.k.lkd(r.Ino), (&delegRec{Cid: tc.cid, Ep: tc.ep, Dir: r.Lease, Gen: r.Gen}).enc())
	return &wire2.RespL{}, nil
}

// delegRec marks a file whose locks a lease holder serves ("lkd", ino):
// the holder and its lease (dir, gen). Written by delegCheck.
type delegRec struct {
	Cid string `json:"c"`
	Ep  string `json:"ep"`
	Dir uint64 `json:"d"`
	Gen uint64 `json:"g"`
}

func (k *keys) lkd(ino uint64) []byte { return cat(k.p, pack("lkd", ino)) }

func decDeleg(v []byte) *delegRec {
	if v == nil {
		return nil
	}
	var d delegRec
	if json.Unmarshal(v, &d) != nil {
		return nil
	}
	return &d
}

func (d *delegRec) enc() []byte { b, _ := json.Marshal(d); return b }

// servedBy: l (the lease row of d.Dir) is the lease the mark names, so its
// holder may still serve the file's locks (live, or expired but not yet
// broken: it may come back and go on).
func (d *delegRec) servedBy(l *leaseRec) bool {
	return l != nil && l.Gen == d.Gen && l.Cid == d.Cid && l.Ep == d.Ep
}

// delegFence: a lock op on ino by this client, whose mark (if any) is dl.
// The holder's own ops pass; another client's live lease is recalled
// (leasedErr); an expired one is broken (the lock is a change of its
// subtree: its holder must not reclaim it and go on serving locks this op
// now conflicts with); a stale mark is dropped.
func (c *txc) delegFence(ino uint64, dl *delegRec) error {
	if dl == nil {
		return nil
	}
	l, raw := leaseGet(c.tx, c.k, dl.Dir, false).get()
	if !dl.servedBy(l) {
		c.tx.Clear(c.k.lkd(ino))
		return nil
	}
	if c.mine(l) {
		return nil
	}
	if c.live(l) {
		return &leasedErr{dir: dl.Dir, l: *l, raw: raw}
	}
	c.breakStale(dl.Dir, l)
	c.tx.Clear(c.k.lkd(ino))
	return nil
}

func (v *Volume) unlock(cid, ep string, r *wire2.ReqL) (*wire2.RespL, int) {
	me := v.lockReq(cid, ep, r)
	_, _, n, err := v.srv.kv.Update(func(tx Tx) (any, error) {
		rowF, byF := tx.Get(v.k.lk(r.Ino)), tx.SnapGet(v.k.lkby(cid, ep, r.Ino))
		leaseF, cntF := tx.SnapGet(v.k.lkl(cid, ep)), readCount(tx, v.k, cid, ep)
		raw := must(rowF)
		ls := v.liveLocks(tx, raw, time.Now().UnixNano(), map[lockHolder]lockLease{{cid, ep}: decLockLease(must(leaseF))})
		ls, later := before(ls, me, r.ID)
		v.writeReleased(tx, r.Ino, append(carve(ls, me), later...), me, lkbyCount(must(byF)), cntF)
		return nil, nil
	})
	if err != nil {
		return resultL(nil, err), n
	}
	return &wire2.RespL{}, n
}

// writeReleased stores ino's lock row after a release by me's client, which
// had entries on it before, and moves the client's sums.
func (v *Volume) writeReleased(tx Tx, ino uint64, ls []lockEnt, me *lockEnt, had int, cntF func() lockCount) {
	d := v.writeLocks(tx, ino, ls, me, had)
	if d == (lockCount{}) {
		return
	}
	if c := cntF(); d.files < 0 && c.files+d.files <= 0 {
		// the client's last locked file: its lease and sums go. A lock
		// of the client racing this one adds to the sums, so one of
		// the two retries.
		tx.AddReadConflictKey(v.k.lknFiles(me.Cid, me.Ep))
		tx.Clear(v.k.lkl(me.Cid, me.Ep))
		setCount(tx, v.k, me.Cid, me.Ep, lockCount{})
		return
	}
	addCount(tx, v.k, me.Cid, me.Ep, d)
}

// lockEndGrace: a lock that lock() began to grant by its deadline is granted
// this long after it at the latest (a transaction's 5 s, and what the clocks of
// two metads differ).
const lockEndGrace = 10 * time.Second

// handBack is what entry l, which a request is to give up again, had replaced
// (keep: what its owner had locked before), among the entries ls of the file.
// short: a write lock of keep is a read lock now and cannot be more, as another
// owner has a lock there.
func handBack(l lockEnt, keep []wire2.LockSpan, ls []lockEnt) (out []lockEnt, short bool) {
	for _, k := range keep {
		p, end := l, int64(math.MaxInt64)
		if k.Len > 0 && k.Start <= math.MaxInt64-k.Len {
			end = k.Start + k.Len
		}
		if p.Start, p.End = max(l.Start, k.Start), min(l.End, end); p.Start >= p.End {
			continue
		}
		p.Type = k.Type
		if l.Type == wire2.LockRead && slices.ContainsFunc(ls, func(o lockEnt) bool { return o.conflicts(&p) }) {
			p.Type, short = wire2.LockRead, true
		}
		out = append(out, p)
	}
	return out, short
}

// lockEnd: the client's lock request r.LockOf is over (OLockEnd).
func (v *Volume) lockEnd(cid, ep string, r *wire2.ReqL) (*wire2.RespL, int) {
	me := v.lockReq(cid, ep, r)
	if r.LockOf == 0 {
		return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EINVAL, Detail: "no request named"}}, 0
	}
	rr, _, n, err := v.srv.kv.Update(func(tx Tx) (any, error) {
		rowF, byF := tx.Get(v.k.lk(r.Ino)), tx.SnapGet(v.k.lkby(cid, ep, r.Ino))
		leaseF, cntF := tx.SnapGet(v.k.lkl(cid, ep)), readCount(tx, v.k, cid, ep)
		markB, markE := prefixRange(v.k.lkePrefix(cid, ep))
		marksF := tx.SnapGetRange(markB, markE, 16)
		now := time.Now().UnixNano()
		ls := v.liveLocks(tx, must(rowF), now, map[lockHolder]lockLease{{cid, ep}: decLockLease(must(leaseF))})
		out := &wire2.RespL{}
		var rest []lockEnt
		for i := range ls {
			l := &ls[i]
			if l.sameOwner(me) && l.Acq == 0 {
				return nil, fail(wire2.EINVAL, "ino %d has entries of owner %d taken by an unnamed request", r.Ino, r.LockOwner)
			}
			if l.sameOwner(me) && l.Acq == r.LockOf {
				out.Lock, out.LockGen, out.LockTTL = l.info(), l.Gen, int64(v.ttl())
				back, short := handBack(*l, r.LockKeep, ls)
				rest, out.LockShort = append(rest, back...), out.LockShort || short
				continue
			}
			rest = append(rest, *l)
		}
		for _, m := range mustRange(marksF) {
			if leInt(m.Value) < now {
				tx.Clear(m.Key)
			}
		}
		until := now + int64(OpRetain) // a client that does not say
		if r.LockDl != 0 {
			until = r.LockDl + int64(lockEndGrace)
		}
		if until > now {
			tx.Set(v.k.lke(cid, ep, r.LockOf), leBytes(until))
		}
		if out.Lock != nil && r.LockDrop {
			v.writeReleased(tx, r.Ino, rest, me, lkbyCount(must(byF)), cntF)
		}
		return out, nil
	})
	if err != nil {
		return resultL(nil, err), n
	}
	return rr.(*wire2.RespL), n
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

// lockLeaseGen: the generation of (cid, ep)'s lock lease if it is live, by
// a read without the volume's lock (0: none, or lapsed); for the lock
// report of a renew that skips its lock transaction.
func (v *Volume) lockLeaseGen(cid, ep string) (int64, error) {
	r, err := v.srv.kv.ReadHi(func(tx Tx) (any, error) {
		l := decLockLease(must(tx.Get(v.k.lkl(cid, ep))))
		if !l.live(time.Now().UnixNano()) {
			return int64(0), nil
		}
		return l.gen, nil
	})
	if err != nil {
		return 0, err
	}
	return r.(int64), nil
}

// heldF reads the lock lease a publish of bytes written under a lock names
// (nil: it names none).
func (c *txc) heldF() Future {
	if c.req.HeldVer == 0 {
		return nil
	}
	return c.tx.SnapGet(c.k.lkl(c.cid, c.ep))
}

// lockHeld: no other client can have locked the file since bytes of it were
// written under the lock this publish names, or none that did has changed it.
// A version this client wrote itself after HeldVer is none of another's
// (onlyOwn). (Under a directory lease it counts the versions itself, and may be
// behind.)
//
// With more than half a TTL left the lease outlives this transaction, so the
// snapshot of it is enough. Else the lock row is read as well: another
// client's grant writes that row, and one that commits first runs this
// transaction again.
func (c *txc) lockHeld(in *wire2.Inode, lF Future) error {
	r := c.req
	if lF == nil {
		return nil
	}
	l := decLockLease(must(lF))
	held := r.HeldGen != 0 && r.HeldGen == l.gen
	if held && l.exp-c.now > int64(c.v.ttl()/2) {
		return nil
	}
	ls := c.v.liveLocks(c.tx, must(c.tx.Get(c.k.lk(in.Ino))), c.now, nil)
	if held && l.live(c.now) {
		return nil
	}
	why := fmt.Sprintf("it was written over version %d, the file is at %d", r.HeldVer, in.Ver)
	if in.Ver == r.HeldVer || c.onlyOwn(in, r.HeldVer) {
		i := slices.IndexFunc(ls, func(l lockEnt) bool { return l.Cid != c.cid || l.Ep != c.ep })
		if i < 0 {
			return nil
		}
		why = "client " + ls[i].Cid + " holds a lock on the file"
	}
	c.v.srv.stats.lateLocked.Add(1)
	return &errnoErr{r: &wire2.Resp{Errno: wire2.ENOLCK, Detail: "publish under a lock that is gone: " + why, Inode: c.withBytes(in)}}
}

// onlyOwn: this client wrote every version of the file after ver. That it wrote
// the last one does not say so: a request it sent before it had bytes under a
// lock names none, and may arrive after another client's change. The history has
// the writer of each version; a range read of it stops at ver. What it has no more
// (GC), another client may have written. A group of appends is one row for several
// versions, so only from a row that GC has passed on a missing version is a gap.
// On a volume without a history GC deletes none of them.
func (c *txc) onlyOwn(in *wire2.Inode, ver uint64) bool {
	if in.Writer != c.cid {
		return false
	}
	if !c.v.mvcc {
		for v := in.Ver - 1; v > ver; v-- {
			if h, _ := decInode(must(c.tx.Get(c.k.hist(in.Ino, v)))); h != nil && h.Writer != c.cid {
				return false
			}
		}
		return true
	}
	hp, floor := c.k.vhist(kI, in.Ino), must(c.tx.SnapGet(c.k.gcFloorKey()))
	last, whole := in.Ver, false // the version looked at last, and if the row before it is there for sure
	for end, n := cat(hp, []byte{0xff}), 16; ; {
		kvs := mustRange(c.tx.GetRangeRev(hp, end, n))
		for _, kv := range kvs {
			h, _ := decInode(kv.Value)
			if h == nil || h.Ver+1 < last && !whole {
				return false
			}
			if h.Ver <= ver {
				return true
			}
			if h.Writer != c.cid {
				return false
			}
			if h.Ver == ver+1 {
				return true
			}
			last, whole = h.Ver, bytes.Compare(kv.Key[len(kv.Key)-stampLen:], floor) > 0
		}
		if len(kvs) < n { // what a fork began with is older than any client of it
			return whole
		}
		end = kvs[len(kvs)-1].Key
	}
}

// lockRenew: what a renew of a client's locks did.
type lockRenew struct {
	files  int      // files the client holds locks on after it
	gen    int64    // its lease generation (0: it holds none)
	lapsed bool     // its lease had expired: a new generation holds what was still live
	lost   []uint64 // files on which entries of the client had expired (not renewed)
}

// renewLocks extends every lock entry of (cid, ep) by moving its lock
// lease (one key, however many files it holds locks on); called from
// ORenew. An expired lease (or none: entries written before lock leases) is
// not extended: a new generation takes the entries still live on their own
// expiry, the expired ones go (lost), and with nothing live the lease and
// sums go too.
func (v *Volume) renewLocks(tx Tx, cid, ep string, now, exp int64) lockRenew {
	lf, cntF := tx.Get(v.k.lkl(cid, ep)), readCount(tx, v.k, cid, ep)
	lease := decLockLease(must(lf))
	if lease.live(now) {
		if exp > lease.exp {
			lease.exp = exp
			tx.Set(v.k.lkl(cid, ep), lease.enc())
		}
		return lockRenew{files: cntF().files, gen: lease.gen}
	}
	gen := max(now, lease.gen+1)
	a := adoptLocks(tx, v.k, cid, ep, gen, exp, now, 0)
	out := lockRenew{files: a.count.files, lapsed: lease.gen != 0, lost: a.lost}
	if a.count.files > 0 {
		tx.Set(v.k.lkl(cid, ep), lockLease{gen, exp}.enc())
		out.gen = gen
	} else if lease.gen != 0 {
		tx.Clear(v.k.lkl(cid, ep))
	}
	setCount(tx, v.k, cid, ep, a.count)
	return out
}

type adopted struct {
	count lockCount
	lost  []uint64
}

// adoptLocks moves the entries (cid, ep) holds on every file but skip that
// are live on their own expiry onto lease generation gen with expiry exp,
// drops its expired ones, rewrites its ("lkby") rows to match, and returns
// its sums over them and the files where entries were dropped. It reads and
// rewrites each such file's row: only when a client has no live lease (its
// first lock, after its lease expired, entries from before lock leases).
// Every lock row is requested before any is used, so a store that batches
// pending reads (Postgres: one statement) answers them in one round trip.
func adoptLocks(tx Tx, k *keys, cid, ep string, gen, exp, now int64, skip uint64) adopted {
	pre := k.lkbyPrefix(cid, ep)
	b, e := prefixRange(pre)
	type held struct {
		key []byte
		ino uint64
		row Future
	}
	var hs []held
	for _, kv := range mustRange(tx.GetRange(b, e, 0)) {
		ino, _, err := decodeInt(kv.Key[len(pre):])
		if err != nil || ino == skip {
			continue
		}
		hs = append(hs, held{key: kv.Key, ino: ino, row: tx.Get(k.lk(ino))})
	}
	var a adopted
	for _, h := range hs {
		own, lost := rewriteOwn(tx, k, h.ino, must(h.row), cid, ep, now, func(l *lockEnt) {
			l.Gen, l.Exp = gen, max(l.Exp, exp)
		})
		if lost {
			a.lost = append(a.lost, h.ino)
		}
		if own == 0 {
			tx.Clear(h.key)
		} else {
			tx.Set(h.key, leBytes(int64(own)))
			a.count.files++
			a.count.ents += own
		}
	}
	return a
}

// rewriteOwn rewrites ino's lock row (raw) dropping the entries of (cid,
// ep) whose own expiry has passed and passing the others to keep; other
// clients' entries are left as they are. Returns the client's entries left
// and whether any were dropped.
func rewriteOwn(tx Tx, k *keys, ino uint64, raw []byte, cid, ep string, now int64, keep func(*lockEnt)) (int, bool) {
	ls := decEnts(raw)
	out := ls[:0]
	own, lost := 0, false
	for _, l := range ls {
		if l.Cid == cid && l.Ep == ep {
			if l.Exp <= now {
				lost = true
				continue
			}
			if keep != nil {
				keep(&l)
			}
			own++
		}
		out = append(out, l)
	}
	switch {
	case len(out) == 0:
		if raw != nil {
			tx.Clear(k.lk(ino))
		}
	case len(out) != len(ls) || keep != nil:
		bb, _ := json.Marshal(out)
		tx.Set(k.lk(ino), bb)
	}
	return own, lost
}

// trimLocksPage: lkby rows one TrimLocks transaction takes.
const trimLocksPage = 500

// TrimLocks drops what the lock clients of a volume that are gone left
// behind: for each (client, epoch) with a lock lease, sums or ("lkby") rows
// and no live lease, its entries whose own expiry has passed (from the lock
// rows), their ("lkby") rows, and, once none is live, its lease and sums.
// A client that crashed or was cut off never renews or unlocks again, so
// without it they stay. Run by the GC pass (GCVolume). Returns the keys
// deleted.
func TrimLocks(kv KV, prefix, vol string, now int64) (int64, error) {
	k, err := volKeys(kv, prefix, vol, false)
	if err != nil {
		return 0, err
	}
	holders := map[lockHolder]bool{}
	var order []lockHolder
	note := func(key, pre []byte) (lockHolder, bool) {
		cid, rest, err := decodeStr(key[len(pre):])
		if err != nil {
			return lockHolder{}, false
		}
		ep, _, err := decodeStr(rest)
		if err != nil {
			return lockHolder{}, false
		}
		h := lockHolder{cid, ep}
		if !holders[h] {
			holders[h] = true
			order = append(order, h)
		}
		return h, true
	}
	// every holder: one key of each, skipping the rest of its rows
	for _, tag := range []string{"lkl", "lkn", "lkby"} {
		pre := cat(k.p, pack(tag))
		lo, hi := prefixRange(pre)
		for {
			r, err := kv.Read(func(tx Tx) (any, error) { return mustRange(tx.GetRange(lo, hi, 1)), nil })
			if err != nil {
				return 0, err
			}
			kvs := r.([]KVPair)
			if len(kvs) == 0 {
				break
			}
			h, ok := note(kvs[0].Key, pre)
			if !ok {
				lo = cat(kvs[0].Key, []byte{0x00})
				continue
			}
			_, lo = prefixRange(cat(k.p, pack(tag, h[0], h[1])))
		}
	}
	n, err := trimDelegs(kv, k)
	if err != nil {
		return n, err
	}
	d, err := trimLockEnds(kv, k, now)
	if n += d; err != nil {
		return n, err
	}
	for _, h := range order {
		d, err := trimHolder(kv, k, h[0], h[1], now)
		n += d
		if err != nil {
			return n, err
		}
	}
	return n, nil
}

// trimLockEnds drops the marks of requests declared over that are past their
// time (lockEnd).
func trimLockEnds(kv KV, k *keys, now int64) (n int64, err error) {
	lo, hi := prefixRange(cat(k.p, pack("lke")))
	for lo != nil {
		r, _, _, err := kv.Update(func(tx Tx) (any, error) {
			kvs := mustRange(tx.GetRange(lo, hi, trimLocksPage))
			var done [2]any // how many went, and where to go on
			gone := int64(0)
			for _, m := range kvs {
				if leInt(m.Value) < now {
					tx.Clear(m.Key)
					gone++
				}
			}
			if done[0] = gone; len(kvs) == trimLocksPage {
				done[1] = cat(kvs[len(kvs)-1].Key, []byte{0x00})
			}
			return done, nil
		})
		if err != nil {
			return n, err
		}
		done := r.([2]any)
		n += done[0].(int64)
		lo, _ = done[1].([]byte)
	}
	return n, nil
}

// trimDelegs drops the marks of files whose locks were served under a
// lease that is gone (delegRec): a mark is dropped by the next lock op on
// its file, and here for a file nobody locks again.
func trimDelegs(kv KV, k *keys) (int64, error) {
	pre := cat(k.p, pack("lkd"))
	lo, hi := prefixRange(pre)
	var n int64
	for {
		type page struct {
			n    int64
			next []byte
		}
		r, _, _, err := kv.Update(func(tx Tx) (any, error) {
			var p page
			kvs := mustRange(tx.GetRange(lo, hi, trimLocksPage))
			type mark struct {
				key []byte
				dl  *delegRec
				l   leaseFut
			}
			var ms []mark
			for _, x := range kvs {
				dl := decDeleg(x.Value)
				if dl == nil {
					tx.Clear(x.Key)
					p.n++
					continue
				}
				ms = append(ms, mark{x.Key, dl, leaseGet(tx, k, dl.Dir, false)})
			}
			for _, m := range ms {
				if l, _ := m.l.get(); !m.dl.servedBy(l) {
					tx.Clear(m.key)
					p.n++
				}
			}
			if len(kvs) == trimLocksPage {
				p.next = cat(kvs[len(kvs)-1].Key, []byte{0x00})
			}
			return p, nil
		})
		if err != nil {
			return n, err
		}
		p := r.(page)
		n += p.n
		if p.next == nil {
			return n, nil
		}
		lo = p.next
	}
}

func trimHolder(kv KV, k *keys, cid, ep string, now int64) (int64, error) {
	pre := k.lkbyPrefix(cid, ep)
	lo, hi := prefixRange(pre)
	var n int64
	live := false
	for {
		type page struct {
			skip, last, live bool
			n                int64
			next             []byte
		}
		r, _, _, err := kv.Update(func(tx Tx) (any, error) {
			if decLockLease(must(tx.Get(k.lkl(cid, ep)))).live(now) {
				return page{skip: true}, nil // its client renews
			}
			var p page
			type held struct {
				key []byte
				ino uint64
				row Future
			}
			var hs []held
			kvs := mustRange(tx.GetRange(lo, hi, trimLocksPage))
			for _, kv := range kvs {
				ino, _, err := decodeInt(kv.Key[len(pre):])
				if err != nil {
					continue
				}
				hs = append(hs, held{key: kv.Key, ino: ino, row: tx.Get(k.lk(ino))})
			}
			for _, h := range hs {
				own, lost := rewriteOwn(tx, k, h.ino, must(h.row), cid, ep, now, nil)
				if own > 0 {
					p.live = true // on its own expiry: a client from before lock leases
					continue
				}
				tx.Clear(h.key)
				p.n++
				if lost {
					p.n++
				}
			}
			if len(kvs) == trimLocksPage {
				p.next = cat(kvs[len(kvs)-1].Key, []byte{0x00})
				return p, nil
			}
			p.last = true
			if !p.live && !live {
				tx.Clear(k.lkl(cid, ep))
				setCount(tx, k, cid, ep, lockCount{})
				p.n += 3
			}
			return p, nil
		})
		if err != nil {
			return n, err
		}
		p := r.(page)
		n += p.n
		live = live || p.live
		if p.skip || p.last {
			return n, nil
		}
		lo = p.next
	}
}
